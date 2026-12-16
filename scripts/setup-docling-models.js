'use strict';

require('../src/utils/config');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const DEFAULT_BASE_URL = process.env.DOCLING_RS_MODELS_URL || 'https://github.com/docling-project/docling.rs/releases/download/models-v1';

/**
 * Resolves the target models directory.
 * Defaults to `<repo>/.models` which docling.rs's deps.js and native loader both detect automatically.
 */
function resolveTargetModelsDir() {
    if (process.env.DOCLING_MODELS_DIR) {
        return path.resolve(process.env.DOCLING_MODELS_DIR);
    }
    if (process.env.DOCLING_RS_HOME) {
        return path.join(path.resolve(process.env.DOCLING_RS_HOME), '.models');
    }
    return path.resolve(__dirname, '..', '.models');
}

function downloadFile(url, destPath, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const tempPath = `${destPath}.tmp-${Date.now()}`;

        const req = https.get(url, { headers: { 'User-Agent': 'finora-ai-docling-setup/1.0' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) {
                    return reject(new Error(`Too many redirects downloading ${url}`));
                }
                const nextUrl = new URL(res.headers.location, url).toString();
                return downloadFile(nextUrl, destPath, redirectsLeft - 1).then(resolve, reject);
            }

            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
            }

            const totalBytes = Number(res.headers['content-length'] || 0);
            let downloaded = 0;
            let lastLoggedPct = -10;

            const fileStream = fs.createWriteStream(tempPath);
            res.on('data', (chunk) => {
                downloaded += chunk.length;
                if (totalBytes > 0) {
                    const pct = Math.floor((downloaded / totalBytes) * 100);
                    if (pct >= lastLoggedPct + 25) {
                        lastLoggedPct = pct;
                        console.log(`  ... ${path.basename(destPath)}: ${pct}% (${(downloaded / 1024 / 1024).toFixed(1)} MB)`);
                    }
                }
            });

            res.pipe(fileStream);
            fileStream.on('finish', () => {
                fileStream.close(() => {
                    fs.renameSync(tempPath, destPath);
                    resolve({ destPath, bytes: downloaded });
                });
            });
            fileStream.on('error', (err) => {
                try { fs.unlinkSync(tempPath); } catch {}
                reject(err);
            });
        });

        req.on('error', (err) => {
            try { fs.unlinkSync(tempPath); } catch {}
            reject(err);
        });
    });
}

function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
    });
}

function findExpectedSha256(manifest, assetName) {
    if (!manifest) return null;
    if (Array.isArray(manifest)) {
        const found = manifest.find((item) => item && (item.name === assetName || item.file === assetName || item.asset === assetName));
        return found ? (found.sha256 || found.digest || null) : null;
    }
    if (typeof manifest === 'object') {
        if (Array.isArray(manifest.artifacts)) {
            for (const artifact of manifest.artifacts) {
                const hash = findExpectedSha256(artifact.files, assetName);
                if (hash) return hash;
            }
        }
        if (manifest.assets && typeof manifest.assets === 'object') {
            if (Array.isArray(manifest.assets)) {
                return findExpectedSha256(manifest.assets, assetName);
            }
            const entry = manifest.assets[assetName];
            if (entry) return typeof entry === 'string' ? entry : (entry.sha256 || entry.digest || null);
        }
        const direct = manifest[assetName];
        if (direct) return typeof direct === 'string' ? direct : (direct.sha256 || direct.digest || null);
    }
    return null;
}

async function ensureAsset({ baseUrl, assetName, targetPath, manifest, optional = false }) {
    const expectedSha = findExpectedSha256(manifest, assetName);

    if (fs.existsSync(targetPath)) {
        if (expectedSha) {
            const actualSha = await sha256File(targetPath);
            if (actualSha.toLowerCase() === expectedSha.toLowerCase()) {
                console.log(`[OK] ${assetName} already present and checksum verified.`);
                return { assetName, status: 'cached', verified: true };
            }
            console.warn(`[WARN] ${assetName} checksum mismatch (expected ${expectedSha}, got ${actualSha}). Re-downloading...`);
        } else {
            const stats = fs.statSync(targetPath);
            if (stats.size > 0) {
                console.log(`[OK] ${assetName} already present (${(stats.size / 1024 / 1024).toFixed(2)} MB).`);
                return { assetName, status: 'cached', verified: false };
            }
        }
    }

    const url = `${baseUrl.replace(/\/+$/, '')}/${assetName}`;
    console.log(`[DOWNLOAD] ${assetName} -> ${targetPath}`);
    try {
        await downloadFile(url, targetPath);
        if (expectedSha) {
            const actualSha = await sha256File(targetPath);
            if (actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
                throw new Error(`Checksum mismatch for ${assetName}: expected ${expectedSha}, got ${actualSha}`);
            }
            console.log(`[VERIFIED] ${assetName} SHA-256 matches models.json.`);
            return { assetName, status: 'downloaded', verified: true };
        }
        return { assetName, status: 'downloaded', verified: false };
    } catch (err) {
        if (optional) {
            console.warn(`[SKIP] Optional asset ${assetName} unavailable: ${err.message}`);
            return { assetName, status: 'skipped', verified: false };
        }
        throw err;
    }
}

async function setupDoclingModels(options = {}) {
    const baseUrl = options.baseUrl || DEFAULT_BASE_URL;
    const modelsDir = options.modelsDir ? path.resolve(options.modelsDir) : resolveTargetModelsDir();
    const tfDir = path.join(modelsDir, 'tableformer');
    fs.mkdirSync(tfDir, { recursive: true });

    console.log(`[DoclingSetup] Target models directory: ${modelsDir}`);
    console.log(`[DoclingSetup] Release base URL: ${baseUrl}`);

    // 1. Fetch manifest and notice first
    const manifestPath = path.join(modelsDir, 'models.json');
    await ensureAsset({ baseUrl, assetName: 'models.json', targetPath: manifestPath, optional: true });
    await ensureAsset({ baseUrl, assetName: 'MODELS_NOTICE.md', targetPath: path.join(modelsDir, 'MODELS_NOTICE.md'), optional: true });

    let manifest = null;
    if (fs.existsSync(manifestPath)) {
        try {
            manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        } catch (err) {
            console.warn(`[DoclingSetup] Could not parse models.json: ${err.message}`);
        }
    }

    // 2. Required layout + TableFormer models (no OCR models downloaded since OCR is disabled)
    const assets = [
        { assetName: 'layout_heron.onnx', targetPath: path.join(modelsDir, 'layout_heron.onnx'), optional: false },
        { assetName: 'layout_heron_int8.onnx', targetPath: path.join(modelsDir, 'layout_heron_int8.onnx'), optional: true },
        { assetName: 'encoder_fp16.onnx', targetPath: path.join(tfDir, 'encoder_fp16.onnx'), optional: false },
        { assetName: 'decoder_kv_layers.onnx', targetPath: path.join(tfDir, 'decoder_kv_layers.onnx'), optional: false },
        { assetName: 'decoder_kv.onnx.data', targetPath: path.join(tfDir, 'decoder_kv.onnx.data'), optional: false },
        { assetName: 'bbox.onnx', targetPath: path.join(tfDir, 'bbox.onnx'), optional: false },
        { assetName: 'bbox.onnx.data', targetPath: path.join(tfDir, 'bbox.onnx.data'), optional: false }
    ];

    const results = [];
    for (const item of assets) {
        results.push(await ensureAsset({ baseUrl, manifest, ...item }));
    }

    console.log('[DoclingSetup] Model provisioning complete.');
    return { modelsDir, results };
}

if (require.main === module) {
    setupDoclingModels()
        .then(() => process.exit(0))
        .catch((err) => {
            console.error('[DoclingSetup] Failed:', err.message);
            process.exit(1);
        });
}

module.exports = {
    setupDoclingModels,
    resolveTargetModelsDir
};

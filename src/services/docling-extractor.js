'use strict';

require('../utils/config');
const fs = require('fs');
const path = require('path');
const { AppError, ValidationError } = require('../utils/errors');
const { mapDoclingDocument } = require('./document-structure-mapper');

let warmPipeline = null;
let cachedPackageVersion = null;
let activeExtractions = 0;
const waitQueue = [];

function getDoclingPackageVersion() {
    if (cachedPackageVersion) return cachedPackageVersion;
    try {
        const pkgPath = path.resolve(__dirname, '..', '..', 'node_modules', 'docling.rs', 'package.json');
        cachedPackageVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    } catch {
        cachedPackageVersion = 'unknown';
    }
    return cachedPackageVersion;
}

function getMaxConcurrency() {
    const val = Number(process.env.DOCLING_MAX_CONCURRENCY || 2);
    return Number.isInteger(val) && val > 0 ? val : 2;
}

async function acquireSlot() {
    const limit = getMaxConcurrency();
    if (activeExtractions < limit) {
        activeExtractions++;
        return;
    }
    await new Promise(resolve => waitQueue.push(resolve));
    activeExtractions++;
}

function releaseSlot() {
    activeExtractions = Math.max(0, activeExtractions - 1);
    const next = waitQueue.shift();
    if (next) next();
}

function resolveModelsHomeDir() {
    if (process.env.DOCLING_RS_HOME) {
        return path.resolve(process.env.DOCLING_RS_HOME);
    }
    if (process.env.DOCLING_MODELS_DIR) {
        const dir = path.resolve(process.env.DOCLING_MODELS_DIR);
        // docling.rs expects the parent of `.models` or `models`
        return path.basename(dir) === '.models' || path.basename(dir) === 'models'
            ? path.dirname(dir)
            : dir;
    }
    const appHome = path.resolve(__dirname, '..', '..');
    return fs.existsSync(path.join(appHome, '.models', 'layout_heron.onnx')) ? appHome : undefined;
}

function checkDoclingReadiness() {
    const homeDir = resolveModelsHomeDir();
    if (homeDir && !process.env.DOCLING_RS_HOME) {
        // The native conversion guard uses this setting as well as the readiness probe.
        process.env.DOCLING_RS_HOME = homeDir;
    }
    let docling;
    try {
        docling = require('docling.rs');
    } catch (err) {
        return {
            ready: false,
            error: `docling.rs native addon failed to load: ${err.message}`,
            dependencies: null
        };
    }

    const deps = docling.checkDependencies(homeDir ? { dir: homeDir } : undefined);
    const requireTableformer = String(process.env.DOCLING_REQUIRE_TABLEFORMER || 'true').toLowerCase() !== 'false';

    const missing = [];
    if (!deps.onnxRuntime) missing.push('onnxRuntime');
    if (!deps.layout) missing.push('layout_heron.onnx');
    if (requireTableformer && !deps.tableformer) {
        missing.push('tableformer (encoder/decoder/bbox)');
    }

    return {
        ready: missing.length === 0,
        error: missing.length > 0 ? `Missing Docling.rs assets in ${deps.home}: ${missing.join(', ')}` : null,
        dependencies: deps,
        packageVersion: getDoclingPackageVersion()
    };
}

function getWarmPipeline() {
    if (warmPipeline) return warmPipeline;

    const docling = require('docling.rs');
    const readiness = checkDoclingReadiness();
    if (!readiness.ready) {
        throw new AppError(readiness.error, 500);
    }

    const ocrEnabled = String(process.env.DOCLING_OCR_ENABLED || 'false').toLowerCase() === 'true';
    const timeoutMs = Number(process.env.DOCLING_DOCUMENT_TIMEOUT_MS || 120000);
    const timeoutSec = Math.max(5, Math.ceil(timeoutMs / 1000));

    warmPipeline = new docling.Pipeline({
        noOcr: !ocrEnabled,
        strict: false,
        fetchImages: false,
        documentTimeout: timeoutSec
    });

    return warmPipeline;
}

function resetWarmPipeline() {
    warmPipeline = null;
}

/**
 * Extracts structured layout, tables (via TableFormer), and paragraphs from a PDF buffer
 * using the local Docling.rs native pipeline.
 */
async function extractPdfWithDocling(fileBuffer, fileName = 'document.pdf', options = {}) {
    if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length < 4) {
        throw new ValidationError('Invalid PDF buffer provided to Docling extractor.');
    }
    if (fileBuffer.toString('utf8', 0, 4) !== '%PDF') {
        throw new ValidationError(`File "${fileName}" does not have a valid %PDF signature.`);
    }

    const log = options.log || console.log;
    const startMs = Date.now();

    await acquireSlot();
    try {
        const pipeline = getWarmPipeline();
        const result = await pipeline.convertAsync(
            { name: fileName, data: fileBuffer },
            { to: 'json' }
        );

        const durationMs = Date.now() - startMs;
        const status = result?.status || 'unknown';
        const errors = Array.isArray(result?.errors) ? result.errors : [];

        if (status === 'failure' || !result?.content) {
            throw new AppError(
                `Docling.rs conversion failed for "${fileName}": ${errors.join('; ') || 'empty output'}`,
                422
            );
        }

        const mapped = mapDoclingDocument(result.content, {
            providerVersion: getDoclingPackageVersion(),
            conversionStatus: status
        });

        if (status === 'partial_success') {
            mapped.warnings.push({
                code: 'INCOMPLETE_PAGE_COVERAGE',
                message: `Docling.rs reported partial_success: ${errors.join('; ')}`
            });
        }

        if (errors.length > 0) {
            mapped.warnings.push(...errors.map(e => ({ code: 'DOCLING_CONVERSION_ERROR', message: String(e) })));
        }

        mapped.durationMs = durationMs;
        log(`[DoclingExtractor] Converted "${fileName}" in ${durationMs}ms (status=${status}, pages=${mapped.pageCount}, tables=${mapped.tables.length}, paragraphs=${mapped.paragraphs.length}).`);
        return mapped;
    } finally {
        releaseSlot();
    }
}

module.exports = {
    extractPdfWithDocling,
    checkDoclingReadiness,
    resolveModelsHomeDir,
    getWarmPipeline,
    resetWarmPipeline
};

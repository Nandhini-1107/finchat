'use strict';

require('../src/utils/config');
const fs = require('fs');
const path = require('path');

function verifyDoclingRuntime(options = {}) {
    let docling;
    try {
        docling = require('docling.rs');
    } catch (err) {
        return {
            ok: false,
            error: `Failed to load docling.rs native module: ${err.message}`,
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch
        };
    }

    const modelsHome = options.dir || process.env.DOCLING_RS_HOME || (
        process.env.DOCLING_MODELS_DIR ? path.dirname(path.resolve(process.env.DOCLING_MODELS_DIR)) : undefined
    );

    const status = docling.checkDependencies(modelsHome ? { dir: modelsHome } : undefined);

    const missingRequired = [];
    if (!status.onnxRuntime) missingRequired.push('onnxRuntime');
    if (!status.layout) missingRequired.push('layout_heron.onnx');

    const requireTableformer = options.requireTableformer ?? (String(process.env.DOCLING_REQUIRE_TABLEFORMER || 'true').toLowerCase() !== 'false');
    if (requireTableformer && !status.tableformer) {
        missingRequired.push('tableformer (encoder/decoder/bbox)');
    }

    let packageVersion = null;
    try {
        const pkgPath = path.resolve(__dirname, '..', 'node_modules', 'docling.rs', 'package.json');
        packageVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    } catch {
        packageVersion = null;
    }

    const ok = missingRequired.length === 0;
    return {
        ok,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        packageVersion,
        dependencies: status,
        requireTableformer,
        missingRequired
    };
}

if (require.main === module) {
    const report = verifyDoclingRuntime();
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
}

module.exports = {
    verifyDoclingRuntime
};

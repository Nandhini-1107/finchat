'use strict';

require('../utils/config');
const path = require('path');
const { extractDocumentLocally } = require('./local-extractor');
const { extractPdfWithDocling, checkDoclingReadiness } = require('./docling-extractor');

/**
 * Common Extraction Provider Router:
 * - Excel / CSV / Text -> existing native local-extractor.js
 * - PDF -> Docling.rs (when DOCUMENT_EXTRACTION_PROVIDER=docling-rs and DOCLING_ENABLED !== 'false')
 *          with bounded fallback to local-extractor.js if LOCAL_EXTRACTION_FALLBACK_ENABLED !== 'false'.
 */
function getConfiguredExtractionProvider() {
    if (String(process.env.DOCLING_ENABLED || 'true').toLowerCase() === 'false') {
        return 'local';
    }
    return (process.env.DOCUMENT_EXTRACTION_PROVIDER || 'docling-rs').trim().toLowerCase();
}

function isPdfInput(fileBuffer, fileName = '') {
    const ext = path.extname(fileName || '').toLowerCase();
    if (ext === '.pdf') return true;
    return Buffer.isBuffer(fileBuffer) && fileBuffer.length >= 4 && fileBuffer.toString('utf8', 0, 4) === '%PDF';
}

async function extractDocumentWithProvider(fileBuffer, fileName = '', options = {}) {
    const log = options.log || console.log;
    const provider = (options.provider || getConfiguredExtractionProvider()).toLowerCase();

    if (!isPdfInput(fileBuffer, fileName) || provider !== 'docling-rs') {
        return await extractDocumentLocally(fileBuffer, fileName);
    }

    const fallbackEnabled = String(process.env.LOCAL_EXTRACTION_FALLBACK_ENABLED || 'true').toLowerCase() !== 'false';
    const readiness = checkDoclingReadiness();

    if (!readiness.ready) {
        if (fallbackEnabled) {
            log(`[ExtractionProvider] Docling.rs not ready (${readiness.error}). Falling back to local-extractor.`);
            const fallbackRes = await extractDocumentLocally(fileBuffer, fileName);
            fallbackRes.extractionFallbackReason = readiness.error;
            return fallbackRes;
        }
        throw new Error(readiness.error);
    }

    try {
        return await extractPdfWithDocling(fileBuffer, fileName, options);
    } catch (err) {
        if (!fallbackEnabled) {
            throw err;
        }
        log(`[ExtractionProvider] Docling.rs extraction failed for "${fileName}" (${err.message}). Falling back to local-extractor.`);
        const fallbackRes = await extractDocumentLocally(fileBuffer, fileName);
        fallbackRes.extractionFallbackReason = err.message;
        return fallbackRes;
    }
}

module.exports = {
    extractDocumentWithProvider,
    getConfiguredExtractionProvider,
    isPdfInput
};

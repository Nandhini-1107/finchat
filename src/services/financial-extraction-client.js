// src/services/financial-extraction-client.js
/**
 * Financial Extraction Client.
 * Complies with Section 29 of local_extraction_ollama.md.
 *
 * Supports extraction modes via FINANCIAL_EXTRACTION_PROVIDER:
 *  1. 'legacy' / 'structured_nlp': Deterministic Node.js fact-extraction pipeline
 *  2. 'hybrid_local': Local Python FastAPI + Ollama service with controlled deterministic fallback
 *  3. 'shadow': Runs legacy as primary while benchmarking hybrid_local in background
 */

const http = require('http');
const https = require('https');
const { extractFinancialFacts: extractLegacyFacts } = require('./fact-extraction');
const { resolveMetric } = require('./metric-registry');
const { resolveEntity } = require('./entity-registry');

const DEFAULT_LOCAL_SERVICE_URL = 'http://127.0.0.1:8000';
const DEFAULT_SERVICE_KEY = 'finora-local-dev-key';
const EXTRACTION_MODE = (process.env.FINANCIAL_EXTRACTION_PROVIDER || 'legacy').toLowerCase();
// Default 5 min — Ollama on CPU hardware can take 2-3 min per batch on 7B model
const DEFAULT_EXTRACTION_TIMEOUT_MS = 300000;

const NON_FINANCIAL_CANDIDATE_TYPES = new Set([
    'nonfinancial',
    'financialperiod',
    'pagenumber',
    'referencenumber',
    'identifier'
]);
const NON_FINANCIAL_METRIC_REGEX = /^(?:page|note|notes|see\s+note|ref(?:erence)?|s\.?\s*no\.?|sl\.?\s*no\.?|sr\.?\s*no\.?|id|index|table\s+of\s+contents|appendix|chapter|section)$/i;

/**
 * Ensures only valid/reviewable financial facts are persisted into SQL tables,
 * excluding Rejected facts and non-financial metadata/page/note/period numbers.
 *
 * @param {object} fact
 * @returns {boolean}
 */
function isStorableFinancialFact(fact) {
    if (!fact || typeof fact !== 'object') return false;
    if (String(fact.validationStatus || '').toLowerCase() === 'rejected') return false;
    if (String(fact.factCategory || '').toLowerCase() === 'nonfinancial') return false;
    if (String(fact.unit || '').toLowerCase() === 'nonfinancial') return false;
    if (fact.candidateType && NON_FINANCIAL_CANDIDATE_TYPES.has(String(fact.candidateType).toLowerCase())) {
        return false;
    }
    const metricLabel = String(fact.metric || fact.originalLabel || '').trim();
    if (!metricLabel || NON_FINANCIAL_METRIC_REGEX.test(metricLabel)) return false;
    if (fact.numericValue === null && fact.numericValue === undefined && !fact.textValue) return false;
    return true;
}

function getExtractionConfig(options = {}) {
    return {
        provider: (options.provider || process.env.FINANCIAL_EXTRACTION_PROVIDER || 'legacy').toLowerCase(),
        serviceUrl: options.serviceUrl || process.env.LOCAL_EXTRACTION_SERVICE_URL || DEFAULT_LOCAL_SERVICE_URL,
        serviceKey: options.serviceKey || process.env.LOCAL_EXTRACTION_SERVICE_KEY || DEFAULT_SERVICE_KEY,
        timeoutMs: parseInt(options.timeoutMs || process.env.LOCAL_EXTRACTION_TIMEOUT_MS || String(DEFAULT_EXTRACTION_TIMEOUT_MS), 10),
        fallbackEnabled: (process.env.FINANCIAL_EXTRACTION_FALLBACK_ENABLED || 'true').toLowerCase() !== 'false'
    };
}

function attachExtractionMeta(facts, meta) {
    Object.defineProperty(facts, '_extractionMeta', {
        value: meta,
        enumerable: false,
        configurable: true,
        writable: true
    });
    return facts;
}

/**
 * Sends HTTP POST request to the local extraction service.
 * @param {string} endpoint
 * @param {object} payload
 * @param {object} [config]
 * @returns {Promise<object>}
 */
function callLocalService(endpoint, payload, config = {}) {
    const serviceUrl = config.serviceUrl || process.env.LOCAL_EXTRACTION_SERVICE_URL || DEFAULT_LOCAL_SERVICE_URL;
    const serviceKey = config.serviceKey || process.env.LOCAL_EXTRACTION_SERVICE_KEY || DEFAULT_SERVICE_KEY;
    const timeoutMs = config.timeoutMs || parseInt(process.env.LOCAL_EXTRACTION_TIMEOUT_MS || String(DEFAULT_EXTRACTION_TIMEOUT_MS), 10);

    return new Promise((resolve, reject) => {
        const url = new URL(endpoint, serviceUrl);
        const postData = JSON.stringify(payload);
        const client = url.protocol === 'https:' ? https : http;

        const req = client.request(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postData),
                'X-Service-Key': serviceKey
            },
            timeout: timeoutMs
        }, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try {
                        resolve(JSON.parse(data));
                    } catch (e) {
                        reject(new Error(`Failed to parse response JSON: ${e.message}`));
                    }
                } else {
                    reject(new Error(`Service returned status ${res.statusCode}: ${data}`));
                }
            });
        });

        req.on('timeout', () => {
            console.warn(
                `[FinancialExtractionClient] hybrid_local timed out after ${timeoutMs}ms — ` +
                'consider increasing LOCAL_EXTRACTION_TIMEOUT_MS or reducing batch size'
            );
            req.destroy(new Error(`Local extraction service timed out after ${timeoutMs}ms`));
        });

        req.on('error', err => reject(err));
        req.write(postData);
        req.end();
    });
}

function toStringRow(row) {
    if (Array.isArray(row)) {
        return row.map(c => (c === null || c === undefined ? '' : String(c)));
    }
    if (row && Array.isArray(row.rawValues)) {
        return row.rawValues.map(c => (c === null || c === undefined ? '' : String(c)));
    }
    if (row && row.cells && typeof row.cells === 'object') {
        return Object.values(row.cells).map(c => (c === null || c === undefined ? '' : String(c)));
    }
    if (row && typeof row === 'object') {
        return Object.values(row).map(c => (c === null || c === undefined ? '' : String(c)));
    }
    return [];
}

/**
 * Maps normalized document structure into the Python service ExtractionRequest schema.
 */
function buildExtractionPayload(normalized = {}, options = {}) {
    const docId = options.documentId || normalized.document_id || 1;
    const docName = options.fileName || 'document.pdf';
    const docNameLower = docName.toLowerCase();
    let documentType = 'pdf';
    if (docNameLower.endsWith('.xlsx') || docNameLower.endsWith('.xls')) {
        documentType = 'excel';
    } else if (docNameLower.endsWith('.csv')) {
        documentType = 'csv';
    }

    const tables = (normalized.tables || []).map((t, idx) => {
        let grid = [];
        if (Array.isArray(t.grid) && t.grid.length > 0) {
            grid = t.grid.map(toStringRow);
        } else if (Array.isArray(t.rows)) {
            const dataRows = t.rows.map(toStringRow);
            if (Array.isArray(t.headers) && t.headers.length > 0) {
                grid = [t.headers.map(h => (h === null || h === undefined ? '' : String(h))), ...dataRows];
            } else {
                grid = dataRows;
            }
        }

        const headers = Array.isArray(t.headers)
            ? t.headers.map(h => (h === null || h === undefined ? '' : String(h)))
            : (grid[0] ? grid[0].map(String) : []);

        return {
            tableId: String(t.tableId || t.id || t.table_id || `T${idx + 1}`),
            sourceType: 'Table',
            pageNumber: t.pageNumber || t.page_number || t.page || 1,
            sheetName: t.sheetName || null,
            rowCount: grid.length,
            columnCount: grid[0] ? grid[0].length : (headers.length || 0),
            grid,
            headers,
            caption: t.caption || t.title || null
        };
    });

    const paragraphs = (normalized.paragraphs || normalized.textBlocks || []).map((p, idx) => ({
        blockId: String(p.blockId || p.element_id || `B${idx + 1}`),
        sourceType: 'Paragraph',
        pageNumber: p.pageNumber || p.page_number || p.page || 1,
        content: typeof p === 'string' ? p : (p.content || p.text || ''),
        heading: p && typeof p === 'object' ? (p.heading || null) : null
    }));

    return {
        correlationId: options.correlationId || `CORR-${Date.now()}`,
        batchIndex: 0,
        totalBatches: 1,
        metadata: {
            documentId: docId,
            documentName: docName,
            documentType,
            documentVersion: options.documentVersion || '1.0',
            authorityRank: options.authorityRank || 4,
            sourceFileUrl: options.fileLink || options.sourceFileUrl || null,
            currencyHint: normalized.currencyHint || null,
            entityHint: normalized.entityHint || null,
            periodHint: normalized.periodHint || null,
            reportingBasisHint: normalized.reportingBasisHint || null
        },
        tables,
        paragraphs,
        rawText: normalized.text || normalized.content || normalized.fullMarkdown || null
    };
}

/**
 * Converts a validated Python CandidateFact into the Node.js SQL/pipeline fact schema,
 * enriching canonical metric and entity mappings via metric-registry and entity-registry.
 */
async function mapPythonFactToNodeFact(f, defaultModel = null) {
    const resolvedM = await resolveMetric(f.metric, f.metricCategory);
    const resolvedE = await resolveEntity(f.entity, f.entityType);

    const sourceLocationText =
        (f.sourceLocation && f.sourceLocation.locationText) ||
        (typeof f.sourceLocation === 'string' ? f.sourceLocation : null) ||
        `Page ${f.sourcePage || 1}`;
    const sourceLocationJson = (f.sourceLocation && typeof f.sourceLocation === 'object')
        ? f.sourceLocation
        : null;

    const unit = f.unit || 'Currency';
    const periodLabel = f.periodLabel || f.period || null;

    return {
        metric: resolvedM.canonicalMetric || f.canonicalMetric || f.metric,
        originalLabel: f.originalMetricLabel || f.metric,
        originalMetricLabel: f.originalMetricLabel || f.metric,
        factCategory: f.metricCategory || 'Financial',
        mappingStatus: resolvedM.mappingStatus || f.mappingStatus || 'NewMetric',
        entity: resolvedE.entityName || f.entity || null,
        entityType: f.entityType || 'Company',
        entityMappingStatus: resolvedE.entityMappingStatus || f.entityMappingStatus || 'NewEntity',
        periodLabel,
        period: periodLabel,
        periodStart: f.periodStart || null,
        periodEnd: f.periodEnd || null,
        asOfDate: f.asOfDate || null,
        numericValue: f.numericValue,
        normalizedValue: f.numericValue,
        originalValue: f.numericValue,
        textValue: f.textValue || null,
        rawValue: f.rawValue,
        currency: f.currency || null,
        unit,
        normalizedUnit: unit,
        originalUnit: unit,
        scaleMultiplier: f.scaleMultiplier || 1,
        reportingBasis: f.reportingBasis || 'Actual',
        reportingScope: f.reportingScope || null,
        dimensions: f.dimensions || {},
        sourceType: f.sourceType || 'Table',
        sourceLocation: sourceLocationText,
        sourceLocationText,
        sourceLocationJson,
        sourceEvidence: f.sourceEvidence || '',
        candidateId: f.candidateId,
        extractionMethod: f.extractionMethod || 'Hybrid',
        extractionModel: f.extractionModel || defaultModel || null,
        extractionConfidence: f.confidenceScore !== undefined ? f.confidenceScore : null,
        validationStatus: f.validationStatus || 'Validated',
        reviewReasons: Array.isArray(f.reviewReasons) ? f.reviewReasons : []
    };
}

// Guard to prevent shadow mode from queueing overlapping local 7B inference calls
let _shadowInFlight = false;

/**
 * Main unified financial fact extraction function.
 * Preserves backward compatibility with extractFinancialFacts while supporting
 * hybrid_local (Python FastAPI + Ollama) and controlled deterministic fallback.
 *
 * @param {object} normalized Document normalized output
 * @param {object} [options] Ingestion options (fileName, documentId, authorityRank, correlationId, logger, etc.)
 * @returns {Promise<Array<object>>} Extracted facts (with non-enumerable _extractionMeta diagnostics)
 */
async function extractFinancialFactsUnified(normalized, options = {}) {
    const startTime = Date.now();
    const config = getExtractionConfig(options);
    const mode = config.provider;
    const log = typeof options.logger === 'function' ? options.logger : () => {};

    log(`Selected financial extraction method: "${mode}".`);

    // Mode 1: Legacy / Structured NLP (Deterministic Node.js pipeline)
    if (mode === 'legacy' || mode === 'structured_nlp') {
        const facts = extractLegacyFacts(normalized, options);
        return attachExtractionMeta(facts, {
            provider: mode,
            status: 'ok',
            model: null,
            ollamaAttempted: false,
            ollamaSucceeded: false,
            llmCalls: 0,
            cacheHits: 0,
            cacheMisses: 0,
            totalCandidates: facts.length,
            validatedFactsCount: facts.filter(f => f.validationStatus === 'Validated').length,
            needsReviewCount: facts.filter(f => f.validationStatus === 'NeedsReview').length,
            rejectedCount: facts.filter(f => f.validationStatus === 'Rejected').length,
            unresolvedCandidatesCount: 0,
            fallbackUsed: false,
            fallbackReason: null,
            durationMs: Date.now() - startTime
        });
    }

    // Mode 2: Hybrid Local (Python FastAPI + Ollama with controlled deterministic fallback)
    if (mode === 'hybrid_local') {
        const payload = buildExtractionPayload(normalized, options);
        log(
            `Python ML service request initiated: POST ${config.serviceUrl}/extract ` +
            `(correlationId=${payload.correlationId}, documentId=${payload.metadata.documentId}, ` +
            `tables=${payload.tables.length}, paragraphs=${payload.paragraphs.length}, timeoutMs=${config.timeoutMs}).`
        );

        try {
            const response = await callLocalService('/extract', payload, config);
            if (!response || !Array.isArray(response.facts) || response.status === 'error') {
                const errDetail = response && response.processing && Array.isArray(response.processing.errors)
                    ? response.processing.errors.join('; ')
                    : 'Invalid or error response from Python ML service';
                throw new Error(errDetail);
            }

            const proc = response.processing || {};
            const cov = response.coverage || {};
            const perf = proc.performance || {};
            const modelUsed = proc.extractionModel || null;

            log(
                `Python ML service response received: status="${response.status}", runId=${response.extractionRunId || 'N/A'}, ` +
                `facts=${response.facts.length}, pythonTimeMs=${proc.processingTimeMs ?? 'N/A'}.`
            );

            // Enrich facts through metric and entity registries
            const enrichedFacts = await Promise.all(
                response.facts.map(f => mapPythonFactToNodeFact(f, modelUsed))
            );

            const validatedFactsCount = cov.validatedFinancialCandidates ??
                enrichedFacts.filter(f => f.validationStatus === 'Validated').length;
            const needsReviewCount = enrichedFacts.filter(f => f.validationStatus === 'NeedsReview').length;
            const rejectedCount = enrichedFacts.filter(f => f.validationStatus === 'Rejected').length;
            const unresolvedCandidatesCount = cov.unresolvedCandidates ??
                (Array.isArray(response.unresolvedCandidates) ? response.unresolvedCandidates.length : 0);

            const fallbackUsed = Boolean(proc.fallbackUsed);
            const fallbackReason = fallbackUsed
                ? (proc.ollamaAttempted
                    ? 'Partial Ollama failure or unresolved candidates fell back to Python deterministic extraction'
                    : 'Ollama unavailable or disabled; Python deterministic extraction used')
                : null;

            const meta = {
                provider: 'hybrid_local',
                status: response.status,
                extractionRunId: response.extractionRunId || null,
                model: modelUsed,
                ollamaAttempted: Boolean(proc.ollamaAttempted),
                ollamaSucceeded: Boolean(proc.ollamaSucceeded),
                llmCalls: perf.ollama_calls ?? 0,
                cacheHits: perf.cache_hits ?? 0,
                cacheMisses: perf.cache_misses ?? 0,
                totalCandidates: cov.totalCandidates ?? 0,
                validatedFactsCount,
                needsReviewCount,
                rejectedCount,
                unresolvedCandidatesCount,
                fallbackUsed,
                fallbackReason,
                durationMs: Date.now() - startTime,
                pythonProcessingTimeMs: proc.processingTimeMs ?? null,
                errors: Array.isArray(proc.errors) ? proc.errors : [],
                warnings: Array.isArray(proc.warnings) ? proc.warnings : []
            };

            return attachExtractionMeta(enrichedFacts, meta);
        } catch (err) {
            if (!config.fallbackEnabled) {
                throw err;
            }

            const fallbackReason = `Python ML service unavailable or failed: ${err.message}`;
            console.warn(`[FinancialExtractionClient] ${fallbackReason}. Executing controlled rule-based fallback.`);
            log(`Fallback used (Node.js rule-based): reason="${fallbackReason}".`);

            const fallbackFacts = extractLegacyFacts(normalized, options);
            return attachExtractionMeta(fallbackFacts, {
                provider: 'hybrid_local',
                status: 'fallback',
                extractionRunId: null,
                model: null,
                ollamaAttempted: false,
                ollamaSucceeded: false,
                llmCalls: 0,
                cacheHits: 0,
                cacheMisses: 0,
                totalCandidates: fallbackFacts.length,
                validatedFactsCount: fallbackFacts.filter(f => f.validationStatus === 'Validated').length,
                needsReviewCount: fallbackFacts.filter(f => f.validationStatus === 'NeedsReview').length,
                rejectedCount: fallbackFacts.filter(f => f.validationStatus === 'Rejected').length,
                unresolvedCandidatesCount: 0,
                fallbackUsed: true,
                fallbackReason,
                durationMs: Date.now() - startTime
            });
        }
    }

    // Mode 3: Shadow Mode (Legacy as primary, hybrid local benchmarked in background)
    if (mode === 'shadow') {
        const legacyFacts = extractLegacyFacts(normalized, options);

        if (!_shadowInFlight) {
            _shadowInFlight = true;
            setImmediate(async () => {
                try {
                    const shadowStart = Date.now();
                    const payload = buildExtractionPayload(normalized, options);
                    const response = await callLocalService('/extract', payload, config);
                    const elapsed = Date.now() - shadowStart;

                    const hybridCount = (response && response.facts) ? response.facts.length : 0;
                    console.log(`[ShadowExtraction] Document: "${options.fileName || 'unknown'}", Legacy Facts: ${legacyFacts.length}, Hybrid Facts: ${hybridCount}, Latency: ${elapsed}ms`);
                } catch (err) {
                    console.warn(`[ShadowExtraction] Shadow comparison failed: ${err.message}`);
                } finally {
                    _shadowInFlight = false;
                }
            });
        } else {
            console.log(`[ShadowExtraction] Skipped concurrent shadow run for "${options.fileName || 'unknown'}" (previous call still running)`);
        }

        return attachExtractionMeta(legacyFacts, {
            provider: 'shadow',
            status: 'ok',
            model: null,
            ollamaAttempted: false,
            ollamaSucceeded: false,
            llmCalls: 0,
            cacheHits: 0,
            cacheMisses: 0,
            totalCandidates: legacyFacts.length,
            validatedFactsCount: legacyFacts.filter(f => f.validationStatus === 'Validated').length,
            needsReviewCount: 0,
            rejectedCount: 0,
            unresolvedCandidatesCount: 0,
            fallbackUsed: false,
            fallbackReason: null,
            durationMs: Date.now() - startTime
        });
    }

    const defaultFacts = extractLegacyFacts(normalized, options);
    return attachExtractionMeta(defaultFacts, {
        provider: mode,
        status: 'ok',
        model: null,
        ollamaAttempted: false,
        ollamaSucceeded: false,
        llmCalls: 0,
        cacheHits: 0,
        cacheMisses: 0,
        totalCandidates: defaultFacts.length,
        validatedFactsCount: defaultFacts.length,
        needsReviewCount: 0,
        rejectedCount: 0,
        unresolvedCandidatesCount: 0,
        fallbackUsed: false,
        fallbackReason: null,
        durationMs: Date.now() - startTime
    });
}

module.exports = {
    extractFinancialFactsUnified,
    extractFinancialFacts: extractFinancialFactsUnified,
    buildExtractionPayload,
    mapPythonFactToNodeFact,
    isStorableFinancialFact,
    EXTRACTION_MODE
};

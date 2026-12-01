'use strict';

const { extractFinancialFacts: extractLegacyFacts } = require('./fact-extraction');
const { extractStructuredFinancialFacts } = require('./financial-extraction');

/**
 * Financial Extraction Provider Boundary (Section 34).
 *
 * Supported providers:
 *  - 'legacy' (default): existing deterministic fact-extraction.js pipeline
 *  - 'structured_nlp': SAFEE — pure Node.js non-LLM Structure-Aware Financial Extraction Engine
 *
 * Guarantees:
 *  - When 'structured_nlp' is selected, zero LLM / Ollama / Python / external inference calls occur.
 *  - Existing 'legacy' default flow remains 100% unchanged.
 */

function getConfiguredProvider() {
    return (process.env.FINANCIAL_EXTRACTION_PROVIDER || 'legacy').trim().toLowerCase();
}

/**
 * Determines whether an extracted observation is a valid, storable financial/HR fact
 * (excluding Rejected or non-financial items without a metric or value).
 */
function isStorableFinancialFact(fact) {
    if (!fact || typeof fact !== 'object') return false;
    if (fact.isFinancial === false) return false;

    const valStatus = String(fact.validationStatus || fact.status || '').trim().toLowerCase();
    const mapStatus = String(fact.mappingStatus || '').trim().toLowerCase();
    if (valStatus === 'rejected' || mapStatus === 'rejected') return false;

    const metric = String(fact.metric || fact.canonicalMetric || fact.originalLabel || '').trim();
    if (!metric) return false;

    const numVal = fact.normalizedValue ?? fact.numericValue ?? fact.originalValue;
    const hasNumeric = numVal !== null && numVal !== undefined && !Number.isNaN(Number(numVal));
    const textVal = String(fact.textValue || fact.originalTextValue || '').trim();

    return hasNumeric || textVal.length > 0;
}

async function extractFinancialFactsUnified(normalized, options = {}) {
    const provider = options.provider || getConfiguredProvider();

    if (provider === 'structured_nlp') {
        const result = await extractStructuredFinancialFacts({
            correlationId: options.correlationId || `CORR-${Date.now()}`,
            batchIndex: options.batchIndex ?? 0,
            totalBatches: options.totalBatches ?? 1,
            metadata: {
                documentId: options.documentId || normalized.document_id || 0,
                documentName: options.fileName || normalized.documentName || 'document.pdf',
                documentType: options.documentType || 'pdf',
                currencyHint: normalized.currencyHint || null,
                entityHint: normalized.entityHint || null,
                periodHint: normalized.periodHint || null,
                reportingBasisHint: normalized.reportingBasisHint || null
            },
            tables: normalized.tables || [],
            paragraphs: normalized.paragraphs || [],
            rawText: normalized.fullMarkdown || normalized.content || null,
            pages: normalized.pages || []
        });

        if (options.returnFullResponse) {
            return result;
        }

        const facts = Array.isArray(result.facts) ? result.facts : [];
        facts._extractionMeta = {
            provider: 'structured_nlp',
            status: result.status || 'ok',
            model: result.processing?.extractionModel || 'safee-structured-nlp-v1',
            durationMs: result.processing?.processingTimeMs ?? 0,
            totalCandidates: result.processing?.candidatesDetected ?? facts.length,
            validatedFactsCount: facts.length,
            needsReviewCount: facts.filter(f => f.mappingStatus === 'NeedsReview' || f.validationStatus === 'NeedsReview').length,
            rejectedCount: facts.filter(f => f.mappingStatus === 'Rejected' || f.validationStatus === 'Rejected').length,
            unresolvedCandidatesCount: Array.isArray(result.unresolvedCandidates) ? result.unresolvedCandidates.length : 0,
            fallbackUsed: false
        };
        return facts;
    }

    // Default: existing synchronous legacy extraction untouched
    const legacyFacts = extractLegacyFacts(normalized);
    if (Array.isArray(legacyFacts) && !legacyFacts._extractionMeta) {
        legacyFacts._extractionMeta = {
            provider: 'legacy',
            status: 'ok',
            model: 'deterministic-legacy',
            durationMs: 0,
            totalCandidates: legacyFacts.length,
            validatedFactsCount: legacyFacts.length,
            fallbackUsed: false
        };
    }
    return legacyFacts;
}

module.exports = {
    extractFinancialFactsUnified,
    getConfiguredProvider,
    isStorableFinancialFact
};

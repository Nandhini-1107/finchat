const { buildPeriodMatchPatterns } = require('./conflict-resolver');
const { analyzeQuery, normalizePeriodToken, normalizeForMatch } = require('./query-analyzer');
const { getEntityAliases, getMetricAliases } = require('./calculation-engine');

const BRAND_STOP_WORDS = new Set([
    'llc', 'ltd', 'inc', 'corp', 'corporation', 'co', 'company', 'group', 'holdings', 'limited', 'the', 'and', 'of'
]);

function buildCatalogFromFacts(facts = []) {
    const metrics = new Set();
    const entities = new Set();
    const periods = new Set();
    const bases = new Set();
    const factsSummary = [];

    for (const f of facts) {
        const m = String(f.Metric || f.metric || f.CanonicalMetric || '').trim();
        const orig = String(f.OriginalLabel || '').trim();
        const e = String(f.Entity || f.entity || f.EntityName || '').trim();
        const p = String(f.PeriodLabel || f.periodLabel || f.PeriodName || '').trim();
        const b = String(f.ReportingBasis || 'Actual').trim();
        if (m) metrics.add(m);
        if (e) entities.add(e);
        if (p) periods.add(p);
        if (b) bases.add(b);
        factsSummary.push({
            Metric: m,
            OriginalLabel: orig,
            Entity: e,
            PeriodLabel: p,
            ReportingBasis: b
        });
    }

    return {
        factsSummary,
        metrics: Array.from(metrics),
        entities: Array.from(entities),
        periods: Array.from(periods),
        bases: Array.from(bases),
        entityAliases: [],
        metricAliases: []
    };
}

function factMatchesMetricTerms(fact, metricTerms = []) {
    if (!metricTerms || metricTerms.length === 0) return true;
    const m = normalizeForMatch(fact.Metric || fact.metric || fact.CanonicalMetric || '');
    const orig = normalizeForMatch(fact.OriginalLabel || '');
    return metricTerms.some(term => {
        const t = normalizeForMatch(term);
        if (!t) return false;
        return m === t || orig === t;
    });
}

function stripEntityLegalSuffixes(text) {
    return normalizeForMatch(text || '')
        .replace(/\b(?:llc|ltd|inc|corp|corporation|co|company|group|holdings|limited|plc)\b\.?/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function entitiesLooselyMatch(a, b) {
    const na = stripEntityLegalSuffixes(a);
    const nb = stripEntityLegalSuffixes(b);
    if (!na || !nb) return false;
    return na === nb || na.includes(nb) || nb.includes(na);
}

function factMatchesEntityTerms(fact, entityTerms = []) {
    if (!entityTerms || entityTerms.length === 0) return true;
    const e = fact.Entity || fact.entity || fact.EntityName || '';
    return entityTerms.some(term => entitiesLooselyMatch(e, term));
}

function factMatchesPeriodTerms(fact, periodTerms = [], allowSubPeriodsForYear = false) {
    if (!periodTerms || periodTerms.length === 0) return true;
    const pRaw = String(fact.PeriodLabel || fact.periodLabel || fact.PeriodName || '').trim();
    const pLower = pRaw.toLowerCase();
    const pNorm = normalizePeriodToken(pRaw).toLowerCase();

    return periodTerms.some(term => {
        const tStr = String(term || '').trim();
        if (!tStr) return false;
        const patterns = buildPeriodMatchPatterns(tStr);
        if (patterns.includes(pLower) || patterns.includes(pNorm)) return true;

        const tNorm = normalizePeriodToken(tStr).toLowerCase();
        if (pNorm === tNorm) return true;

        if (allowSubPeriodsForYear && /^(?:FY\s*)?(20\d{2}|19\d{2})$/i.test(tStr)) {
            const yr = tStr.match(/(20\d{2}|19\d{2})/)[1];
            if (pLower.includes(yr)) return true;
        }
        return false;
    });
}

function factMatchesBasisTerms(fact, basisTerms = []) {
    if (!basisTerms || basisTerms.length === 0) return true;
    const b = normalizeForMatch(fact.ReportingBasis || 'Actual');
    return basisTerms.some(term => normalizeForMatch(term) === b);
}

/**
 * Strictly filters SQL facts using AND semantics across identified metrics, entities, periods, and bases.
 * Never silently substitutes another metric or broadens retrieval to arbitrary unrelated facts.
 */
function findRelevantStructuredFacts(question, facts = [], intent = null) {
    if (!facts || facts.length === 0) return [];

    const q = String(question || '').toLowerCase();
    const getEntity = f => String(f.Entity || f.entity || f.EntityName || '').toLowerCase();
    const getMetric = f => String(f.Metric || f.metric || f.CanonicalMetric || f.OriginalLabel || '').toLowerCase();
    const getPeriod = f => String(f.PeriodLabel || f.periodLabel || f.PeriodName || '').toLowerCase();

    // 1. Transaction ID search (e.g. TXN-10004)
    const txnMatch = q.match(/txn-\d+/i);
    if (txnMatch) {
        const targetTxn = txnMatch[0].toUpperCase();
        return facts.filter(f => getEntity(f).toUpperCase().includes(targetTxn));
    }

    // Derive constraints from provided intent or analyze against the local facts catalog
    let constraints = intent;
    if (!constraints || (!constraints.sqlMetrics?.length && !constraints.metrics?.length && !constraints.entities?.length && !constraints.periods?.length)) {
        const localCatalog = buildCatalogFromFacts(facts);
        constraints = analyzeQuery(question, {
            catalog: localCatalog,
            entityAliases: getEntityAliases(),
            metricAliases: getMetricAliases()
        });
    }

    const targetMetrics = (constraints.sqlMetrics && constraints.sqlMetrics.length > 0)
        ? constraints.sqlMetrics
        : (constraints.metrics || []);
    const targetEntities = (constraints.sqlEntities && constraints.sqlEntities.length > 0)
        ? constraints.sqlEntities
        : (constraints.entities || []);
    const targetPeriods = constraints.periods || [];
    const targetBases = constraints.reportingBases || [];
    const allowSubPeriods = Boolean(
        constraints.allowSubPeriodsForYear ||
        ['TREND', 'PERIOD_COMPARISON', 'TOTAL'].includes(constraints.operation)
    );

    const hasExplicitConstraint = targetMetrics.length > 0 || targetEntities.length > 0 || targetPeriods.length > 0;

    let filtered = [];
    if (hasExplicitConstraint) {
        filtered = facts.filter(f =>
            factMatchesMetricTerms(f, targetMetrics) &&
            factMatchesEntityTerms(f, targetEntities) &&
            factMatchesPeriodTerms(f, targetPeriods, allowSubPeriods) &&
            factMatchesBasisTerms(f, targetBases)
        );
    } else if (constraints.operation === 'CONFLICT_CHECK') {
        filtered = facts.filter(f => f.hasConflict === true);
    }

    // If user didn't request a specific basis and operation isn't VARIANCE (Actual vs Budget),
    // prefer Actual over Budget/Target when both exist for the exact same metric+entity+period.
    if (filtered.length > 1 && targetBases.length === 0 && constraints.operation !== 'VARIANCE') {
        const actualKeys = new Set();
        for (const f of filtered) {
            if (normalizeForMatch(f.ReportingBasis || 'Actual') === 'actual') {
                actualKeys.add(`${getMetric(f)}|${getEntity(f)}|${getPeriod(f)}`);
            }
        }
        if (actualKeys.size > 0) {
            filtered = filtered.filter(f => {
                const basis = normalizeForMatch(f.ReportingBasis || 'Actual');
                if (basis === 'actual') return true;
                return !actualKeys.has(`${getMetric(f)}|${getEntity(f)}|${getPeriod(f)}`);
            });
        }
    }

    // Deduplicate facts preserving order
    const seen = new Set();
    return filtered.filter(f => {
        const key = f.FactId
            ? String(f.FactId)
            : `${f.DocumentId || ''}_${getMetric(f)}_${getEntity(f)}_${getPeriod(f)}_${f.ReportingBasis || ''}_${f.NumericValue}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/**
 * Filters Azure AI Search chunks to keep only chunks relevant to the query/entities
 * and eliminate off-topic noise that would introduce irrelevant sources.
 */
function filterRelevantChunks(question, chunks = [], intent = null) {
    if (!chunks || chunks.length === 0) return [];

    const qNorm = normalizeForMatch(question || '');
    const stopWords = new Set([
        'what', 'was', 'were', 'is', 'are', 'the', 'of', 'for', 'in', 'and', 'or', 'to', 'a', 'an',
        'show', 'tell', 'me', 'give', 'how', 'much', 'many', 'does', 'did', 'by', 'at', 'with',
        'from', 'about', 'why', 'what', 'which', 'when', 'where', 'please', 'explain', 'summarize',
        'compare', 'between', 'vs', 'versus', 'total', 'trend', 'variance', 'notes', 'commentary'
    ]);

    const queryTokens = qNorm
        .split(/[\s,?;:()"\[\]/]+/)
        .filter(w => w.length > 2 && !stopWords.has(w) && !BRAND_STOP_WORDS.has(w));

    const targetEntities = (intent && Array.isArray(intent.entities)) ? intent.entities : [];

    const scored = chunks.map(chunk => {
        const haystack = normalizeForMatch(
            `${chunk.title || ''} ${chunk.heading || ''} ${chunk.source || ''} ${chunk.fileName || ''} ${chunk.content || ''}`
        );

        let tokenHits = 0;
        for (const t of queryTokens) {
            if (haystack.includes(t)) tokenHits++;
        }

        // Entity match check: if user named specific entities, check whether this chunk mentions one of them
        let entityMatch = true;
        if (targetEntities.length > 0) {
            entityMatch = targetEntities.some(ent => {
                const entNorm = normalizeForMatch(ent);
                if (haystack.includes(entNorm)) return true;
                const entSignificantWords = entNorm.split(/\s+/).filter(w => w.length > 2 && !BRAND_STOP_WORDS.has(w));
                return entSignificantWords.length > 0 && entSignificantWords.every(w => haystack.includes(w));
            });
        }

        return { chunk, tokenHits, entityMatch };
    });

    // Enforce entity scoping if at least one chunk matched the requested entity
    const anyEntityMatch = targetEntities.length > 0 && scored.some(s => s.entityMatch);
    let kept = anyEntityMatch ? scored.filter(s => s.entityMatch) : scored;

    // Require at least 1 meaningful query token overlap if any chunk achieves it (avoid unrelated noise)
    if (queryTokens.length > 0 && kept.some(s => s.tokenHits > 0)) {
        kept = kept.filter(s => s.tokenHits > 0);
    }

    // Deduplicate by chunk id or content+source
    const seen = new Set();
    return kept
        .map(s => s.chunk)
        .filter(c => {
            const key = c.id || `${c.documentId || ''}|${c.source || c.fileName || ''}|${c.pageNumber || ''}|${(c.content || '').slice(0, 80)}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

function formatSourceReferences(retrievedChunks, answerText = '') {
    if (!retrievedChunks || retrievedChunks.length === 0) return [];

    const lowerAnswer = String(answerText || '').toLowerCase();
    let chunksToFormat = retrievedChunks;

    if (lowerAnswer) {
        const cited = retrievedChunks.filter(c => {
            const name = String(c.fileName || c.source || '').toLowerCase();
            return name && lowerAnswer.includes(name);
        });
        if (cited.length > 0) {
            chunksToFormat = cited;
        }
    }

    return chunksToFormat.map(chunk => {
        let pageNumber = Number(chunk.pageNumber);
        if (isNaN(pageNumber) || pageNumber < 1) pageNumber = null;

        const heading = chunk.heading || chunk.title || null;
        let sourceLocation = chunk.source || chunk.fileName || 'Financial Document';
        if (heading) {
            sourceLocation += `, Section: ${heading}`;
        }
        if (pageNumber) {
            sourceLocation += `, Page ${pageNumber}`;
        }

        return {
            chunkId: chunk.id,
            documentId: chunk.documentId || null,
            fileName: chunk.fileName || chunk.source || null,
            sourceLocation,
            department: chunk.department || null,
            jobTitle: chunk.jobTitle || null,
            authorityRank: chunk.authorityRank || 4,
            authoritySource: chunk.authoritySource || null,
            pageNumber,
            heading,
            score: chunk['@search.score'] ?? chunk.score ?? null
        };
    });
}

/**
 * Builds distinct SQL-fact sources and RAG-narrative sources containing ONLY
 * the facts and chunks actually used to answer the question.
 */
function buildDistinctSources({
    relevantFacts = [],
    relevantChunks = [],
    usedSqlFactIndices = null,
    usedChunkIndices = null
} = {}) {
    const activeFacts = (Array.isArray(usedSqlFactIndices) && usedSqlFactIndices.length > 0)
        ? usedSqlFactIndices.map(i => relevantFacts[i]).filter(Boolean)
        : relevantFacts;

    const activeChunks = (Array.isArray(usedChunkIndices) && usedChunkIndices.length > 0)
        ? usedChunkIndices.map(i => relevantChunks[i]).filter(Boolean)
        : relevantChunks;

    const sqlSourceMap = new Map();
    for (const f of activeFacts) {
        const fileName = f.SourceFileName || f.FileName || null;
        if (!fileName) continue;
        const key = `${f.DocumentId || ''}|${fileName.toLowerCase()}`;
        if (!sqlSourceMap.has(key)) {
            sqlSourceMap.set(key, {
                id: `SQL-${sqlSourceMap.size + 1}`,
                citationType: 'SQL_FACT',
                documentId: f.DocumentId || null,
                source: fileName,
                fileName,
                authorityRank: f.AuthorityRank || null,
                authorityType: f.AuthorityType || null,
                locations: new Set(),
                factIds: []
            });
        }
        const entry = sqlSourceMap.get(key);
        if (f.SourceLocation) entry.locations.add(f.SourceLocation);
        if (f.FactId) entry.factIds.push(f.FactId);
    }

    const sqlSources = Array.from(sqlSourceMap.values()).map(entry => {
        const locs = Array.from(entry.locations);
        return {
            id: entry.id,
            citationType: entry.citationType,
            documentId: entry.documentId,
            source: entry.source,
            fileName: entry.fileName,
            authorityRank: entry.authorityRank,
            authorityType: entry.authorityType,
            locations: locs,
            factIds: entry.factIds,
            citation: `[${entry.id}] ${entry.fileName}${locs.length > 0 ? ` (${locs.join('; ')})` : ''}`
        };
    });

    const ragRefs = formatSourceReferences(activeChunks);
    const ragSourceMap = new Map();
    for (const r of ragRefs) {
        const fileName = r.fileName || r.sourceLocation;
        const key = `${r.documentId || ''}|${(fileName || '').toLowerCase()}|${r.pageNumber || ''}|${r.heading || ''}`;
        if (!ragSourceMap.has(key)) {
            const id = `TEXT-${ragSourceMap.size + 1}`;
            ragSourceMap.set(key, {
                ...r,
                id,
                citationType: 'NARRATIVE_TEXT',
                source: fileName,
                citation: `[${id}] ${r.sourceLocation}`
            });
        }
    }
    const ragSources = Array.from(ragSourceMap.values());

    // Combined deduplicated list maintaining backward compatibility
    const sources = [...sqlSources, ...ragSources];

    return {
        sqlSources,
        ragSources,
        sources,
        activeFacts,
        activeChunks
    };
}

module.exports = {
    findRelevantStructuredFacts,
    filterRelevantChunks,
    formatSourceReferences,
    buildDistinctSources,
    BRAND_STOP_WORDS
};
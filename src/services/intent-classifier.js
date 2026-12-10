require('../utils/config');
const modelClient = require('./model-client');
const { analyzeQuery, extractPeriodsFromQuestion } = require('./query-analyzer');
const CLASSIFIER_SYSTEM_PROMPT = `You are a financial query intent classifier and router for Finora AI.
Analyze the user's question and classify it into one of three routing paths without assuming or substituting any metric, entity, or period:
1. DIRECT_SQL:
   - For exact numerical financial/HR facts, single-fact lookups, totals/sums, variances (e.g., Actual vs Budget), period comparisons, multi-period trends, cross-entity comparisons, ratios, counts, balances, or conflict checks.
2. AZURE_SEARCH:
   - For purely qualitative, narrative, or policy inquiries (e.g., HR policies, procedures, guidelines, management overview, qualitative audit observations) that do not ask for SQL figures or calculations.
3. MIXED:
   - When the user asks BOTH for numerical financial/HR facts or calculations AND for narrative context, drivers, reasons, management commentary, or qualitative explanations.
Also identify the requested operation:
"SINGLE_FACT" | "TOTAL" | "VARIANCE" | "PERIOD_COMPARISON" | "TREND" | "CROSS_ENTITY_COMPARISON" | "CONFLICT_CHECK" | "NARRATIVE"
You must respond ONLY with a raw JSON object (no markdown, no backticks, no preamble) adhering to this schema:
{
  "route": "DIRECT_SQL" | "AZURE_SEARCH" | "MIXED",
  "intentType": "SINGLE_PERIOD_FACT" | "TOTAL" | "VARIANCE" | "PERIOD_COMPARISON" | "TREND" | "CROSS_ENTITY_COMPARISON" | "CONFLICT_CHECK" | "GENERAL_SEARCH" | "MIXED_ANALYSIS",
  "operation": "SINGLE_FACT" | "TOTAL" | "VARIANCE" | "PERIOD_COMPARISON" | "TREND" | "CROSS_ENTITY_COMPARISON" | "CONFLICT_CHECK" | "NARRATIVE",
  "metrics": ["exact metric terms requested"],
  "entities": ["exact entity names requested"],
  "periods": ["exact periods or dates requested"],
  "reportingBases": ["Actual" | "Budget" | "Forecast" | "Target"],
  "isComparison": true | false,
  "confidence": 0.0 to 1.0,
  "reasoning": "brief explanation"
}`;
function mapOperationToIntentType(operation, route) {
    if (route === 'MIXED') return 'MIXED_ANALYSIS';
    if (route === 'AZURE_SEARCH') return 'GENERAL_SEARCH';
    switch (operation) {
        case 'TOTAL': return 'TOTAL';
        case 'VARIANCE': return 'VARIANCE';
        case 'PERIOD_COMPARISON': return 'PERIOD_COMPARISON';
        case 'TREND': return 'TREND';
        case 'CROSS_ENTITY_COMPARISON': return 'CROSS_ENTITY_COMPARISON';
        case 'CONFLICT_CHECK': return 'CONFLICT_CHECK';
        default: return 'SINGLE_PERIOD_FACT';
    }
}
const KNOWN_METRIC_PATTERNS = [
    'total revenue', 'gross revenue', 'net revenue', 'revenue',
    'gross profit', 'operating profit', 'net profit', 'net income', 'operating income',
    'operating expenses', 'operating cost', 'employee costs', 'cost of sales', 'cost of goods sold',
    'ebitda', 'ebit', 'cash flow', 'operating cash flow',
    'total assets', 'total liabilities', 'total equity', 'working capital',
    'accounts receivable', 'accounts payable', 'inventory', 'headcount',
    'salaries', 'salary expense', 'capital expenditure', 'capex', 'opex',
    'gross margin', 'net margin', 'operating margin', 'profit margin',
    'debt to equity', 'current ratio', 'churn rate', 'customer churn rate',
    'transaction count', 'transaction amount', 'total transactions', 'tax', 'taxes'
];
const ENTITY_STOP_PREFIXES = new Set([
    'what', 'which', 'where', 'when', 'why', 'how', 'who', 'show', 'give', 'tell',
    'find', 'get', 'compare', 'calculate', 'total', 'sum', 'net', 'gross', 'operating',
    'revenue', 'profit', 'income', 'expenses', 'budget', 'actual', 'forecast', 'target',
    'please', 'explain', 'summarize', 'list', 'check', 'for', 'the', 'between', 'across',
    'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
    'september', 'october', 'november', 'december', 'fy', 'q1', 'q2', 'q3', 'q4'
]);
/**
 * Dynamically extracts entity names from a question (via catalog/aliases if provided,
 * and structural capitalized/corporate-entity pattern matching as a fallback).
 */
function extractEntitiesFromQuestion(question, options = {}) {
    if (!question || typeof question !== 'string') return [];
    const results = [];
    const seen = new Set();
    const addEntity = (name) => {
        const clean = String(name || '').trim().replace(/[?,.;:!]+$/, '').trim();
        if (!clean || clean.length < 2) return;
        const key = clean.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            results.push(clean);
        }
    };
    if (options && (options.catalog || options.entityAliases)) {
        const analysis = analyzeQuery(question, {
            catalog: options.catalog || null,
            entityAliases: options.entityAliases || [],
            metricAliases: options.metricAliases || [],
            documentId: options.documentId || null
        });
        for (const e of (analysis.entities || [])) addEntity(e);
    }
    // Corporate designation patterns (e.g., "... LLC", "... Ltd", "... Corp", "... Holdings")
    const corpRe = /\b([A-Z][A-Za-z0-9&.'\-]+(?:\s+[A-Z][A-Za-z0-9&.'\-]+){0,4}\s+(?:LLC|LLP|Ltd|Limited|Inc|Corp|Corporation|Holdings|Group|Co\.?|PLC|GmbH|SA|FZE|FZCO))\b/g;
    let m;
    while ((m = corpRe.exec(question)) !== null) {
        let candidate = m[1].trim();
        const words = candidate.split(/\s+/);
        while (words.length > 1 && ENTITY_STOP_PREFIXES.has(words[0].toLowerCase())) {
            words.shift();
        }
        candidate = words.join(' ');
        if (candidate.length >= 3) addEntity(candidate);
    }
    // Multi-word capitalized proper noun phrases (e.g., "Contoso Retail", "Silver Horizon")
    const properRe = /\b([A-Z][a-zA-Z0-9&'\-]+(?:\s+[A-Z][a-zA-Z0-9&'\-]+){1,3})\b/g;
    while ((m = properRe.exec(question)) !== null) {
        const words = m[1].trim().split(/\s+/);
        while (words.length > 0 && ENTITY_STOP_PREFIXES.has(words[0].toLowerCase())) {
            words.shift();
        }
        while (words.length > 0 && ENTITY_STOP_PREFIXES.has(words[words.length - 1].toLowerCase())) {
            words.pop();
        }
        if (words.length >= 2) {
            const phrase = words.join(' ');
            const lowerPhrase = phrase.toLowerCase();
            if (!KNOWN_METRIC_PATTERNS.includes(lowerPhrase) && !Array.from(seen).some(s => s.includes(lowerPhrase))) {
                addEntity(phrase);
            }
        }
    }
    return results;
}
/**
 * Extracts requested metric terms from a question dynamically (from catalog/aliases + known patterns).
 */
function extractMetricsFromQuestion(question, options = {}) {
    if (!question || typeof question !== 'string') return [];
    const results = [];
    const seen = new Set();
    const addMetric = (metricName) => {
        const clean = String(metricName || '').trim().toLowerCase();
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        results.push(clean);
    };
    if (options && (options.catalog || options.metricAliases)) {
        const analysis = analyzeQuery(question, {
            catalog: options.catalog || null,
            entityAliases: options.entityAliases || [],
            metricAliases: options.metricAliases || [],
            documentId: options.documentId || null
        });
        for (const m of (analysis.metrics || [])) addMetric(m);
    }
    const qLower = question.toLowerCase();
    const sortedPatterns = [...KNOWN_METRIC_PATTERNS].sort((a, b) => b.length - a.length);
    const matchedSpans = [];
    for (const pat of sortedPatterns) {
        const re = new RegExp(`(?:^|[^a-z0-9])(${pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?=$|[^a-z0-9])`, 'i');
        const match = re.exec(qLower);
        if (match) {
            const start = match.index + (match[0].length - match[1].length);
            const end = start + match[1].length;
            const covered = matchedSpans.some(sp => start >= sp.start && end <= sp.end);
            if (!covered) {
                matchedSpans.push({ start, end });
                addMetric(pat);
            }
        }
    }
    return results;
}
/**
 * Rule-based classifier & query analyzer.
 * Routes quantitative queries to DIRECT_SQL, narrative/policy queries to AZURE_SEARCH,
 * and hybrid queries to MIXED. Metric-agnostic: uses dynamic catalog + extensible aliases.
 */
function classifyIntentByRules(question, options = {}) {
    const q = (question || '').toLowerCase();
    // Check for out of scope queries (weather, recipes, sports, jokes, etc.)
    const isOutOfScope = /(weather|recipe|cook|football|soccer|joke|song|movie|capital of|who wrote|what is the distance|sports|game|celebrity|الطقس|وصفة|طبخ|كرة القدم|أغنية|فيلم|عاصمة)/i.test(q);
    if (isOutOfScope) {
        return {
            route: 'OUT_OF_SCOPE',
            intentType: 'OUT_OF_SCOPE',
            operation: 'OUT_OF_SCOPE',
            metrics: [],
            sqlMetrics: [],
            entities: [],
            sqlEntities: [],
            periods: [],
            reportingBases: [],
            isComparison: false,
            confidence: 0.95,
            reasoning: 'Non-financial, non-HR out-of-scope question'
        };
    }
    const analysis = analyzeQuery(question, {
        catalog: options?.catalog || null,
        entityAliases: options?.entityAliases || [],
        metricAliases: options?.metricAliases || [],
        documentId: options?.documentId || null
    });
    if (analysis.route === 'NEEDS_CLARIFICATION' || analysis.needsClarification) {
        return {
            route: 'NEEDS_CLARIFICATION',
            intentType: 'NEEDS_CLARIFICATION',
            operation: analysis.operation,
            metrics: analysis.metrics,
            sqlMetrics: analysis.sqlMetrics,
            entities: analysis.entities,
            sqlEntities: analysis.sqlEntities,
            periods: analysis.periods,
            reportingBases: analysis.reportingBases,
            isComparison: false,
            confidence: 0.90,
            reasoning: analysis.clarificationReason || 'Query requires entity, period, or metric clarification',
            clarificationQuestion: analysis.clarificationQuestion,
            candidateOptions: analysis.candidateOptions
        };
    }
    const periodMatches = analysis.periods.length > 0
        ? analysis.periods
        : extractPeriodsFromQuestion(question).periods;
    // Exclude any extracted unmatched metric phrase (e.g. "Patent Royalties") from fallback entity guessing
    const unmatchedLower = (analysis.unmatchedMetricPhrase || '').toLowerCase();
    const fallbackEntities = extractEntitiesFromQuestion(question, options)
        .filter(e => !unmatchedLower || e.toLowerCase() !== unmatchedLower);
    const mergedEntities = analysis.entities.length > 0 ? analysis.entities : fallbackEntities;
    const fallbackMetrics = extractMetricsFromQuestion(question, options);
    const mergedMetrics = analysis.metrics.length > 0 ? analysis.metrics : fallbackMetrics;
    const isCompOp = ['PERIOD_COMPARISON', 'VARIANCE', 'CROSS_ENTITY_COMPARISON', 'TREND'].includes(analysis.operation);
    return {
        route: analysis.route,
        intentType: mapOperationToIntentType(analysis.operation, analysis.route),
        operation: analysis.operation,
        metrics: mergedMetrics,
        sqlMetrics: analysis.sqlMetrics.length > 0 ? analysis.sqlMetrics : mergedMetrics,
        unmatchedMetricPhrase: analysis.unmatchedMetricPhrase,
        entities: mergedEntities,
        sqlEntities: analysis.sqlEntities.length > 0 ? analysis.sqlEntities : mergedEntities,
        periods: periodMatches,
        reportingBases: analysis.reportingBases,
        allowSubPeriodsForYear: analysis.allowSubPeriodsForYear,
        isComparison: isCompOp,
        confidence: analysis.route === 'AZURE_SEARCH' ? 0.80 : 0.88,
        reasoning: `Rule & catalog analysis (${analysis.route}, op=${analysis.operation})`
    };
}
/**
 * Classifies user intent using active LLM and enriches/validates against dynamic catalog & rules.
 * Falls back to rule-based routing if the LLM is unreachable.
 */
async function classifyIntent(question, options = {}) {
    const isOptsObj = typeof options === 'object' && options !== null;
    const jobId = typeof options === 'string' ? options : (options?.jobId || options?.correlationId || null);
    const analyzerOpts = isOptsObj ? {
        catalog: options.catalog || null,
        entityAliases: options.entityAliases || [],
        metricAliases: options.metricAliases || [],
        documentId: options.documentId || null
    } : {};
    // Fast deterministic check for OUT_OF_SCOPE and ambiguity requiring clarification
    const ruleResult = classifyIntentByRules(question, analyzerOpts);
    if (ruleResult.intentType === 'OUT_OF_SCOPE' || ruleResult.intentType === 'NEEDS_CLARIFICATION') {
        return ruleResult;
    }
    try {
        const response = await modelClient.chatCompletion({
            messages: [
                { role: 'system', content: CLASSIFIER_SYSTEM_PROMPT },
                { role: 'user', content: `Question: "${question}"` }
            ],
            temperature: 0.0,
            maxTokens: 350,
            responseFormat: { type: 'json_object' },
            timeoutMs: 10000, // Fast 10-second timeout for intent classification
            jobId
        });
        const rawContent = (response.text || '').trim();
        if (rawContent) {
            const parsed = JSON.parse(rawContent);
            if (parsed.route && ['DIRECT_SQL', 'AZURE_SEARCH', 'MIXED'].includes(parsed.route)) {
                const enriched = analyzeQuery(question, {
                    ...analyzerOpts,
                    llmIntent: parsed
                });
                if (enriched.route === 'NEEDS_CLARIFICATION' || enriched.needsClarification) {
                    return {
                        ...ruleResult,
                        route: 'NEEDS_CLARIFICATION',
                        intentType: 'NEEDS_CLARIFICATION',
                        clarificationQuestion: enriched.clarificationQuestion,
                        candidateOptions: enriched.candidateOptions,
                        reasoning: enriched.clarificationReason,
                        provider: response.provider,
                        model: response.model,
                        usage: response.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
                    };
                }
                // Prefer MIXED if either side detected both SQL + narrative intent.
                // For qualitative/disclosure questions, do NOT let an entity-only DIRECT_SQL
                // signal override AZURE_SEARCH / NARRATIVE (avoids empty SQL → NO_APPROVED_EVIDENCE).
                const quantitativeOp = ['TOTAL', 'VARIANCE', 'PERIOD_COMPARISON', 'TREND', 'CROSS_ENTITY_COMPARISON', 'CONFLICT_CHECK']
                    .includes(enriched.operation);
                const hasMetricSignal = (enriched.metrics && enriched.metrics.length > 0)
                    || (enriched.sqlMetrics && enriched.sqlMetrics.length > 0)
                    || (Array.isArray(parsed.metrics) && parsed.metrics.length > 0);
                const llmWantsNarrative = parsed.route === 'AZURE_SEARCH'
                    || parsed.operation === 'NARRATIVE'
                    || parsed.intentType === 'GENERAL_SEARCH';
                const rulesWantNarrative = enriched.route === 'AZURE_SEARCH' || enriched.operation === 'NARRATIVE';
                let resolvedRoute;
                if (enriched.route === 'MIXED' || parsed.route === 'MIXED') {
                    resolvedRoute = 'MIXED';
                } else if (!quantitativeOp && !hasMetricSignal && (llmWantsNarrative || rulesWantNarrative)) {
                    resolvedRoute = 'AZURE_SEARCH';
                } else if (enriched.route === 'DIRECT_SQL' || parsed.route === 'DIRECT_SQL') {
                    resolvedRoute = 'DIRECT_SQL';
                } else {
                    resolvedRoute = 'AZURE_SEARCH';
                }
                const resolvedOp = enriched.operation !== 'SINGLE_FACT'
                    ? enriched.operation
                    : (parsed.operation || enriched.operation);
                return {
                    route: resolvedRoute,
                    intentType: parsed.intentType || mapOperationToIntentType(resolvedOp, resolvedRoute),
                    operation: resolvedOp,
                    metrics: enriched.metrics.length > 0 ? enriched.metrics : (Array.isArray(parsed.metrics) ? parsed.metrics : []),
                    sqlMetrics: enriched.sqlMetrics,
                    unmatchedMetricPhrase: enriched.unmatchedMetricPhrase,
                    entities: enriched.entities.length > 0 ? enriched.entities : (Array.isArray(parsed.entities) ? parsed.entities : []),
                    sqlEntities: enriched.sqlEntities.length > 0 ? enriched.sqlEntities : (Array.isArray(parsed.entities) ? parsed.entities : []),
                    periods: enriched.periods.length > 0 ? enriched.periods : (Array.isArray(parsed.periods) ? parsed.periods : []),
                    reportingBases: enriched.reportingBases.length > 0 ? enriched.reportingBases : (Array.isArray(parsed.reportingBases) ? parsed.reportingBases : []),
                    allowSubPeriodsForYear: enriched.allowSubPeriodsForYear,
                    isComparison: Boolean(parsed.isComparison || ['PERIOD_COMPARISON', 'VARIANCE', 'CROSS_ENTITY_COMPARISON', 'TREND'].includes(resolvedOp)),
                    confidence: Number(parsed.confidence) || 0.95,
                    reasoning: parsed.reasoning || `Classified by LLM (${response.provider})`,
                    provider: response.provider,
                    model: response.model,
                    usage: response.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
                };
            }
        }
    } catch (err) {
        console.warn(`[IntentClassifier]${jobId ? ` [Job: ${jobId}]` : ''} LLM intent classification failed, falling back to rule engine:`, err.message);
    }
    return ruleResult;
}
module.exports = {
    classifyIntent,
    classifyIntentByRules,
    extractEntitiesFromQuestion,
    extractMetricsFromQuestion,
    KNOWN_METRIC_PATTERNS
};

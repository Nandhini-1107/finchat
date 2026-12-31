/**
 * Metric-Agnostic Financial Query Analyzer & Disambiguator
 *
 * Identifies requested metrics, entities, periods, reporting bases, and operations
 * dynamically from database catalogs—without
 * hardcoding particular entities, metrics, periods, or questions.
 */

const { normalizeArabicText, isArabicText } = require('./arabic-normalizer');

const GENERIC_AMBIGUOUS_METRIC_HEADS = new Set([
    'profit', 'profits', 'income', 'cost', 'costs', 'expense', 'expenses',
    'margin', 'margins', 'asset', 'assets', 'liability', 'liabilities',
    'cash', 'ratio', 'ratios', 'balance', 'revenue', 'revenues', 'debt',
    'tax', 'taxes', 'fee', 'fees', 'salary', 'salaries', 'headcount',
    'ربح', 'ارباح', 'أرباح', 'تكلفة', 'تكاليف', 'مصروفات', 'مصاريف',
    'أصول', 'اصول', 'التزامات', 'نقد', 'نسبة', 'نسب', 'رصيد', 'ايرادات', 'إيرادات'
]);

const { NUMERIC_DATE_PATTERN, normalizeNumericDate, extractDateRange, extractInvalidDateExpressions } = require('../utils/reporting-date');

const NARRATIVE_CUES_RE = /\b(?:policy|policies|guideline|guidelines|procedure|procedures|handbook|commentary|notes?|remarks?|management|audit\s+observations?|observation|observations|driver|drivers|reason|reasons|why|explain|explanation|overview|summary|summarize|background|context|terms|eligibility|rules|regulations?|instructions|process|qualitative|disclosure|disclosures|md\s*&\s*a|mda|footnote|footnotes|additional\s+information)\b|(?:شروط|سياسة|سياسات|دليل|إجراءات|ملاحظات|تعليق|الإدارة|لماذا|سبب|أسباب|شرح|ملخص|نظرة\s+عامة|إفصاح|افصاح|إفصاحات|افصاحات)/i;
const OPERATION_PATTERNS = {
    CONFLICT_CHECK: /\b(?:conflict|conflicts|conflicting|mismatch|mismatches|discrepanc(?:y|ies)|dispute|disputed|reconcile|agree|disagree)\b|(?:تعارض|تناقض|تضارب|اختلاف\s+المصادر)/i,
    TREND: /\b(?:trend|trends|trajectory|progression|evolution|over\s+time|across\s+(?:quarters|periods|years|months)|historical)\b|(?:اتجاه|مسار|تطور|عبر\s+الفترات)/i,
    VARIANCE: /\b(?:variance|variances|budget\s+(?:vs|versus)\s+actual|actual\s+(?:vs|versus)\s+budget|target\s+(?:vs|versus)\s+actual|actual\s+(?:vs|versus)\s+target|forecast\s+(?:vs|versus)\s+actual|actual\s+(?:vs|versus)\s+forecast|over\s+budget|under\s+budget|plan\s+(?:vs|versus)\s+actual)\b|(?:التباين|الميزانية\s+مقابل\s+الفعلي|الفعلي\s+مقابل\s+الميزانية)/i,
    CROSS_ENTITY_COMPARISON: /\b(?:across\s+(?:entities|companies|subsidiaries|divisions|branches)|between\s+(?:entities|companies)|by\s+(?:entity|company|subsidiary)|compare\s+(?:entities|companies|subsidiaries)|which\s+(?:entity|company|subsidiary)\s+had\s+(?:the\s+)?(?:highest|lowest|largest|smallest|most|least)|rank\s+(?:entities|companies))\b|(?:مقارنة\s+بين\s+الشركات|أعلى\s+شركة|أقل\s+شركة)/i,
    PERIOD_COMPARISON: /\b(?:compare|comparison|versus|\bvs\b|difference|growth|increase|decrease|change\s+between|yoy|qoq|mom|year[- ]over[- ]year|quarter[- ]over[- ]quarter|month[- ]over[- ]month)\b|(?:مقارنة|قارن|الفرق|النمو|الزيادة|النقص)/i,
    TOTAL: /\b(?:total|sum|sum\s+of|combined|aggregate|overall|altogether|how\s+much\s+in\s+total)\b|(?:إجمالي|اجمالي|مجموع)/i
};

const ALL_ENTITIES_PHRASE_RE = /\b(?:all\s+(?:entities|companies|subsidiaries|divisions)|consolidated|group[- ]wide|combined|overall|total\s+across)\b|(?:جميع\s+الشركات|المجمعة|الإجمالي\s+العام)/i;

const MONTH_PATTERN = '(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)';
const MONTH_NAME_RE = new RegExp(`^${MONTH_PATTERN}$`, 'i');
const ENTITY_SHORT_NAME_STOP_WORDS = new Set([
    'what', 'which', 'show', 'give', 'find', 'from', 'with', 'were', 'have', 'tell', 'than',
    'that', 'this', 'compare', 'between', 'across', 'actual', 'budget', 'forecast', 'target',
    'company', 'entity', 'group', 'holdings', 'limited', 'corporation', 'financial', 'reporting',
    'total', 'overall', 'latest', 'quarter', 'year', 'month', ...GENERIC_AMBIGUOUS_METRIC_HEADS
]);

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeForMatch(text) {
    if (!text) return '';
    return normalizeArabicText(String(text))
        .toLowerCase()
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizePeriodToken(token) {
    const raw = normalizeArabicText(String(token || '')).trim();
    if (!raw) return '';
    const date = normalizeNumericDate(raw);
    if (date) return date;

    const fyQ = raw.match(/^(?:FY\s*)?(20\d{2}|19\d{2})\s*[-/]?\s*(Q[1-4])$/i);
    if (fyQ) return `FY ${fyQ[1]} ${fyQ[2].toUpperCase()}`;

    const qFy = raw.match(/^(Q[1-4])\s*(?:of\s*|[-/]\s*)?(?:FY\s*)?(20\d{2}|19\d{2})$/i);
    if (qFy) return `${qFy[1].toUpperCase()} ${qFy[2]}`;

    const fyH = raw.match(/^(?:FY\s*)?(20\d{2}|19\d{2})\s*[-/]?\s*(H[12])$/i);
    if (fyH) return `FY ${fyH[1]} ${fyH[2].toUpperCase()}`;

    const hFy = raw.match(/^(H[12])\s*(?:of\s*|[-/]\s*)?(?:FY\s*)?(20\d{2}|19\d{2})$/i);
    if (hFy) return `${hFy[1].toUpperCase()} ${hFy[2]}`;

    const fyOnly = raw.match(/^FY\s*(20\d{2}|19\d{2})$/i);
    if (fyOnly) return `FY${fyOnly[1]}`;

    const arQuarterMap = [
        [/الربع\s+(?:الاول|الأول)/i, 'Q1'],
        [/الربع\s+الثاني/i, 'Q2'],
        [/الربع\s+الثالث/i, 'Q3'],
        [/الربع\s+الرابع/i, 'Q4']
    ];
    for (const [re, qLabel] of arQuarterMap) {
        if (re.test(raw)) {
            const yr = raw.match(/(20\d{2}|19\d{2})/);
            return yr ? `${qLabel} ${yr[1]}` : qLabel;
        }
    }

    const arYear = raw.match(/(?:السنة\s+المالية|السنه\s+الماليه|عام|سنة|سنه)\s*(20\d{2}|19\d{2})/i);
    if (arYear) return `FY${arYear[1]}`;

    return raw;
}

/**
 * Extracts all period tokens from a question across any year/quarter/month/date format.
 */
function extractPeriodsFromQuestion(question) {
    if (!question || typeof question !== 'string') return { periods: [], partialPeriods: [], isRelative: false };

    const normQ = normalizeArabicText(question);
    const matches = [];
    const consumedRanges = [];

    const addMatch = (start, end, normalizedVal) => {
        for (const r of consumedRanges) {
            if (start < r.end && end > r.start) return;
        }
        consumedRanges.push({ start, end });
        matches.push({ start, val: normalizedVal });
    };

    const patterns = [
        // Fully specified numeric dates (ISO or DD/MM/YYYY) take precedence over bare years.
        new RegExp(NUMERIC_DATE_PATTERN.source, 'g'),
        // Fully specified named dates in either English ordering.
        new RegExp(`\\b${MONTH_PATTERN}\\s+\\d{1,2}(?:st|nd|rd|th)?[,]?\\s+(?:20\\d{2}|19\\d{2})\\b`, 'gi'),
        new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_PATTERN}[,]?\\s+(?:20\\d{2}|19\\d{2})\\b`, 'gi'),
        new RegExp(`\\bthe\\s+(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|twenty[- ]first|twenty[- ]second|twenty[- ]third|twenty[- ]fourth|twenty[- ]fifth|twenty[- ]sixth|twenty[- ]seventh|twenty[- ]eighth|twenty[- ]ninth|thirtieth|thirty[- ]first)\\s+of\\s+${MONTH_PATTERN}\\s+(?:20\\d{2}|19\\d{2})\\b`, 'gi'),
        // Compound FY + Quarter / Half: FY 2025 Q1, FY2025-Q2, 2025 Q1
        /\b(?:FY\s*)?(?:20\d{2}|19\d{2})\s*[-/]?\s*(?:Q[1-4]|H[12])\b/gi,
        // Quarter / Half + FY / Year: Q1 2026, Q2 FY 2025, Q1 of 2026
        /\b(?:Q[1-4]|H[12])\s*(?:of\s*|[-/]\s*)?(?:FY\s*)?(?:20\d{2}|19\d{2})\b/gi,
        // Month + Year: October 2026, Oct 2025
        new RegExp(`\\b${MONTH_PATTERN}\\s+(?:20\\d{2}|19\\d{2})\\b`, 'gi'),
        // Arabic quarter + year
        /(?:الربع\s+(?:الاول|الأول|الثاني|الثالث|الرابع))\s*(?:من\s*)?(?:عام\s*|سنة\s*|سنه\s*)?(?:20\d{2}|19\d{2})/gi,
        // Arabic fiscal year
        /(?:السنه\s+الماليه|السنة\s+المالية|عام)\s*(?:20\d{2}|19\d{2})/gi,
        // FY + year: FY 2025, FY2026
        /\bFY\s*(?:20\d{2}|19\d{2})\b/gi,
        // Bare 4-digit year: 2024, 2025, 2026
        /\b(?:20\d{2}|19\d{2})\b/g
    ];

    for (const re of patterns) {
        let m;
        while ((m = re.exec(normQ)) !== null) {
            const normalized = normalizePeriodToken(m[0]);
            if (normalized) {
                addMatch(m.index, m.index + m[0].length, normalized);
            }
        }
    }

    matches.sort((a, b) => a.start - b.start);
    const periods = [];
    const seen = new Set();
    for (const m of matches) {
        const key = m.val.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            periods.push(m.val);
        }
    }

    // Check bare quarter / half without year (e.g., "Q1", "Q2", "الربع الأول")
    const partialPeriods = [];
    const bareQRe = /\b(Q[1-4]|H[12])\b|(الربع\s+(?:الاول|الأول|الثاني|الثالث|الرابع))/gi;
    let bm;
    while ((bm = bareQRe.exec(normQ)) !== null) {
        const start = bm.index;
        const end = start + bm[0].length;
        const alreadyConsumed = consumedRanges.some(r => start < r.end && end > r.start);
        if (!alreadyConsumed) {
            partialPeriods.push(normalizePeriodToken(bm[0]));
        }
    }

    // Relative periods
    let isRelative = false;
    if (/(last\s+quarter|prior\s+quarter|previous\s+quarter|الربع\s+الماضي|الربع\s+السابق)/i.test(normQ)) {
        if (periods.length === 0) periods.push('PriorQuarter');
        isRelative = true;
    } else if (/(last\s+year|prior\s+year|previous\s+year|السنه\s+الماضيه|السنة\s+الماضية|العام\s+السابق)/i.test(normQ)) {
        if (periods.length === 0) periods.push('PriorYear');
        isRelative = true;
    }

    return {
        periods,
        partialPeriods: Array.from(new Set(partialPeriods)),
        isRelative
    };
}

/**
 * Extracts requested reporting bases (e.g., Actual, Budget, Forecast, Target).
 */
function extractReportingBasesFromQuestion(question) {
    if (!question || typeof question !== 'string') return [];
    const q = normalizeForMatch(question);
    const bases = [];
    if (/\bactuals?\b|الفعلي|فعلي/i.test(q)) bases.push('Actual');
    if (/\bbudgets?\b|\bbudgeted\b|ميزانيه|ميزانية|موازنه|موازنة/i.test(q)) bases.push('Budget');
    if (/\bforecasts?\b|\bforecasted\b|توقعات/i.test(q)) bases.push('Forecast');
    if (/\btargets?\b|\bplanned\b|\bplan\b|المستهدف|خطه|خطة/i.test(q)) bases.push('Target');
    return Array.from(new Set(bases));
}

function matchTermInText(normQuestion, term) {
    if (!normQuestion || !term) return false;
    const isAscii = /^[a-z0-9\s&.'\-/]+$/i.test(term);
    if (isAscii) {
        const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(term)}(?:$|[^a-z0-9])`, 'i');
        return re.test(normQuestion);
    }
    return normQuestion.includes(term);
}

/**
 * Resolves terms in question against catalog names and source labels.
 * Tracks longest non-overlapping matches to prevent substring pollution (e.g., "Profit" inside "Net Profit").
 */
function matchTermsAgainstEntries(normQuestion, entries) {
    // entries: [{ term: lowerStr, canonical: string, source: 'canonical'|'originalLabel' }]
    const sorted = [...entries].sort((a, b) => b.term.length - a.term.length);
    const matchedSpans = [];
    const matchedCanonicals = [];
    const matchedRawTerms = [];
    const seenCanonical = new Set();

    for (const entry of sorted) {
        if (!entry.term || entry.term.length < 2) continue;
        const isAscii = /^[a-z0-9\s&.'\-/]+$/i.test(entry.term);
        let regex;
        if (isAscii) {
            regex = new RegExp(`(^|[^a-z0-9])(${escapeRegex(entry.term)})(?=$|[^a-z0-9])`, 'gi');
        } else {
            regex = new RegExp(`(${escapeRegex(entry.term)})`, 'gi');
        }

        let m;
        while ((m = regex.exec(normQuestion)) !== null) {
            const matchText = isAscii ? m[2] : m[1];
            const start = m.index + (isAscii ? m[1].length : 0);
            const end = start + matchText.length;

            // Skip if fully contained within a longer already-matched span
            const coveredByLonger = matchedSpans.some(sp => start >= sp.start && end <= sp.end);
            if (!coveredByLonger) {
                matchedSpans.push({ start, end, term: entry.term, canonical: entry.canonical });
                matchedRawTerms.push(entry.term);
                const cKey = entry.canonical.toLowerCase();
                if (!seenCanonical.has(cKey)) {
                    seenCanonical.add(cKey);
                    matchedCanonicals.push(entry.canonical);
                }
            }
        }
    }

    return {
        canonicals: matchedCanonicals,
        rawTerms: Array.from(new Set(matchedRawTerms)),
        spans: matchedSpans
    };
}

function findShortEntityMatch(question, entities, metricSpans) {
    for (const token of question.matchAll(/[\p{L}][\p{L}\p{N}]+/gu)) {
        const [term] = token;
        const start = token.index;
        const end = start + term.length;
        if (term.length < 4 || ENTITY_SHORT_NAME_STOP_WORDS.has(term) ||
            (MONTH_NAME_RE.test(term) && /^\s+\d{4}\b/.test(question.slice(end))) ||
            metricSpans.some(span => start < span.end && end > span.start)) continue;
        const matches = [...new Set(entities.filter(entity =>
            normalizeForMatch(entity).match(/[\p{L}\p{N}]+/gu)?.includes(term)
        ))];
        if (matches.length) return { term, start, end, matches };
    }
    return null;
}

/**
 * Extracts explicit unrecognized metric candidate phrase from common financial question patterns
 * (e.g., "What was the Cryptocurrency Holdings balance in FY2026?").
 * Used to pass exact filter terms to SQL so unknown metrics return NO_APPROVED_EVIDENCE instead of broadening.
 */
function extractUnmatchedMetricPhrase(question, matchedEntitySpans = [], matchedPeriods = []) {
    if (!question || typeof question !== 'string') return null;
    const norm = question.trim();
    // Patterns like "What is/was [the] <METRIC> [for/of/in ...]"
    const patterns = [
        /(?:what\s+(?:is|was|were|are)|show(?:\s+me)?|give\s+me|calculate|find|get|compare)\s+(?:the\s+)?(?:total\s+)?([A-Za-z][A-Za-z0-9\s&/\-]{2,60}?)(?:\s+(?:balance|amount|figure|value|in|for|of|during|from|between|across|vs|versus)\b|\?|$)/i,
        /(?:ما\s+هو|ما\s+هي|كم\s+(?:كان|كانت|يبلغ))\s+([\u0600-\u06FF\s]{3,60}?)(?:\s+(?:في|لـ|عن|خلال|مقابل)\b|؟|\?|$)/i
    ];
    for (const re of patterns) {
        const m = norm.match(re);
        if (m && m[1]) {
            let phrase = m[1].trim().replace(/[?.!,]+$/, '').trim();
            // Strip matched periods or entity names from phrase
            for (const sp of matchedEntitySpans) {
                phrase = phrase.replace(new RegExp(escapeRegex(sp.term), 'ig'), '').trim();
            }
            for (const p of matchedPeriods) {
                phrase = phrase.replace(new RegExp(escapeRegex(p), 'ig'), '').trim();
            }
            if (phrase.length >= 3 && !/^(the|a|an|it|this|that|they|them|value|figure|number|amount|data|report)$/i.test(phrase)) {
                return phrase;
            }
        }
    }
    return null;
}

const PERIOD_EXPLICIT_COMPARE_RE = /\b(?:compare|comparison|versus|\bvs\b|difference|change\s+between|yoy|qoq|mom|year[- ]over[- ]year|quarter[- ]over[- ]quarter|month[- ]over[- ]month)\b|(?:مقارنة|قارن|الفرق)/i;
const PERIOD_GROWTH_RE = /\b(?:growth|increase|decrease)\b|(?:النمو|الزيادة|النقص)/i;

const CROSS_ENTITY_CUE_RE = /\b(?:compare|comparison|versus|vs|difference|differnce|diff|gap|spread|higher|lower|more|less|better|worse)\b|\bbetween\b.+\band\b/i;

/**
 * Determines the primary operation requested by the query.
 */
function detectOperation(question, matchedEntitiesCount = 0, matchedPeriodsCount = 0, matchedBasesCount = 0) {
    const q = normalizeArabicText(question || '');

    if (OPERATION_PATTERNS.CONFLICT_CHECK.test(q)) return 'CONFLICT_CHECK';
    if (OPERATION_PATTERNS.VARIANCE.test(q) || (matchedBasesCount >= 2 && /\b(?:vs|versus|difference|differnce|variance|compare|gap)\b/i.test(q))) {
        return 'VARIANCE';
    }
    if (OPERATION_PATTERNS.TREND.test(q)) return 'TREND';
    if (OPERATION_PATTERNS.CROSS_ENTITY_COMPARISON.test(q) ||
        (matchedEntitiesCount >= 2 && (PERIOD_EXPLICIT_COMPARE_RE.test(q) || CROSS_ENTITY_CUE_RE.test(q)) && matchedPeriodsCount < 2)) {
        return 'CROSS_ENTITY_COMPARISON';
    }
    if (OPERATION_PATTERNS.TOTAL.test(q) && !PERIOD_EXPLICIT_COMPARE_RE.test(q)) return 'TOTAL';
    if (PERIOD_EXPLICIT_COMPARE_RE.test(q) || matchedPeriodsCount >= 2 || (PERIOD_GROWTH_RE.test(q) && !/\bwhy\b|لماذا/i.test(q))) {
        return 'PERIOD_COMPARISON';
    }
    return 'SINGLE_FACT';
}

/**
 * Checks whether a question asks for narrative/qualitative content, structured figures, or both (MIXED).
 */
function classifyRouteFromSignals({ question, hasMetricSignal, hasEntitySignal, operation, llmIntent, isQualitative }) {
    const hasNarrativeCues = NARRATIVE_CUES_RE.test(normalizeArabicText(question || ''));

    // Mixed if BOTH narrative/driver/commentary cues AND specific structured metric/calculation signals exist
    const asksForDriversOrNotesWithMetric = hasNarrativeCues && (
        hasMetricSignal ||
        ['TOTAL', 'VARIANCE', 'PERIOD_COMPARISON', 'TREND', 'CROSS_ENTITY_COMPARISON', 'CONFLICT_CHECK'].includes(operation)
    );

    // Pure policy/handbook questions without numerical/operation request stay AZURE_SEARCH
    const isPurePolicy = /\b(?:policy|policies|guideline|guidelines|handbook|procedure|procedures|eligibility|rules|regulations)\b|(?:سياسة|سياسات|دليل|إجراءات|شروط)/i.test(normalizeArabicText(question || '')) &&
        !['TOTAL', 'VARIANCE', 'PERIOD_COMPARISON', 'TREND', 'CROSS_ENTITY_COMPARISON', 'CONFLICT_CHECK'].includes(operation) &&
        !/\b(?:how\s+much|amount|figure|balance|value|compare|calculate|total|sum)\b/i.test(question || '');

    if (isPurePolicy) {
        return 'AZURE_SEARCH';
    }

    if (asksForDriversOrNotesWithMetric) {
        return 'MIXED';
    }

    if (llmIntent && llmIntent.route === 'MIXED') {
        return 'MIXED';
    }

    if (hasMetricSignal || ['TOTAL', 'VARIANCE', 'PERIOD_COMPARISON', 'TREND', 'CROSS_ENTITY_COMPARISON', 'CONFLICT_CHECK'].includes(operation)) {
        return 'DIRECT_SQL';
    }

    if (hasNarrativeCues || isQualitative) {
        return 'AZURE_SEARCH';
    }

    if (llmIntent && llmIntent.route) {
        return llmIntent.route;
    }

    if (hasEntitySignal) {
        return 'DIRECT_SQL';
    }

    return 'AZURE_SEARCH';
}

/**
 * Full metric-agnostic query analysis + ambiguity detection.
 */
function analyzeQuery(question, {
    catalog = null,
    llmIntent = null,
    documentId = null,
    metadataQuery = false
} = {}) {
    const rawQ = String(question || '').trim();
    const normQ = normalizeForMatch(rawQ);
    const isArabic = isArabicText(rawQ);

    const cat = catalog || {
        factsSummary: [],
        metrics: [],
        entities: [],
        periods: [],
        bases: []
    };

    // Build entity entries from the catalog
    const entityEntries = [];
    const seenEntEntry = new Set();
    const addEntEntry = (term, canonical) => {
        const t = normalizeForMatch(term);
        const c = String(canonical || '').trim();
        if (!t || !c) return;
        const k = `${t}|${c.toLowerCase()}`;
        if (seenEntEntry.has(k)) return;
        seenEntEntry.add(k);
        entityEntries.push({ term: t, canonical: c });
    };

    for (const e of (cat.entities || [])) addEntEntry(e, e);
    if (llmIntent && Array.isArray(llmIntent.entities)) {
        for (const e of llmIntent.entities) {
            const exactCat = (cat.entities || []).find(ce => normalizeForMatch(ce) === normalizeForMatch(e));
            if (exactCat) addEntEntry(exactCat, exactCat);
        }
    }

    // Build metric entries from canonical names and source labels
    const metricEntries = [];
    const seenMetEntry = new Set();
    const addMetEntry = (term, canonical) => {
        const t = normalizeForMatch(term);
        const c = String(canonical || '').trim();
        if (!t || !c) return;
        const k = `${t}|${c.toLowerCase()}`;
        if (seenMetEntry.has(k)) return;
        seenMetEntry.add(k);
        metricEntries.push({ term: t, canonical: c });
    };

    for (const m of (cat.metrics || [])) addMetEntry(m, m);
    for (const row of (cat.factsSummary || [])) {
        if (row.OriginalLabel && row.Metric) {
            addMetEntry(row.OriginalLabel, row.Metric);
        }
    }

    const entityMatches = matchTermsAgainstEntries(normQ, entityEntries);
    const metricMatches = matchTermsAgainstEntries(normQ, metricEntries);
    const shortEntity = entityMatches.canonicals.length === 0 && !ALL_ENTITIES_PHRASE_RE.test(normQ)
        ? findShortEntityMatch(normQ, cat.entities || [], metricMatches.spans)
        : null;
    if (shortEntity?.matches.length === 1) {
        const [canonical] = shortEntity.matches;
        entityMatches.canonicals.push(canonical);
        entityMatches.spans.push({ ...shortEntity, canonical });
    }
    const { periods, partialPeriods, isRelative } = extractPeriodsFromQuestion(rawQ);
    const dateRange = extractDateRange(rawQ);
    const invalidDates = extractInvalidDateExpressions(rawQ);
    const bases = extractReportingBasesFromQuestion(rawQ);

    const namedDayMonthFirst = rawQ.match(new RegExp(`\\b(${MONTH_PATTERN})\\s+([12]?\\d|3[01])(?:st|nd|rd|th)?\\b`, 'i'));
    const namedDayDayFirst = rawQ.match(new RegExp(`\\b([12]?\\d|3[01])(?:st|nd|rd|th)?\\s+(${MONTH_PATTERN})\\b`, 'i'));
    const namedDay = namedDayMonthFirst || namedDayDayFirst;
    let matchingDays = [];
    let invalidPartialDay = null;
    if (namedDay && periods.length === 0) {
        const monthText = namedDayMonthFirst ? namedDay[1] : namedDay[2];
        const dayText = namedDayMonthFirst ? namedDay[2] : namedDay[1];
        const month = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(monthText.slice(0, 3).toLowerCase()) + 1;
        const suffix = `-${String(month).padStart(2, '0')}-${String(dayText).padStart(2, '0')}`;
        if (!normalizeNumericDate(`2000${suffix}`)) invalidPartialDay = namedDay[0];
        const rows = (cat.factsSummary || []).filter(row =>
            (!entityMatches.canonicals.length || entityMatches.canonicals.includes(row.Entity)) &&
            (!metricMatches.canonicals.length || metricMatches.canonicals.includes(row.Metric)) &&
            (!bases.length || !row.ReportingBasis || bases.some(b => b.toLowerCase() === row.ReportingBasis.toLowerCase())));
        matchingDays = [...new Set(rows.map(row => normalizeNumericDate(row.PeriodLabel)).filter(date => date?.endsWith(suffix)))];
        if (matchingDays.length === 1) periods.push(matchingDays[0]);
    }

    // Combine periods with LLM-extracted periods only if regex missed any valid ones
    const allPeriods = [...periods];
    if (!namedDay && llmIntent && Array.isArray(llmIntent.periods)) {
        for (const lp of llmIntent.periods) {
            const np = normalizePeriodToken(lp);
            if (np && !allPeriods.some(p => p.toLowerCase() === np.toLowerCase())) {
                // Avoid adding bare quarter if full year+quarter already extracted
                if (/^Q[1-4]$/i.test(np) && allPeriods.some(p => p.toUpperCase().includes(np.toUpperCase()))) continue;
                allPeriods.push(np);
            }
        }
    }

    const operation = detectOperation(
        rawQ,
        entityMatches.canonicals.length,
        allPeriods.length,
        bases.length
    );

    const unmatchedMetricPhrase = metricMatches.canonicals.length === 0
        ? extractUnmatchedMetricPhrase(rawQ, entityMatches.spans, allPeriods)
        : null;

    // Collect metric filter terms (canonical names + source labels + LLM metrics + unmatched phrase)
    const sqlMetrics = Array.from(new Set([
        ...metricMatches.canonicals,
        ...metricMatches.rawTerms,
        ...((llmIntent && Array.isArray(llmIntent.metrics)) ? llmIntent.metrics : []),
        ...(unmatchedMetricPhrase ? [unmatchedMetricPhrase] : [])
    ].map(m => String(m).trim()).filter(Boolean)));

    const sqlEntities = Array.from(new Set([
        ...entityMatches.canonicals,
        ...entityMatches.rawTerms,
        ...(!shortEntity && Array.isArray(llmIntent?.entities) ? llmIntent.entities : [])
    ].map(e => String(e).trim()).filter(Boolean)));

    // Check qualitative/quantitative routing
    const hasGenericFinancialWord = /\b(?:revenue|sales|turnover|cost|costs|expense|expenses|opex|cogs|profit|income|ebit|ebitda|margin|assets|liabilities|equity|cash|cash\s*flow|headcount|staff|employees|salary|salaries|payroll|tax|taxes|debt|ratio|ratios|balance|amount|invoices?|capex)\b|(?:إيرادات|ايرادات|مصروفات|مصاريف|رواتب|أجور|ربح|أرباح|ارباح|دخل|مبيعات|موظفين|أصول|اصول|التزامات|نقد|ضريبة|تكلفة)/i.test(normQ);
    const hasMetricSignal = metricMatches.canonicals.length > 0 || hasGenericFinancialWord || (llmIntent?.metrics?.length > 0);
    const hasEntitySignal = entityMatches.canonicals.length > 0;

    const route = classifyRouteFromSignals({
        question: rawQ,
        hasMetricSignal,
        hasEntitySignal,
        operation,
        llmIntent,
        isQualitative: NARRATIVE_CUES_RE.test(normQ) && !hasMetricSignal
    });

    // =========================================================================
    // Ambiguity & Clarification Detection (only when SQL route/mixed & catalog populated)
    // =========================================================================
    let needsClarification = false;
    let clarificationReason = null;
    let clarificationQuestion = null;
    const candidateOptions = { metrics: [], entities: [], periods: [] };

    if (dateRange?.invalid) {
        needsClarification = true;
        clarificationReason = `The date range "${dateRange.startText} to ${dateRange.endText}" is invalid or reversed.`;
        clarificationQuestion = 'Please provide a valid date range in DD/MM/YYYY format, with the start date on or before the end date.';
        candidateOptions.periods = [];
    } else if (invalidDates.length > 0 || invalidPartialDay) {
        needsClarification = true;
        const invalidList = [...invalidDates, ...(invalidPartialDay ? [invalidPartialDay] : [])];
        clarificationReason = `Invalid calendar date: ${invalidList.join(', ')}.`;
        clarificationQuestion = `Please correct the invalid date${invalidList.length > 1 ? 's' : ''} (${invalidList.join(', ')}). Use DD/MM/YYYY for numeric dates.`;
    }

    const hasCatalogFacts = Array.isArray(cat.factsSummary) && cat.factsSummary.length > 0;
    const explicitAmbiguousRe = /(clarify|unclear|ambiguous|which company|what period|غير واضح|توضيح|أي شركة|أي فترة)/i;

    if (!needsClarification && namedDay && !periods.length && (route === 'DIRECT_SQL' || route === 'MIXED')) {
        needsClarification = true;
        candidateOptions.periods = matchingDays;
        clarificationReason = `A year is needed to resolve "${namedDay[0]}".`;
        clarificationQuestion = `Which year do you mean for ${namedDay[0]}?${matchingDays.length ? ' Choose ' + matchingDays.join(' or ') + '.' : ' Please specify the full date.'}`;
    } else if (explicitAmbiguousRe.test(rawQ)) {
        needsClarification = true;
        clarificationReason = 'Explicit ambiguity request';
    } else if ((route === 'DIRECT_SQL' || route === 'MIXED') && hasCatalogFacts) {
        // 1. Ambiguous broad metric term (e.g., user asked "profit" when Gross/Operating/Net Profit exist and no exact "Profit" metric exists)
        if (metricMatches.canonicals.length === 0) {
            const broadHeadTokens = Array.from(GENERIC_AMBIGUOUS_METRIC_HEADS).filter(head => matchTermInText(normQ, head));
            for (const head of broadHeadTokens) {
                const candidateMetrics = cat.metrics.filter(m => {
                    const nm = normalizeForMatch(m);
                    return nm !== head && nm.includes(head);
                });
                if (candidateMetrics.length >= 2) {
                    needsClarification = true;
                    candidateOptions.metrics = candidateMetrics;
                    clarificationReason = `Ambiguous metric term "${head}" matches multiple stored metrics.`;
                    clarificationQuestion = isArabic
                        ? `يرجى توضيح المؤشر المالي المطلوب تحديداً من بين الخيارات المتاحة: ${candidateMetrics.join('، ')}.`
                        : `Your question mentions "${head}", which matches multiple metrics in the database (${candidateMetrics.join(', ')}). Please specify which exact metric you mean.`;
                    break;
                }
            }
        }

        // 2. Partial entity name matching multiple entities (e.g., "Contoso" -> Contoso Retail LLC, Contoso Logistics LLC)
        if (!needsClarification && entityMatches.canonicals.length === 0 &&
            operation !== 'TOTAL' && operation !== 'CROSS_ENTITY_COMPARISON' &&
            !ALL_ENTITIES_PHRASE_RE.test(normQ)) {
            const qTokens = normQ.split(/[\s,?;:()"]+/).filter(t => t.length >= 4);
            for (const tok of qTokens) {
                const matchingEnts = cat.entities.filter(e => normalizeForMatch(e).includes(tok));
                if (matchingEnts.length >= 2) {
                    needsClarification = true;
                    candidateOptions.entities = matchingEnts;
                    clarificationReason = `Partial entity name "${tok}" matches multiple stored entities.`;
                    clarificationQuestion = isArabic
                        ? `يشير "${tok}" إلى عدة كيانات (${matchingEnts.join('، ')}). يرجى تحديد اسم الكيان بدقة.`
                        : `"${tok}" matches multiple entities (${matchingEnts.join(', ')}). Please clarify which entity you are asking about.`;
                    break;
                }
            }
        }

        // 3. Scope matched facts in catalog to check missing entity / ambiguous period
        if (!needsClarification && (metricMatches.canonicals.length > 0 || entityMatches.canonicals.length > 0)) {
            const scopedRows = cat.factsSummary.filter(r => {
                const mOk = metricMatches.canonicals.length === 0 ||
                    metricMatches.canonicals.some(mc => normalizeForMatch(r.Metric) === normalizeForMatch(mc));
                const eOk = entityMatches.canonicals.length === 0 ||
                    entityMatches.canonicals.some(ec => normalizeForMatch(r.Entity) === normalizeForMatch(ec));
                return mOk && eOk;
            });

            if (scopedRows.length > 0) {
                const scopedEntities = Array.from(new Set(scopedRows.map(r => r.Entity).filter(Boolean)));
                const scopedPeriods = Array.from(new Set(scopedRows.map(r => r.PeriodLabel).filter(Boolean)));

                // 3a. Missing entity when single-fact / trend / period-comparison / variance spans multiple entities
                if (entityMatches.canonicals.length === 0 &&
                    scopedEntities.length >= 2 &&
                    !documentId &&
                    operation !== 'TOTAL' &&
                    operation !== 'CROSS_ENTITY_COMPARISON' &&
                    operation !== 'CONFLICT_CHECK' &&
                    !ALL_ENTITIES_PHRASE_RE.test(normQ)) {
                    needsClarification = true;
                    candidateOptions.entities = scopedEntities;
                    clarificationReason = 'Multiple entities have matching data and no entity was specified.';
                    clarificationQuestion = isArabic
                        ? `تتوفر بيانات هذا المؤشر لأكثر من كيان (${scopedEntities.join('، ')}). يرجى تحديد الكيان المطلوب أو طلب الإجمالي/المقارنة بينها.`
                        : `Multiple entities have data for this metric (${scopedEntities.join(', ')}). Please specify which entity you mean (or ask for a total / cross-entity comparison).`;
                }

                // 3b. Ambiguous partial period (e.g., "Q1" when both "FY 2025 Q1" and "FY 2026 Q1" exist)
                if (!needsClarification && partialPeriods.length > 0 && allPeriods.length === 0) {
                    const matchingPeriods = scopedPeriods.filter(sp =>
                        partialPeriods.some(pp => normalizeForMatch(sp).includes(normalizeForMatch(pp)))
                    );
                    if (matchingPeriods.length >= 2 && operation !== 'TREND') {
                        needsClarification = true;
                        candidateOptions.periods = matchingPeriods;
                        clarificationReason = `Partial period (${partialPeriods.join(', ')}) matches multiple fiscal periods.`;
                        clarificationQuestion = isArabic
                            ? `الفترة (${partialPeriods.join('، ')}) تنطبق على عدة فترات متاحة: ${matchingPeriods.join('، ')}. يرجى تحديد السنة/الفترة بدقة.`
                            : `The period "${partialPeriods.join(', ')}" matches multiple available periods (${matchingPeriods.join(', ')}). Please specify which exact period you want.`;
                    }
                }

                // 3c. Missing period for a SINGLE_FACT lookup when multiple periods exist
                if (!needsClarification &&
                    operation === 'SINGLE_FACT' &&
                    allPeriods.length === 0 &&
                    partialPeriods.length === 0 &&
                    scopedPeriods.length >= 2 &&
                    !isRelative &&
                    !metadataQuery &&
                    metricMatches.canonicals.length > 0) {
                    needsClarification = true;
                    candidateOptions.periods = scopedPeriods;
                    clarificationReason = 'No period specified when multiple periods exist.';
                    clarificationQuestion = isArabic
                        ? `تتوفر بيانات لعدة فترات (${scopedPeriods.join('، ')}). يرجى تحديد الفترة المطلوبة.`
                        : `Data is available across multiple periods (${scopedPeriods.join(', ')}). Please specify which period you are asking about.`;
                }
            }
        }

        // 4. Quantitative comparison/total/trend with NO identifiable metric at all
        if (!needsClarification &&
            route === 'DIRECT_SQL' &&
            metricMatches.canonicals.length === 0 &&
            !unmatchedMetricPhrase &&
            ['TOTAL', 'VARIANCE', 'PERIOD_COMPARISON', 'TREND', 'CROSS_ENTITY_COMPARISON'].includes(operation) &&
            cat.metrics.length >= 2) {
            needsClarification = true;
            candidateOptions.metrics = cat.metrics.slice(0, 10);
            clarificationReason = 'Quantitative operation requested without specifying a financial metric.';
            clarificationQuestion = isArabic
                ? `يرجى تحديد المؤشر المالي المطلوب (مثل: ${cat.metrics.slice(0, 5).join('، ')}).`
                : `Please specify which financial metric you would like to analyze (available metrics include: ${cat.metrics.slice(0, 6).join(', ')}).`;
        }
    }

    const finalRoute = needsClarification ? 'NEEDS_CLARIFICATION' : route;

    return {
        route: finalRoute,
        operation: finalRoute === 'AZURE_SEARCH' ? 'NARRATIVE' : operation,
        metrics: metricMatches.canonicals,
        sqlMetrics,
        unmatchedMetricPhrase,
        entities: entityMatches.canonicals,
        sqlEntities,
        periods: allPeriods,
        dateRange: dateRange && operation === 'TOTAL' && !dateRange.invalid
            ? { start: dateRange.start, end: dateRange.end }
            : null,
        partialPeriods,
        isRelative,
        reportingBases: bases,
        allowSubPeriodsForYear: operation === 'TREND' || operation === 'PERIOD_COMPARISON' || operation === 'TOTAL',
        needsClarification,
        clarificationReason,
        clarificationQuestion,
        candidateOptions,
        isArabic
    };
}

module.exports = {
    analyzeQuery,
    extractPeriodsFromQuestion,
    extractReportingBasesFromQuestion,
    normalizePeriodToken,
    normalizeForMatch,
    detectOperation,
    NARRATIVE_CUES_RE
};

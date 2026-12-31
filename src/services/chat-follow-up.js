const { extractPeriodsFromQuestion, normalizeForMatch } = require('./query-analyzer');
const { periodSortKey, resolveTemporalExpression } = require('./temporal-resolver');

const DIMENSIONS = ['entities', 'metrics', 'periods'];
const DEFAULT_BASES = ['Actual', 'Budget', 'Forecast', 'Target'];

function getCatalogBases(catalog) {
    const raw = catalog?.bases?.length ? catalog.bases : (catalog?.reportingBases || []);
    const seen = new Set();
    const out = [];
    for (const b of [...raw, ...DEFAULT_BASES]) {
        const name = String(b || '').trim();
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        out.push(name);
    }
    return out;
}

function cleanText(value) {
    return typeof value === 'string' && value.length <= 2000 ? value.trim() : '';
}

function comparableReply(value) {
    return normalizeForMatch(value).replace(/[.!?]+$/, '');
}

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function canUseContext(documentId, previous, conversationId = null) {
    if (!previous || typeof previous !== 'object') return false;
    if (documentId != null && previous.documentId != null && String(documentId) !== String(previous.documentId)) return false;
    if (conversationId != null && previous.conversationId != null && String(conversationId) !== String(previous.conversationId)) return false;
    return true;
}

function getClarificationChoices(previous) {
    return DIMENSIONS.flatMap(dimension => Array.isArray(previous?.clarification?.choices?.[dimension])
        ? previous.clarification.choices[dimension].filter(value => typeof value === 'string' && value.length <= 200)
            .slice(0, 12).map(value => ({ dimension, value }))
        : []);
}

function precedingPeriod(period, unit = 'quarter') {
    const text = cleanText(period);
    const yearFirst = /^(?:FY\s*)?(\d{4})\s+Q([1-4])$/i.exec(text);
    const quarterFirst = /^Q([1-4])\s+(?:FY\s*)?(\d{4})$/i.exec(text);
    if (yearFirst || quarterFirst) {
        const year = Number(yearFirst?.[1] ?? quarterFirst[2]);
        const quarter = Number(yearFirst?.[2] ?? quarterFirst[1]);
        if (unit === 'year') return `FY ${year - 1} Q${quarter}`;
        return `FY ${quarter === 1 ? year - 1 : year} Q${quarter === 1 ? 4 : quarter - 1}`;
    }
    const fyOnly = /^FY\s*(\d{4})$/i.exec(text);
    return fyOnly ? `FY ${Number(fyOnly[1]) - 1}` : null;
}

function detectLocalFollowUp(question, previous, catalog = null) {
    const text = cleanText(question);
    if (!text) return null;

    if (previous?.clarification) {
        const choices = getClarificationChoices(previous);
        const norm = comparableReply(text);
        const stripped = comparableReply(
            text.replace(/^(?:(?:what|how)\s+about|i\s+meant|meant|actually|no[,.\s]+|sorry[,.\s]+|switch\s+to|change\s+to)\s+/i, '')
        );
        const idx = choices.findIndex((c, i) => {
            const cv = comparableReply(c.value);
            return norm === String(i + 1) || cv === norm || (stripped && cv === stripped);
        });
        if (idx >= 0) return { kind: 'CLARIFICATION_CHOICE', choiceIndex: idx };
    }

    const bases = getCatalogBases(catalog);
    const basisStrip = text
        .replace(/^(?:(?:okay|ok|alright|now|well)[,.\s]+)*/i, '')
        .replace(/^(?:(?:what|how)\s+about\s+|and\s+|(?:please\s+)?(?:show(?:\s+me)?|switch\s+to|change\s+to|use)\s+)?(?:the\s+)?/i, '')
        .replace(/[?.!\s]+$/g, '').trim();
    const matchedBasis = bases.find(b => {
        const bl = b.toLowerCase();
        const tl = basisStrip.toLowerCase();
        return tl === bl || (bl === 'actual' && tl === 'actuals');
    });
    if (matchedBasis) {
        return { kind: 'REPORTING_BASIS', basis: matchedBasis };
    }

    if (/^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?compare\s+(?:(?:that|it|this)\s+)?(?:with|to|against)\s+(.+?)(?:[,\s]+please)?[?.!\s]*$/i.test(text)) {
        return { kind: 'COMPARISON_FOLLOWUP', requestText: text };
    }

    if (isPronounComparison(text)) {
        return { kind: 'COMPARISON_FOLLOWUP', requestText: text, pronounPair: true };
    }

    // Short comparative follow-ups referencing recent financial context (e.g. "How much higher?", "Which one is lower?")
    if (/^(?:how\s+much\s+(?:higher|lower|more|less|bigger|smaller)|which(?:\s+one|\s+company|\s+entity)?\s+(?:is|was)\s+(?:higher|lower|better|worse|larger|smaller)|what(?:'s|\s+is|\s+was)\s+the\s+(?:difference|variance|change|gap))(?:[,\s]+please)?[?.!\s]*$/i.test(text)) {
        if (previous?.fact || previous?.lastAttempt) {
            return { kind: 'COMPARISON_FOLLOWUP', requestText: text, pronounPair: true };
        }
        return { kind: 'UNRESOLVED_FOLLOWUP', requestText: text };
    }

    // Explicit two-period or two-metric comparison (e.g. "Compare Q1 and Q2", "Compare revenue and expenses")
    const pairCompMatch = /^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?compare\s+(.+?)\s+(?:and|vs\.?|versus|with|to)\s+(.+?)(?:[,\s]+please)?[?.!\s]*$/i.exec(text);
    if (pairCompMatch && (previous?.fact || previous?.lastAttempt)) {
        const left = pairCompMatch[1].replace(/^the\s+/i, '').trim();
        const right = pairCompMatch[2].replace(/^the\s+/i, '').trim();
        const leftP = extractPeriodsFromQuestion(left);
        const rightP = extractPeriodsFromQuestion(right);
        const hasLeftPeriod = leftP.periods.length === 1 || leftP.partialPeriods.length === 1;
        const hasRightPeriod = rightP.periods.length === 1 || rightP.partialPeriods.length === 1;
        if (hasLeftPeriod && hasRightPeriod) {
            return {
                kind: 'COMPARISON_FOLLOWUP',
                requestText: text,
                periodPair: [leftP.periods[0] || leftP.partialPeriods[0], rightP.periods[0] || rightP.partialPeriods[0]]
            };
        }
        const leftM = matchCatalogDimension(left, catalog?.metrics || [], 4);
        const rightM = matchCatalogDimension(right, catalog?.metrics || [], 4);
        if (leftM.match && rightM.match && leftM.match !== rightM.match) {
            return {
                kind: 'COMPARISON_FOLLOWUP',
                requestText: text,
                metricPair: [leftM.match, rightM.match]
            };
        }
    }

    // Entity swap phrasing (e.g. "Show the same for Contoso", "Same for Juniper")
    const sameForMatch = /^(?:(?:please\s+)?(?:show(?:\s+me)?|give(?:\s+me)?|do|get|check)\s+)?(?:the\s+)?same(?:\s+(?:thing|figures?|numbers?|metric|data))?\s+for\s+(.+?)[?.!\s]*$/i.exec(text);
    if (sameForMatch && (previous?.fact || previous?.lastAttempt)) {
        const span = sameForMatch[1].trim();
        if (span) return { kind: 'CORRECTION', requestText: span };
    }

    // Narrative follow-ups referencing prior RAG topic, or unresolved bare reference with no context
    const isShortNarrativeRef = /^(?:why|how\s+come|explain(?:\s+(?:that|this|more|further|the\s+(?:first|second|third|\d+(?:st|nd|rd|th))\s+point))?|tell\s+me\s+more|can\s+you\s+(?:explain\s+(?:that|this)|elaborate(?:\s+on\s+(?:that|this))?)|elaborate(?:\s+on\s+(?:that|this))?|what\s+(?:are|were)\s+the\s+exceptions?|summarize\s+(?:the\s+)?(?:rules|policy|guidelines|details)|what\s+does\s+that(?:\s+(?:condition|rule|clause|policy))?\s+mean|does\s+this\s+apply\s+to\s+other\s+departments?)[?.!\s]*$/i.test(text);
    if (isShortNarrativeRef) {
        if (previous?.ragTopic) {
            return { kind: 'NARRATIVE_FOLLOWUP', requestText: text };
        }
        return { kind: 'UNRESOLVED_FOLLOWUP', requestText: text };
    }

    if (/^(?:what|how)\s+about\s+(?:the\s+)?(?:last|previous|prior)\s+one[?.!\s]*$/i.test(text)) {
        const prevPeriod = cleanText(previous?.fact?.period || previous?.lastAttempt?.period || '');
        if (!prevPeriod) return { kind: 'UNRESOLVED_FOLLOWUP', requestText: text };
        const unitPhrase = /\bQ[1-4]\b/i.test(prevPeriod) ? 'previous quarter' : 'previous year';
        return { kind: 'PERIOD_CHANGE', requestText: unitPhrase };
    }

    const pronounMatch = /^(?:(?:what\s+(?:was|is|were|are)|what\s+about|how\s+about|show(?:\s+me)?|and)\s+)?(?:its|their)\s+(.+?)(?:\s+(?:please|thanks))?[?.!\s]*$/i.exec(text);
    if (pronounMatch) {
        return { kind: 'ENTITY_REFERENCE', requestText: pronounMatch[1].trim() };
    }

    const correctionMatch = /^(?:(?:no|sorry|actually|wait|oops|correction)[,.: ]+)*(?:no|sorry|actually|i\s+meant|meant|correction|wait|oops|change(?:\s+that)?\s+to|switch\s+to|use)\b[,.: ]*(.+)$/i.exec(text);
    if (correctionMatch) {
        const span = correctionMatch[1].replace(/\s+(?:instead|rather|please)[?.!\s]*$/i, '').replace(/[?.!]+$/, '').trim();
        if (span) return { kind: 'CORRECTION', requestText: span };
    }

    const periodOnlyMatch = /^(?:(?:what|how|tell(?:\s+me)?)\s+about|and)\s+(.+?)[?.!\s]*$/i.exec(text);
    if (periodOnlyMatch) {
        const span = periodOnlyMatch[1].replace(/[?.!]+$/, '').trim();
        const isTellAbout = /^tell(?:\s+me)?\s+about\b/i.test(text);
        const isAndPrefix = /^and\s+/i.test(text);
        const spanNorm = comparableReply(span);
        const hasEntityInSpan = Array.isArray(catalog?.entities) &&
            catalog.entities.some(e => e && spanNorm.includes(comparableReply(e)));
        const hasMetricInSpan = Array.isArray(catalog?.metrics) &&
            catalog.metrics.some(m => m && spanNorm.includes(comparableReply(m)));
        const { periods, partialPeriods, isRelative } = extractPeriodsFromQuestion(span);
        const hasPeriodInSpan = periods.length > 0 || partialPeriods.length > 0;

        // If the user asked a complete standalone question (e.g. "What about revenue of Juniper Retail LLC in FY2026 Q2"),
        // do NOT treat it as a short follow-up fragment — let the main pipeline handle it as a new question.
        if ((hasEntityInSpan && hasMetricInSpan) ||
            ((hasEntityInSpan || hasMetricInSpan) && hasPeriodInSpan) ||
            (span.split(/\s+/).length >= 5 && /\b(?:of|for|in)\b/i.test(span))) {
            return null;
        }
        if (/\bQ(?:0|[5-9]|\d{2,})\b/i.test(span)) {
            return { kind: 'UNRESOLVED_FOLLOWUP', requestText: span };
        }
        if (periods.length === 1 || partialPeriods.length === 1 ||
            (isRelative && /^(?:the\s+)?(?:last|previous|prior)\s+(?:quarter|year)$/i.test(span))) {
            return { kind: 'PERIOD_CHANGE', requestText: span };
        }
        if (!isTellAbout && !isAndPrefix && (previous?.fact || previous?.lastAttempt)) {
            const metRes = matchCatalogDimension(span, catalog?.metrics || [], 4);
            if (metRes.match) return { kind: 'ENTITY_REFERENCE', requestText: metRes.match };
            if (metRes.choices.length > 1) return { kind: 'CORRECTION', requestText: span };
            const entRes = matchCatalogDimension(span, catalog?.entities || [], 4);
            if (entRes.match || entRes.choices.length > 1) return { kind: 'CORRECTION', requestText: span };
            return { kind: 'UNRESOLVED_FOLLOWUP', requestText: span };
        }
    }

    return null;
}

function matchCatalogDimension(phrase, list, minSubLen = 4) {
    const target = comparableReply(phrase);
    if (!target || !Array.isArray(list)) return { match: null, choices: [] };
    const exact = list.find(item => comparableReply(item) === target);
    if (exact) return { match: exact, choices: [exact] };
    if (target.length < minSubLen) return { match: null, choices: [] };
    const matches = list.filter(item => comparableReply(item).includes(target));
    return matches.length === 1
        ? { match: matches[0], choices: matches }
        : { match: null, choices: matches };
}

function matchCatalogToken(phrase, list) {
    return matchCatalogDimension(phrase, list, 4).match;
}

function isPronounComparison(text) {
    return /^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:(?:compare\s+(?:both(?:\s+of\s+them)?|them|these\s+two(?:\s+(?:entities|companies))?|the\s+two(?:\s+(?:entities|companies))?))|(?:what(?:'s|\s+is)\s+the\s+difference\s+between\s+(?:them|both(?:\s+of\s+them)?|these\s+two(?:\s+(?:entities|companies))?))|(?:show\s+(?:both|them)(?:\s+side\s+by\s+side)?)|(?:side\s+by\s+side\s+comparison\s+(?:of|for)\s+(?:both|them)))(?:\s+.*?)?(?:[,\s]+please)?[?.!\s]*$/i.test(cleanText(text));
}

function extractExplicitComparisonOverrides(text, catalog) {
    const clean = cleanText(text);
    const out = {};
    const periodInfo = extractPeriodsFromQuestion(clean);
    if (periodInfo.periods.length === 1) {
        out.period = periodInfo.periods[0];
    } else if (periodInfo.partialPeriods.length === 1) {
        const partial = periodInfo.partialPeriods[0];
        const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(partial)}(?![\\p{L}\\p{N}])`, 'iu');
        const matches = (catalog?.periods || []).filter(p => re.test(String(p || '')));
        if (matches.length === 1) out.period = matches[0];
    }
    const bases = getCatalogBases(catalog);
    const basisHit = bases.filter(b => new RegExp(`\\b${escapeRegex(b)}s?\\b`, 'i').test(clean));
    if (basisHit.length === 1) out.reportingBasis = basisHit[0];

    const norm = comparableReply(clean);
    const metricMatches = (catalog?.metrics || [])
        .filter(m => m && norm.includes(comparableReply(m)))
        .sort((a, b) => b.length - a.length);
    if (metricMatches.length > 0) out.metric = metricMatches[0];
    return out;
}

function canonicalizeFromCatalog(value, list) {
    const v = cleanText(value);
    if (!v) return null;
    if (!Array.isArray(list) || !list.length) return v;
    const hit = matchCatalogDimension(v, list, 4);
    return hit.match || v;
}

function resolveHistoricalComparison(turns, catalog, previous, currentText) {
    const list = Array.isArray(turns) ? turns : [];
    const overrides = extractExplicitComparisonOverrides(currentText, catalog);
    const entitiesCat = catalog?.entities || [];
    const metricsCat = catalog?.metrics || [];
    const candidates = [];

    for (let i = list.length - 1; i >= 0; i--) {
        const t = list[i];
        if (!t || t.status !== 'SUCCESS') continue;
        if (t.route && !['DIRECT_SQL', 'MIXED'].includes(t.route)) continue;
        const resolved = t.evidence?.resolved;
        let entity = resolved?.entity ? canonicalizeFromCatalog(resolved.entity, entitiesCat) : null;
        let metric = resolved?.metric ? canonicalizeFromCatalog(resolved.metric, metricsCat) : null;
        let period = resolved?.period ? cleanText(resolved.period) : null;
        let reportingBasis = resolved?.reportingBasis ? cleanText(resolved.reportingBasis) : 'Actual';
        const multiEntities = Array.isArray(resolved?.entities)
            ? resolved.entities.map(e => canonicalizeFromCatalog(e, entitiesCat)).filter(Boolean)
            : [];

        if (!entity && t.userQuestion) {
            const normQ = comparableReply(t.userQuestion);
            const entHits = entitiesCat
                .filter(e => e && normQ.includes(comparableReply(e)))
                .sort((a, b) => b.length - a.length);
            if (entHits.length === 1) entity = entHits[0];
            else if (entHits.length >= 2) multiEntities.push(...entHits.slice(0, 2));
            if (!metric) {
                const metHits = metricsCat
                    .filter(m => m && normQ.includes(comparableReply(m)))
                    .sort((a, b) => b.length - a.length);
                if (metHits.length >= 1) metric = metHits[0];
            }
            if (!period) {
                const pInfo = extractPeriodsFromQuestion(t.userQuestion);
                if (pInfo.periods.length === 1) period = pInfo.periods[0];
            }
        }

        const rowEntities = multiEntities.length >= 2 ? multiEntities : (entity ? [entity] : []);
        if (!rowEntities.length || !metric || !period) continue;
        for (const ent of rowEntities) {
            candidates.push({
                turnIndex: i,
                entity: ent,
                metric,
                period,
                reportingBasis
            });
        }
    }

    // Check the two most recent distinct financial turns first so "Compare both" after
    // T7 (Entity A, Q2) -> T8 (Entity A, Q3) compares Q2 vs Q3 instead of reaching back to older entities.
    if (!overrides.metric && !overrides.period && !overrides.reportingBasis && candidates.length >= 2) {
        const distinctTurns = [];
        for (const c of candidates) {
            if (!distinctTurns.some(d => d.turnIndex === c.turnIndex)) {
                distinctTurns.push(c);
            }
            if (distinctTurns.length === 2) break;
        }
        if (distinctTurns.length === 2) {
            const [curr, prev] = distinctTurns;
            const sameEntity = comparableReply(curr.entity) === comparableReply(prev.entity);
            const sameMetric = comparableReply(curr.metric) === comparableReply(prev.metric);
            const samePeriod = comparableReply(curr.period) === comparableReply(prev.period);
            const sameBasis = comparableReply(curr.reportingBasis) === comparableReply(prev.reportingBasis);

            if (sameEntity && sameMetric && sameBasis && !samePeriod) {
                return {
                    replacements: {
                        compareType: 'PERIOD',
                        entity: curr.entity,
                        metric: curr.metric,
                        comparePeriod: prev.period,
                        period: curr.period,
                        reportingBasis: curr.reportingBasis,
                        fromHistory: true
                    }
                };
            }
            if (sameEntity && sameMetric && samePeriod && !sameBasis) {
                return {
                    replacements: {
                        compareType: 'BASIS',
                        entity: curr.entity,
                        metric: curr.metric,
                        period: curr.period,
                        compareBases: [prev.reportingBasis, curr.reportingBasis],
                        fromHistory: true
                    }
                };
            }
            if (!sameEntity && sameMetric && samePeriod && !sameBasis) {
                const basis = [prev.reportingBasis, curr.reportingBasis].some(b => String(b || '').toLowerCase() === 'actual')
                    ? 'Actual'
                    : (prev.reportingBasis || curr.reportingBasis || 'Actual');
                return {
                    replacements: {
                        entity: prev.entity,
                        compareEntity: curr.entity,
                        metric: curr.metric,
                        period: curr.period,
                        reportingBasis: basis,
                        fromHistory: true
                    }
                };
            }
        }
    }

    // Group candidates by coherent (metric, period, reportingBasis) key
    const groups = new Map();
    for (const c of candidates) {
        const key = `${comparableReply(c.metric)}|${comparableReply(c.period)}|${comparableReply(c.reportingBasis)}`;
        if (!groups.has(key)) {
            groups.set(key, {
                metric: c.metric,
                period: c.period,
                reportingBasis: c.reportingBasis,
                entities: [],
                mostRecentIndex: c.turnIndex
            });
        }
        const g = groups.get(key);
        if (c.turnIndex > g.mostRecentIndex) g.mostRecentIndex = c.turnIndex;
        if (!g.entities.some(e => comparableReply(e) === comparableReply(c.entity))) {
            g.entities.push(c.entity);
        }
    }

    let coherentPairs = [...groups.values()]
        .filter(g => g.entities.length >= 2)
        .filter(g => (!overrides.metric || comparableReply(g.metric) === comparableReply(overrides.metric)))
        .filter(g => (!overrides.period || comparableReply(g.period) === comparableReply(overrides.period)))
        .filter(g => (!overrides.reportingBasis || comparableReply(g.reportingBasis) === comparableReply(overrides.reportingBasis)))
        .sort((a, b) => b.mostRecentIndex - a.mostRecentIndex);

    // If user explicitly overrode metric/period/basis and no exact group matches all overrides,
    // allow the most recent 2-entity group matching any non-overridden dimensions and apply overrides.
    if (!coherentPairs.length && (overrides.metric || overrides.period || overrides.reportingBasis)) {
        const fallbackGroups = [...groups.values()]
            .filter(g => g.entities.length >= 2)
            .sort((a, b) => b.mostRecentIndex - a.mostRecentIndex);
        if (fallbackGroups.length) {
            const top = fallbackGroups[0];
            coherentPairs = [{
                ...top,
                metric: overrides.metric || top.metric,
                period: overrides.period || top.period,
                reportingBasis: overrides.reportingBasis || top.reportingBasis
            }];
        }
    }

    if (!coherentPairs.length) {
        return { unresolved: true, reason: 'INSUFFICIENT_COMPARISON_HISTORY' };
    }

    const best = coherentPairs[0];
    if (best.entities.length > 2) {
        return {
            ambiguous: {
                dimension: 'entities',
                choices: [...best.entities]
            }
        };
    }
    const tied = coherentPairs.filter(g => g.mostRecentIndex === best.mostRecentIndex);
    if (tied.length > 1) {
        return {
            ambiguous: {
                dimension: 'entities',
                choices: [...new Set(tied.flatMap(g => g.entities.slice(0, 2)))]
            }
        };
    }

    // Preserve chronological order (earlier entity first, latest second)
    const [e1, e2] = best.entities.slice(0, 2).reverse();
    return {
        replacements: {
            entity: e1,
            compareEntity: e2,
            metric: overrides.metric || best.metric,
            period: overrides.period || best.period,
            reportingBasis: overrides.reportingBasis || best.reportingBasis,
            fromHistory: true
        }
    };
}

function resolveFollowUpSlots(interpretation, catalog, previous = null, turns = []) {
    if (!interpretation || !['CORRECTION', 'PERIOD_CHANGE', 'COMPARISON_FOLLOWUP', 'TEMPORAL_QUERY'].includes(interpretation.kind)) {
        return interpretation;
    }
    const text = cleanText(interpretation.requestText || '');
    const basePeriod = cleanText(previous?.fact?.period || previous?.lastAttempt?.period || '');

    if (interpretation.temporal) {
        const resolved = resolveTemporalExpression(interpretation.temporal, {
            anchorPeriod: basePeriod || null,
            catalogPeriods: catalog?.periods || []
        });
        if (resolved?.period) {
            if (interpretation.kind === 'COMPARISON_FOLLOWUP' || interpretation.temporal.compareWithAnchor) {
                return {
                    ...interpretation,
                    replacements: {
                        period: resolved.comparePeriod ? resolved.period : (basePeriod || resolved.anchorPeriod || resolved.period),
                        comparePeriod: resolved.comparePeriod || resolved.period
                    }
                };
            }
            return { ...interpretation, replacements: { period: resolved.period } };
        }
    }

    if (interpretation.kind === 'COMPARISON_FOLLOWUP') {
        if (Array.isArray(interpretation.periodPair) && interpretation.periodPair.length === 2) {
            const baseYear = basePeriod.match(/\b(20\d{2}|19\d{2})\b/)?.[1];
            const expand = p => {
                if (/^Q[1-4]$/i.test(p) && baseYear) return `FY ${baseYear} ${p.toUpperCase()}`;
                return p;
            };
            return {
                ...interpretation,
                replacements: { comparePeriod: expand(interpretation.periodPair[0]), period: expand(interpretation.periodPair[1]) }
            };
        }
        if (Array.isArray(interpretation.metricPair) && interpretation.metricPair.length === 2) {
            return {
                ...interpretation,
                replacements: { compareMetrics: interpretation.metricPair }
            };
        }
        if (interpretation.pronounPair || isPronounComparison(text)) {
            const hist = resolveHistoricalComparison(turns, catalog, previous, text);
            return { ...interpretation, ...hist };
        }
        if (/\b(?:last|previous|prior)\s+(?:quarter|year)\b/i.test(text)) {
            return interpretation;
        }
        const target = text.replace(/^.*?\b(?:with|to|against)\s+(?:the\s+)?/i, '').replace(/[,\s]+please[?.!\s]*$/i, '').replace(/[?.!\s]+$/, '').trim();
        if (target) {
            const parts = target.split(/\s+(?:and|,|&)\s+/i).map(p => p.trim()).filter(Boolean);
            const matchedEntities = [];
            for (const part of parts) {
                const res = matchCatalogDimension(part, catalog?.entities || [], 4);
                if (res.match) {
                    if (!matchedEntities.includes(res.match)) matchedEntities.push(res.match);
                } else if (res.choices.length > 1) {
                    return { ...interpretation, ambiguous: { dimension: 'entities', choices: res.choices } };
                } else {
                    return { ...interpretation, unresolved: true };
                }
            }
            if (matchedEntities.length === 1) {
                return { ...interpretation, replacements: { compareEntity: matchedEntities[0] } };
            }
            if (matchedEntities.length > 1) {
                return { ...interpretation, replacements: { compareEntities: matchedEntities } };
            }
        }
        return interpretation;
    }
    const replacements = {};
    let ambiguous = null;
    let remaining = text.replace(/\bnot\s+[^,.;!?]+[,.;]?\s*/gi, ' ').trim();

    if (/\b(?:last|previous|prior)\s+(?:quarter|year)\b/i.test(remaining)) {
        replacements.relativePeriod = /\byear\b/i.test(remaining) ? 'previous_year' : 'previous_quarter';
        remaining = remaining.replace(/\b(?:the\s+)?(?:last|previous|prior)\s+(?:quarter|year)\b/gi, ' ').trim();
    } else {
        const periodInfo = extractPeriodsFromQuestion(remaining);
        if (periodInfo.periods.length === 1) {
            replacements.period = periodInfo.periods[0];
            remaining = remaining.replace(new RegExp(escapeRegex(periodInfo.periods[0]), 'gi'), ' ').trim();
        } else if (periodInfo.partialPeriods.length === 1) {
            const partial = periodInfo.partialPeriods[0];
            const periodList = Array.isArray(catalog?.periods) ? catalog.periods : [];
            const partialRe = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(partial)}(?![\\p{L}\\p{N}])`, 'iu');
            const matches = periodList.filter(p => partialRe.test(String(p || '')));
            const basePeriod = cleanText(previous?.fact?.period || previous?.lastAttempt?.period || '');
            const baseYear = basePeriod.match(/\b(20\d{2}|19\d{2})\b/)?.[1];
            const dedupeEquivalentPeriods = list => {
                const byKey = new Map();
                for (const p of list) {
                    const key = periodSortKey(p) || p.toLowerCase();
                    if (!byKey.has(key) || (/^FY\s*/i.test(p) && !/^FY\s*/i.test(byKey.get(key)))) {
                        byKey.set(key, p);
                    }
                }
                return [...byKey.values()];
            };
            const dedupedMatches = dedupeEquivalentPeriods(matches);
            const yearInherited = interpretation.kind === 'PERIOD_CHANGE' && baseYear
                ? dedupedMatches.filter(p => p.includes(baseYear) && p.toLowerCase() !== basePeriod.toLowerCase())
                : [];
            if (yearInherited.length === 1) {
                replacements.period = yearInherited[0];
            } else if (dedupedMatches.length === 1) {
                replacements.period = dedupedMatches[0];
            } else if (dedupedMatches.length > 1) {
                ambiguous = { dimension: 'periods', choices: dedupedMatches };
            } else {
                const matchedPeriod = matchCatalogToken(partial, periodList);
                if (matchedPeriod) replacements.period = matchedPeriod;
            }
            remaining = remaining.replace(new RegExp(escapeRegex(partial), 'gi'), ' ').trim();
        }
    }

    const bases = getCatalogBases(catalog);
    const basisHit = bases.filter(b => new RegExp(`\\b${escapeRegex(b)}s?\\b`, 'i').test(remaining));
    if (basisHit.length === 1) {
        replacements.reportingBasis = basisHit[0];
        remaining = remaining.replace(new RegExp(`\\b${escapeRegex(basisHit[0])}s?\\b`, 'gi'), ' ').trim();
    }

    const cleanSeg = s => s
        .replace(/^(?:i\s+meant|meant|the\s+company(?:\s+was|\s+is)?|the\s+metric(?:\s+was|\s+is)?|the\s+period(?:\s+was|\s+is)?|for|in|the)\s+/gi, '')
        .replace(/\s+(?:for|in|please)$/gi, '')
        .replace(/\s+/g, ' ')
        .trim();

    const segments = remaining.split(/\s+(?:for|in)\s+/i).map(cleanSeg).filter(Boolean);
    const entities = catalog?.entities || [];
    const metrics = catalog?.metrics || [];
    for (const seg of (segments.length ? segments : [cleanSeg(remaining)]).filter(Boolean)) {
        const entRes = !replacements.entity ? matchCatalogDimension(seg, entities, 4) : { match: null, choices: [] };
        const metRes = !replacements.metric ? matchCatalogDimension(seg, metrics, 4) : { match: null, choices: [] };
        if (entRes.match && !metRes.match) replacements.entity = entRes.match;
        else if (metRes.match && !entRes.match) replacements.metric = metRes.match;
        else if (entRes.match && metRes.match) {
            replacements.entity = entRes.match;
            replacements.metric = metRes.match;
        } else if (!ambiguous && metRes.choices.length > 1 && entRes.choices.length === 0) {
            ambiguous = { dimension: 'metrics', choices: metRes.choices };
        } else if (!ambiguous && entRes.choices.length > 1 && metRes.choices.length === 0) {
            ambiguous = { dimension: 'entities', choices: entRes.choices };
        }
    }

    return { ...interpretation, replacements, ...(ambiguous ? { ambiguous } : {}) };
}

function continueQuestion(question, documentId, previous, interpretation, conversationId = null) {
    if (!interpretation || !canUseContext(documentId, previous, conversationId)) return { question, documentId };
    let continuedQuestion;
    const baseFact = previous.fact || previous.lastAttempt || {};
    const { entity, metric, period } = baseFact;
    const original = cleanText(previous.question);

    if (interpretation.kind === 'NARRATIVE_FOLLOWUP' && previous.ragTopic?.question) {
        const topicQ = cleanText(previous.ragTopic.question);
        const files = Array.isArray(previous.ragTopic.fileNames) && previous.ragTopic.fileNames.length > 0
            ? ` (context: ${previous.ragTopic.fileNames.join(', ')})` : '';
        // Never force a hard documentId filter from prior narrative context so ACLs and better-matching docs are checked fresh
        return {
            question: `${question.replace(/[?.!]+$/, '')} regarding: ${topicQ}${files}`,
            documentId: documentId ?? null
        };
    }

    if (interpretation.kind === 'CLARIFICATION_CHOICE' && original) {
        const choice = getClarificationChoices(previous)[interpretation.choiceIndex];
        if (choice) {
            const term = cleanText(previous.clarification.term);
            const termPattern = term && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(term)}(?![\\p{L}\\p{N}])`, 'iu');
            if (termPattern && termPattern.test(original)) {
                continuedQuestion = original.replace(termPattern, () => choice.value);
            } else {
                const connector = { entities: 'for', metrics: 'metric', periods: 'in' }[choice.dimension];
                continuedQuestion = `${original.replace(/[?.!]+$/, '')} ${connector} ${choice.value}?`;
            }
        }
    } else if ((!previous.clarification || ['PERIOD_CHANGE', 'CORRECTION'].includes(interpretation.kind)) &&
        (cleanText(entity) || interpretation.replacements?.fromHistory)) {
        if (interpretation.kind === 'REPORTING_BASIS' && cleanText(metric) && cleanText(period)) {
            continuedQuestion = `What was ${interpretation.basis} ${metric} for ${entity} in ${period}?`;
        } else if (interpretation.kind === 'COMPARISON_FOLLOWUP' && interpretation.replacements?.fromHistory) {
            const rep = interpretation.replacements;
            const basisSuffix = rep.reportingBasis && rep.reportingBasis.toLowerCase() !== 'actual'
                ? ` on ${rep.reportingBasis} basis` : ' on an Actual basis';
            if (rep.compareType === 'PERIOD' && rep.comparePeriod) {
                continuedQuestion = `Compare ${rep.metric} for ${rep.entity} in ${rep.comparePeriod} and ${rep.period}${basisSuffix}.`;
            } else if (rep.compareType === 'BASIS' && Array.isArray(rep.compareBases) && rep.compareBases.length === 2) {
                continuedQuestion = `Compare ${rep.compareBases[0]} and ${rep.compareBases[1]} ${rep.metric} for ${rep.entity} in ${rep.period}.`;
            } else {
                continuedQuestion = `Compare ${rep.metric} for ${rep.entity} vs ${rep.compareEntity} in ${rep.period}${basisSuffix}.`;
            }
        } else if (interpretation.kind === 'COMPARISON_FOLLOWUP' && cleanText(metric) && cleanText(period)) {
            const compEntities = Array.isArray(baseFact.entities) && baseFact.entities.length >= 2
                ? baseFact.entities.join(' vs ') : entity;
            if (interpretation.replacements?.comparePeriod) {
                continuedQuestion = `Compare ${metric} for ${compEntities} in ${interpretation.replacements.comparePeriod} and ${interpretation.replacements.period || period}.`;
            } else if (Array.isArray(interpretation.replacements?.compareMetrics) && interpretation.replacements.compareMetrics.length === 2) {
                continuedQuestion = `Compare ${interpretation.replacements.compareMetrics[0]} and ${interpretation.replacements.compareMetrics[1]} for ${compEntities} in ${period}.`;
            } else if (Array.isArray(interpretation.replacements?.compareEntities) && interpretation.replacements.compareEntities.length > 0) {
                const allEntities = [entity, ...interpretation.replacements.compareEntities.filter(e => e !== entity)];
                continuedQuestion = `Compare ${metric} for ${allEntities.join(' vs ')} in ${period}.`;
            } else if (interpretation.replacements?.compareEntity) {
                continuedQuestion = `Compare ${metric} for ${entity} vs ${interpretation.replacements.compareEntity} in ${period}.`;
            } else if (!interpretation.ambiguous && !interpretation.unresolved) {
                const unit = /\byear\b/i.test(interpretation.requestText || question) ? 'year' : 'quarter';
                const earlier = precedingPeriod(period, unit);
                if (earlier) {
                    continuedQuestion = `Compare ${metric} for ${compEntities} in ${earlier} and ${period}.`;
                }
            }
        } else if (['PERIOD_CHANGE', 'CORRECTION', 'TEMPORAL_QUERY'].includes(interpretation.kind) && interpretation.replacements) {
            const rep = interpretation.replacements;
            if (rep.comparePeriod && cleanText(metric)) {
                const compEntities = Array.isArray(baseFact.entities) && baseFact.entities.length >= 2
                    ? baseFact.entities.join(' vs ') : entity;
                continuedQuestion = `Compare ${metric} for ${compEntities} in ${rep.comparePeriod} and ${rep.period || period}.`;
            } else {
            const unit = rep.relativePeriod === 'previous_year' ? 'year' : 'quarter';
            const resolvedPeriod = rep.relativePeriod ? precedingPeriod(period, unit) : (rep.period || period);
            const nextEntity = cleanText(rep.entity || (Array.isArray(baseFact.entities) && baseFact.entities.length >= 2
                ? baseFact.entities.join(' vs ') : entity));
            const nextMetric = cleanText(rep.metric || metric);
            const nextPeriod = cleanText(resolvedPeriod);
            const inheritedBasis = baseFact.reportingBasis && baseFact.reportingBasis.toLowerCase() !== 'actual'
                ? baseFact.reportingBasis : '';
            const nextBasis = cleanText(rep.reportingBasis || inheritedBasis);
            if (nextEntity && nextMetric && nextPeriod && Object.keys(rep).length > 0 && !interpretation.ambiguous) {
                continuedQuestion = `What was ${nextBasis ? nextBasis + ' ' : ''}${nextMetric} for ${nextEntity} in ${nextPeriod}?`;
            }
            }
        } else if (interpretation.kind === 'ENTITY_REFERENCE' && cleanText(interpretation.requestText)) {
            const { periods, partialPeriods, isRelative } = extractPeriodsFromQuestion(question);
            const requested = extractPeriodsFromQuestion(interpretation.requestText);
            if (periods.some(value => !requested.periods.includes(value)) ||
                partialPeriods.some(value => !requested.partialPeriods.includes(value)) ||
                (isRelative && !requested.isRelative)) return { question, documentId };
            const inheritedPeriod = !periods.length && !partialPeriods.length && !isRelative && cleanText(period);
            continuedQuestion = `What was ${interpretation.requestText} for ${entity}${inheritedPeriod ? ` in ${period}` : ''}?`;
        }
    }

    if (!continuedQuestion || continuedQuestion.length > 2000) return { question, documentId };
    const priorDocument = typeof previous.documentId === 'string' || typeof previous.documentId === 'number'
        ? previous.documentId : null;
    const entityChanged = Boolean(interpretation.replacements?.entity);
    return { question: continuedQuestion, documentId: documentId ?? (entityChanged ? null : priorDocument) };
}

function buildClarificationContext(question, documentId, intent) {
    if (!DIMENSIONS.some(dimension => intent.candidateOptions?.[dimension]?.length)) return undefined;
    const term = (intent.reasoning || '').match(/(?:Partial entity name|Ambiguous metric term) "([^"]+)"/i)?.[1];
    return { question, documentId, clarification: { choices: intent.candidateOptions, term } };
}

function buildFactContext(facts, documentId) {
    const [entities, metrics, rawPeriods] = ['Entity', 'Metric', 'PeriodLabel']
        .map(field => [...new Set(facts.map(fact => cleanText(fact[field])).filter(Boolean))]);
    const periods = [...rawPeriods].sort((a, b) => periodSortKey(a) - periodSortKey(b));
    const entityNames = new Set(entities.map(comparableReply));
    if (entityNames.size === 0 || !entities[0]) return undefined;
    if (entityNames.size > 1 && metrics.length !== 1) return undefined;
    const [entity] = entities;
    const metric = metrics.length === 1 ? metrics[0] : (metrics[0] || '');
    const period = periods.length === 1 ? periods[0] : (periods[periods.length - 1] || '');
    if (!metric || !period) return undefined;
    const bases = [...new Set(facts.map(fact => cleanText(fact.ReportingBasis || 'Actual')).filter(Boolean))];
    const fact = { entity, metric, period };
    if (entityNames.size > 1) {
        fact.entities = entities;
    }
    if (bases.length === 1 && bases[0].toLowerCase() !== 'actual') {
        fact.reportingBasis = bases[0];
    }
    return { documentId, fact };
}

function buildAttemptContext(question, documentId, intent) {
    const cleanQ = cleanText(question);
    const entity = cleanText(intent?.entities?.[0] || '');
    const metric = cleanText(intent?.metrics?.[0] || '');
    const period = cleanText(intent?.periods?.[0] || '');
    if (!cleanQ && !entity && !metric && !period) return undefined;
    return {
        documentId,
        lastAttempt: { question: cleanQ, entity: entity || null, metric: metric || null, period: period || null }
    };
}

function buildRagContext(question, chunks, documentId) {
    if (!Array.isArray(chunks) || chunks.length === 0) return undefined;
    const fileNames = [...new Set(chunks.map(c => cleanText(c.fileName || c.source)).filter(Boolean))].slice(0, 5);
    const documentIds = [...new Set(chunks.map(c => c.documentId).filter(v => v !== undefined && v !== null))].slice(0, 5);
    return {
        documentId: documentId ?? (documentIds.length === 1 ? documentIds[0] : null),
        ragTopic: {
            question: cleanText(question),
            fileNames,
            ...(documentIds.length > 0 ? { documentIds } : {}),
            documentId: documentId ?? (documentIds.length === 1 ? documentIds[0] : null)
        }
    };
}

function buildResolvedSlots(previous, interpretation) {
    if (!interpretation || !previous || typeof previous !== 'object') return null;
    if (interpretation.ambiguous || interpretation.unresolved) return null;
    const base = previous.fact || previous.lastAttempt || {};
    const rep = interpretation.replacements || {};

    if (interpretation.kind === 'REPORTING_BASIS' && base.entity && base.metric && base.period && interpretation.basis) {
        return {
            entities: [base.entity],
            metrics: [base.metric],
            periods: [base.period],
            reportingBases: [interpretation.basis]
        };
    }

    if (interpretation.kind === 'COMPARISON_FOLLOWUP' && rep.fromHistory) {
        if (rep.compareType === 'PERIOD' && rep.entity && rep.metric && rep.comparePeriod && rep.period) {
            return {
                entities: [rep.entity],
                metrics: [rep.metric],
                periods: [rep.comparePeriod, rep.period],
                reportingBases: rep.reportingBasis ? [rep.reportingBasis] : []
            };
        }
        if (rep.compareType === 'BASIS' && rep.entity && rep.metric && rep.period && Array.isArray(rep.compareBases)) {
            return {
                entities: [rep.entity],
                metrics: [rep.metric],
                periods: [rep.period],
                reportingBases: [...rep.compareBases]
            };
        }
        if (rep.entity && rep.compareEntity && rep.metric && rep.period) {
            return {
                entities: [rep.entity, rep.compareEntity],
                metrics: [rep.metric],
                periods: [rep.period],
                reportingBases: rep.reportingBasis ? [rep.reportingBasis] : []
            };
        }
    }

    if (['PERIOD_CHANGE', 'CORRECTION', 'TEMPORAL_QUERY'].includes(interpretation.kind) && Object.keys(rep).length > 0) {
        const unit = rep.relativePeriod === 'previous_year' ? 'year' : 'quarter';
        const period = rep.relativePeriod ? precedingPeriod(base.period, unit) : (rep.period || base.period);
        const entity = rep.entity || base.entity;
        const metric = rep.metric || base.metric;
        const basis = rep.reportingBasis || base.reportingBasis;
        if (entity && metric && period) {
            return {
                entities: [entity],
                metrics: [metric],
                periods: [period],
                reportingBases: basis ? [basis] : []
            };
        }
    }

    if (interpretation.kind === 'ENTITY_REFERENCE' && base.entity && cleanText(interpretation.requestText)) {
        return {
            entities: [base.entity],
            metrics: [cleanText(interpretation.requestText)],
            periods: base.period ? [base.period] : [],
            reportingBases: base.reportingBasis ? [base.reportingBasis] : []
        };
    }

    return null;
}

module.exports = {
    DEFAULT_BASES,
    canUseContext,
    getClarificationChoices,
    continueQuestion,
    buildResolvedSlots,
    buildClarificationContext,
    buildFactContext,
    buildAttemptContext,
    buildRagContext,
    detectLocalFollowUp,
    resolveFollowUpSlots,
    resolveHistoricalComparison,
    precedingPeriod
};

const { extractPeriodsFromQuestion, normalizeForMatch } = require('./query-analyzer');

const DIMENSIONS = ['entities', 'metrics', 'periods'];

function cleanText(value) {
    return typeof value === 'string' && value.length <= 2000 ? value.trim() : '';
}

function comparableReply(value) {
    return normalizeForMatch(value).replace(/[.!?]+$/, '');
}

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function canUseContext(documentId, previous) {
    return Boolean(previous && typeof previous === 'object' &&
        (documentId == null || previous.documentId == null || String(documentId) === String(previous.documentId)));
}

function getClarificationChoices(previous) {
    return DIMENSIONS.flatMap(dimension => Array.isArray(previous?.clarification?.choices?.[dimension])
        ? previous.clarification.choices[dimension].filter(value => typeof value === 'string' && value.length <= 200)
            .slice(0, 12).map(value => ({ dimension, value }))
        : []);
}

function continueQuestion(question, documentId, previous, interpretation) {
    if (!interpretation || !canUseContext(documentId, previous)) return { question, documentId };
    let continuedQuestion;
    const { entity, metric, period } = previous.fact || {};
    const original = cleanText(previous.question);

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
    } else if (!previous.clarification && cleanText(entity)) {
        if (interpretation.kind === 'REPORTING_BASIS' && cleanText(metric) && cleanText(period)) {
            continuedQuestion = `What was ${interpretation.basis} ${metric} for ${entity} in ${period}?`;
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
    return { question: continuedQuestion, documentId: documentId ?? priorDocument };
}

function buildClarificationContext(question, documentId, intent) {
    if (!DIMENSIONS.some(dimension => intent.candidateOptions?.[dimension]?.length)) return undefined;
    const term = (intent.reasoning || '').match(/(?:Partial entity name|Ambiguous metric term) "([^"]+)"/i)?.[1];
    return { question, documentId, clarification: { choices: intent.candidateOptions, term } };
}

function buildFactContext(facts, documentId) {
    const [entities, metrics, periods] = ['Entity', 'Metric', 'PeriodLabel']
        .map(field => [...new Set(facts.map(fact => cleanText(fact[field])))]);
    const entityNames = new Set(entities.map(comparableReply));
    if (entityNames.size !== 1 || !entities[0] || metrics.length !== 1 || !metrics[0] ||
        periods.length !== 1 || !periods[0]) return undefined;
    const [entity] = entities;
    const [metric] = metrics;
    const [period] = periods;
    return { documentId, fact: { entity, metric, period } };
}

module.exports = { canUseContext, getClarificationChoices, continueQuestion, buildClarificationContext, buildFactContext };

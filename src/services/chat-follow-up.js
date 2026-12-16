const { extractPeriodsFromQuestion, normalizeForMatch } = require('./query-analyzer');

const BASIS_REPLY = /^(?:(?:what|how) about\s+|and\s+)?(?:the\s+)?(actuals?|budget|forecast|target)[?.!\s]*$/i;
const ENTITY_REPLY = /^(?:(?:what (?:was|is|were|are)|what about|how about|and)\s+)?(?:its|their)\s+(.+?)[?.!\s]*$/i;
const DIMENSIONS = ['entities', 'metrics', 'periods'];
const LEADING_GREETING = /^(?:(?:hi|hello|hey|hiya|howdy)(?:\s+there)?|good\s+(?:morning|afternoon|evening)|السلام عليكم(?: ورحمة الله وبركاته)?|مرحبا|مرحباً|أهلا|أهلًا|صباح الخير|مساء الخير)[\s,،!?.؟؛:—-]+(?=\S)\s*/iu;

function stripLeadingGreeting(question) {
    return typeof question === 'string' ? question.replace(LEADING_GREETING, '').trim() : question;
}

function isReportingBasisFollowUp(question) {
    return BASIS_REPLY.test(question);
}

function cleanText(value) {
    return typeof value === 'string' && value.length <= 2000 ? value.trim() : '';
}

function comparableReply(value) {
    return normalizeForMatch(value).replace(/[.!?]+$/, '');
}

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function continueQuestion(question, documentId, previous) {
    if (!previous || typeof previous !== 'object' ||
        (documentId != null && previous.documentId != null && String(documentId) !== String(previous.documentId))) {
        return { question, documentId };
    }

    let continuedQuestion;
    const pending = previous.clarification;
    const original = cleanText(previous.question);
    if (pending && original) {
        const reply = comparableReply(question.replace(/^(?:i (?:mean|meant)|use|choose)\s+/i, ''));
        const matches = DIMENSIONS.flatMap(dimension => {
            const values = pending.choices?.[dimension];
            if (!Array.isArray(values) || !reply) return [];
            const choices = [...new Set(values.map(cleanText).filter(Boolean))];
            const exact = choices.filter(choice => comparableReply(choice) === reply);
            const matching = exact.length ? exact : choices.filter(choice => comparableReply(choice).startsWith(`${reply} `));
            return matching.map(choice => ({ dimension, choice }));
        });
        if (matches.length === 1) {
            const { dimension, choice } = matches[0];
            const term = cleanText(pending.term);
            const termPattern = term && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(term)}(?![\\p{L}\\p{N}])`, 'iu');
            if (termPattern && termPattern.test(original)) {
                continuedQuestion = original.replace(termPattern, () => choice);
            } else {
                const connector = { entities: 'for', metrics: 'metric', periods: 'in' }[dimension];
                continuedQuestion = `${original.replace(/[?.!]+$/, '')} ${connector} ${choice}?`;
            }
        }
    } else {
        const basisReply = question.match(BASIS_REPLY);
        const { entity, metric, period } = previous.fact || {};
        if (basisReply && cleanText(entity) && cleanText(metric) && cleanText(period)) {
            const basis = basisReply[1].toLowerCase().replace(/^actuals$/, 'actual');
            continuedQuestion = `What was ${basis} ${metric} for ${entity} in ${period}?`;
        } else {
            const entityReply = question.match(ENTITY_REPLY);
            if (entityReply && cleanText(entity)) {
                const requestedMetric = entityReply[1];
                const { periods, partialPeriods } = extractPeriodsFromQuestion(requestedMetric);
                const inheritedPeriod = periods.length === 0 && partialPeriods.length === 0 && cleanText(period);
                continuedQuestion = `What was ${requestedMetric} for ${entity}${inheritedPeriod ? ` in ${period}` : ''}?`;
            }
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

module.exports = { isReportingBasisFollowUp, stripLeadingGreeting, continueQuestion, buildClarificationContext, buildFactContext };

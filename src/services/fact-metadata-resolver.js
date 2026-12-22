'use strict';

const { getFactsWithConflictContext } = require('./conflict-resolver');
const { findRelevantStructuredFacts } = require('./evidence-validation');
const { getLatestFileAttemptsForDocuments } = require('./file-processing-history');

function hasFactMetadataDimensions(intent) {
    const metrics = intent?.sqlMetrics?.length ? intent.sqlMetrics : intent?.metrics;
    const entities = intent?.sqlEntities?.length ? intent.sqlEntities : intent?.entities;
    return Array.isArray(metrics) && metrics.length > 0
        && Array.isArray(entities) && entities.length > 0;
}

function selectHighestAuthorityFacts(facts = []) {
    const groups = new Map();
    for (const fact of facts) {
        const key = [
            fact.Entity,
            fact.Metric,
            fact.PeriodLabel,
            fact.ReportingBasis || 'Actual',
            fact.ReportingScope || 'Consolidated',
            fact.Currency || '',
            fact.NormalizedUnit || fact.Unit || ''
        ].map(value => String(value || '').trim().toLowerCase()).join('|');
        const priorityValue = Number(fact.AuthorityPriority ?? fact.AuthorityRank ?? 4);
        const priority = Number.isFinite(priorityValue) ? priorityValue : 4;
        const entry = groups.get(key);
        if (!entry || priority < entry.priority) groups.set(key, { priority, facts: [fact] });
        else if (priority === entry.priority) entry.facts.push(fact);
    }
    return [...groups.values()].flatMap(entry => entry.facts);
}

async function resolveFactMetadataSources({ question, intent, documentId = null, userGroups = null }) {
    const metrics = intent.sqlMetrics?.length ? intent.sqlMetrics : (intent.metrics || []);
    const entities = intent.sqlEntities?.length ? intent.sqlEntities : (intent.entities || []);
    const scopedFacts = await getFactsWithConflictContext(documentId, userGroups, {
        metrics,
        entities,
        periods: intent.periods || [],
        reportingBases: intent.reportingBases || [],
        allowSubPeriodsForYear: Boolean(intent.allowSubPeriodsForYear)
    });
    const matchedFacts = findRelevantStructuredFacts(question, scopedFacts, {
        ...intent,
        metrics,
        sqlMetrics: metrics,
        entities,
        sqlEntities: entities,
        operation: 'SINGLE_FACT'
    });

    const conflictedFacts = matchedFacts.filter(fact => fact.hasConflict || fact.isAuthoritative === false);
    const authoritativeFacts = selectHighestAuthorityFacts(
        matchedFacts.filter(fact => !fact.hasConflict && fact.isAuthoritative !== false)
    );
    const documentIds = [...new Set(authoritativeFacts
        .map(fact => Number(fact.DocumentId))
        .filter(id => Number.isSafeInteger(id) && id > 0))];
    const fileAttempts = await getLatestFileAttemptsForDocuments(documentIds, userGroups);

    return { matchedFacts, authoritativeFacts, conflictedFacts, fileAttempts };
}

module.exports = { hasFactMetadataDimensions, selectHighestAuthorityFacts, resolveFactMetadataSources };

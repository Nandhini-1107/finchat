'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeQuery } = require('../../../src/services/query-analyzer');
const { classifyIntentByRules } = require('../../../src/services/intent-classifier');
const { getFileHistoryIntent } = require('../../../src/services/file-processing-history');
const { setPool, resetPool } = require('../../../src/services/sql');
const {
    hasFactMetadataDimensions,
    selectHighestAuthorityFacts,
    resolveFactMetadataSources
} = require('../../../src/services/fact-metadata-resolver');

const northbayCatalog = {
    entities: ['Northbay Retail LLC'],
    metrics: ['Revenue'],
    periods: ['2026-06-30', '2026-07-31'],
    bases: ['Actual'],
    factsSummary: [
        { Entity: 'Northbay Retail LLC', Metric: 'Revenue', PeriodLabel: '2026-06-30', ReportingBasis: 'Actual' },
        { Entity: 'Northbay Retail LLC', Metric: 'Revenue', PeriodLabel: '2026-07-31', ReportingBasis: 'Actual' }
    ]
};

test('metadata query analysis allows a missing period while preserving entity and metric matching', () => {
    const question = 'When was Northbay Retail LLC Revenue last modified?';
    const ordinaryIntent = analyzeQuery(question, { catalog: northbayCatalog });
    assert.equal(ordinaryIntent.needsClarification, true);
    assert.match(ordinaryIntent.clarificationReason, /No period specified/);

    const metadataIntent = analyzeQuery(question, { catalog: northbayCatalog, metadataQuery: true });
    assert.equal(metadataIntent.needsClarification, false);
    assert.deepEqual(metadataIntent.entities, ['Northbay Retail LLC']);
    assert.deepEqual(metadataIntent.metrics, ['Revenue']);
    assert.deepEqual(metadataIntent.periods, []);
});

test('exact fact-based metadata wording bypasses missing-period clarification in the classifier fast path', () => {
    const question = 'When was Asterfield Mobility Labs Ltd. revenue last modified at?';
    const historyIntent = getFileHistoryIntent(question, null);
    assert.equal(historyIntent.fileName, 'Asterfield Mobility Labs Ltd. revenue');
    assert.equal(historyIntent.timestampType, 'sourceModified');

    const intent = classifyIntentByRules(question, {
        metadataQuery: true,
        catalog: {
            entities: ['Asterfield Mobility Labs Ltd.'],
            metrics: ['Revenue'],
            periods: ['2025-06-30', '2026-05-31', '2026-06-30', '2026-07-31'],
            factsSummary: [
                { Entity: 'Asterfield Mobility Labs Ltd.', Metric: 'Revenue', PeriodLabel: '2025-06-30' },
                { Entity: 'Asterfield Mobility Labs Ltd.', Metric: 'Revenue', PeriodLabel: '2026-05-31' },
                { Entity: 'Asterfield Mobility Labs Ltd.', Metric: 'Revenue', PeriodLabel: '2026-06-30' },
                { Entity: 'Asterfield Mobility Labs Ltd.', Metric: 'Revenue', PeriodLabel: '2026-07-31' }
            ]
        }
    });
    assert.notEqual(intent.intentType, 'NEEDS_CLARIFICATION');
    assert.deepEqual(intent.entities, ['Asterfield Mobility Labs Ltd.']);
    assert.deepEqual(intent.metrics, ['Revenue']);
    assert.deepEqual(intent.periods, []);
});

test('metadata source selection keeps the best authority per fact identity and retains distinct periods', () => {
    const selected = selectHighestAuthorityFacts([
        { FactId: 1, Entity: 'Northbay', Metric: 'Revenue', PeriodLabel: '2026-06-30', AuthorityPriority: 1 },
        { FactId: 2, Entity: 'Northbay', Metric: 'Revenue', PeriodLabel: '2026-06-30', AuthorityPriority: 4 },
        { FactId: 3, Entity: 'Northbay', Metric: 'Revenue', PeriodLabel: '2026-07-31', AuthorityPriority: 4 }
    ]);
    assert.deepEqual(selected.map(fact => fact.FactId), [1, 3]);
});

test('fact metadata resolver reuses approved fact and ACL filters and batches source file IDs', async t => {
    const queries = [];
    const fileRows = [
        {
            FileIdentity: 'FILE:ManualUpload|northbay.xlsx', DocumentId: 52, FileName: 'Northbay.xlsx', FileVersion: '2.0',
            SourceCreatedAt: new Date('2026-06-01T00:00:00Z'), SourceModifiedAt: new Date('2026-07-01T00:00:00Z'),
            StartedAt: new Date('2026-07-02T00:00:00Z'), FinishedAt: new Date('2026-07-02T00:01:00Z'),
            Status: 'Succeeded', SourceType: 'ManualUpload', VersionRank: 1
        },
        {
            FileIdentity: 'FILE:ManualUpload|northbay.xlsx', DocumentId: 50, FileName: 'Northbay.xlsx', FileVersion: '1.0',
            SourceCreatedAt: new Date('2026-06-01T00:00:00Z'), SourceModifiedAt: new Date('2026-06-15T00:00:00Z'),
            StartedAt: new Date('2026-07-03T00:00:00Z'), FinishedAt: new Date('2026-07-03T00:01:00Z'),
            Status: 'Succeeded', SourceType: 'ManualUpload', VersionRank: 2, MatchedDocumentId: 50
        },
        {
            FileIdentity: 'FILE:ManualUpload|northbay-summary.xlsx', DocumentId: 60, FileName: 'Northbay-summary.xlsx', FileVersion: '1.0',
            SourceCreatedAt: new Date('2026-07-01T00:00:00Z'), SourceModifiedAt: new Date('2026-07-05T00:00:00Z'),
            StartedAt: new Date('2026-07-06T00:00:00Z'), FinishedAt: new Date('2026-07-06T00:01:00Z'),
            Status: 'Succeeded', SourceType: 'ManualUpload', VersionRank: 1, MatchedDocumentId: 60
        }
    ];
    fileRows[0].MatchedDocumentId = 50;
    setPool({
        connected: true,
        request() {
            const inputs = {};
            const request = {
                input(name, _type, value) { inputs[name] = value; return request; },
                async query(statement) {
                    queries.push({ statement, inputs });
                    if (statement.includes('FROM dbo.FinancialFacts f')) {
                        return { recordset: [{
                            FactId: 901, DocumentId: 50, Metric: 'Revenue', Entity: 'Northbay Retail LLC',
                            PeriodLabel: '2026-06-30', ReportingBasis: 'Actual', NumericValue: 1200000,
                            Currency: 'AED', SourceFileName: 'Northbay.xlsx', AuthorityPriority: 1,
                            AuthorityRank: 1, AllowedUserGroups: null, hasConflict: false,
                            isAuthoritative: true
                        }, {
                            FactId: 903, DocumentId: 60, Metric: 'Revenue', Entity: 'Northbay Retail LLC',
                            PeriodLabel: '2026-07-31', ReportingBasis: 'Actual', NumericValue: 1300000,
                            Currency: 'AED', SourceFileName: 'Northbay-summary.xlsx', AuthorityPriority: 1,
                            AuthorityRank: 1, AllowedUserGroups: null, hasConflict: false,
                            isAuthoritative: true
                        }] };
                    }
                    if (statement.includes('SELECT c.ConflictId')) return { recordset: [] };
                    if (statement.includes('MetadataOutput')) return { recordset: fileRows };
                    throw new Error(`Unexpected SQL in fact metadata test: ${statement.slice(0, 80)}`);
                }
            };
            return request;
        }
    });
    t.after(resetPool);

    const intent = {
        route: 'DIRECT_SQL', operation: 'FACT_METADATA',
        metrics: ['Revenue'], sqlMetrics: ['Revenue'],
        entities: ['Northbay Retail LLC'], sqlEntities: ['Northbay Retail LLC'],
        periods: [], reportingBases: []
    };
    assert.equal(hasFactMetadataDimensions(intent), true);
    const resolved = await resolveFactMetadataSources({
        question: 'When was Northbay Retail LLC Revenue last modified?',
        intent,
        userGroups: ['Public']
    });
    assert.equal(resolved.authoritativeFacts.length, 2);
    assert.equal(resolved.fileAttempts.length, 2);
    assert.equal(resolved.fileAttempts[0].latest.FileVersion, '2.0');
    assert.equal(resolved.fileAttempts[0].previous.FileVersion, '1.0');
    assert.deepEqual(resolved.fileAttempts[0].matchedDocumentIds, [50]);
    assert.equal(resolved.fileAttempts[1].latest.FileName, 'Northbay-summary.xlsx');
    assert.match(queries[0].statement, /f\.MappingStatus = 'Approved'/);
    assert.match(queries[0].statement, /ISNULL\(d\.ConflictHold, 0\) = 0/);
    assert.deepEqual(queries.at(-1).inputs, { UserGroups: 'Public', DocumentId0: 50, DocumentId1: 60 });
});

test('fact metadata resolver does not select a source file for conflicted matching facts', async t => {
    const queries = [];
    setPool({
        connected: true,
        request() {
            const inputs = {};
            const request = {
                input(name, _type, value) { inputs[name] = value; return request; },
                async query(statement) {
                    queries.push(statement);
                    if (statement.includes('FROM dbo.FinancialFacts f')) {
                        return { recordset: [{
                            FactId: 902, DocumentId: 53, Metric: 'Revenue', Entity: 'Northbay Retail LLC',
                            PeriodLabel: '2026-06-30', ReportingBasis: 'Actual', NumericValue: 1200000,
                            Currency: 'AED', SourceFileName: 'Northbay.xlsx', AllowedUserGroups: null,
                            hasConflict: true, isAuthoritative: false
                        }] };
                    }
                    if (statement.includes('SELECT c.ConflictId')) {
                        return { recordset: [{ FactId: 902, ConflictStatus: 'PendingReview' }] };
                    }
                    if (statement.includes('MetadataOutput')) return { recordset: [] };
                    throw new Error('Unexpected SQL in conflict metadata test.');
                }
            };
            return request;
        }
    });
    t.after(resetPool);
    const resolved = await resolveFactMetadataSources({
        question: 'When was Northbay Retail LLC Revenue last modified?',
        intent: {
            route: 'DIRECT_SQL', operation: 'FACT_METADATA',
            metrics: ['Revenue'], sqlMetrics: ['Revenue'],
            entities: ['Northbay Retail LLC'], sqlEntities: ['Northbay Retail LLC'],
            periods: [], reportingBases: []
        }
    });
    assert.equal(resolved.authoritativeFacts.length, 0);
    assert.equal(resolved.conflictedFacts.length, 1);
    assert.equal(queries.some(statement => statement.includes('MetadataOutput')), false);
});

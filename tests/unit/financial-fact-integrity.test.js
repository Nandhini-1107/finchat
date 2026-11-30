'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert');

const {
    resolveHierarchicalPeriod,
    combinePeriodWithContext
} = require('../../src/services/financial-extraction/context/context-graph');
const { reconstructTableHeaders } = require('../../src/services/financial-extraction/layout/header-reconstructor');
const { extractStructuredFinancialFacts } = require('../../src/services/financial-extraction');
const { evaluateFactGates } = require('../../src/services/financial-extraction/validation/evidence-validator');
const { buildFactIdentityKey } = require('../../src/services/conflict-resolver');

describe('Financial Fact Integrity — Generalized Context, Validation & Identity', () => {
    test('resolveHierarchicalPeriod combines year and sub-period regardless of header order', () => {
        assert.strictEqual(resolveHierarchicalPeriod(['FY 2026', 'Q1']).periodLabel, 'FY 2026 Q1');
        assert.strictEqual(resolveHierarchicalPeriod(['Q1', 'FY 2026']).periodLabel, 'FY 2026 Q1');
        assert.strictEqual(resolveHierarchicalPeriod(['2026', 'April']).periodLabel, 'April 2026');
        assert.strictEqual(resolveHierarchicalPeriod(['FY 2025/26', 'H2']).periodLabel, 'FY 2025/26 H2');
        assert.strictEqual(combinePeriodWithContext('Q1', 'FY 2026'), 'FY 2026 Q1');
    });

    test('reconstructTableHeaders preserves multi-level periods and specific division dimensions together', () => {
        const table = {
            tableId: 'T1',
            grid: [
                ['Metric', 'FY 2026', '', 'Dubai Division', 'Riyadh Division'],
                ['', 'Q1', 'Q2', 'Q1', 'Q1'],
                ['Revenue', '1,050,000', '1,200,000', '450,000', '600,000']
            ]
        };
        const info = reconstructTableHeaders(table);
        assert.strictEqual(info.dataStartRow, 2);
        assert.strictEqual(info.columnHeaders[1].periodLabel, 'FY 2026 Q1');
        assert.strictEqual(info.columnHeaders[2].periodLabel, 'FY 2026 Q2');
        assert.strictEqual(info.columnHeaders[3].periodLabel, 'Q1');
        assert.strictEqual(info.columnHeaders[3].reportingScope, 'Division');
        assert.strictEqual(info.columnHeaders[3].dimensions.division, 'Dubai Division');
        assert.strictEqual(info.columnHeaders[4].dimensions.division, 'Riyadh Division');
    });

    test('extractStructuredFinancialFacts preserves full periods, divisions, transposed tables, and unknown metrics', async () => {
        const res = await extractStructuredFinancialFacts({
            metadata: {
                documentId: 101,
                documentName: 'Synthetic_Holdings_Report.pdf',
                entityHint: 'Synthetic Holdings LLC',
                periodHint: 'FY 2026',
                currency: 'AED'
            },
            tables: [
                {
                    tableId: 'T1',
                    pageNumber: 1,
                    caption: 'Regional Performance — FY 2026',
                    grid: [
                        ['Metric', 'Dubai Division', 'Riyadh Division'],
                        ['', 'Q1', 'Q1'],
                        ['Fleet Maintenance Cost', '45,000', '38,000']
                    ]
                },
                {
                    tableId: 'T2',
                    pageNumber: 2,
                    caption: 'Actual vs Budget — FY 2026',
                    grid: [
                        ['Metric', 'Q1 Actual', 'Q1 Budget'],
                        ['Warehouse Automation Investment', '120,000', '100,000']
                    ]
                },
                {
                    tableId: 'T3',
                    pageNumber: 3,
                    caption: 'Transposed Quarterly Summary — FY 2026',
                    grid: [
                        ['Period', 'Revenue', 'Net Profit'],
                        ['Q1', '1,050,000', '185,000'],
                        ['Q2', '1,180,000', '210,000']
                    ]
                }
            ],
            paragraphs: [
                {
                    blockId: 'P1',
                    pageNumber: 4,
                    heading: 'Management Commentary — Q2 2026',
                    content: 'During Q2 2026, Synthetic Holdings LLC incurred digital transformation expenditure of AED 87,000.'
                }
            ]
        });

        const facts = res.facts;
        const dubaiFact = facts.find(f => f.metric === 'Fleet Maintenance Cost' && f.dimensions?.division === 'Dubai Division');
        const riyadhFact = facts.find(f => f.metric === 'Fleet Maintenance Cost' && f.dimensions?.division === 'Riyadh Division');
        assert.ok(dubaiFact, 'Expected Dubai Division fact');
        assert.ok(riyadhFact, 'Expected Riyadh Division fact');
        assert.strictEqual(dubaiFact.periodLabel, 'FY 2026 Q1');
        assert.strictEqual(dubaiFact.reportingScope, 'Division');
        assert.strictEqual(dubaiFact.validationStatus, 'Validated');

        const budgetFact = facts.find(f => f.metric === 'Warehouse Automation Investment' && f.reportingBasis === 'Budget');
        const actualFact = facts.find(f => f.metric === 'Warehouse Automation Investment' && f.reportingBasis === 'Actual');
        assert.ok(budgetFact && actualFact, 'Expected both Actual and Budget facts');
        assert.strictEqual(budgetFact.periodLabel, 'FY 2026 Q1');
        assert.strictEqual(actualFact.periodLabel, 'FY 2026 Q1');

        const transposedQ2 = facts.find(f => f.sourceTableId === 'T3' && f.metric === 'Net Profit' && f.periodLabel === 'FY 2026 Q2');
        assert.ok(transposedQ2, 'Expected transposed table Q2 Net Profit fact');
        assert.strictEqual(transposedQ2.numericValue, 210000);
    });

    test('evidence-validator rejects PASS for incomplete period context or missing division dimension', () => {
        const tableMap = new Map([
            ['T1', { tableId: 'T1', rowOffset: 0, colOffset: 0, grid: [['Metric', 'Q1'], ['Revenue', '100']] }]
        ]);

        const incompletePeriod = evaluateFactGates({
            metric: 'Revenue',
            entity: 'Synthetic LLC',
            periodLabel: 'FY 2026',
            rawValue: '100',
            numericValue: 100,
            exactDecimal: '100',
            unit: 'Currency',
            currency: 'AED',
            scaleMultiplier: 1,
            reportingBasis: 'Actual',
            sourceType: 'Table',
            sourceTableId: 'T1',
            sourceRow: 1,
            sourceColumn: 1,
            sourceLocation: 'Page 1, Table T1, Row 2, Col 2',
            sourceLocationJson: { headerPath: ['FY 2026', 'Q1'] }
        }, tableMap, new Map());

        assert.strictEqual(incompletePeriod.validationStatus, 'NeedsReview');
        assert.ok(incompletePeriod.reviewReasons.includes('INCOMPLETE_PERIOD_CONTEXT'));

        const missingDimension = evaluateFactGates({
            metric: 'Revenue',
            entity: 'Synthetic LLC',
            periodLabel: 'FY 2026 Q1',
            rawValue: '100',
            numericValue: 100,
            exactDecimal: '100',
            unit: 'Currency',
            currency: 'AED',
            scaleMultiplier: 1,
            reportingBasis: 'Actual',
            reportingScope: 'Division',
            dimensions: {},
            sourceType: 'Table',
            sourceTableId: 'T1',
            sourceRow: 1,
            sourceColumn: 1,
            sourceLocation: 'Page 1, Table T1, Row 2, Col 2',
            sourceLocationJson: { headerPath: ['Q1'] }
        }, tableMap, new Map());

        assert.strictEqual(missingDimension.validationStatus, 'NeedsReview');
        assert.ok(missingDimension.reviewReasons.includes('MISSING_REPORTING_DIMENSION'));
    });

    test('buildFactIdentityKey prevents collisions across quarters, divisions, bases, and currencies', () => {
        const base = {
            metric: 'Revenue',
            entity: 'Synthetic LLC',
            periodLabel: 'FY 2026 Q1',
            reportingBasis: 'Actual',
            reportingScope: 'Division',
            unit: 'Currency',
            currency: 'AED',
            dimensions: { division: 'Dubai Division', region: 'UAE' }
        };

        const idQ1 = buildFactIdentityKey(base);
        const idQ2 = buildFactIdentityKey({ ...base, periodLabel: 'FY 2026 Q2' });
        const idRiyadh = buildFactIdentityKey({ ...base, dimensions: { division: 'Riyadh Division', region: 'KSA' } });
        const idBudget = buildFactIdentityKey({ ...base, reportingBasis: 'Budget' });
        const idUsd = buildFactIdentityKey({ ...base, currency: 'USD' });
        const idReorderedDims = buildFactIdentityKey({ ...base, dimensions: { region: 'UAE', division: 'Dubai Division' } });

        assert.notStrictEqual(idQ1.keyHash, idQ2.keyHash);
        assert.notStrictEqual(idQ1.keyHash, idRiyadh.keyHash);
        assert.notStrictEqual(idQ1.keyHash, idBudget.keyHash);
        assert.notStrictEqual(idQ1.keyHash, idUsd.keyHash);
        assert.strictEqual(idQ1.keyHash, idReorderedDims.keyHash);
    });
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeNumericDate, extractDateRange } = require('../../../src/utils/reporting-date');
const { analyzeQuery } = require('../../../src/services/query-analyzer');
const { evaluateDeterministicCalculations } = require('../../../src/services/calculation-engine');
const { getFactsWithConflictContext } = require('../../../src/services/conflict-resolver');
const { buildPeriodMatchPatterns } = require('../../../src/services/conflict-resolver');
const { setPool, resetPool } = require('../../../src/services/sql');

test('normalizes DD/MM/YYYY and supported natural date forms to ISO', () => {
    assert.equal(normalizeNumericDate('05/06/2026'), '2026-06-05');
    assert.equal(normalizeNumericDate('20/02/2026'), '2026-02-20');
    assert.equal(normalizeNumericDate('12/9/10'), '2010-09-12');
    assert.equal(normalizeNumericDate('06-30-2026'), '2026-06-30'); // preserve the existing hyphenated legacy form
    assert.equal(normalizeNumericDate('2026-06-05'), '2026-06-05');
    assert.equal(normalizeNumericDate('June 30, 2026'), '2026-06-30');
    assert.equal(normalizeNumericDate('30 June 2026'), '2026-06-30');
    assert.equal(normalizeNumericDate('the thirtieth of June 2026'), '2026-06-30');
    assert.equal(normalizeNumericDate('June 31, 2026'), null);
});

test('extracts an inclusive date range and classifies its total separately from comparison', () => {
    const question = 'What was total Revenue from 01/05/2026 to 30/06/2026?';
    const analysis = analyzeQuery(question);
    assert.equal(analysis.operation, 'TOTAL');
    assert.deepEqual(analysis.dateRange, { start: '2026-05-01', end: '2026-06-30' });

    const comparison = analyzeQuery('Compare Revenue on 31 May 2026 and 30 June 2026');
    assert.equal(comparison.operation, 'PERIOD_COMPARISON');
    assert.deepEqual(comparison.periods, ['2026-05-31', '2026-06-30']);
    assert.equal(comparison.dateRange, null);
});

test('rejects invalid or reversed ranges before retrieval', () => {
    const invalidDate = analyzeQuery('Total Revenue from 01/05/2026 to 31/06/2026');
    assert.equal(invalidDate.route, 'NEEDS_CLARIFICATION');
    assert.match(invalidDate.clarificationQuestion, /valid date range/i);

    const reversed = analyzeQuery('Total Revenue from 30/06/2026 to 01/05/2026');
    assert.equal(reversed.route, 'NEEDS_CLARIFICATION');

    const invalidSingleDate = analyzeQuery('Revenue on June 31, 2026');
    assert.equal(invalidSingleDate.route, 'NEEDS_CLARIFICATION');
});

test('a date-range total uses all prefiltered SQL facts, including interior dates', () => {
    const facts = [
        { FactId: 1, Metric: 'Revenue', Entity: 'Northbay', PeriodLabel: '2026-05-01', FactDate: '2026-05-01', NumericValue: 10, Currency: 'AED', ReportingBasis: 'Actual' },
        { FactId: 2, Metric: 'Revenue', Entity: 'Northbay', PeriodLabel: '2026-05-31', FactDate: '2026-05-31', NumericValue: 20, Currency: 'AED', ReportingBasis: 'Actual' },
        { FactId: 3, Metric: 'Revenue', Entity: 'Northbay', PeriodLabel: '2026-06-30', FactDate: '2026-06-30', NumericValue: 30, Currency: 'AED', ReportingBasis: 'Actual' }
    ];
    const calculations = evaluateDeterministicCalculations(
        'What was total Revenue from 01/05/2026 to 30/06/2026?',
        facts,
        { operation: 'TOTAL', dateRange: { start: '2026-05-01', end: '2026-06-30' } }
    );
    assert.equal(calculations[0].calculatedTotal, 60);
    assert.equal(calculations[0].rangeInclusive, true);
    assert.deepEqual([calculations[0].rangeStart, calculations[0].rangeEnd], ['2026-05-01', '2026-06-30']);
});

test('SQL range lookup binds inclusive date parameters and retains governance filters', async t => {
    const statements = [];
    const parameters = {};
    setPool({
        connected: true,
        request: () => ({
            input(name, _type, value) { parameters[name] = value; return this; },
            async query(statement) { statements.push(statement); return { recordset: [] }; }
        })
    });
    t.after(resetPool);
    await getFactsWithConflictContext(null, ['Public'], {
        metrics: ['Revenue'], entities: ['Northbay'], periods: [],
        dateRange: { start: '2026-05-01', end: '2026-06-30' }
    });
    const factQuery = statements.find(statement => statement.includes('FROM dbo.FinancialFacts'));
    assert.ok(factQuery.includes('COALESCE(f.FactDate'));
    assert.ok(factQuery.includes('>= @RangeStart'));
    assert.ok(factQuery.includes('<= @RangeEnd'));
    assert.ok(factQuery.includes("f.MappingStatus = 'Approved'"));
    assert.ok(factQuery.includes('ISNULL(d.ConflictHold, 0) = 0'));
    assert.equal(parameters.RangeStart, '2026-05-01');
    assert.equal(parameters.RangeEnd, '2026-06-30');
});

test('resolves a partial named date when exactly one authorized year is available', () => {
    const catalog = {
        entities: ['Northbay'], metrics: ['Revenue'], periods: [], bases: [],
        factsSummary: [{ Entity: 'Northbay', Metric: 'Revenue', PeriodLabel: '2026-06-30', ReportingBasis: 'Actual' }]
    };
    const result = analyzeQuery('What was Revenue for Northbay on June 30?', { catalog });
    assert.equal(result.needsClarification, false);
    assert.deepEqual(result.periods, ['2026-06-30']);
});

test('asks for available years when a partial named date matches multiple years', () => {
    const catalog = {
        entities: ['Northbay'], metrics: ['Revenue'], periods: [], bases: [],
        factsSummary: [
            { Entity: 'Northbay', Metric: 'Revenue', PeriodLabel: '2025-06-30', ReportingBasis: 'Actual' },
            { Entity: 'Northbay', Metric: 'Revenue', PeriodLabel: '2026-06-30', ReportingBasis: 'Actual' }
        ]
    };
    const result = analyzeQuery('What was Revenue for Northbay on June 30?', { catalog });
    assert.equal(result.needsClarification, true);
    assert.deepEqual(result.candidateOptions.periods, ['2025-06-30', '2026-06-30']);
});

test('range parser keeps endpoint dates normalized in ISO order', () => {
    assert.deepEqual(extractDateRange('Total Revenue between 31/05/2026 and 30/06/2026'), {
        start: '2026-05-31', end: '2026-06-30', startText: '31/05/2026', endText: '30/06/2026', invalid: false
    });
    assert.deepEqual(extractDateRange('Total Revenue from 12/9/10 to 20/02/26'), {
        start: '2010-09-12', end: '2026-02-20', startText: '12/9/10', endText: '20/02/26', invalid: false
    });
});

test('exact date matching accepts the new DD/MM input and legacy MM/DD stored labels', () => {
    const variants = buildPeriodMatchPatterns('2026-05-31');
    assert.ok(variants.includes('31/05/2026'));
    assert.ok(variants.includes('05/31/2026'));
});

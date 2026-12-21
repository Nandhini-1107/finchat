const test = require('node:test');
const assert = require('node:assert/strict');
const { extractStructuredFinancialFacts } = require('../../../src/services/financial-extraction');
const { classifyIntentByRules } = require('../../../src/services/intent-classifier');
const { findRelevantStructuredFacts } = require('../../../src/services/evidence-validation');
const { getFactsWithConflictContext } = require('../../../src/services/conflict-resolver');
const { computePeriodComparison } = require('../../../src/services/calculation-engine');
const { setPool, resetPool } = require('../../../src/services/sql');

const blueoak = 'Blueoak Energy Pvt Ltd.';
const retailers = ['Juniper Retail LLC', 'Bright Retail LLC'];

function catalog(entities) {
    return {
        entities,
        metrics: ['Revenue'],
        factsSummary: entities.map(Entity => ({ Entity, Metric: 'Revenue', PeriodLabel: '06-30-2026' }))
    };
}

test('Metric labels with an embedded rate do not create unresolved percentage candidates', async () => {
    const result = await extractStructuredFinancialFacts({
        metadata: { documentName: 'Income Statement', entityHint: blueoak, currencyHint: 'AED' },
        tables: [{ tableId: 'T1', grid: [
            ['Line item', 'Q1 2026'],
            ['Corporate tax (9%)', '(88,605)'],
            ['Effective tax rate', '9%']
        ] }]
    });
    assert.deepEqual(result.unresolvedCandidates, []);
    assert.equal(result.facts.find(f => f.metric === 'Corporate tax (9%)')?.numericValue, -88605);
    const rate = result.facts.find(f => f.metric === 'Effective tax rate');
    assert.equal(rate?.numericValue, 9);
    assert.equal(rate.unit, 'Percentage');
});

test('Catalog resolves a unique short name, preserves exact names, and asks about shared short names', () => {
    const unique = classifyIntentByRules('What was Blueoak Revenue as of 06-30-2026?', { catalog: catalog([blueoak, ...retailers]) });
    assert.equal(unique.route, 'DIRECT_SQL');
    assert.deepEqual(unique.sqlEntities, [blueoak]);
    assert.deepEqual(unique.periods, ['2026-06-30']);

    const ambiguous = classifyIntentByRules('What was Blueoak Revenue?', {
        catalog: catalog([blueoak, 'Blueoak Trading LLC'])
    });
    assert.equal(ambiguous.route, 'NEEDS_CLARIFICATION');
    assert.deepEqual(ambiguous.candidateOptions.entities, [blueoak, 'Blueoak Trading LLC']);

    const exact = classifyIntentByRules('What was Revenue for Juniper Retail LLC?', { catalog: catalog(retailers) });
    assert.equal(exact.route, 'DIRECT_SQL');
    assert.deepEqual(exact.entities, [retailers[0]]);
});

test('Chat asks which Retail entity the user means before querying financial facts', async t => {
    const { chatHandler } = require('../../../src/functions/chat');
    const statements = [];
    setPool({ connected: true, request: () => ({
        query: async query => {
            statements.push(query);
            return { recordset: query.includes('SELECT DISTINCT') ? catalog(retailers).factsSummary : [] };
        }
    }) });
    t.after(resetPool);
    const response = await chatHandler({
        url: 'http://localhost/api/chat',
        headers: new Headers(),
        json: async () => ({ question: 'What was total Revenue for Retail?' })
    }, { log() {}, warn() {}, error() {} });
    const body = JSON.parse(response.body);
    assert.equal(body.status, 'NEEDS_CLARIFICATION');
    assert.deepEqual(body.clarificationDetails.candidateOptions.entities, retailers);
    assert.ok(statements.some(query => query.includes('SELECT DISTINCT')));
    assert.ok(!statements.some(query => query.includes('ORDER BY f.FactId')));
});

test('SQL binds date variants and comparisons match within the same year in date order', async t => {
    const facts = [
        { FactId: 1, Entity: blueoak, Metric: 'Revenue', PeriodLabel: '06-30-2026', NumericValue: 100 },
        { FactId: 2, Entity: blueoak, Metric: 'Revenue', PeriodLabel: '31/05/2026', NumericValue: 60 }
    ];
    const params = {};
    const sqlRequest = {
        input(name, _type, value) { params[name] = value; return this; },
        async query(query) {
            if (!query.includes('FROM dbo.FinancialFacts')) return { recordset: [] };
            const dates = Object.entries(params).filter(([key]) => /^Period\d+$/.test(key)).map(([, value]) => value);
            return { recordset: facts.filter(fact => dates.includes(fact.PeriodLabel)) };
        }
    };
    setPool({ connected: true, request: () => sqlRequest });
    t.after(resetPool);
    const question = 'Compare Blueoak Revenue on 2026-05-31 vs 30/06/2026';
    const intent = classifyIntentByRules(question, { catalog: catalog([blueoak]) });
    const retrieved = await getFactsWithConflictContext(null, null, { periods: intent.periods });
    const matched = findRelevantStructuredFacts(question, retrieved, intent);
    assert.equal(matched.length, 2);
    assert.equal(computePeriodComparison(matched, ...intent.periods)[0]?.difference, 40);
    assert.equal(computePeriodComparison(matched)[0]?.difference, 40);
});

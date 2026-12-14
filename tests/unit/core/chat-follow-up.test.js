const test = require('node:test');
const assert = require('node:assert/strict');
const { chatHandler } = require('../../../src/functions/chat');
const { setPool, resetPool } = require('../../../src/services/sql');
const model = require('../../../src/services/model-client');
const { continueQuestion, stripLeadingGreeting, buildFactContext } = require('../../../src/services/chat-follow-up');

test('Follow-up context only changes supported replies and preserves explicit document scope', () => {
    const previous = { documentId: 12, fact: { entity: 'BlueOak LLC', metric: 'Revenue', period: 'FY 2026 Q2' } };
    assert.deepEqual(continueQuestion('What about Budget?', null, previous), {
        question: 'What was budget Revenue for BlueOak LLC in FY 2026 Q2?', documentId: 12
    });
    assert.equal(stripLeadingGreeting('Hi, what about Budget?'), 'what about Budget?');
    assert.equal(stripLeadingGreeting('Good morning! What was Q2 revenue?'), 'What was Q2 revenue?');
    assert.equal(stripLeadingGreeting('Hi!'), 'Hi!');
    assert.deepEqual(continueQuestion('What about Budget?', 22, previous), { question: 'What about Budget?', documentId: 22 });
    assert.deepEqual(continueQuestion('Who approved the budget policy?', null, previous), {
        question: 'Who approved the budget policy?', documentId: null
    });
    assert.deepEqual(continueQuestion('What was its Implementation services revenue in Q3 2026?', null, previous), {
        question: 'What was Implementation services revenue in Q3 2026 for BlueOak LLC?', documentId: 12
    });
});

test('Chat carries dimensions into Budget and continues the original query after an entity choice', async t => {
    const entity = 'Juniper Retail LLC';
    const rows = [
        { FactId: 1, Entity: entity, ReportingBasis: 'Actual', NumericValue: 8240000 },
        { FactId: 2, Entity: entity, ReportingBasis: 'Budget', NumericValue: 7900000 },
        { FactId: 3, Entity: 'Bright Retail LLC', ReportingBasis: 'Actual', NumericValue: 6400000 }
    ].map(row => ({ ...row, DocumentId: 101, Metric: 'Revenue', PeriodLabel: 'FY 2026 Q3', Currency: 'AED',
        SourceFileName: 'Quarterly.xlsx', IngestionStatus: 'Succeeded', MappingStatus: 'Approved' }));
    const mapleBridge = 'MapleBridge Software Services Ltd.';
    const mapleBridgeFacts = [
        { FactId: 4, Entity: mapleBridge, Metric: 'Cloud subscription revenue', NumericValue: 2300000 },
        { FactId: 5, Entity: mapleBridge.slice(0, -1), Metric: 'Implementation services revenue', NumericValue: 620000 }
    ].map(row => ({ ...rows[0], ...row, PeriodLabel: 'FY 2026 Q2' }));
    rows.push(...mapleBridgeFacts);
    const factQueries = [];
    setPool({ connected: true, request() {
        const params = {};
        const request = {
            input(name, _type, value) { params[name] = value; return this; },
            async query(sql) {
                if (sql.includes('SELECT DISTINCT')) return { recordset: rows };
                if (sql.includes('ORDER BY f.FactId')) {
                    factQueries.push(params);
                    return { recordset: rows };
                }
                return { recordset: [] };
            }
        };
        return request;
    } });
    t.after(resetPool);
    t.mock.method(model, 'chatCompletion', async options => ({
        text: options.responseFormat ? '{}' : 'The requested figure is available. [SQL-1]'
    }));

    async function ask(question, conversationContext) {
        const response = await chatHandler({
            url: 'http://localhost/api/chat', headers: new Headers(),
            json: async () => ({ question, conversationContext })
        }, { log() {}, warn() {}, error() {} });
        assert.equal(response.status, 200);
        return JSON.parse(response.body);
    }

    const actual = await ask('What was Actual Revenue for Juniper Retail LLC in FY 2026 Q3?');
    assert.equal(actual.status, 'SUCCESS');
    assert.equal(actual.factsUsed[0].value, 8240000);
    assert.deepEqual(actual.conversationContext.fact, { entity, metric: 'Revenue', period: 'FY 2026 Q3' });
    assert.equal(actual.conversationContext.documentId, null);

    const budget = await ask('What about Budget?', actual.conversationContext);
    assert.equal(budget.status, 'SUCCESS');
    assert.equal(budget.factsUsed[0].value, 7900000);
    assert.equal(budget.factsUsed[0].reportingBasis, 'Budget');
    assert.equal(factQueries.at(-1).Basis0, 'Budget');

    const budgetAfterGreeting = await ask('Hi, what about Budget?', actual.conversationContext);
    assert.equal(budgetAfterGreeting.status, 'SUCCESS');
    assert.equal(budgetAfterGreeting.factsUsed[0].value, 7900000);
    assert.equal(budgetAfterGreeting.factsUsed[0].reportingBasis, 'Budget');

    const queryCount = factQueries.length;
    const clarification = await ask('What was Actual Revenue for Retail in FY 2026 Q3?');
    assert.equal(clarification.status, 'NEEDS_CLARIFICATION');
    assert.equal(factQueries.length, queryCount);
    const resolved = await ask('Juniper Retail LLC', clarification.conversationContext);
    assert.equal(resolved.status, 'SUCCESS');
    assert.equal(resolved.factsUsed[0].entity, entity);
    assert.equal(resolved.factsUsed[0].metric, 'Revenue');
    assert.equal(resolved.factsUsed[0].period, 'FY 2026 Q3');

    const initial = await ask(`What was ${mapleBridge} Cloud subscription revenue in Q2 2026?`);
    assert.equal(initial.status, 'SUCCESS');
    assert.equal(initial.factsUsed[0].value, 2300000);
    const withoutContext = await ask('What was its Implementation services revenue?');
    assert.equal(withoutContext.status, 'NEEDS_CLARIFICATION');
    const implementation = await ask('What was its Implementation services revenue?', initial.conversationContext);
    assert.equal(implementation.status, 'SUCCESS');
    assert.equal(implementation.factsUsed[0].value, 620000);
    assert.equal(implementation.factsUsed[0].metric, 'Implementation services revenue');
    assert.equal(implementation.factsUsed[0].period, 'FY 2026 Q2');
    assert.equal(buildFactContext([mapleBridgeFacts[0], { ...mapleBridgeFacts[0], Entity: mapleBridge.slice(0, -1) }], null)?.fact.entity, mapleBridge);
});

test('Teams forwards context only for the same tenant, conversation, and user', async t => {
    const { ActivityHandler } = require('botbuilder');
    let onMessage;
    const registration = t.mock.method(ActivityHandler.prototype, 'onMessage', function (handler) {
        onMessage = handler;
        return this;
    });
    require('../../../src/functions/messages');
    registration.mock.restore();
    const conversationContext = { fact: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q3' } };
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        requests.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ status: 'SUCCESS', answer: 'Answer', conversationContext }) };
    });

    const send = (question, user, conversation = 'chat-a', tenant = 'tenant-a') => onMessage({
        activity: {
            text: question, channelId: 'msteams',
            conversation: { id: conversation, tenantId: tenant },
            from: { aadObjectId: user }
        }
    }, async () => {});
    await send('What was Actual Revenue?', 'user-a');
    await send('What about Budget?', 'user-a');
    await send('What about Budget?', 'user-b');
    await send('What about Budget?', 'user-a', 'chat-b');
    await send('What about Budget?', 'user-a', 'chat-a', 'tenant-b');
    assert.deepEqual(requests.map(request => request.conversationContext), [
        undefined, conversationContext, undefined, undefined, undefined
    ]);
});

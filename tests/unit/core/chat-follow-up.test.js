const test = require('node:test');
const assert = require('node:assert/strict');
const { chatHandler } = require('../../../src/functions/chat');
const { setPool, resetPool } = require('../../../src/services/sql');
const model = require('../../../src/services/model-client');
const { continueQuestion, buildFactContext } = require('../../../src/services/chat-follow-up');

test('Structured follow-ups preserve explicit document scope and stated periods', () => {
    const previous = { documentId: 12, fact: { entity: 'BlueOak LLC', metric: 'Revenue', period: 'FY 2026 Q2' } };
    const basis = { kind: 'REPORTING_BASIS', basis: 'Budget' };
    assert.deepEqual(continueQuestion('What about Budget?', null, previous, basis), {
        question: 'What was Budget Revenue for BlueOak LLC in FY 2026 Q2?', documentId: 12
    });
    assert.deepEqual(continueQuestion('What about Budget?', 22, previous, basis), { question: 'What about Budget?', documentId: 22 });
    assert.deepEqual(continueQuestion('Who approved the budget policy?', null, previous), {
        question: 'Who approved the budget policy?', documentId: null
    });
    const next = 'Implementation services revenue in Q3 2026';
    assert.deepEqual(continueQuestion('What was its ' + next + '?', null, previous, { kind: 'ENTITY_REFERENCE', requestText: next }), {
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
    const previousFlag = process.env.CONVERSATION_LLM_ENABLED;
    process.env.CONVERSATION_LLM_ENABLED = 'true';
    t.after(() => {
        if (previousFlag === undefined) delete process.env.CONVERSATION_LLM_ENABLED;
        else process.env.CONVERSATION_LLM_ENABLED = previousFlag;
    });
    const samples = new Map([
        ['What about Budget?', { kind: 'REPORTING_BASIS', basis: 'Budget' }],
        ['Hi, what about Budget?', { kind: 'REPORTING_BASIS', basis: 'Budget' }],
        ['Bonjour, what about Budget?', { kind: 'REPORTING_BASIS', basis: 'Budget' }],
        ['Would you pull up the planned figure instead?', { kind: 'REPORTING_BASIS', basis: 'Budget' }],
        ['What was its Implementation services revenue?', { kind: 'ENTITY_REFERENCE', requestText: 'Implementation services revenue' }],
        ['Good day!', { kind: 'SOCIAL_ONLY', reply: 'Good day! How can I help?' }],
        ['Thanks, that helps.', { kind: 'SOCIAL_ONLY', reply: 'You are welcome!' }],
        ['And what had we set aside for that?', { kind: 'REPORTING_BASIS', basis: 'Budget' }],
        ['The Bright company, please.', { kind: 'CLARIFICATION_CHOICE', choiceIndex: 1 }],
        ['Use a made-up option', { kind: 'CLARIFICATION_CHOICE', choiceIndex: 999 }]
    ]);
    const informalQuestion = 'Good moening dude ,Tell about Operating profit Kestrel Vale Retail LLC in FY 2026 Q2';
    rows.push({ ...rows[0], FactId: 6, Entity: 'Kestrel Vale Retail LLC', Metric: 'Operating profit',
        PeriodLabel: 'FY 2026 Q2', NumericValue: 315000 });
    samples.set(informalQuestion, { kind: 'BUSINESS_REQUEST', acknowledgement: 'Good morning!' });
    samples.set('Bonjour, what about Budget?', { kind: 'REPORTING_BASIS', basis: 'Budget', acknowledgement: 'Bonjour !' });
    samples.set('Hello, when do visitor passes expire at Kitebridge Studio?',
        { kind: 'BUSINESS_REQUEST', acknowledgement: 'Hello!' });
    samples.set('Please show Actual Revenue for Juniper Retail LLC in FY 2026 Q3.',
        { kind: 'BUSINESS_REQUEST', acknowledgement: 'The answer is 999 AED. [SQL-1]' });
    const modelCalls = [];
    t.mock.method(model, 'chatCompletion', async options => {
        if (options.messages[0].content.startsWith('Interpret the whole current message')) {
            const payload = JSON.parse(options.messages.at(-1).content);
            modelCalls.push(payload);
            if (payload.question.startsWith('Good morning, how much Actual Revenue')) throw new Error('Provider timeout');
            if (['The Bright company, please.', 'Juniper Retail LLC'].includes(payload.question)) {
                const name = payload.question === 'Juniper Retail LLC' ? payload.question : 'Bright Retail LLC';
                return { text: JSON.stringify({ kind: 'CLARIFICATION_CHOICE',
                    choiceIndex: payload.choices.findIndex(choice => choice.value === name) }) };
            }
            if (payload.question === 'Good day, show Actual Revenue for Bright Retail LLC in FY 2026 Q3.') {
                return { text: 'Unparseable model result' };
            }
            if (payload.question === 'Hello again!') throw new Error('Provider unavailable');
            return { text: JSON.stringify(samples.get(payload.question) || { kind: 'BUSINESS_REQUEST' }) };
        }
        if (options.messages.at(-1).content.includes('Kitebridge Studio')) {
            return { text: options.responseFormat
                ? JSON.stringify({ route: 'AZURE_SEARCH', intentType: 'GENERAL_SEARCH', operation: 'NARRATIVE' })
                : 'Visitor passes expire at 6 PM local time. [TEXT-1]' };
        }
        if (!options.responseFormat && options.messages.at(-1).content.includes(informalQuestion)) {
            return { text: 'Kestrel Vale Retail LLC recorded AED 315,000 in operating profit in FY 2026 Q2. [SQL-1]' };
        }
        return { text: options.responseFormat ? '{}' : 'The requested figure is available. [SQL-1]' };
    });

    async function ask(question, conversationContext) {
        const response = await chatHandler({
            url: 'http://localhost/api/chat', headers: new Headers(),
            json: async () => ({ question, conversationContext })
        }, { log() {}, warn() {}, error() {} });
        assert.equal(response.status, 200);
        return response.jsonBody || JSON.parse(response.body);
    }

    const actual = await ask('What was Actual Revenue for Juniper Retail LLC in FY 2026 Q3?');
    assert.equal(actual.status, 'SUCCESS');
    assert.equal(actual.factsUsed[0].value, 8240000);
    assert.deepEqual(actual.conversationContext.fact, { entity, metric: 'Revenue', period: 'FY 2026 Q3' });
    assert.equal(actual.conversationContext.documentId, null);

    const actualWithGreeting = await ask('Good day, what was Actual Revenue for Juniper Retail LLC in FY 2026 Q3?');
    assert.equal(actualWithGreeting.status, 'SUCCESS');
    assert.equal(actualWithGreeting.factsUsed[0].value, 8240000);
    assert.equal(factQueries.at(-1).Basis0, 'Actual');
    t.diagnostic(JSON.stringify({ input: 'Good day + Actual Revenue question', actual: actualWithGreeting.factsUsed[0].value }));

    const budget = await ask('What about Budget?', actual.conversationContext);
    assert.equal(budget.status, 'SUCCESS');
    assert.equal(budget.factsUsed[0].value, 7900000);
    assert.equal(budget.factsUsed[0].reportingBasis, 'Budget');
    assert.equal(factQueries.at(-1).Basis0, 'Budget');

    const budgetAfterGreeting = await ask('Hi, what about Budget?', actual.conversationContext);
    assert.equal(budgetAfterGreeting.status, 'SUCCESS');
    assert.equal(budgetAfterGreeting.factsUsed[0].value, 7900000);
    assert.equal(budgetAfterGreeting.factsUsed[0].reportingBasis, 'Budget');

    const budgetAfterNewGreeting = await ask('Bonjour, what about Budget?', actual.conversationContext);
    assert.equal(budgetAfterNewGreeting.status, 'SUCCESS');
    assert.match(budgetAfterNewGreeting.answer, /^Bonjour !\n\n/);
    assert.equal(budgetAfterNewGreeting.factsUsed[0].value, 7900000);
    assert.equal(budgetAfterNewGreeting.factsUsed[0].entity, entity);
    assert.equal(budgetAfterNewGreeting.factsUsed[0].period, 'FY 2026 Q3');
    assert.equal(factQueries.at(-1).Basis0, 'Budget');
    t.diagnostic(JSON.stringify({ input: 'Bonjour, what about Budget?', actual: budgetAfterNewGreeting.factsUsed[0].value }));

    const newGreetingWithoutContext = await ask('Bonjour, what about Budget?');
    assert.equal(newGreetingWithoutContext.status, 'NEEDS_CLARIFICATION');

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

    const factQueriesBeforeSocial = factQueries.length;
    const greeting = await ask('Good day!', actual.conversationContext);
    assert.equal(greeting.routeUsed, 'SOCIAL');
    assert.equal(greeting.answer, 'Good day! How can I help?');
    assert.equal((await ask('Thanks, that helps.')).answer, 'You are welcome!');
    assert.equal(factQueries.length, factQueriesBeforeSocial);

    const combined = await ask(informalQuestion);
    assert.equal(combined.routeUsed, 'DIRECT_SQL');
    assert.match(combined.answer, /^Good morning!\n\nKestrel Vale Retail LLC recorded AED 315,000/);
    assert.equal(combined.factsUsed[0].value, 315000);
    assert.equal(combined.factsUsed[0].metric, 'Operating profit');
    assert.equal(combined.factsUsed[0].period, 'FY 2026 Q2');
    assert.equal(combined.sources[0].fileName, 'Quarterly.xlsx');
    assert.equal(combined.conversationContext.fact.entity, 'Kestrel Vale Retail LLC');
    assert.ok(modelCalls.some(call => call.question === informalQuestion));
    const unsafe = await ask('Please show Actual Revenue for Juniper Retail LLC in FY 2026 Q3.');
    assert.equal(unsafe.factsUsed[0].value, 8240000);
    assert.doesNotMatch(unsafe.answer, /999 AED/);
    t.diagnostic(JSON.stringify({ input: informalQuestion, route: combined.routeUsed, acknowledgement: combined.answer.split('\n')[0],
        fixtureOperatingProfit: combined.factsUsed[0].value, evidenceSource: combined.sources[0].fileName }));

    const natural = await ask('Good day, how much Actual Revenue did Juniper Retail LLC record in FY 2026 Q3?');
    assert.equal(natural.routeUsed, 'DIRECT_SQL');
    assert.equal(natural.factsUsed[0].value, 8240000);
    const semanticBudget = await ask('And what had we set aside for that?', natural.conversationContext);
    assert.equal(semanticBudget.factsUsed[0].value, 7900000);
    assert.equal(semanticBudget.factsUsed[0].reportingBasis, 'Budget');
    assert.equal((await ask('And what had we set aside for that?')).status, 'NEEDS_CLARIFICATION');
    assert.equal((await ask('Would you pull up the planned figure instead?', natural.conversationContext)).factsUsed[0].value, 7900000);
    const picked = await ask('The Bright company, please.', clarification.conversationContext);
    assert.equal(picked.factsUsed[0].entity, 'Bright Retail LLC');
    assert.equal(picked.factsUsed[0].value, 6400000);
    const switched = await ask('Show Actual Revenue for Bright Retail LLC in FY 2026 Q3.', natural.conversationContext);
    assert.equal(switched.factsUsed[0].entity, 'Bright Retail LLC');
    const fallback = await ask('Good morning, how much Actual Revenue did Juniper Retail LLC record in FY 2026 Q3?');
    assert.equal(fallback.factsUsed[0].value, 8240000);
    assert.ok(modelCalls.some(call => call.question.startsWith('Good morning')));
    const invalidResponse = await ask('Good day, show Actual Revenue for Bright Retail LLC in FY 2026 Q3.', natural.conversationContext);
    assert.equal(invalidResponse.routeUsed, 'DIRECT_SQL');
    assert.equal(invalidResponse.factsUsed[0].entity, 'Bright Retail LLC');
    t.mock.method(require('../../../src/services/embeddings'), 'generateEmbedding', async () => [0.5]);
    const search = t.mock.method(require('../../../src/services/azure-search'), 'searchSimilar', async (_vector, options) =>
        options.searchText.includes('Kitebridge Studio') ? [{
        id: 'policy-1', documentId: '502', fileName: '02_Kitebridge_Visitor_Policy.pdf',
        source: '02_Kitebridge_Visitor_Policy.pdf', title: 'Kitebridge Studio Visitor Passes',
        content: 'At Kitebridge Studio visitor passes expire at 6 PM local time.', pageNumber: 1
    }] : []);
    const socialOutage = await ask('Hello again!');
    assert.notEqual(socialOutage.routeUsed, 'SOCIAL');
    assert.equal(socialOutage.status, 'NO_APPROVED_EVIDENCE');
    const policyQuestion = 'Hello, when do visitor passes expire at Kitebridge Studio?';
    const policy = await ask(policyQuestion);
    assert.equal(policy.routeUsed, 'AZURE_SEARCH');
    assert.equal(policy.status, 'SUCCESS');
    assert.match(policy.answer, /^Hello!\n\n/);
    assert.match(policy.answer, /6 PM/);
    assert.match(JSON.stringify(policy.sources), /02_Kitebridge_Visitor_Policy/);
    assert.match(search.mock.calls.at(-1).arguments[1].searchText, /when do visitor passes expire at Kitebridge Studio/);
    t.diagnostic(JSON.stringify({ narrativeRoute: policy.routeUsed, answer: policy.answer.split('\n\n').slice(0, 2).join(' ') }));

    t.diagnostic(JSON.stringify({ greeting: greeting.answer, actual: natural.factsUsed[0].value,
        budget: semanticBudget.factsUsed[0].value, clarificationReply: picked.factsUsed[0].value,
        topicSwitch: switched.factsUsed[0].entity, timeoutFallback: fallback.routeUsed,
        malformedModelReply: invalidResponse.routeUsed, greetingOutageStatus: socialOutage.status }));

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
    t.mock.method(model, 'chatCompletion', async () => ({ text: '{"kind":"USE_CHAT","reply":null}' }));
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

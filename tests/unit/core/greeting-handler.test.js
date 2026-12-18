const test = require('node:test');
const assert = require('node:assert/strict');
const modelClient = require('../../../src/services/model-client');
const { interpretConversation } = require('../../../src/services/conversation-interpreter');

test('Conversation interpretation recognizes varied greetings and preserves business requests', async t => {
    const replies = new Map([
        ['Good day', 'Good day! How can I help?'],
        ['Lovely to meet you!', 'Lovely to meet you too!'],
        ['Vanakkam', 'Vanakkam!'],
        ['Bonjour', 'Bonjour !'],
        ['こんにちは', 'こんにちは！'],
        ['Thanks for your help.', 'You are welcome!']
    ]);
    t.mock.method(modelClient, 'chatCompletion', async options => {
        const { question } = JSON.parse(options.messages.at(-1).content);
        if (question === 'Network failure') throw new Error('Timeout');
        if (question === 'Bad JSON') return { text: 'invalid JSON' };
        if (question === 'Unknown basis') return { text: '{"kind":"REPORTING_BASIS","basis":"Invented"}' };
        if (question === 'Unknown choice') return { text: '{"kind":"CLARIFICATION_CHOICE","choiceIndex":99}' };
        const answer = replies.get(question);
        return { text: JSON.stringify(answer ? { kind: 'SOCIAL_ONLY', reply: answer } : { kind: 'BUSINESS_REQUEST' }) };
    });
    for (const [question, answer] of replies) {
        assert.deepEqual(await interpretConversation(question, null, 'test'), { answer });
        t.diagnostic(JSON.stringify({ question, answer }));
    }
    for (const question of [
        'Lovely to meet you! How much revenue did we record?',
        'Good day, explain the visitor policy.',
        'Network failure', 'Bad JSON', 'Unknown basis', 'Unknown choice'
    ]) {
        assert.equal(await interpretConversation(question, null, 'test'), null);
    }
});

test('Teams delegates interpretation to chat and keeps prior context after a social reply', async t => {
    const { ActivityHandler } = require('botbuilder');
    let onMessage;
    const registration = t.mock.method(ActivityHandler.prototype, 'onMessage', function (handler) {
        onMessage = handler;
        return this;
    });
    require('../../../src/functions/messages');
    registration.mock.restore();

    const conversationContext = {
        fact: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q3' }
    };
    const requests = [];
    const botModel = t.mock.method(modelClient, 'chatCompletion', async () => {
        throw new Error('Teams must not interpret the message separately');
    });
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const request = JSON.parse(options.body);
        requests.push(request);
        const result = request.question === 'Lovely to meet you!'
            ? { status: 'SUCCESS', routeUsed: 'SOCIAL', answer: 'Lovely to meet you too!' }
            : { status: 'SUCCESS', routeUsed: 'DIRECT_SQL', answer: 'Here is the answer.', conversationContext };
        return { ok: true, json: async () => result };
    });

    const send = (text, responseBody) => onMessage({
        activity: {
            type: 'message', text, channelId: 'msteams',
            conversation: { id: 'greeting-follow-up-test', tenantId: 'tenant-test' },
            from: { aadObjectId: 'user-test' }
        },
        turnState: new Map([['httpResponse', { send: value => { responseBody.value = value; } }]])
    }, async () => {});

    await send('How much Actual Revenue did Juniper Retail LLC record in FY 2026 Q3?', {});
    const socialResponse = {};
    await send('Lovely to meet you!', socialResponse);
    assert.equal(socialResponse.value.answer, 'Lovely to meet you too!');
    await send('Good day, and what had we set aside for that?', {});

    assert.equal(requests[0].conversationContext, undefined);
    assert.deepEqual(requests[1].conversationContext, conversationContext);
    assert.deepEqual(requests[2].conversationContext, conversationContext);
    assert.equal(requests[2].question, 'Good day, and what had we set aside for that?');
    assert.equal(botModel.mock.callCount(), 0);
});

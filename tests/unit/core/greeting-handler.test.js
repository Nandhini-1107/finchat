const test = require('node:test');
const assert = require('node:assert/strict');
const modelClient = require('../../../src/services/model-client');
const { isStandaloneGreeting } = require('../../../src/services/greeting-handler');

test('Standalone greeting detector rejects greetings that include a real question', () => {
    for (const greeting of ['Hi', 'Good morning!', 'Hello there.', 'السلام عليكم', 'صباح الخير']) {
        assert.equal(isStandaloneGreeting(greeting), true, greeting);
    }
    for (const question of [
        'Hi, what was Q2 revenue?',
        'Good morning, what about Budget?',
        'Hello, summarize the policy document.'
    ]) {
        assert.equal(isStandaloneGreeting(question), false, question);
    }
});

test('Teams greets directly and preserves context for a follow-up after the greeting', async t => {
    const { ActivityHandler } = require('botbuilder');
    let onMessage;
    const registration = t.mock.method(ActivityHandler.prototype, 'onMessage', function (handler) {
        onMessage = handler;
        return this;
    });
    const greetingCall = t.mock.method(modelClient, 'chatCompletion', async () => ({ text: 'Hello! How can I help you?' }));
    require('../../../src/functions/messages');
    registration.mock.restore();

    const conversationContext = {
        fact: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q3' }
    };
    const chatRequests = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        chatRequests.push(JSON.parse(options.body));
        return {
            ok: true,
            json: async () => ({ status: 'SUCCESS', answer: 'Here is the answer.', conversationContext })
        };
    });

    const send = (text, responseBody) => onMessage({
        activity: {
            type: 'message', text, channelId: 'msteams',
            conversation: { id: 'greeting-follow-up-test', tenantId: 'tenant-test' },
            from: { aadObjectId: 'user-test' }
        },
        turnState: responseBody ? new Map([['httpResponse', { send: value => { responseBody.value = value; } }]]) : new Map()
    }, async () => {});

    const greetingResponse = {};
    await send('Hi!', greetingResponse);
    assert.equal(greetingResponse.value.answer, 'Hello! How can I help you?');
    assert.equal(chatRequests.length, 0, 'standalone greeting must bypass /api/chat');
    assert.equal(greetingCall.mock.callCount(), 1);

    await send('What was Actual Revenue for Juniper Retail LLC in FY 2026 Q3?');
    assert.equal(chatRequests.length, 1);
    assert.equal(chatRequests[0].conversationContext, undefined);

    const standaloneGreetingResponse = {};
    await send('Good morning!', standaloneGreetingResponse);
    assert.equal(chatRequests.length, 1, 'standalone greeting must not call the chat backend');

    await send('Hi, what about Budget?');
    assert.equal(chatRequests.length, 2);
    assert.deepEqual(chatRequests[1].conversationContext, conversationContext,
        'standalone greeting must leave prior context intact for the next turn');
});

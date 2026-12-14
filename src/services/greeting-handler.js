const modelClient = require('./model-client');

const GREETING_SEGMENTS = [
    /^(?:hi|hello|hey|hiya|howdy|greetings)(?:\s+(?:there|everyone|all|team))?$/i,
    /^good\s+(?:morning|afternoon|evening)(?:\s+(?:everyone|all|team))?$/i,
    /^(?:how are you|how's it going|what's up)$/i,
    /^(?:مرحبا|مرحباً|أهلا|أهلًا|اهلا وسهلا|أهلا وسهلا|أهلًا وسهلًا|السلام عليكم(?: ورحمة الله وبركاته)?|وعليكم السلام|صباح الخير|مساء الخير)(?:\s+(?:جميعا|جميعًا))?$/u
];

function isStandaloneGreeting(message) {
    if (typeof message !== 'string') return false;
    const segments = message
        .trim()
        .split(/[,،;؛.!?؟]+/u)
        .map(segment => segment.replace(/^[\s:—-]+|[\s:—-]+$/gu, '').trim())
        .filter(Boolean);

    return segments.length > 0 && segments.every(segment =>
        GREETING_SEGMENTS.some(pattern => pattern.test(segment))
    );
}

async function generateGreetingResponse(message, correlationId) {
    const result = await modelClient.chatCompletion({
        messages: [
            {
                role: 'system',
                content: 'You are FinChat, a friendly assistant. Reply briefly to the greeting or social pleasantry only, in the language used by the user. Do not answer or speculate about company financials, HR policies, documents, or other business data. Do not claim to have searched or accessed company information.'
            },
            { role: 'user', content: message }
        ],
        maxTokens: 64,
        temperature: 0.4,
        jobId: correlationId
    });

    return typeof result?.text === 'string' && result.text.trim()
        ? result.text.trim()
        : 'Hello! How can I help you?';
}

module.exports = { isStandaloneGreeting, generateGreetingResponse };

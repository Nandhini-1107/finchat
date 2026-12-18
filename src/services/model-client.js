require('../utils/config');

const { OpenAI } = require('openai');
const { AppError } = require('../utils/errors');

const clients = {
    fast: null,
    strong: null
};

const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

const ARABIC_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

function isArabicText(text) {
    if (!text || typeof text !== 'string') return false;
    return ARABIC_REGEX.test(text);
}

function getGroqModel(tier = 'fast') {
    const commonModel = (
        process.env.GROQ_MODEL ||
        process.env.GROQ_CHAT_MODEL ||
        ''
    ).trim();

    if (tier === 'strong') {
        return (
            process.env.GROQ_STRONG_MODEL ||
            commonModel ||
            process.env.GROQ_FAST_MODEL ||
            ''
        ).trim();
    }

    return (
        process.env.GROQ_FAST_MODEL ||
        commonModel
    ).trim();
}

function validateModelConfiguration() {
    if (!(process.env.GROQ_API_KEY || '').trim()) {
        throw new AppError('Groq configuration missing: set GROQ_API_KEY.', 500);
    }

    if (!getGroqModel('fast')) {
        throw new AppError(
            'Groq model missing: set GROQ_MODEL or GROQ_FAST_MODEL.',
            500
        );
    }

    if (!getGroqModel('strong')) {
        throw new AppError(
            'Groq strong model missing: set GROQ_MODEL or GROQ_STRONG_MODEL.',
            500
        );
    }

    return true;
}

function getClient(tier = 'fast') {
    const selectedTier = tier === 'strong' ? 'strong' : 'fast';
    const apiKey = (process.env.GROQ_API_KEY || '').trim();
    const model = getGroqModel(selectedTier);

    if (!apiKey) {
        throw new AppError('GROQ_API_KEY is missing.', 500);
    }

    if (!model) {
        throw new AppError(
            `Groq model is missing for the "${selectedTier}" tier.`,
            500
        );
    }

    if (!clients[selectedTier]) {
        const timeoutSeconds = Number(process.env.LLM_TIMEOUT_SECONDS || 30);

        clients[selectedTier] = new OpenAI({
            apiKey,
            baseURL: process.env.GROQ_BASE_URL || GROQ_BASE_URL,
            maxRetries: 2,
            timeout: (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
                ? timeoutSeconds
                : 30) * 1000
        });
    }

    return {
        client: clients[selectedTier],
        model,
        provider: 'groq',
        tier: selectedTier
    };
}

function getActiveModelInfo(tier = 'fast') {
    const { model, provider } = getClient(tier);
    return { model, provider };
}

async function chatCompletion({
    messages,
    maxTokens,
    temperature,
    responseFormat,
    timeoutMs,
    signal,
    jobId,
    correlationId,
    tier = 'fast'
}) {
    if (!Array.isArray(messages) || messages.length === 0) {
        throw new AppError(
            'Messages array is required for chat completion.',
            400
        );
    }

    const { client, model, provider, tier: selectedTier } = getClient(tier);
    const activeJobId = jobId || correlationId || null;
    const jobTag = activeJobId ? `[Job: ${activeJobId}] ` : '';

    console.log(
        `${jobTag}[LLM Selection] Model="${model}" (Provider: ${provider}, Tier: ${selectedTier})`
    );

    const requestOptions = Number.isInteger(timeoutMs) || signal
        ? { ...(Number.isInteger(timeoutMs) && { timeout: timeoutMs }), ...(signal && { signal }) }
        : undefined;

    const payload = {
        model,
        messages,
        max_tokens: Number(maxTokens || process.env.LLM_MAX_TOKENS || 4096),
        temperature: Number(
            temperature !== undefined
                ? temperature
                : (process.env.LLM_TEMPERATURE || 0.1)
        )
    };

    if (responseFormat) {
        payload.response_format = responseFormat;
    }

    try {
        const response = await client.chat.completions.create(
            payload,
            requestOptions
        );

        const inputTokens = response.usage?.prompt_tokens || 0;
        const outputTokens = response.usage?.completion_tokens || 0;
        const totalTokens =
            response.usage?.total_tokens ||
            inputTokens + outputTokens;

        console.log(
            `${jobTag}[TokenUsage] Provider: ${provider} | Model: ${model} | Tier: ${selectedTier} | Input Tokens: ${inputTokens} | Output Tokens: ${outputTokens} | Total Tokens: ${totalTokens}`
        );

        return {
            text: response.choices?.[0]?.message?.content || '',
            choices: response.choices,
            provider,
            model,
            tier: selectedTier,
            jobId: activeJobId,
            usage: {
                inputTokens,
                outputTokens,
                totalTokens
            },
            raw: response
        };
    } catch (err) {
        throw new AppError(
            `LLM call failed (groq/${model}): ${err.message}`,
            502
        );
    }
}

function resetModelClients() {
    clients.fast = null;
    clients.strong = null;
}

module.exports = {
    chatCompletion,
    getClient,
    getActiveModelInfo,
    resetModelClients,
    validateModelConfiguration,
    isArabicText
};
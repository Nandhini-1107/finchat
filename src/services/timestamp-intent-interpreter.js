'use strict';

const modelClient = require('./model-client');
const { rules } = require('./timestamp-intent-catalog');

const fields = ['sourceCreated', 'sourceModified', 'processingStarted', 'processingFinished', 'processingDuration'];
const special = ['sourceAge', 'modificationAge', 'modifiedBeforeCreated', 'modifiedAfterCreated',
    'latestVersion', 'completeHistory', 'uploadReceived'];
const allowed = new Set([...fields, ...special]);

function validateTimestampInterpretation(raw, question, documentId, existing) {
    if (!raw || !Array.isArray(raw.operations) || raw.operations.length < 1 || raw.operations.length > fields.length ||
        raw.operations.some(operation => !allowed.has(operation))) return null;
    const ops = [...new Set(raw.operations)];
    const selected = existing?.timestampType;
    const combined = [...new Set([...(selected && selected !== 'all' ? [selected].flat() : []), ...ops])];
    if (combined.length > 1 && combined.some(op => !fields.includes(op))) return null;
    const timestampType = combined.length === 1 ? combined[0] : combined;
    if (existing?.fileName) return { ...existing, timestampType };
    const target = typeof raw.fileName === 'string' ? raw.fileName.trim() : '';
    if (target && (!/^[^<>:"/\\|?*\r\n]{1,250}\.(?:xlsx?|pdf)$/i.test(target) ||
        !question.toLowerCase().includes(target.toLowerCase()))) return null;
    if (target) return { documentId, fileName: target, timestampType };
    return documentId ? { documentId, timestampType } : { needsFileClarification: true, timestampType };
}

async function interpretTimestampFallback(question, documentId, existing, jobId) {
    if (process.env.TIMESTAMP_LLM_FALLBACK_ENABLED?.toLowerCase() === 'false') return null;
    const explicitFile = /\.(?:xlsx?|pdf)\b/i.test(question);
    const timestampQuestion = /^(?:when|how (?:long|old|recently|much time)|what (?:date|time)|on what date)\b/i.test(question);
    const combined = /\band\s+(?:when|what|how)\b/i.test(question);
    if (!(explicitFile || rules.fileReference.test(question) || documentId) ||
        !(timestampQuestion || combined) ||
        (existing && (Array.isArray(existing.timestampType) ||
            (existing.timestampType !== 'all' && !combined) || rules.metadata.test(question)))) return null;
    try {
        const response = await modelClient.chatCompletion({
            jobId, temperature: 0, maxTokens: 120, timeoutMs: 2500,
            responseFormat: { type: 'json_object' },
            messages: [
                { role: 'system', content: `Identify file timestamp metadata operations only. Return JSON with operations and fileName. Supported operations: ${[...allowed].join(', ')}. Distinguish upload, source creation, source modification and processing timestamps. Include all requested operations. Copy only a literal filename with extension from the question or set fileName to null. For business, document content, or unrelated requests, return an empty operations array. Never infer a filename or timestamp.` },
                { role: 'user', content: question }
            ]
        });
        return validateTimestampInterpretation(JSON.parse(response.text), question, documentId, existing);
    } catch {
        return null;
    }
}

module.exports = { interpretTimestampFallback, validateTimestampInterpretation };

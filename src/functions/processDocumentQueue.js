const { resolveTimerSchedule } = require('../utils/config');
const { app } = require('@azure/functions');
const { processDocumentIngestion } = require('../services/ingestion-pipeline');
const { startFileAttempt, updateFileAttempt } = require('../services/file-processing-history');
const { ValidationError, toErrorResponse } = require('../utils/errors');
const {
    runSharePointQueueCycle,
    isQueueCycleRunning,
    createBackgroundLogger
} = require('../services/sharepoint-queue-runner');

const timerSchedule = resolveTimerSchedule('DOCUMENT_QUEUE_CRON');

function getRequestParam(request, jsonBody, key) {
    if (request?.query) {
        if (typeof request.query.get === 'function') {
            const qVal = request.query.get(key);
            if (qVal !== null && qVal !== undefined && qVal !== '') return qVal;
        } else if (request.query[key] !== undefined && request.query[key] !== null && request.query[key] !== '') {
            return request.query[key];
        }
    }
    if (jsonBody && jsonBody[key] !== undefined && jsonBody[key] !== null && jsonBody[key] !== '') {
        return jsonBody[key];
    }
    return null;
}

function parseBoolFlag(val) {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val === 1;
    if (typeof val === 'string') {
        const norm = val.trim().toLowerCase();
        return norm === 'true' || norm === '1';
    }
    return false;
}

async function triggerSharepointQueueHandler(request, context, testOptions = {}) {
    const correlationId = `sp-api-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const runner = testOptions.runSharePointQueueCycle || runSharePointQueueCycle;
    const checkRunning = testOptions.isQueueCycleRunning || isQueueCycleRunning;

    context?.log?.(`[QueueAPI] [${correlationId}] Manual SharePoint queue ingestion triggered via HTTP POST.`);

    try {
        const jsonBody = (request && typeof request.json === 'function')
            ? (await request.json().catch(() => ({})) || {})
            : {};

        const rawMaxItems = getRequestParam(request, jsonBody, 'maxItems');
        let maxItems = null;
        if (rawMaxItems !== null) {
            const parsed = Number(rawMaxItems);
            if (!Number.isInteger(parsed) || parsed <= 0) {
                throw new ValidationError('Parameter "maxItems" must be a positive integer.');
            }
            maxItems = parsed;
        }

        const itemId = getRequestParam(request, jsonBody, 'itemId');
        const dryRun = parseBoolFlag(getRequestParam(request, jsonBody, 'dryRun'));
        const isAsync = parseBoolFlag(getRequestParam(request, jsonBody, 'async'));

        if (isAsync && !dryRun) {
            if (checkRunning()) {
                return {
                    status: 409,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        status: 'AlreadyRunning',
                        message: 'A SharePoint queue ingestion cycle is already running on this instance.',
                        correlationId
                    })
                };
            }

            const bgLogger = createBackgroundLogger(correlationId);
            runner(bgLogger, {
                correlationId,
                triggerSource: 'HTTP-Async',
                maxItems,
                itemId,
                dryRun: false,
                throwOnFatal: false,
                deps: testOptions.deps
            }).catch(err => {
                bgLogger.error(`[QueueAPI] Background SharePoint queue ingestion failed: ${err.message}`);
            });

            return {
                status: 202,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status: 'Accepted',
                    message: 'SharePoint queue ingestion cycle started asynchronously.',
                    maxItems,
                    itemId,
                    correlationId
                })
            };
        }

        const summary = await runner(context, {
            correlationId,
            triggerSource: dryRun ? 'HTTP-DryRun' : 'HTTP',
            maxItems,
            itemId,
            dryRun,
            throwOnFatal: true,
            deps: testOptions.deps
        });

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(summary)
        };
    } catch (err) {
        if (err?.statusCode === 409 || err?.code === 'QueueCycleAlreadyRunning') {
            return {
                status: 409,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status: 'AlreadyRunning',
                    message: err.message,
                    correlationId
                })
            };
        }
        return toErrorResponse(err, correlationId);
    }
}

// 1. Scheduled Timer Trigger: Polls SharePoint queue list on DOCUMENT_QUEUE_CRON
app.timer('processDocumentQueue', {
    schedule: timerSchedule,
    handler: async (myTimer, context) => {
        const timeStamp = new Date().toISOString();
        context.log(`[QueueProcessor] Scheduled Timer triggered at: ${timeStamp}`);

        if (myTimer?.isPastDue) {
            context.log('[QueueProcessor] Notice: Timer schedule is running past due.');
        }

        if (isQueueCycleRunning()) {
            context.log('[QueueProcessor] Skipping timer tick because a SharePoint queue cycle is already running.');
            return;
        }

        try {
            await runSharePointQueueCycle(context, {
                triggerSource: 'Timer',
                throwOnFatal: false
            });
        } catch (err) {
            if (err?.code === 'QueueCycleAlreadyRunning') {
                context.log(`[QueueProcessor] Skipping overlapping timer tick: ${err.message}`);
                return;
            }
            context.error(`[QueueProcessorError] Timer invocation error: ${err.message}`);
        }
    }
});

// 2. On-Demand HTTP Trigger: Downloads and ingests all pending files from SharePoint queue
app.http('triggerSharepointQueueIngest', {
    methods: ['POST'],
    authLevel: 'function',
    route: 'sharepoint/ingest-queue',
    handler: triggerSharepointQueueHandler
});

/**
 * Storage Queue Trigger for Asynchronous Ingestion (WP15 & Architecture Rule B):
 * Decouples HTTP 202 acceptance from long-running document ingestion.
 * Enforces poison message handling after 5 dequeues.
 */
app.storageQueue('processIngestionQueue', {
    queueName: 'finchat-ingestion-queue',
    connection: 'AzureWebJobsStorage',
    handler: async (queueItem, context) => {
        const dequeueCount = Number(context?.triggerMetadata?.dequeueCount || 1);
        const item = typeof queueItem === 'string' ? JSON.parse(queueItem) : queueItem;
        const correlationId = item.correlationId || `queue-${Date.now()}`;
        context.log(`[QueueTrigger] [${correlationId}] Dequeued job for DocumentId=${item.documentId} ("${item.fileName}"). DequeueCount=${dequeueCount}`);

        // Poison queue rule: after 5 dequeues, quarantine and mark Failed
        if (dequeueCount >= 5) {
            const attemptId = await startFileAttempt({ ...item, correlationId }, context);
            await updateFileAttempt(attemptId, {
                documentId: item.documentId, status: 'Failed', error: 'Poison message quarantined after 5 failed dequeues.'
            }, context);
            context.error(`[QueueTrigger] [${correlationId}] POISON MESSAGE DETECTED: DequeueCount=${dequeueCount} reached cap of 5. Quarantining DocumentId=${item.documentId}.`);
            if (item.documentId) {
                const { updateDocumentStatus } = require('../services/sql');
                await updateDocumentStatus(item.documentId, 'Failed', 'Poison message quarantined after 5 failed dequeues.').catch(() => null);
            }
            return;
        }

        try {
            await processDocumentIngestion({
                fileBuffer: item.fileBuffer ? Buffer.from(item.fileBuffer, 'base64') : null,
                fileName: item.fileName,
                sourceType: item.sourceType || 'ManualUpload',
                authorityRank: item.authorityRank || 4,
                allowedUserGroups: item.allowedUserGroups || null,
                createdDate: item.createdDate,
                modifiedDate: item.modifiedDate,
                sharePointFileId: item.sharePointFileId,
                fileVersion: item.fileVersion,
                correlationId,
                context,
                existingDocumentId: item.documentId,
                existingRunId: item.runId
            });
            context.log(`[QueueTrigger] [${correlationId}] Successfully processed DocumentId=${item.documentId}.`);
        } catch (err) {
            context.error(`[QueueTrigger] [${correlationId}] Ingestion failed on attempt ${dequeueCount}: ${err.message}`);
            throw err; // Re-throw so Azure Functions Storage Queue runtime retries or moves to poison queue
        }
    }
});

module.exports = {
    documentQueueSchedule: timerSchedule,
    triggerSharepointQueueHandler
};

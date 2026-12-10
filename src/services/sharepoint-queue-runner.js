const {
    readPendingQueueItems,
    downloadDriveItemBuffer,
    updateQueueItemStatus
} = require('./sharepoint-queue');
const { processDocumentIngestion } = require('./ingestion-pipeline');
const { startFileAttempt, updateFileAttempt } = require('./file-processing-history');
const { resolveDocumentKey, resolveQueueKey, blankToNull } = require('./search-document');
const {
    startIngestionRun,
    updateIngestionRunProgress,
    completeIngestionRun
} = require('./sql');

const DEFAULT_CONCURRENCY_LIMIT = 3;

let activeCycleId = null;

function isQueueCycleRunning() {
    return activeCycleId !== null;
}

/**
 * Creates a background-safe logger detached from the HTTP invocation context.
 * Prevents Azure Functions warnings when logging after an HTTP 202 response returns.
 */
function createBackgroundLogger(correlationId) {
    const ts = () => new Date().toISOString();
    return {
        log: (msg) => console.log(`[${ts()}] [${correlationId}] ${msg}`),
        warn: (msg) => console.warn(`[${ts()}] [${correlationId}] [WARN] ${msg}`),
        error: (msg) => console.error(`[${ts()}] [${correlationId}] [ERROR] ${msg}`),
        info: (msg) => console.info(`[${ts()}] [${correlationId}] ${msg}`)
    };
}

/**
 * Executes a single SharePoint queue ingestion cycle:
 * reads Pending items from SharePoint, locks each as Processing,
 * downloads file bytes, runs processDocumentIngestion(), and updates SharePoint + SQL.
 */
async function runSharePointQueueCycle(context = console, options = {}) {
    const startedAt = Date.now();
    const triggerSource = options.triggerSource || 'Timer';
    const correlationId = options.correlationId || `sp-cycle-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const dryRun = Boolean(options.dryRun);
    const maxItems = options.maxItems !== undefined && options.maxItems !== null
        ? Number(options.maxItems)
        : null;
    const itemIdFilter = options.itemId !== undefined && options.itemId !== null && String(options.itemId).trim() !== ''
        ? String(options.itemId).trim()
        : null;
    const concurrency = Number.isInteger(options.concurrency) && options.concurrency > 0
        ? options.concurrency
        : DEFAULT_CONCURRENCY_LIMIT;
    const throwOnFatal = Boolean(options.throwOnFatal);

    const deps = {
        readPendingQueueItems,
        downloadDriveItemBuffer,
        updateQueueItemStatus,
        processDocumentIngestion,
        startFileAttempt,
        updateFileAttempt,
        startIngestionRun,
        updateIngestionRunProgress,
        completeIngestionRun,
        ...(options.deps || {})
    };

    const log = (msg) => (context?.log ? context.log(msg) : console.log(msg));
    const warn = (msg) => (context?.warn ? context.warn(msg) : console.warn(msg));
    const errorLog = (msg) => (context?.error ? context.error(msg) : console.error(msg));

    if (!dryRun && activeCycleId !== null) {
        const conflictErr = new Error(
            `SharePoint queue ingestion cycle is already running (ActiveCorrelationId=${activeCycleId}).`
        );
        conflictErr.statusCode = 409;
        conflictErr.code = 'QueueCycleAlreadyRunning';
        throw conflictErr;
    }

    if (!dryRun) {
        activeCycleId = correlationId;
    }

    let processedCount = 0;
    let failedCount = 0;
    let batchRunId = null;
    const errors = [];
    const itemResults = [];

    try {
        // 1. Fetch pending document records from SharePoint queue list
        const queueData = await deps.readPendingQueueItems(context);
        const { graphClient, siteId, listId, items } = queueData || {};
        const allPending = Array.isArray(items) ? items : [];

        let selectedItems = allPending;
        if (itemIdFilter !== null) {
            selectedItems = selectedItems.filter(record => String(record.id) === itemIdFilter);
        }
        if (maxItems !== null && Number.isFinite(maxItems) && maxItems > 0) {
            selectedItems = selectedItems.slice(0, maxItems);
        }

        log(`[QueueProcessor] [${triggerSource}] Found ${allPending.length} pending record(s) in SharePoint queue list (selected=${selectedItems.length}).`);

        if (dryRun) {
            return {
                status: 'DryRun',
                triggerSource,
                runId: null,
                totalFound: allPending.length,
                selectedCount: selectedItems.length,
                processedCount: 0,
                failedCount: 0,
                items: selectedItems.map(r => ({
                    id: r.id,
                    fileName: r.FileName,
                    authorityRank: r.AuthorityRank || 4,
                    processingStatus: r.ProcessingStatus || 'Pending'
                })),
                errors: [],
                durationMs: Date.now() - startedAt,
                correlationId
            };
        }

        if (selectedItems.length === 0) {
            log('[QueueProcessor] No pending documents to ingest.');
            return {
                status: 'NoPendingItems',
                triggerSource,
                runId: null,
                totalFound: allPending.length,
                selectedCount: 0,
                processedCount: 0,
                failedCount: 0,
                items: [],
                errors: [],
                durationMs: Date.now() - startedAt,
                correlationId
            };
        }

        // 2. Start consolidated Ingestion Run in Azure SQL outside the loop
        try {
            batchRunId = await deps.startIngestionRun(selectedItems.length);
            log(`[QueueProcessor] Initialized batch IngestionRun ID=${batchRunId} for ${selectedItems.length} file(s).`);
        } catch (runErr) {
            warn(`[QueueProcessor] Failed to register IngestionRun in SQL: ${runErr.message}`);
        }

        // 3. Worker task for individual document processing
        async function processRecord(record, index) {
            const itemCorrelationId = `sp-ingest-${Date.now()}-${record.id}`;
            const attemptId = await deps.startFileAttempt({
                fileName: record.FileName,
                sourceType: 'SharePoint',
                allowedUserGroups: record.AllowedUserGroups,
                correlationId: itemCorrelationId,
                driveId: record.DriveId,
                sharePointFileId: record.SharePointFileId || record.DriveItemId,
                fileVersion: record.FileVersion,
                createdDate: record.SourceCreatedDate,
                modifiedDate: record.SourceModifiedDate
            }, context);
            log(
                `[QueueProcessor] [Item ${index + 1}/${selectedItems.length}] ` +
                `FileName: "${record.FileName}", ` +
                `DriveId: "${record.DriveId}", ` +
                `ItemId: "${record.DriveItemId}", ` +
                `Rank: ${record.AuthorityRank || 4}`
            );

            try {
                // Step 0: Immediate Concurrency Lock -> 'Processing'
                await deps.updateQueueItemStatus(graphClient, siteId, listId, record.id, 'Processing');
                log(`[QueueProcessor] Item ${record.id} locked as "Processing".`);

                // Step 0B: Validate required metadata
                if (!record.DriveId || !record.DriveItemId) {
                    throw new Error('Queue item is missing required DriveId or DriveItemId from SharePoint.');
                }
                if (!record.FileName || !record.FileName.trim()) {
                    throw new Error('Queue item has an empty or missing FileName.');
                }

                // Validate & sanitize Authority Rank (1 to 4)
                let authorityRank = Number(record.AuthorityRank);
                if (isNaN(authorityRank) || authorityRank < 1 || authorityRank > 4) {
                    authorityRank = 4;
                }

                // Step A: Download binary file content from SharePoint Drive
                log(`[QueueProcessor] Downloading binary buffer from SharePoint DriveItem ${record.DriveItemId}...`);
                const fileBuffer = await deps.downloadDriveItemBuffer(graphClient, record.DriveId, record.DriveItemId);
                log(`[QueueProcessor] Downloaded ${(fileBuffer.length / 1024).toFixed(1)} KB for "${record.FileName}".`);

                const createdByEmail = blankToNull(record.CreatedByEmail) || blankToNull(record.AuthorEmail);
                const createdByName = blankToNull(record.CreatedByName) || blankToNull(record.AuthorName);
                const createdByUserId = blankToNull(record.CreatedByUserId);
                const modifiedByEmail = blankToNull(record.ModifiedByEmail) || blankToNull(record.EditorEmail) || createdByEmail;
                const modifiedByName = blankToNull(record.ModifiedByName) || blankToNull(record.EditorName) || createdByName;
                const modifiedByUserId = blankToNull(record.ModifiedByUserId) || createdByUserId;
                const uploaderEmail = blankToNull(record.UploaderEmail) || modifiedByEmail || createdByEmail;

                // Step B: Run 10-step enterprise ingestion pipeline (linked to batchRunId)
                const ingestionResult = await deps.processDocumentIngestion({
                    fileBuffer,
                    fileName: record.FileName,
                    fileAttemptId: attemptId,
                    sourceType: 'SharePoint',
                    authorityRank,
                    allowedUserGroups: record.AllowedUserGroups || null,
                    correlationId: itemCorrelationId,
                    context,
                    existingRunId: batchRunId,
                    documentKey: resolveDocumentKey(record),
                    queueKey: resolveQueueKey(record),
                    fileLink: blankToNull(record.FileLink),
                    sharePointFileId: blankToNull(record.SharePointFileId) || blankToNull(record.DriveItemId),
                    fileVersion: blankToNull(record.FileVersion),
                    department: blankToNull(record.CreatedByDepartment) || blankToNull(record.ModifiedByDepartment),
                    jobTitle: blankToNull(record.CreatedByJobTitle) || blankToNull(record.ModifiedByJobTitle),
                    modifiedDate: blankToNull(record.ModifiedDate),
                    createdByEmail,
                    createdByName,
                    createdByUserId,
                    modifiedByEmail,
                    modifiedByName,
                    modifiedByUserId,
                    uploaderEmail,
                    modifiedUserEmail: uploaderEmail
                });

                // Step C: Update SharePoint Queue List Item status to 'Processed'
                await deps.updateQueueItemStatus(graphClient, siteId, listId, record.id, 'Processed', '');
                log(`[QueueProcessor] SharePoint List Item ${record.id} marked as "Processed" (DocumentId=${ingestionResult?.documentId}).`);
                processedCount++;
                itemResults.push({
                    id: record.id,
                    fileName: record.FileName,
                    status: 'Processed',
                    documentId: ingestionResult?.documentId ?? null,
                    ingestionStatus: ingestionResult?.status || 'success'
                });

                // Step D: Dynamically update IngestionRun progress in Azure SQL
                if (batchRunId) {
                    await deps.updateIngestionRunProgress(batchRunId, true).catch(e => {
                        warn(`[QueueProcessor] Failed to update IngestionRun progress (success): ${e.message}`);
                    });
                }

            } catch (itemErr) {
                await deps.updateFileAttempt(attemptId, { status: 'Failed', error: itemErr }, context);
                errorLog(`[QueueProcessor] Failed processing SharePoint file "${record.FileName}" (Item ${record.id}): ${itemErr.message}`);
                if (itemErr.stack) {
                    errorLog(`[QueueProcessor] Item error stack trace: ${itemErr.stack}`);
                }

                // Update SharePoint List Item status to 'Failed' with truncated error summary
                await deps.updateQueueItemStatus(graphClient, siteId, listId, record.id, 'Failed', itemErr.message).catch(e => {
                    errorLog(`[QueueProcessor] Failed to update item status in SharePoint: ${e.message}`);
                });

                failedCount++;
                errors.push(`${record.FileName}: ${itemErr.message}`);
                itemResults.push({
                    id: record.id,
                    fileName: record.FileName,
                    status: 'Failed',
                    documentId: null,
                    error: itemErr.message
                });

                // Step D: Dynamically update IngestionRun progress in Azure SQL
                if (batchRunId) {
                    await deps.updateIngestionRunProgress(batchRunId, false, `${record.FileName}: ${itemErr.message}`).catch(e => {
                        warn(`[QueueProcessor] Failed to update IngestionRun progress (failure): ${e.message}`);
                    });
                }
            }
        }

        // 4. Launch concurrent async worker pool
        let cursor = 0;
        const poolSize = Math.min(concurrency, selectedItems.length);
        log(`[QueueProcessor] Spawning worker pool: ${poolSize} concurrent worker(s) for ${selectedItems.length} file(s)...`);

        const workers = Array.from({ length: poolSize }, async () => {
            while (cursor < selectedItems.length) {
                const currentIndex = cursor++;
                await processRecord(selectedItems[currentIndex], currentIndex);
            }
        });

        await Promise.all(workers);

        // 5. Finalize batch IngestionRun status in Azure SQL
        const overallStatus = failedCount === 0
            ? 'Succeeded'
            : (processedCount === 0 ? 'Failed' : 'CompletedWithErrors');

        if (batchRunId) {
            const summary = errors.length > 0 ? errors.slice(0, 5).join(' | ') : null;
            await deps.completeIngestionRun(batchRunId, processedCount, failedCount, overallStatus, summary).catch(e => {
                warn(`[QueueProcessor] Failed to complete IngestionRun in SQL: ${e.message}`);
            });
        }

        log(`[QueueProcessor] Queue cycle finished. Succeeded=${processedCount}, Failed=${failedCount}.`);

        return {
            status: overallStatus,
            triggerSource,
            runId: batchRunId,
            totalFound: allPending.length,
            selectedCount: selectedItems.length,
            processedCount,
            failedCount,
            items: itemResults,
            errors,
            durationMs: Date.now() - startedAt,
            correlationId
        };

    } catch (error) {
        errorLog(`[QueueProcessorError] Queue processing cycle failed: ${error.message}`);
        if (batchRunId) {
            await deps.completeIngestionRun(batchRunId, processedCount, failedCount, 'Failed', error.message).catch(() => null);
        }

        if (throwOnFatal) {
            throw error;
        }

        return {
            status: 'Failed',
            triggerSource,
            runId: batchRunId,
            totalFound: 0,
            selectedCount: 0,
            processedCount,
            failedCount,
            items: itemResults,
            errors: [...errors, error.message],
            durationMs: Date.now() - startedAt,
            correlationId
        };
    } finally {
        if (!dryRun && activeCycleId === correlationId) {
            activeCycleId = null;
        }
    }
}

module.exports = {
    runSharePointQueueCycle,
    isQueueCycleRunning,
    createBackgroundLogger,
    DEFAULT_CONCURRENCY_LIMIT
};

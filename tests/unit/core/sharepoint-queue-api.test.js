const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
    runSharePointQueueCycle,
    isQueueCycleRunning
} = require('../../../src/services/sharepoint-queue-runner');
const {
    triggerSharepointQueueHandler,
    documentQueueSchedule
} = require('../../../src/functions/processDocumentQueue');

function createMockContext() {
    const logs = [];
    return {
        logs,
        log: (m) => logs.push(String(m)),
        warn: (m) => logs.push(String(m)),
        error: (m) => logs.push(String(m))
    };
}

function createSamplePendingItems() {
    return [
        {
            id: '101',
            FileName: 'Q1_Report.pdf',
            DriveId: 'drive-1',
            DriveItemId: 'item-1',
            AuthorityRank: 1,
            ProcessingStatus: 'Pending',
            AllowedUserGroups: 'Finance',
            DocumentKey: 'doc-key-1',
            QueueKey: 'queue-key-1',
            FileLink: 'https://contoso.sharepoint.com/sites/fin/Shared%20Documents/Q1_Report.pdf',
            CreatedByDepartment: 'Finance',
            CreatedByJobTitle: 'Controller',
            ModifiedDate: '2026-11-01T10:00:00Z'
        },
        {
            id: '102',
            FileName: 'Q2_Report.xlsx',
            DriveId: 'drive-1',
            DriveItemId: 'item-2',
            AuthorityRank: 2,
            ProcessingStatus: 'Pending',
            AllowedUserGroups: null
        }
    ];
}

test('SharePoint Queue Ingestion Cron & On-Demand API', async (t) => {

    await t.test('1. Registration contract: processDocumentQueue.js wires timer, HTTP API, and storageQueue', () => {
        const filePath = path.resolve(__dirname, '../../../src/functions/processDocumentQueue.js');
        const content = fs.readFileSync(filePath, 'utf8');

        assert.ok(content.includes("app.timer('processDocumentQueue'"), 'Must register processDocumentQueue timer');
        assert.ok(content.includes("app.http('triggerSharepointQueueIngest'"), 'Must register triggerSharepointQueueIngest HTTP endpoint');
        assert.ok(content.includes("route: 'sharepoint/ingest-queue'"), 'HTTP endpoint must use route sharepoint/ingest-queue');
        assert.ok(content.includes("authLevel: 'function'"), 'HTTP endpoint must require function authLevel');
        assert.ok(content.includes("app.storageQueue('processIngestionQueue'"), 'Must preserve processIngestionQueue storageQueue');
        assert.equal(documentQueueSchedule, process.env.DOCUMENT_QUEUE_CRON || '0 */30 * * * *');
    });

    await t.test('2. Dry-run mode returns pending items without locking or ingesting', async () => {
        const statusUpdates = [];
        let ingestCalls = 0;

        const req = {
            query: new Map([['dryRun', 'true']]),
            json: async () => ({})
        };

        const res = await triggerSharepointQueueHandler(req, createMockContext(), {
            deps: {
                readPendingQueueItems: async () => ({
                    graphClient: {},
                    siteId: 'site-1',
                    listId: 'list-1',
                    items: createSamplePendingItems()
                }),
                updateQueueItemStatus: async (...args) => { statusUpdates.push(args); },
                processDocumentIngestion: async () => { ingestCalls++; return { documentId: 1 }; }
            }
        });

        assert.equal(res.status, 200);
        const body = JSON.parse(res.body);
        assert.equal(body.status, 'DryRun');
        assert.equal(body.totalFound, 2);
        assert.equal(body.selectedCount, 2);
        assert.equal(body.items.length, 2);
        assert.equal(statusUpdates.length, 0);
        assert.equal(ingestCalls, 0);
    });

    await t.test('3. Synchronous HTTP trigger downloads all pending SharePoint files and ingests them', async () => {
        const statusTransitions = [];
        const ingestedPayloads = [];
        const runEvents = [];

        const req = {
            query: new Map(),
            json: async () => ({})
        };

        const res = await triggerSharepointQueueHandler(req, createMockContext(), {
            deps: {
                readPendingQueueItems: async () => ({
                    graphClient: { mock: true },
                    siteId: 'site-1',
                    listId: 'list-1',
                    items: createSamplePendingItems()
                }),
                startIngestionRun: async (count) => {
                    runEvents.push({ type: 'start', count });
                    return 77;
                },
                updateQueueItemStatus: async (_gc, _s, _l, itemId, status, errMsg) => {
                    statusTransitions.push({ itemId, status, errMsg });
                },
                downloadDriveItemBuffer: async (_gc, _driveId, itemId) => Buffer.from(`bytes-${itemId}`),
                processDocumentIngestion: async (payload) => {
                    ingestedPayloads.push(payload);
                    return { status: 'success', documentId: Number(payload.fileName.startsWith('Q1') ? 501 : 502) };
                },
                updateIngestionRunProgress: async (runId, ok) => {
                    runEvents.push({ type: 'progress', runId, ok });
                },
                completeIngestionRun: async (runId, okCount, failCount, status) => {
                    runEvents.push({ type: 'complete', runId, okCount, failCount, status });
                }
            }
        });

        assert.equal(res.status, 200);
        const body = JSON.parse(res.body);
        assert.equal(body.status, 'Succeeded');
        assert.equal(body.runId, 77);
        assert.equal(body.totalFound, 2);
        assert.equal(body.selectedCount, 2);
        assert.equal(body.processedCount, 2);
        assert.equal(body.failedCount, 0);
        assert.equal(ingestedPayloads.length, 2);
        assert.equal(ingestedPayloads[0].sourceType, 'SharePoint');
        assert.ok(statusTransitions.some(t => t.itemId === '101' && t.status === 'Processing'));
        assert.ok(statusTransitions.some(t => t.itemId === '101' && t.status === 'Processed'));
        assert.ok(statusTransitions.some(t => t.itemId === '102' && t.status === 'Processed'));
        assert.deepEqual(runEvents.at(-1), { type: 'complete', runId: 77, okCount: 2, failCount: 0, status: 'Succeeded' });
        assert.equal(isQueueCycleRunning(), false);
    });

    await t.test('4. Item download/ingestion failure marks failed item and continues remaining items', async () => {
        const statusTransitions = [];

        const res = await runSharePointQueueCycle(createMockContext(), {
            triggerSource: 'Timer',
            deps: {
                readPendingQueueItems: async () => ({
                    graphClient: {},
                    siteId: 'site-1',
                    listId: 'list-1',
                    items: createSamplePendingItems()
                }),
                startIngestionRun: async () => 88,
                updateQueueItemStatus: async (_gc, _s, _l, itemId, status, errMsg) => {
                    statusTransitions.push({ itemId, status, errMsg });
                },
                downloadDriveItemBuffer: async (_gc, _d, driveItemId) => {
                    if (driveItemId === 'item-1') throw new Error('SharePoint file not found (404)');
                    return Buffer.from('excel-bytes');
                },
                processDocumentIngestion: async () => ({ status: 'success', documentId: 602 }),
                updateIngestionRunProgress: async () => {},
                completeIngestionRun: async () => {}
            }
        });

        assert.equal(res.status, 'CompletedWithErrors');
        assert.equal(res.processedCount, 1);
        assert.equal(res.failedCount, 1);
        assert.equal(res.errors.length, 1);
        assert.ok(statusTransitions.some(t => t.itemId === '101' && t.status === 'Failed' && /404/.test(t.errMsg)));
        assert.ok(statusTransitions.some(t => t.itemId === '102' && t.status === 'Processed'));
    });

    await t.test('5. Supports maxItems, itemId filtering, and rejects invalid maxItems with 400', async () => {
        const badRes = await triggerSharepointQueueHandler(
            { query: new Map([['maxItems', '0']]) },
            createMockContext()
        );
        assert.equal(badRes.status, 400);

        const filteredRes = await triggerSharepointQueueHandler(
            { query: new Map([['itemId', '102'], ['dryRun', 'true']]) },
            createMockContext(),
            {
                deps: {
                    readPendingQueueItems: async () => ({
                        graphClient: {},
                        siteId: 'site-1',
                        listId: 'list-1',
                        items: createSamplePendingItems()
                    })
                }
            }
        );
        assert.equal(filteredRes.status, 200);
        const body = JSON.parse(filteredRes.body);
        assert.equal(body.totalFound, 2);
        assert.equal(body.selectedCount, 1);
        assert.equal(body.items[0].id, '102');
    });

    await t.test('6. Rejects overlapping execution with 409 Conflict and supports async=true (202 Accepted)', async () => {
        let releaseGate;
        const gatePromise = new Promise(resolve => { releaseGate = resolve; });

        const slowDeps = {
            readPendingQueueItems: async () => {
                await gatePromise;
                return { graphClient: {}, siteId: 's', listId: 'l', items: [] };
            }
        };

        const firstRun = runSharePointQueueCycle(createMockContext(), {
            triggerSource: 'Timer',
            deps: slowDeps
        });

        assert.equal(isQueueCycleRunning(), true);

        const overlapRes = await triggerSharepointQueueHandler(
            { query: new Map() },
            createMockContext(),
            { deps: slowDeps }
        );
        assert.equal(overlapRes.status, 409);
        assert.equal(JSON.parse(overlapRes.body).status, 'AlreadyRunning');

        const overlapAsyncRes = await triggerSharepointQueueHandler(
            { query: new Map([['async', 'true']]) },
            createMockContext(),
            { deps: slowDeps }
        );
        assert.equal(overlapAsyncRes.status, 409);

        releaseGate();
        await firstRun;
        assert.equal(isQueueCycleRunning(), false);

        let asyncRunnerCalled = false;
        const asyncRes = await triggerSharepointQueueHandler(
            { query: new Map([['async', 'true'], ['maxItems', '3']]) },
            createMockContext(),
            {
                isQueueCycleRunning: () => false,
                runSharePointQueueCycle: async (_logger, opts) => {
                    asyncRunnerCalled = true;
                    assert.equal(opts.triggerSource, 'HTTP-Async');
                    assert.equal(opts.maxItems, 3);
                    return { status: 'NoPendingItems' };
                }
            }
        );
        assert.equal(asyncRes.status, 202);
        assert.equal(JSON.parse(asyncRes.body).status, 'Accepted');
        assert.equal(asyncRunnerCalled, true);
    });

    await t.test('7. LogicalDocumentId supports SharePoint DriveId|ItemId keys exceeding 100 chars', () => {
        const sqlContent = fs.readFileSync(path.resolve(__dirname, '../../../src/services/sql.js'), 'utf8');
        const schemaContent = fs.readFileSync(path.resolve(__dirname, '../../../database/schema.sql'), 'utf8');
        assert.ok(sqlContent.includes("input('LogicalDocumentId', sql.NVarChar(300)"), 'createDocument must bind LogicalDocumentId as NVarChar(300)');
        assert.ok(sqlContent.includes('LogicalDocumentId: sql.NVarChar(300)'), 'updateDocumentMetadata must bind LogicalDocumentId as NVarChar(300)');
        assert.ok(schemaContent.includes('LogicalDocumentId NVARCHAR(300)'), 'schema.sql must define LogicalDocumentId NVARCHAR(300)');
    });
});

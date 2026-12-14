const test = require('node:test');
const assert = require('node:assert/strict');
const { app } = require('@azure/functions');
const { setPool, resetPool } = require('../../../src/services/sql');
const { getFileHistoryIntent } = require('../../../src/services/file-processing-history');

const context = { log() {}, warn() {}, error() {} };

test('File metadata intent leaves financial questions on the existing route', () => {
    assert.deepEqual(getFileHistoryIntent('What is the latest SharePoint file?', null),
        { documentId: null, sourceType: 'SharePoint' });
    assert.deepEqual(getFileHistoryIntent('What is the latest file by modification time?', null),
        { documentId: null });
    for (const question of ['When was Report.xlsx last modified?', 'Creation date for "Report.xlsx"?']) {
        assert.equal(getFileHistoryIntent(question, null)?.fileName, 'Report.xlsx');
    }
    assert.equal(getFileHistoryIntent('What was the latest Revenue for BlueOak?', null), null);
    assert.equal(getFileHistoryIntent('What was the latest Revenue in Report.xlsx?', 42), null);
});

test('HTTP upload records duplicate and rejected attempts, and chat returns SQL metadata', async t => {
    let uploadHandler;
    const registration = t.mock.method(app, 'http', (name, definition) => {
        if (name === 'ingestDocument') uploadHandler = definition.handler;
    });
    require('../../../src/functions/ingestDocument');
    registration.mock.restore();
    const { chatHandler } = require('../../../src/functions/chat');

    const queries = [];
    const latestFile = {
        FileName: 'Sample.xlsx', FileVersion: null, SourceCreatedAt: new Date('2026-07-01T00:00:00Z'),
        SourceModifiedAt: new Date('2026-07-02T00:00:00Z'), StartedAt: new Date('2026-07-03T00:00:00Z'),
        FinishedAt: new Date('2026-07-03T00:01:00Z'), Status: 'Duplicate', VersionRank: 1
    };
    const previousFile = {
        FileName: 'Sample.xlsx', FileVersion: '1.0', SourceCreatedAt: new Date('2026-06-01T00:00:00Z'),
        SourceModifiedAt: new Date('2026-06-15T00:00:00Z'), StartedAt: new Date('2026-06-16T00:00:00Z'),
        FinishedAt: new Date('2026-06-16T00:01:00Z'), Status: 'Succeeded', VersionRank: 2
    };
    setPool({
        connected: true,
        request() {
            const inputs = {};
            const request = {
                input(name, _type, value) { inputs[name] = value; return request; },
                async query(statement) {
                    queries.push({ statement, inputs });
                    if (statement.includes('INSERT INTO dbo.FileProcessingAttempts')) return { recordset: [{ AttemptId: 301 }] };
                    if (statement.includes('WHERE ContentHash = @ContentHash')) return { recordset: [{ DocumentId: 12, FileName: 'Sample.xlsx', IngestionStatus: 'Succeeded' }] };
                    if (statement.includes('FROM dbo.FileProcessingAttempts')) return { recordset: [latestFile, previousFile] };
                    assert.match(statement, /UPDATE dbo\.FileProcessingAttempts/);
                    return { recordset: [] };
                }
            };
            return request;
        }
    });
    t.after(resetPool);
    const upload = buffer => uploadHandler({
        url: 'http://localhost/api/ingestDocument',
        query: new URLSearchParams(),
        headers: new Headers({
            'content-type': 'application/octet-stream', 'x-filename': 'Sample.xlsx',
            'x-created-date': '2026-07-01T00:00:00Z', 'x-modified-date': '2026-07-02T00:00:00Z'
        }),
        arrayBuffer: async () => buffer
    }, context);

    const duplicate = await upload(Uint8Array.from([0x50, 0x4B, 0x03, 0x04]).buffer);
    assert.equal(JSON.parse(duplicate.body).status, 'IDEMPOTENT_SKIPPED');
    assert.match(queries[0].statement, /INSERT INTO dbo\.FileProcessingAttempts/);
    assert.equal(queries[0].inputs.SourceCreatedAt.toISOString(), '2026-07-01T00:00:00.000Z');
    assert.equal(queries.find(q => q.inputs.Status === 'Duplicate')?.inputs.DuplicateOfDocumentId, 12);

    const rejected = await upload(new ArrayBuffer(0));
    assert.equal(rejected.status, 400);
    assert.equal(queries.filter(q => q.statement.includes('INSERT INTO dbo.FileProcessingAttempts')).length, 2);
    assert.ok(queries.some(q => q.inputs.Status === 'Failed'));

    const result = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'When was "Sample.xlsx" last modified?' })
    }, context);
    const body = JSON.parse(result.body);
    assert.equal(body.status, 'SUCCESS');
    assert.equal(body.fileMetadata.Status, 'Duplicate');
    assert.equal(body.previousFileMetadata.FileVersion, '1.0');
    assert.match(body.answer, /2026-07-02T00:00:00.000Z/);
    assert.match(body.answer, /Previous version: Sample\.xlsx \(version 1\.0\)/);
    assert.match(body.answer, /2026-06-15T00:00:00.000Z/);
    assert.equal(queries.at(-1).inputs.FileName, 'Sample.xlsx');
    assert.match(queries.at(-1).statement, /a\.SourceModifiedAt IS NOT NULL/);
    assert.match(queries.at(-1).statement, /ORDER BY SourceModifiedAt DESC, StartedAt DESC, AttemptId DESC/);
    assert.match(queries.at(-1).statement, /WHERE r\.VersionRank <= 2/);
    assert.doesNotMatch(queries.at(-1).statement, /ORDER BY COALESCE\(a\.SourceModifiedAt/);
});

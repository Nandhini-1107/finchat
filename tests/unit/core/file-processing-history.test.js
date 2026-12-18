const test = require('node:test');
const assert = require('node:assert/strict');
const { app } = require('@azure/functions');
const { setPool, resetPool } = require('../../../src/services/sql');
const { getFileHistoryIntent } = require('../../../src/services/file-processing-history');

const context = { log() {}, warn() {}, error() {} };

test('File metadata intent leaves financial questions on the existing route', () => {
    assert.deepEqual(getFileHistoryIntent('What is the latest SharePoint file?', null),
        { documentId: null, sourceType: 'SharePoint', timestampType: 'sourceModified' });
    assert.deepEqual(getFileHistoryIntent('What is the latest file by modification time?', null),
        { documentId: null, timestampType: 'sourceModified' });
    const variations = [
        ['When was Report.xlsx last modified?', 'sourceModified'],
        ['Creation date for "Report.xlsx"?', 'sourceCreated'],
        ['What time did processing start for Report.xlsx?', 'processingStarted'],
        ['How long did ingestion take for Report.xlsx?', 'processingDuration'],
        ['When was "Report.xlsx" uploaded?', 'uploadReceived']
    ];
    for (const [question, timestampType] of variations) {
        const intent = getFileHistoryIntent(question, null);
        assert.equal(intent?.fileName, 'Report.xlsx');
        assert.equal(intent?.timestampType, timestampType);
    }
    assert.equal(getFileHistoryIntent('When was 01_QUAY created at?', null)?.fileName, '01_QUAY');
    assert.equal(getFileHistoryIntent('When was the file created?', null)?.needsFileClarification, true);
    assert.equal(getFileHistoryIntent('When was the latest file created?', null)?.timestampType, 'sourceCreated');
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
    const previousConversationFlag = process.env.CONVERSATION_LLM_ENABLED;
    process.env.CONVERSATION_LLM_ENABLED = 'true';
    t.after(() => {
        if (previousConversationFlag === undefined) delete process.env.CONVERSATION_LLM_ENABLED;
        else process.env.CONVERSATION_LLM_ENABLED = previousConversationFlag;
    });
    const conversationInterpreter = require('../../../src/services/conversation-interpreter');
    const originalInterpretConversation = conversationInterpreter.interpretConversation;
    let conversationLlmCalls = 0;
    conversationInterpreter.interpretConversation = async () => {
        conversationLlmCalls += 1;
        throw new Error('Timestamp questions must bypass the conversation LLM.');
    };
    const { chatHandler } = require('../../../src/functions/chat');
    conversationInterpreter.interpretConversation = originalInterpretConversation;

    const queries = [];
    let filenameMatches = [];
    let latestFile = {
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
                    if (statement.includes('NameMatchRank')) return { recordset: filenameMatches };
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
            'x-created-date': '2026-07-01 00:00:00', 'x-modified-date': '2026-07-02T05:30:00+05:30'
        }),
        arrayBuffer: async () => buffer
    }, context);

    const duplicate = await upload(Uint8Array.from([0x50, 0x4B, 0x03, 0x04]).buffer);
    assert.equal(JSON.parse(duplicate.body).status, 'IDEMPOTENT_SKIPPED');
    assert.match(queries[0].statement, /INSERT INTO dbo\.FileProcessingAttempts/);
    assert.equal(queries[0].inputs.SourceCreatedAt.toISOString(), '2026-07-01T00:00:00.000Z');
    assert.equal(queries[0].inputs.SourceModifiedAt.toISOString(), '2026-07-02T00:00:00.000Z');
    assert.equal(queries.find(q => q.inputs.Status === 'Duplicate')?.inputs.DuplicateOfDocumentId, 12);

    const rejected = await upload(new ArrayBuffer(0));
    assert.equal(rejected.status, 400);
    assert.equal(queries.filter(q => q.statement.includes('INSERT INTO dbo.FileProcessingAttempts')).length, 2);
    assert.ok(queries.some(q => q.inputs.Status === 'Failed'));

    const clarificationResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'When was the file created?' })
    }, context);
    const clarificationBody = JSON.parse(clarificationResult.body);
    assert.equal(clarificationBody.status, 'NEEDS_CLARIFICATION');
    assert.match(clarificationBody.answer, /provide its filename or document ID/);

    const result = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'When was "Sample.xlsx" last modified?' })
    }, context);
    const body = JSON.parse(result.body);
    assert.equal(body.status, 'SUCCESS');
    assert.equal(body.fileMetadata.Status, 'Duplicate');
    assert.match(body.answer, /2026-07-02T00:00:00.000Z/);
    assert.doesNotMatch(body.answer, /Source created|Attempt started|Previous version/);
    assert.equal(body.fileMetadata.SourceModifiedAt, '2026-07-02T00:00:00.000Z');
    assert.equal(body.fileMetadata.SourceCreatedAt, undefined);
    assert.equal(body.previousFileMetadata, null);
    assert.equal(queries.at(-1).inputs.FileName, 'Sample.xlsx');
    assert.match(queries.at(-1).statement, /WHERE SourceModifiedAt IS NOT NULL/);
    assert.match(queries.at(-1).statement, /ORDER BY SourceModifiedAt DESC, StartedAt DESC, AttemptId DESC/);
    assert.match(queries.at(-1).statement, /WHERE r\.VersionRank <= 2/);
    assert.doesNotMatch(queries.at(-1).statement, /ORDER BY COALESCE\(a\.SourceModifiedAt/);

    filenameMatches = [{ FileName: 'Sample.xlsx', NameMatchRank: 1 }];
    const extensionlessResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'What was the modified time for Sample?' })
    }, context);
    const extensionlessBody = JSON.parse(extensionlessResult.body);
    assert.equal(extensionlessBody.status, 'SUCCESS');
    assert.equal(queries.at(-1).inputs.FileName, 'Sample.xlsx');

    filenameMatches = [
        { FileName: 'Sample.xlsx', NameMatchRank: 1 },
        { FileName: 'Sample.pdf', NameMatchRank: 1 }
    ];
    const ambiguousStemResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'When was Sample created?' })
    }, context);
    const ambiguousStemBody = JSON.parse(ambiguousStemResult.body);
    assert.equal(ambiguousStemBody.status, 'NEEDS_CLARIFICATION');
    assert.deepEqual(ambiguousStemBody.clarificationDetails.candidateOptions.files, ['Sample.xlsx', 'Sample.pdf']);
    const selectedFileResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'Sample.pdf', conversationContext: ambiguousStemBody.conversationContext })
    }, context);
    const selectedFileBody = JSON.parse(selectedFileResult.body);
    assert.equal(selectedFileBody.status, 'SUCCESS');
    assert.equal(queries.at(-1).inputs.FileName, 'Sample.pdf');
    assert.equal(selectedFileBody.conversationContext.fileTimestampClarification, null);

    filenameMatches = [
        { FileName: 'Sample', NameMatchRank: 0 },
        { FileName: 'Sample.xlsx', NameMatchRank: 1 }
    ];
    const exactNameResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'When was Sample created?' })
    }, context);
    assert.equal(JSON.parse(exactNameResult.body).status, 'SUCCESS');
    assert.equal(queries.at(-1).inputs.FileName, 'Sample');

    const durationResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'How long did processing take for "Sample.xlsx"?' })
    }, context);
    const durationBody = JSON.parse(durationResult.body);
    assert.equal(durationBody.status, 'SUCCESS');
    assert.match(durationBody.answer, /took 1 minute to process/);
    assert.equal(durationBody.fileMetadata.ProcessingDurationMs, 60000);
    assert.equal(durationBody.fileMetadata.SourceModifiedAt, undefined);

    const startResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'What time did processing start for "Sample.xlsx"?' })
    }, context);
    const startBody = JSON.parse(startResult.body);
    assert.equal(startBody.fileMetadata.StartedAt, '2026-07-03T00:00:00.000Z');
    assert.equal(startBody.fileMetadata.FinishedAt, undefined);
    assert.doesNotMatch(startBody.answer, /finish time|Source-modified/);

    latestFile = {
        ...latestFile,
        SourceCreatedAt: new Date('2026-07-03T00:02:00Z'),
        SourceDatesInconsistent: true
    };
    const inconsistentResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'What is the creation date for "Sample.xlsx"?' })
    }, context);
    const inconsistentBody = JSON.parse(inconsistentResult.body);
    assert.equal(inconsistentBody.status, 'SUCCESS');
    assert.match(inconsistentBody.answer, /2026-07-03T00:02:00.000Z/);
    assert.match(inconsistentBody.answer, /source-created time is later than the source-modified time/);
    assert.equal(inconsistentBody.fileMetadata.SourceModifiedAt, undefined);

    latestFile = {
        ...latestFile,
        SourceModifiedAt: null,
        SourceDatesInconsistent: false,
        VersionRank: 0,
        HasSourceModifiedAt: false
    };
    const unrankedResult = await chatHandler({
        url: 'http://localhost/api/chat', headers: new Headers(),
        json: async () => ({ question: 'When was "Sample.xlsx" created?' })
    }, context);
    const unrankedBody = JSON.parse(unrankedResult.body);
    assert.equal(unrankedBody.status, 'NO_APPROVED_EVIDENCE');
    assert.match(unrankedBody.answer, /can't verify which source version is latest/);
    assert.equal(conversationLlmCalls, 0);
});

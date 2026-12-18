const sql = require('mssql');
const { getPool } = require('./sql');
const { sanitizeErrorMessage } = require('../utils/errors');

function sourceDate(value) {
    if (!value) return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? new Date(value.getTime()) : null;
    const raw = String(value).trim();
    // DATETIME2 stores no offset. Treat an offset-free ISO date/time as UTC so
    // the stored instant is independent of the machine running ingestion.
    const parts = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,7}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/i);
    if (!parts) return null;
    const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '', rawZone = ''] = parts;
    const dateCheck = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (dateCheck.getUTCFullYear() !== Number(year) || dateCheck.getUTCMonth() !== Number(month) - 1
        || dateCheck.getUTCDate() !== Number(day) || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
    const zone = rawZone && rawZone !== 'Z' && !rawZone.includes(':')
        ? `${rawZone.slice(0, 3)}:${rawZone.slice(3)}`
        : rawZone;
    const normalizedFraction = fraction ? `.${fraction.slice(0, 3).padEnd(3, '0')}` : '';
    const normalized = `${year}-${month}-${day}T${hour}:${minute}:${second}${normalizedFraction}${zone || 'Z'}`;
    const date = new Date(normalized);
    return Number.isFinite(date.getTime()) ? date : null;
}

async function startFileAttempt(metadata, context) {
    try {
        const createdAt = sourceDate(metadata.createdDate);
        const modifiedAt = sourceDate(metadata.modifiedDate);
        if (metadata.createdDate && !createdAt) context?.warn?.('Invalid source-created timestamp; it will be stored as unavailable. Use an ISO date/time with an explicit UTC/offset or an offset-free ISO value interpreted as UTC.');
        if (metadata.modifiedDate && !modifiedAt) context?.warn?.('Invalid source-modified timestamp; it will be stored as unavailable. Use an ISO date/time with an explicit UTC/offset or an offset-free ISO value interpreted as UTC.');
        const pool = await getPool();
        const result = await pool.request()
            .input('FileName', sql.NVarChar(260), String(metadata.fileName || '').slice(0, 260) || null)
            .input('SourceType', sql.NVarChar(50), String(metadata.sourceType || 'ManualUpload').slice(0, 50))
            .input('DriveId', sql.NVarChar(300), metadata.driveId || null)
            .input('FileId', sql.NVarChar(300), metadata.sharePointFileId || null)
            .input('FileVersion', sql.NVarChar(100), metadata.fileVersion || null)
            .input('SourceCreatedAt', sql.DateTime2, createdAt)
            .input('SourceModifiedAt', sql.DateTime2, modifiedAt)
            .input('AllowedUserGroups', sql.NVarChar(1000), metadata.allowedUserGroups || null)
            .input('CorrelationId', sql.NVarChar(200), String(metadata.correlationId || '').slice(0, 200) || null)
            .query(`
                INSERT INTO dbo.FileProcessingAttempts (
                    FileName, SourceType, SharePointDriveId, SharePointFileId, FileVersion,
                    SourceCreatedAt, SourceModifiedAt, AllowedUserGroups, CorrelationId
                )
                OUTPUT inserted.AttemptId
                VALUES (
                    @FileName, @SourceType, @DriveId, @FileId, @FileVersion,
                    @SourceCreatedAt, @SourceModifiedAt, @AllowedUserGroups, @CorrelationId
                );
            `);
        return result.recordset[0]?.AttemptId ?? null;
    } catch (error) {
        context?.warn?.(`File history start failed: ${sanitizeErrorMessage(error)}`);
        return null;
    }
}

async function updateFileAttempt(attemptId, update, context) {
    if (attemptId == null) return;
    try {
        const pool = await getPool();
        await pool.request()
            .input('AttemptId', sql.BigInt, attemptId)
            .input('FileName', sql.NVarChar(260), update.fileName ? String(update.fileName).slice(0, 260) : null)
            .input('ContentHash', sql.Char(64), update.contentHash || null)
            .input('DocumentId', sql.BigInt, update.documentId ?? null)
            .input('DuplicateOfDocumentId', sql.BigInt, update.duplicateOfDocumentId ?? null)
            .input('Status', sql.NVarChar(30), update.status || null)
            .input('ErrorSummary', sql.NVarChar(1000), update.error ? sanitizeErrorMessage(update.error).slice(0, 1000) : null)
            .query(`
                UPDATE dbo.FileProcessingAttempts
                SET FileName = COALESCE(@FileName, FileName),
                    ContentHash = COALESCE(@ContentHash, ContentHash),
                    DocumentId = COALESCE(@DocumentId, DocumentId),
                    DuplicateOfDocumentId = COALESCE(@DuplicateOfDocumentId, DuplicateOfDocumentId),
                    Status = COALESCE(@Status, Status),
                    ErrorSummary = COALESCE(@ErrorSummary, ErrorSummary),
                    FinishedAt = CASE WHEN @Status IS NULL THEN FinishedAt ELSE SYSUTCDATETIME() END
                WHERE AttemptId = @AttemptId AND FinishedAt IS NULL;
            `);
    } catch (error) {
        context?.warn?.(`File history update failed for attempt ${attemptId}: ${sanitizeErrorMessage(error)}`);
    }
}

function getFileHistoryIntent(question, documentId) {
    const quotedFile = question.match(/["“]([^"”]+)["”]/i)?.[1]?.trim();
    const extensionFile = question.match(/\b(?:for|of|from|in)\s+([^?:"“”]+?\.(?:xlsx?|pdf))\b/i)?.[1]?.trim()
        || question.match(/\bwhen\s+(?:was|is|did)\s+([^?:"“”]+?\.(?:xlsx?|pdf))\b/i)?.[1]?.trim();
    const unquotedFile = question.match(/\bwhen\s+(?:was|is|did)\s+(?:the\s+)?(.+?)(?=\s+\b(?:created|creation|modified|modification|updated|changed|uploaded|processed|processing|ingestion|finished|completed|started|began)\b)/i)?.[1]?.trim()
        || question.match(/\b(?:for|of|from)\s+(.+?)(?=\s+\b(?:created|creation|modified|modification|updated|changed|uploaded|processed|processing|ingestion|finished|completed|started|began|timestamp|date|time)\b|[?.!]|$)/i)?.[1]?.trim();
    const genericTargets = new Set(['file', 'the file', 'document', 'the document', 'upload', 'the upload', 'this file', 'that file', 'this document', 'that document', 'it', 'this', 'that', 'processing', 'file processing', 'ingestion']);
    const targetCandidate = quotedFile || extensionFile || unquotedFile;
    const file = targetCandidate && !genericTargets.has(targetCandidate.toLowerCase()) ? targetCandidate : null;
    const fileHasExtension = Boolean(file && /\.[A-Za-z0-9]{1,10}$/.test(file));
    const lowerQuestion = String(question || '').toLowerCase();
    const processingDuration = /\b(?:how long|duration|elapsed time|time taken|processing took|ingestion took)\b/.test(lowerQuestion);
    const processingFinished = /\b(?:processing|ingestion)\b.{0,30}\b(?:finish(?:ed)?|completed|ended)\b|\b(?:finish(?:ed)?|completed|ended)\b.{0,30}\b(?:processing|ingestion)\b/.test(lowerQuestion);
    const processingStarted = /\b(?:processing|ingestion)\b.{0,30}\b(?:start(?:ed)?(?:\s+time)?|began)\b|\b(?:started|began)\b.{0,30}\b(?:processing|ingestion)\b/.test(lowerQuestion);
    const sourceCreated = /\b(?:created|creation|date created|created at|created on)\b/.test(lowerQuestion);
    const sourceModified = /\b(?:modified|modification|last updated|updated at|updated on|changed at|source modified)\b/.test(lowerQuestion);
    const timeQuestion = /\b(?:when|date|dates|timestamp|timestamps|created|creation|modified|modification|updated|changed|processing|ingestion|duration|elapsed|uploaded)\b/i.test(question);
    const timestampType = processingDuration ? 'processingDuration'
        : processingFinished ? 'processingFinished'
            : processingStarted ? 'processingStarted'
                : sourceCreated ? 'sourceCreated'
                    : sourceModified ? 'sourceModified'
                        : /\bupload(?:ed| time| timestamp)\b/.test(lowerQuestion) ? 'uploadReceived'
                            : 'all';
    const latestFile = (
        /^(?:what (?:is|was) |show me |show |which (?:is|was) )?(?:the )?(?:latest|most recent) (?:processed |uploaded |ingested )?(?:sharepoint )?(?:file|document|upload)(?:\s+(?:by|based on|according to)\s+(?:(?:source|last|most recent)\s+)?(?:modified|modification|updated)(?:\s+(?:date|time))?)?[?.!\s]*$/i.test(question)
        || (/(?:latest|most recent|newest)/i.test(question)
            && /\b(?:file|document|upload)\b/i.test(question)
            && /\b(?:modified|modification|updated|changed|created|creation|timestamp|timestamps|date|time|uploaded)\b/i.test(question))
    );
    const historyQuestion = /\b(?:processing history|processing status|ingestion status|duplicate|latest version|most recent version)\b/i.test(question);
    if (latestFile) return {
        ...( /\bsharepoint\b/i.test(question) ? { documentId, sourceType: 'SharePoint' } : { documentId }),
        timestampType: sourceCreated ? 'sourceCreated' : 'sourceModified'
    };
    if (!file && !documentId && /\b(?:file|document|upload)\b/i.test(question) && (timeQuestion || historyQuestion)) {
        return { timestampType, needsFileClarification: true };
    }
    if ((file || (documentId && /\b(?:file|document|upload)\b/i.test(question))) && (timeQuestion || historyQuestion)) {
        return { ...(file ? { documentId, fileName: file, allowStemMatch: !fileHasExtension } : { documentId }), timestampType };
    }
    return null;
}

async function resolveFileNameStem({ fileName, documentId = null, sourceType = null }) {
    const pool = await getPool();
    const result = await pool.request()
        .input('DocumentId', sql.BigInt, documentId)
        .input('FileName', sql.NVarChar(260), fileName)
        .input('SourceType', sql.NVarChar(50), sourceType)
        .query(`
            SELECT DISTINCT n.CleanFileName AS FileName,
                   CASE WHEN LOWER(n.CleanFileName) = LOWER(@FileName) THEN 0 ELSE 1 END AS NameMatchRank
            FROM dbo.FileProcessingAttempts a
            LEFT JOIN dbo.Documents d ON d.DocumentId = COALESCE(a.DocumentId, a.DuplicateOfDocumentId)
            CROSS APPLY (SELECT LTRIM(RTRIM(a.FileName)) AS CleanFileName) n
            CROSS APPLY (
                SELECT CASE
                    WHEN CHARINDEX('.', REVERSE(n.CleanFileName)) > 0
                        THEN LEFT(n.CleanFileName, LEN(n.CleanFileName) - CHARINDEX('.', REVERSE(n.CleanFileName)))
                    ELSE n.CleanFileName
                END AS FileNameStem
            ) s
            WHERE NULLIF(LTRIM(RTRIM(a.AllowedUserGroups)), '') IS NULL
              AND NULLIF(LTRIM(RTRIM(d.AllowedUserGroups)), '') IS NULL
              AND a.FileName IS NOT NULL
              AND (@SourceType IS NULL OR a.SourceType = @SourceType)
              AND (
                   @DocumentId IS NULL
                   OR a.DocumentId = @DocumentId
                   OR a.DuplicateOfDocumentId = @DocumentId
                   OR EXISTS (
                       SELECT 1
                       FROM dbo.FileProcessingAttempts anchor
                       WHERE (anchor.DocumentId = @DocumentId OR anchor.DuplicateOfDocumentId = @DocumentId)
                         AND (
                             (NULLIF(anchor.SharePointFileId, '') IS NOT NULL
                              AND anchor.SharePointFileId = a.SharePointFileId
                              AND ISNULL(anchor.SharePointDriveId, '') = ISNULL(a.SharePointDriveId, ''))
                             OR (NULLIF(anchor.SharePointFileId, '') IS NULL
                                 AND NULLIF(a.SharePointFileId, '') IS NULL
                                 AND anchor.SourceType = a.SourceType
                                 AND LOWER(anchor.FileName) = LOWER(a.FileName))
                         )
                   )
              )
              AND (LOWER(n.CleanFileName) = LOWER(@FileName) OR LOWER(s.FileNameStem) = LOWER(@FileName))
            ORDER BY NameMatchRank ASC, FileName ASC;
        `);
    const rows = result.recordset || [];
    const exactMatches = rows.filter(row => Number(row.NameMatchRank) === 0).map(row => row.FileName);
    const selected = exactMatches.length
        ? exactMatches
        : rows.filter(row => Number(row.NameMatchRank) === 1).map(row => row.FileName);
    return [...new Set(selected)];
}

async function getLatestFileAttempt({ documentId = null, fileName = null, sourceType = null }) {
    const pool = await getPool();
    const result = await pool.request()
        .input('DocumentId', sql.BigInt, documentId)
        .input('FileName', sql.NVarChar(260), fileName)
        .input('SourceType', sql.NVarChar(50), sourceType)
        .query(`
            ;WITH Eligible AS (
                SELECT a.AttemptId, a.DocumentId, a.DuplicateOfDocumentId,
                       a.SharePointDriveId, a.SharePointFileId,
                       a.FileName, a.FileVersion, a.SourceCreatedAt, a.SourceModifiedAt,
                       a.StartedAt, a.FinishedAt, a.Status, a.SourceType,
                       CASE
                           WHEN NULLIF(a.SharePointFileId, '') IS NOT NULL
                               THEN CONCAT(N'SP:', COALESCE(NULLIF(a.SharePointDriveId, ''), N''), N'|', a.SharePointFileId)
                           ELSE CONCAT(N'FILE:', a.SourceType, N'|', LOWER(LTRIM(RTRIM(a.FileName))))
                       END AS FileIdentity,
                       COALESCE(NULLIF(a.FileVersion, ''), N'<no-version>') AS VersionKey
                FROM dbo.FileProcessingAttempts a
                LEFT JOIN dbo.Documents d ON d.DocumentId = COALESCE(a.DocumentId, a.DuplicateOfDocumentId)
                WHERE NULLIF(LTRIM(RTRIM(a.AllowedUserGroups)), '') IS NULL
                  AND NULLIF(LTRIM(RTRIM(d.AllowedUserGroups)), '') IS NULL
                  AND a.FileName IS NOT NULL
                  AND (
                       @DocumentId IS NULL
                       OR a.DocumentId = @DocumentId
                       OR a.DuplicateOfDocumentId = @DocumentId
                       OR EXISTS (
                           SELECT 1
                           FROM dbo.FileProcessingAttempts anchor
                           WHERE (anchor.DocumentId = @DocumentId OR anchor.DuplicateOfDocumentId = @DocumentId)
                             AND (
                                 (NULLIF(anchor.SharePointFileId, '') IS NOT NULL
                                  AND anchor.SharePointFileId = a.SharePointFileId
                                  AND ISNULL(anchor.SharePointDriveId, '') = ISNULL(a.SharePointDriveId, ''))
                                 OR (NULLIF(anchor.SharePointFileId, '') IS NULL
                                     AND NULLIF(a.SharePointFileId, '') IS NULL
                                     AND anchor.SourceType = a.SourceType
                                     AND LOWER(anchor.FileName) = LOWER(a.FileName))
                             )
                       )
                  )
                  AND (@FileName IS NULL OR LOWER(a.FileName) = LOWER(@FileName))
                  AND (@SourceType IS NULL OR a.SourceType = @SourceType)
            ), Deduplicated AS (
                SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY FileIdentity, VersionKey, SourceModifiedAt
                    ORDER BY StartedAt DESC, AttemptId DESC
                ) AS AttemptRank
                FROM Eligible
                WHERE SourceModifiedAt IS NOT NULL
            ), RankedVersions AS (
                SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY FileIdentity
                    ORDER BY SourceModifiedAt DESC, StartedAt DESC, AttemptId DESC
                ) AS VersionRank
                FROM Deduplicated
                WHERE AttemptRank = 1
            ), LatestIdentity AS (
                SELECT TOP 1 FileIdentity
                FROM RankedVersions
                ORDER BY SourceModifiedAt DESC, StartedAt DESC, AttemptId DESC
            ), RankedOutput AS (
                SELECT r.FileName, r.FileVersion, r.SourceCreatedAt, r.SourceModifiedAt,
                       r.StartedAt, r.FinishedAt, r.Status, r.SourceType, r.VersionRank,
                       CAST(1 AS bit) AS HasSourceModifiedAt,
                       CASE WHEN r.SourceCreatedAt > r.SourceModifiedAt THEN CAST(1 AS bit) ELSE CAST(0 AS bit) END AS SourceDatesInconsistent
                FROM RankedVersions r
                INNER JOIN LatestIdentity i ON i.FileIdentity = r.FileIdentity
                WHERE r.VersionRank <= 2
            ), MissingModifiedOutput AS (
                SELECT TOP 1 e.FileName, e.FileVersion, e.SourceCreatedAt, e.SourceModifiedAt,
                       e.StartedAt, e.FinishedAt, e.Status, e.SourceType,
                       CAST(0 AS bigint) AS VersionRank,
                       CAST(0 AS bit) AS HasSourceModifiedAt,
                       CAST(0 AS bit) AS SourceDatesInconsistent
                FROM Eligible e
                WHERE e.SourceModifiedAt IS NULL
                  AND NOT EXISTS (SELECT 1 FROM RankedOutput)
                ORDER BY e.StartedAt DESC, e.AttemptId DESC
            )
            SELECT * FROM RankedOutput
            UNION ALL
            SELECT * FROM MissingModifiedOutput
            ORDER BY VersionRank ASC;
        `);
    const records = result.recordset || [];
    return {
        latest: records.find(record => Number(record.VersionRank) === 1)
            || records.find(record => Number(record.VersionRank) === 0)
            || records[0]
            || null,
        previous: records.find(record => Number(record.VersionRank) === 2) || null
    };
}

module.exports = { startFileAttempt, updateFileAttempt, getFileHistoryIntent, resolveFileNameStem, getLatestFileAttempt };

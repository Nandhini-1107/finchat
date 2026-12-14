const sql = require('mssql');
const { getPool } = require('./sql');
const { sanitizeErrorMessage } = require('../utils/errors');

function sourceDate(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

async function startFileAttempt(metadata, context) {
    try {
        const pool = await getPool();
        const result = await pool.request()
            .input('FileName', sql.NVarChar(260), String(metadata.fileName || '').slice(0, 260) || null)
            .input('SourceType', sql.NVarChar(50), String(metadata.sourceType || 'ManualUpload').slice(0, 50))
            .input('DriveId', sql.NVarChar(300), metadata.driveId || null)
            .input('FileId', sql.NVarChar(300), metadata.sharePointFileId || null)
            .input('FileVersion', sql.NVarChar(100), metadata.fileVersion || null)
            .input('SourceCreatedAt', sql.DateTime2, sourceDate(metadata.createdDate))
            .input('SourceModifiedAt', sql.DateTime2, sourceDate(metadata.modifiedDate))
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
    const file = question.match(/["“]([^"”]+\.(?:xlsx?|pdf))["”]/i)?.[1]
        || question.match(/\b(?:for|of)\s+([^?:"“”]+?\.(?:xlsx?|pdf))\b/i)?.[1]?.trim()
        || question.match(/\bwhen\s+(?:was|is)\s+([^?:"“”]+?\.(?:xlsx?|pdf))\b/i)?.[1]?.trim();
    const timeQuestion = /\b(?:when|date|dates|timestamp|timestamps|created|modified|updated)\b/i.test(question);
    const latestFile = (
        /^(?:what (?:is|was) |show me |show |which (?:is|was) )?(?:the )?(?:latest|most recent) (?:processed |uploaded |ingested )?(?:sharepoint )?(?:file|document|upload)(?:\s+(?:by|based on|according to)\s+(?:(?:source|last|most recent)\s+)?(?:modified|modification|updated)(?:\s+(?:date|time))?)?[?.!\s]*$/i.test(question)
        || (/(?:latest|most recent|newest)/i.test(question)
            && /\b(?:file|document|upload)\b/i.test(question)
            && /\b(?:modified|modification|updated|changed)\b/i.test(question))
    );
    const historyQuestion = /\b(?:processing history|processing status|ingestion status|duplicate|latest version|most recent version)\b/i.test(question);
    if (latestFile) return /\bsharepoint\b/i.test(question) ? { documentId, sourceType: 'SharePoint' } : { documentId };
    if ((file || (documentId && /\b(?:file|document|upload)\b/i.test(question))) && (timeQuestion || historyQuestion)) {
        return file ? { documentId, fileName: file } : { documentId };
    }
    return null;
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
                  AND a.SourceModifiedAt IS NOT NULL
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
            )
            SELECT r.FileName, r.FileVersion, r.SourceCreatedAt, r.SourceModifiedAt,
                   r.StartedAt, r.FinishedAt, r.Status, r.SourceType, r.VersionRank
            FROM RankedVersions r
            INNER JOIN LatestIdentity i ON i.FileIdentity = r.FileIdentity
            WHERE r.VersionRank <= 2
            ORDER BY r.VersionRank ASC;
        `);
    const records = result.recordset || [];
    return {
        latest: records.find(record => Number(record.VersionRank) === 1) || records[0] || null,
        previous: records.find(record => Number(record.VersionRank) === 2) || null
    };
}

module.exports = { startFileAttempt, updateFileAttempt, getFileHistoryIntent, getLatestFileAttempt };

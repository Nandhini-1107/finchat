-- Keep the metadata and outcome of every file-processing attempt.
SET XACT_ABORT ON;

BEGIN TRY
BEGIN TRANSACTION;

DECLARE @LockResult INT;
EXEC @LockResult = sys.sp_getapplock
    @Resource = N'FinChat:SchemaMigrations',
    @LockMode = 'Exclusive',
    @LockOwner = 'Transaction',
    @LockTimeout = 15000;
IF @LockResult < 0
    THROW 51011, 'Could not acquire the FinChat migration lock.', 1;

IF OBJECT_ID('dbo.FileProcessingAttempts', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.FileProcessingAttempts (
        AttemptId BIGINT IDENTITY(1,1) PRIMARY KEY,
        DocumentId BIGINT NULL,
        DuplicateOfDocumentId BIGINT NULL,
        FileName NVARCHAR(260) NULL,
        SourceType NVARCHAR(50) NOT NULL,
        SharePointDriveId NVARCHAR(300) NULL,
        SharePointFileId NVARCHAR(300) NULL,
        FileVersion NVARCHAR(100) NULL,
        SourceCreatedAt DATETIME2 NULL,
        SourceModifiedAt DATETIME2 NULL,
        ContentHash CHAR(64) NULL,
        AllowedUserGroups NVARCHAR(1000) NULL,
        CorrelationId NVARCHAR(200) NULL,
        Status NVARCHAR(30) NOT NULL DEFAULT 'Processing',
        ErrorSummary NVARCHAR(1000) NULL,
        StartedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
        FinishedAt DATETIME2 NULL
    );
END;

IF EXISTS (
    SELECT Required.Name
    FROM (VALUES ('AttemptId'), ('DocumentId'), ('DuplicateOfDocumentId'), ('FileName'),
        ('SourceType'), ('SharePointDriveId'), ('SharePointFileId'), ('FileVersion'),
        ('SourceCreatedAt'), ('SourceModifiedAt'), ('ContentHash'), ('AllowedUserGroups'),
        ('CorrelationId'), ('Status'), ('ErrorSummary'), ('StartedAt'), ('FinishedAt')) AS Required(Name)
    EXCEPT
    SELECT name FROM sys.columns WHERE object_id = OBJECT_ID('dbo.FileProcessingAttempts', 'U')
)
    THROW 51012, 'Existing dbo.FileProcessingAttempts is missing one or more required columns.', 1;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE object_id = OBJECT_ID('dbo.FileProcessingAttempts', 'U') AND name = 'IX_FileProcessingAttempts_File_Time'
)
    CREATE INDEX IX_FileProcessingAttempts_File_Time
        ON dbo.FileProcessingAttempts (FileName, StartedAt DESC, AttemptId DESC);

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE object_id = OBJECT_ID('dbo.FileProcessingAttempts', 'U') AND name = 'IX_FileProcessingAttempts_Document'
)
    CREATE INDEX IX_FileProcessingAttempts_Document
        ON dbo.FileProcessingAttempts (DocumentId);

IF OBJECT_ID('dbo.SchemaMigrations', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.SchemaMigrations (
        MigrationName NVARCHAR(255) NOT NULL PRIMARY KEY,
        AppliedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
        Status NVARCHAR(30) NOT NULL
    );
END;

IF NOT EXISTS (SELECT 1 FROM dbo.SchemaMigrations WHERE MigrationName = '011_file_processing_attempts.sql')
BEGIN
    INSERT INTO dbo.SchemaMigrations (MigrationName, AppliedAt, Status)
    VALUES ('011_file_processing_attempts.sql', SYSUTCDATETIME(), 'Applied');
END;

COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

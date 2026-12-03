-- ============================================================================
-- Migration 009: Widen LogicalDocumentId & Align FactConflicts Columns
-- Description:
--   1. Safely widens dbo.Documents.LogicalDocumentId from NVARCHAR(100) to
--      NVARCHAR(300) so SharePoint DriveId|DriveItemId keys (101+ chars) never fail.
--   2. Ensures Reminder24SentAt and Reminder48SentAt exist on dbo.FactConflicts.
--   3. Refreshes dbo.vw_FinancialFacts_Complete view metadata.
--   Idempotent & safe to run on both local SQL Server and Azure SQL Database.
-- ============================================================================

-- 1. Safely widen dbo.Documents.LogicalDocumentId to NVARCHAR(300)
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.Documents') AND name = 'LogicalDocumentId'
)
BEGIN
    ALTER TABLE dbo.Documents ADD LogicalDocumentId NVARCHAR(300) NULL;
END
ELSE IF EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.Documents')
      AND name = 'LogicalDocumentId'
      AND max_length > 0
      AND max_length < 600
)
BEGIN
    IF EXISTS (
        SELECT 1 FROM sys.indexes
        WHERE name = 'IX_Documents_LogicalId' AND object_id = OBJECT_ID('dbo.Documents')
    )
    BEGIN
        DROP INDEX IX_Documents_LogicalId ON dbo.Documents;
    END;

    ALTER TABLE dbo.Documents ALTER COLUMN LogicalDocumentId NVARCHAR(300) NULL;
END;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'IX_Documents_LogicalId' AND object_id = OBJECT_ID('dbo.Documents')
)
BEGIN
    CREATE INDEX IX_Documents_LogicalId ON dbo.Documents(LogicalDocumentId);
END;

-- 2. Ensure FactConflicts reminder columns exist
IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.FactConflicts') AND name = 'Reminder24SentAt'
)
BEGIN
    ALTER TABLE dbo.FactConflicts ADD Reminder24SentAt DATETIME2 NULL;
END;

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.FactConflicts') AND name = 'Reminder48SentAt'
)
BEGIN
    ALTER TABLE dbo.FactConflicts ADD Reminder48SentAt DATETIME2 NULL;
END;

-- 3. Refresh dbo.vw_FinancialFacts_Complete so view column metadata reflects NVARCHAR(300)
IF EXISTS (SELECT 1 FROM sys.views WHERE name = 'vw_FinancialFacts_Complete')
BEGIN
    EXEC sp_refreshview N'dbo.vw_FinancialFacts_Complete';
END;

-- 4. Record in dbo.SchemaMigrations if migration tracking table is present
IF OBJECT_ID('dbo.SchemaMigrations', 'U') IS NOT NULL
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM dbo.SchemaMigrations
        WHERE MigrationName = '009_widen_logical_document_id.sql'
    )
    BEGIN
        INSERT INTO dbo.SchemaMigrations (MigrationName, AppliedAt, Status)
        VALUES ('009_widen_logical_document_id.sql', SYSUTCDATETIME(), 'Applied');
    END;
END;

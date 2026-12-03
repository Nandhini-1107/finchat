-- ============================================================================
-- Migration 010: Drop Unused Extra Columns From Prior Branch Migrations (006/008)
-- Description:
--   Safely removes the 8 unused columns added to dbo.Documents by 008
--   (RunId, RetryCount, MaxRetries, NextRetryAt, FailedStep, ErrorCategory,
--    SharePointDriveId, SharePointListItemId) and the 6 unused columns added
--   to dbo.SourceAuthorityRanks by 006 (DocumentType, DocumentStatus,
--   MatchKeywordsJson, DetectionOrder, ScanScope, IsDefaultFallback),
--   dropping any dependent indexes or default/check constraints first.
--   Idempotent and safe on both local SQL Server and Azure SQL Database.
-- ============================================================================

DECLARE @sql NVARCHAR(MAX);

-- 1. Drop any indexes referencing target columns on dbo.Documents
SET @sql = N'';
SELECT @sql = @sql + N'DROP INDEX ' + QUOTENAME(i.name) + N' ON dbo.Documents;' + CHAR(13)
FROM (
    SELECT DISTINCT i.name
    FROM sys.indexes i
    JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id
    JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id
    WHERE i.object_id = OBJECT_ID('dbo.Documents')
      AND i.is_primary_key = 0
      AND i.is_unique_constraint = 0
      AND c.name IN (
          'RunId', 'RetryCount', 'MaxRetries', 'NextRetryAt',
          'FailedStep', 'ErrorCategory', 'SharePointDriveId', 'SharePointListItemId'
      )
) i;
IF LEN(@sql) > 0 EXEC sp_executesql @sql;

-- 2. Drop any default/check constraints on target columns in dbo.Documents
SET @sql = N'';
SELECT @sql = @sql + N'ALTER TABLE dbo.Documents DROP CONSTRAINT ' + QUOTENAME(dc.name) + N';' + CHAR(13)
FROM sys.default_constraints dc
JOIN sys.columns c ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
WHERE dc.parent_object_id = OBJECT_ID('dbo.Documents')
  AND c.name IN (
      'RunId', 'RetryCount', 'MaxRetries', 'NextRetryAt',
      'FailedStep', 'ErrorCategory', 'SharePointDriveId', 'SharePointListItemId'
  );
IF LEN(@sql) > 0 EXEC sp_executesql @sql;

-- 3. Drop the 8 unused columns from dbo.Documents
SET @sql = N'';
SELECT @sql = @sql + N'ALTER TABLE dbo.Documents DROP COLUMN ' + QUOTENAME(c.name) + N';' + CHAR(13)
FROM sys.columns c
WHERE c.object_id = OBJECT_ID('dbo.Documents')
  AND c.name IN (
      'RunId', 'RetryCount', 'MaxRetries', 'NextRetryAt',
      'FailedStep', 'ErrorCategory', 'SharePointDriveId', 'SharePointListItemId'
  );
IF LEN(@sql) > 0 EXEC sp_executesql @sql;

-- 4. Drop any indexes referencing target columns on dbo.SourceAuthorityRanks
SET @sql = N'';
SELECT @sql = @sql + N'DROP INDEX ' + QUOTENAME(i.name) + N' ON dbo.SourceAuthorityRanks;' + CHAR(13)
FROM (
    SELECT DISTINCT i.name
    FROM sys.indexes i
    JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id
    JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id
    WHERE i.object_id = OBJECT_ID('dbo.SourceAuthorityRanks')
      AND i.is_primary_key = 0
      AND i.is_unique_constraint = 0
      AND c.name IN (
          'DocumentType', 'DocumentStatus', 'MatchKeywordsJson',
          'DetectionOrder', 'ScanScope', 'IsDefaultFallback'
      )
) i;
IF LEN(@sql) > 0 EXEC sp_executesql @sql;

-- 5. Drop any default constraints on target columns in dbo.SourceAuthorityRanks
SET @sql = N'';
SELECT @sql = @sql + N'ALTER TABLE dbo.SourceAuthorityRanks DROP CONSTRAINT ' + QUOTENAME(dc.name) + N';' + CHAR(13)
FROM sys.default_constraints dc
JOIN sys.columns c ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
WHERE dc.parent_object_id = OBJECT_ID('dbo.SourceAuthorityRanks')
  AND c.name IN (
      'DocumentType', 'DocumentStatus', 'MatchKeywordsJson',
      'DetectionOrder', 'ScanScope', 'IsDefaultFallback'
  );
IF LEN(@sql) > 0 EXEC sp_executesql @sql;

-- 6. Drop the 6 unused columns from dbo.SourceAuthorityRanks
SET @sql = N'';
SELECT @sql = @sql + N'ALTER TABLE dbo.SourceAuthorityRanks DROP COLUMN ' + QUOTENAME(c.name) + N';' + CHAR(13)
FROM sys.columns c
WHERE c.object_id = OBJECT_ID('dbo.SourceAuthorityRanks')
  AND c.name IN (
      'DocumentType', 'DocumentStatus', 'MatchKeywordsJson',
      'DetectionOrder', 'ScanScope', 'IsDefaultFallback'
  );
IF LEN(@sql) > 0 EXEC sp_executesql @sql;

-- 7. Record migration in dbo.SchemaMigrations if present
IF OBJECT_ID('dbo.SchemaMigrations', 'U') IS NOT NULL
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM dbo.SchemaMigrations
        WHERE MigrationName = '010_drop_unused_migration_columns.sql'
    )
    BEGIN
        INSERT INTO dbo.SchemaMigrations (MigrationName, AppliedAt, Status)
        VALUES ('010_drop_unused_migration_columns.sql', SYSUTCDATETIME(), 'Applied');
    END;
END;

-- Unified long-term user memory store across conversations (independent of ConversationId).
IF OBJECT_ID(N'dbo.UserMemories', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.UserMemories (
        MemoryId UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_UserMemories PRIMARY KEY DEFAULT NEWID(),
        TenantId NVARCHAR(128) NOT NULL,
        UserId NVARCHAR(255) NOT NULL,
        MemoryKey NVARCHAR(200) NOT NULL,
        MemoryType NVARCHAR(60) NOT NULL,
        MemoryContent NVARCHAR(1000) NOT NULL,
        MemoryJson NVARCHAR(MAX) NULL,
        SourceTurnId UNIQUEIDENTIFIER NULL,
        ConfidenceScore DECIMAL(5,4) NOT NULL CONSTRAINT DF_UserMemories_Confidence DEFAULT 0.8000,
        ImportanceScore DECIMAL(5,4) NOT NULL CONSTRAINT DF_UserMemories_Importance DEFAULT 0.5000,
        CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_UserMemories_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt DATETIME2 NOT NULL CONSTRAINT DF_UserMemories_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LastAccessedAt DATETIME2 NULL,
        ExpiresAt DATETIME2 NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_UserMemories_IsActive DEFAULT 1,
        Version INT NOT NULL CONSTRAINT DF_UserMemories_Version DEFAULT 1
    );
END;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'IX_UserMemories_Tenant_User_Active' AND object_id = OBJECT_ID(N'dbo.UserMemories')
)
BEGIN
    CREATE INDEX IX_UserMemories_Tenant_User_Active
        ON dbo.UserMemories (TenantId, UserId, IsActive);
END;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'UQ_UserMemories_Tenant_User_Key_Active' AND object_id = OBJECT_ID(N'dbo.UserMemories')
)
BEGIN
    CREATE UNIQUE NONCLUSTERED INDEX UQ_UserMemories_Tenant_User_Key_Active
        ON dbo.UserMemories (TenantId, UserId, MemoryKey)
        WHERE IsActive = 1;
END;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'IX_UserMemories_ExpiresAt' AND object_id = OBJECT_ID(N'dbo.UserMemories')
)
BEGIN
    CREATE INDEX IX_UserMemories_ExpiresAt
        ON dbo.UserMemories (ExpiresAt)
        WHERE ExpiresAt IS NOT NULL;
END;

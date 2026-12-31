-- Single-table conversation history and working-context derivation.
-- No dbo.ChatSessions table is created.
IF OBJECT_ID(N'dbo.ChatTurns', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ChatTurns (
        TurnId UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_ChatTurns PRIMARY KEY DEFAULT NEWID(),
        SessionKey CHAR(64) NOT NULL,
        TenantId NVARCHAR(128) NOT NULL,
        ConversationId NVARCHAR(255) NOT NULL,
        UserId NVARCHAR(255) NOT NULL,
        ConversationType NVARCHAR(50) NULL,
        ActivityId NVARCHAR(255) NULL,
        TurnNumber INT NOT NULL,
        UserQuestion NVARCHAR(MAX) NULL,
        ResolvedQuestion NVARCHAR(MAX) NULL,
        AssistantAnswer NVARCHAR(MAX) NULL,
        ContextJson NVARCHAR(MAX) NULL,
        Status NVARCHAR(50) NOT NULL,
        Route NVARCHAR(50) NULL,
        Intent NVARCHAR(80) NULL,
        CorrelationId NVARCHAR(100) NULL,
        EvidenceJson NVARCHAR(MAX) NULL,
        CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_ChatTurns_CreatedAt DEFAULT SYSUTCDATETIME()
    );
END;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'UQ_ChatTurns_SessionKey_Activity' AND object_id = OBJECT_ID(N'dbo.ChatTurns')
)
BEGIN
    CREATE UNIQUE NONCLUSTERED INDEX UQ_ChatTurns_SessionKey_Activity
        ON dbo.ChatTurns (SessionKey, ActivityId)
        WHERE ActivityId IS NOT NULL;
END;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'IX_ChatTurns_SessionKey_TurnNumber' AND object_id = OBJECT_ID(N'dbo.ChatTurns')
)
BEGIN
    CREATE INDEX IX_ChatTurns_SessionKey_TurnNumber
        ON dbo.ChatTurns (SessionKey, TurnNumber DESC);
END;

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = N'IX_ChatTurns_CreatedAt' AND object_id = OBJECT_ID(N'dbo.ChatTurns')
)
BEGIN
    CREATE INDEX IX_ChatTurns_CreatedAt ON dbo.ChatTurns (CreatedAt);
END;

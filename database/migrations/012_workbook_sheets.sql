IF OBJECT_ID(N'dbo.WorkbookSheets', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.WorkbookSheets (
        DocumentId BIGINT NOT NULL,
        SheetIndex INT NOT NULL,
        SheetName NVARCHAR(128) NOT NULL,
        UsedRange NVARCHAR(64) NOT NULL,
        SheetRole NVARCHAR(20) NOT NULL,
        CellsJson NVARCHAR(MAX) NOT NULL CHECK (ISJSON(CellsJson) = 1),
        CONSTRAINT PK_WorkbookSheets PRIMARY KEY (DocumentId, SheetIndex)
    );
END;

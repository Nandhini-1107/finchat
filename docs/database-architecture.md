# FinChat database architecture

Azure SQL stores source-document metadata, extracted facts, and governance history. Azure AI Search stores text chunks and embeddings. Chat uses SQL to retrieve structured facts and determine which document IDs are eligible for narrative search.

## Entity-relationship diagram

![FinChat database architecture showing SQL documents, financial facts, canonical dimensions, and governance tables](database-architecture.jpg)

The editable diagram below uses table names and key columns from the [base SQL schema](../database/schema.sql). `PK` marks a primary key and `FK` marks a foreign key. The circles show optional participation.

<details>
<summary>Mermaid diagram source</summary>

```mermaid
erDiagram
    direction LR

    SourceAuthorityRanks o|..o{ Documents : ranks
    Documents o|..o{ Documents : supersedes
    Documents ||..o{ FinancialFacts : supplies
    Entities o|..o{ FinancialFacts : identifies
    Metrics o|..o{ FinancialFacts : defines
    Periods o|..o{ FinancialFacts : dates
    FactConflicts ||..o{ FactConflictRecords : groups
    FinancialFacts ||..o{ FactConflictRecords : participates_in
    FactConflicts ||..o{ FactResolutions : records
    FinancialFacts ||..o{ FactAudit : tracks
    Documents ||..o{ FactAudit : scopes

    SourceAuthorityRanks {
        int AuthorityRank PK
        nvarchar SourceType
        int Priority
    }
    Documents {
        bigint DocumentId PK
        bigint SupersedesDocumentId FK
        int AuthorityRank FK
        nvarchar LogicalDocumentId
        nvarchar ContentHash
        nvarchar IngestionStatus
        nvarchar IndexingStatus
        bit ConflictHold
        nvarchar ProcessingError
    }
    Entities {
        bigint EntityId PK
        nvarchar EntityName
        nvarchar EntityType
    }
    Metrics {
        bigint MetricId PK
        nvarchar CanonicalMetric
        nvarchar MeasurementType
    }
    Periods {
        bigint PeriodId PK
        nvarchar PeriodName
        date PeriodStart
        date PeriodEnd
    }
    FinancialFacts {
        bigint FactId PK
        bigint DocumentId FK
        bigint EntityId FK
        bigint MetricId FK
        bigint PeriodId FK
        nvarchar ReportingBasis
        nvarchar ReportingScope
        nvarchar OriginalLabel
        decimal NormalizedValue
        nvarchar NormalizedUnit
        nvarchar Currency
        nvarchar MappingStatus
        nvarchar ValidationStatus
        nvarchar SourceLocationJson
        char FactIdentityHash
        char SourceLocationHash
    }
    FactConflicts {
        bigint ConflictId PK
        nvarchar ConflictStatus
        bigint ExistingFactId FK
        bigint IncomingFactId FK
        bigint SelectedFactId FK
    }
    FactConflictRecords {
        bigint ConflictRecordId PK
        bigint ConflictId FK
        bigint FactId FK
        nvarchar FactRole
    }
    FactResolutions {
        bigint ResolutionId PK
        bigint ConflictId FK
        bigint SelectedFactId FK
        nvarchar ResolutionType
        datetime2 ResolvedAt
    }
    FactAudit {
        bigint AuditId PK
        bigint FactId FK
        bigint DocumentId FK
        nvarchar ActionType
        nvarchar CorrelationId
    }
```

</details>

`FactConflicts` also links to the entity, metric, and period involved. Its direct fact references track the existing, incoming, and selected facts. `FactConflictRecords` is the junction table for all participants. `IngestionRuns` separately tracks batch start and completion, file counts, and outcomes.

## Fact identity and provenance

Each fact belongs to one document and can resolve to a canonical entity, metric, and period. Actual and Budget observations can share all three IDs and still represent different values because each row carries its own `ReportingBasis`. The original label and source location preserve the link back to the workbook row or document excerpt. Existing facts can fall back to their stored entity, metric, and period text when the canonical join has no value.

The unique index on `DocumentId`, `FactIdentityHash`, and `SourceLocationHash` prevents duplicate inserts for the same fact identity and source location when both hashes are present. The entity–metric–period index includes reporting basis for structured lookups. [Fact table and indexes](../database/schema.sql)

## Eligibility for chat

| Path | SQL conditions |
|---|---|
| Structured facts | The catalog and fact retrieval require `MappingStatus = 'Approved'`, no document conflict hold, and `IngestionStatus` of `Succeeded`, `Completed`, or `PartiallyApproved`. They also accept a legacy null ingestion status. Entity, metric, period, and reporting-basis filters narrow the result. |
| Narrative search | The SQL allow-list requires successful ingestion, completed search indexing, and no conflict hold. Eligible document IDs scope the Azure AI Search query. |

Fact validation and document eligibility are separate. For example, a validated Revenue fact can be stored while its document is in `NeedsReview`. It stays out of chat until the document becomes eligible. `vw_FinancialFacts_Complete` exposes joined fact and dimension data for inspection. Use the chat eligibility conditions when diagnosing a retrieval result. [Structured retrieval](../src/services/conflict-resolver.js) · [Catalog and search allow-list](../src/services/sql.js)

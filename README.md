# FinChat (Finora AI)

FinChat ingests financial and HR documents and answers questions using structured facts from SQL Server, document excerpts from Azure AI Search, or both. The API runs on Azure Functions v4. Microsoft Teams and SharePoint integrations are optional.

## How it works

1. Upload a PDF or Excel workbook, or ingest a file from the configured SharePoint queue.
2. Extract and normalize the document. With `FINANCIAL_EXTRACTION_PROVIDER=structured_nlp`, FinChat reads tables and narrative, preserves spreadsheet reporting dates and Actual/Budget labels, and validates extracted facts against their source.
3. Store financial facts, source locations, and document status in Azure SQL. Create Azure AI Search chunks for narrative retrieval. Conflicts and extraction warnings can restrict a document's eligibility.
4. Route each chat request to `DIRECT_SQL` for figures and calculations, `AZURE_SEARCH` for narrative, or `MIXED` for both.

Ingestion uses canonical names in `dbo.Entities` and `dbo.Metrics`, creating a record for a new name when needed. Chat can match a fact by its canonical metric or its stored source label. Entity and metric alias tables are no longer runtime dependencies. Reporting basis is a separate field, so Actual and Budget can coexist for the same entity, metric, and period.

## Architecture

### Ingestion and retrieval

```mermaid
flowchart LR
    Upload["HTTP upload"]
    SharePoint["SharePoint queue"]
    Client["API client or Teams bot"]

    subgraph Functions["Azure Functions"]
        direction TB
        Ingest["Ingestion pipeline"]
        Extract["Document parsing and normalization"]
        Facts["Fact extraction, validation and conflict review"]
        Chunks["Narrative chunking"]
        Chat["Chat endpoint and intent routing"]
        Structured["SQL fact lookup and calculations"]
        Narrative["Narrative search"]
        Answer["Answer synthesis and source citations"]
    end

    subgraph Storage["Azure data services"]
        direction TB
        Blob[("Blob Storage<br/>Original uploads")]
        SQL[("Azure SQL<br/>Facts, status and provenance")]
        Search[("Azure AI Search<br/>Text chunks and vectors")]
    end

    Embed["Azure OpenAI embeddings"]
    Model["Groq chat model"]

    Upload --> Ingest
    SharePoint --> Ingest
    Ingest -.->|Store upload when configured| Blob
    Ingest --> Extract
    Extract --> Facts
    Extract --> Chunks
    Facts -->|Persist facts and review status| SQL
    Chunks -->|Generate chunk vectors| Embed
    Embed -->|Chunk vectors| Chunks
    Chunks -->|Index text and vectors| Search

    Client --> Chat
    Chat -->|DIRECT_SQL or MIXED| Structured
    Chat -->|AZURE_SEARCH or MIXED| Narrative
    Structured <-->|Eligible facts| SQL
    SQL -->|Eligible document IDs| Narrative
    Narrative <-->|Question embeddings| Embed
    Narrative <-->|Filtered search| Search
    Structured --> Answer
    Narrative --> Answer
    Answer <-->|Grounded synthesis| Model
    Answer --> Client
```

SQL controls which documents and facts chat can use. A document can have indexed text and still be excluded by its ingestion status or conflict hold. [SQL fact retrieval](src/services/conflict-resolver.js) · [Search allow-list](src/services/sql.js)

### SQL data model

See the [database architecture and entity-relationship diagram](docs/database-architecture.md) for SQL keys, fact provenance, conflict history, and chat eligibility rules.

## Local setup

### Prerequisites

- Node.js 22, matching the GitHub Actions workflow, and npm
- Azure Functions Core Tools v4
- Azurite or a development Azure Storage account for the Functions host
- A development Azure SQL or SQL Server database, an Azure AI Search index, Azure OpenAI embeddings, and Groq chat credentials

### Install and configure

```powershell
npm ci
Copy-Item .env.example .env
```

Copy the example on first setup. If `.env` already exists, add the required settings to it. Keep credentials in local developer settings or the deployment environment. The chat model uses **Groq**, and embeddings use a separate **Azure OpenAI** deployment.

| Component                  | Settings                                                                                                                                                                                                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Functions host             | `FUNCTIONS_WORKER_RUNTIME=node`, `AzureWebJobsStorage`                                                                                                                                                                                    |
| SQL                        | `AZURE_SQL_SERVER`, `AZURE_SQL_DATABASE`, `AZURE_SQL_USER`, `AZURE_SQL_PASSWORD`. Set `AZURE_SQL_PORT` for a non-default port.                                                                                                            |
| Structured fact extraction | `FINANCIAL_EXTRACTION_PROVIDER=structured_nlp` for the current extraction engine. The code defaults to `legacy` if the setting is absent.                                                                                                 |
| PDF extraction             | `DOCUMENT_EXTRACTION_PROVIDER=docling-rs` uses Docling when ready. `DOCLING_ENABLED=false` selects the local parser.                                                                                                                      |
| Chat model                 | `GROQ_API_KEY` and `GROQ_MODEL`, or tier-specific `GROQ_FAST_MODEL` and `GROQ_STRONG_MODEL`                                                                                                                                               |
| Embeddings                 | `AZURE_EMBEDDING_ENDPOINT`, `AZURE_EMBEDDING_API_KEY`, `AZURE_EMBEDDING_DEPLOYMENT`. The search index expects 1,536-dimensional vectors.                                                                                                  |
| Azure AI Search            | `AZURE_SEARCH_ENDPOINT`, `AZURE_SEARCH_INDEX`, and a key with indexing permissions for ingestion. Use `AZURE_SEARCH_ADMIN_KEY` for schema updates. The runtime uses `AZURE_SEARCH_API_KEY` when supplied and falls back to the admin key. |
| SharePoint, optional       | `TENANT_ID`, `CLIENT_ID`, `CLIENT_SECRET`, `SHAREPOINT_SITE_URL`, `SHAREPOINT_QUEUE_LIST`                                                                                                                                                 |

For a local Azurite host, use this `local.settings.json` baseline and set the service-specific credentials separately.

```json
{
  "IsEncrypted": false,
  "Values": {
    "FUNCTIONS_WORKER_RUNTIME": "node",
    "AzureWebJobsStorage": "UseDevelopmentStorage=true"
  }
}
```

### Provision Docling for PDFs

With `DOCLING_ENABLED=true` and `DOCUMENT_EXTRACTION_PROVIDER=docling-rs`, install and verify the native PDF models before starting Functions:

```powershell
npm run docling:setup
npm run docling:verify
```

The setup writes the models to the repository's ignored `.models/` directory. For deployment, provision that directory next to the application or set `DOCLING_RS_HOME` to the directory containing the provisioned `.models`. Keep `LOCAL_EXTRACTION_FALLBACK_ENABLED=true` if PDF ingestion should continue when Docling is unavailable. Excel uses the local spreadsheet parser.

Apply [the initial SQL schema](database/schema.sql) to a new database using your SQL client. Review and apply repository migrations against the intended environment with `npm run db:migrate`. The runner applies SQL files in filename order. Confirm the target database before running it.

Provision the Azure AI Search base index with the `id`, `title`, `content`, `source`, and `contentVector` fields expected by the app. Then run `npm run update-search-index` to add extended metadata fields to the existing index.

Start Azurite with `npm run azurite` in one terminal when using local storage. Start the Functions host in another.

```powershell
npm start
curl.exe http://localhost:7071/api/dbHealth
```

## API quick start

Use an `.xlsx`, `.xls`, or `.pdf` source. The commands below use PowerShell and a local Functions host.

### Upload and check status

```powershell
$baseUrl = 'http://localhost:7071/api'
curl.exe -X POST "$baseUrl/ingestDocument" -F "file=@C:/path/to/approved-workbook.xlsx"
curl.exe "$baseUrl/getIngestionStatus?documentId=123"
```

Use the document ID returned by the upload. The default HTTP upload path is asynchronous. For local debugging, use `?async=false` to wait for ingestion in the upload request. A repeated single-file upload can return the existing record by content hash. Use `?force=true` only when intentionally reprocessing it.

### Ask a question

```powershell
$body = @{
    question   = 'What was Actual Revenue for Cedarweave Marine LLC in FY 2026 Q3?'
    documentId = 123
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri "$baseUrl/chat" -ContentType 'application/json' -Body $body
```

Use the company and period present in the uploaded source. Include `documentId` to scope a test to one document. Omit it for cross-document queries. For a mixed query, ask for a metric and its explanation, such as “What was Actual Revenue in FY 2026 Q3, and why did it exceed budget?” Include the entity and upload a source with both the figure and a management note.

Check the response's `status`, `routeUsed`, `factsUsed`, `sqlSources`, and `ragSources` as applicable. Capture `correlationId` when investigating an unexpected answer.

### File processing history

Apply migration `011_file_processing_attempts.sql` before deploying this feature. For an existing FinChat database, select just that migration so the runner skips older files regardless of migration history.

```powershell
npm run db:migrate -- --only=011 --plan
npm run db:migrate -- --only=011
```

The first command lists the selected migration without connecting to SQL. The second creates the history table and its indexes, then records the migration in `dbo.SchemaMigrations`. Verify the target database in your environment settings first.

New HTTP uploads and SharePoint processing attempts record source timestamps when available, attempt timestamps, and the outcome in `dbo.FileProcessingAttempts`. Duplicate HTTP uploads retain their own history row and the ID of the matching document.

Ask “What is the latest file?” or “When was `Report.xlsx` last modified?” in chat. Results prefer the source modification date, then source creation date, then when FinChat started the attempt. The lookup currently exposes only records without group restrictions. For manual uploads, provide source timestamps using `x-created-date` and `x-modified-date` if available.

| Method | Route                                                  | Purpose                                          |
| ------ | ------------------------------------------------------ | ------------------------------------------------ |
| POST   | `/api/ingestDocument`                                  | Upload one or more supported files               |
| GET    | `/api/getIngestionStatus?documentId=<id>`              | Check ingestion and conflict-hold status         |
| POST   | `/api/chat`                                            | Ask a question over eligible evidence            |
| GET    | `/api/dbHealth`                                        | Check SQL connectivity and schema                |
| POST   | `/api/messages`                                        | Microsoft Teams Bot Framework endpoint           |
| POST   | `/api/sharepoint/scan`, `/api/sharepoint/ingest-queue` | Start SharePoint operations using a function key |

## Deployment and operations

1. Use a staging Function App with its own database and search index. Set application settings and secrets in Azure before deploying. Run required SQL migrations and index upgrades against the intended environment.
2. Run `npm run check` and `npm test`. Use `npm run test:acceptance` for integration checks with test resources. Verify a single-document lookup, a cross-document comparison, and a mixed answer in staging using an uploaded workbook and known expected results.
3. The [GitHub Actions workflow](.github/workflows/main_finchat-functions.yml) builds and tests on Node.js 22 and deploys on pushes to `main` or manual dispatch. It targets the configured Production slot. Confirm the target and ensure the package excludes local settings, diagnostic artifacts, and test documents before deployment.
4. In the deployed environment, verify SQL health, ingestion status, SQL answers, and Azure AI Search citations. If using Teams or SharePoint, also exercise the bot endpoint and queue in that environment.

**Access control:** Several HTTP routes are declared anonymous at the Functions layer. Before exposing the app to users, protect it with authenticated ingress and enforce authorization from verified caller identity. Client-supplied email and group headers do not establish identity. Restrict health and operational endpoints and keep extraction diagnostics private. Review [Known limitations](KNOWN_LIMITATIONS.md) and the [operations runbook](MANUAL_RUNBOOK.md).

**Upload reliability:** The default HTTP upload path registers the document and starts background processing in the Functions process. A separate Azure Storage Queue trigger exists. Verify restart and retry behavior for the upload path you intend to use before relying on it for production ingestion.

## Troubleshooting

| Symptom                                          | What to check                                                                                                                                                                                 |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NeedsReview` after upload                       | Check `dbo.Documents.ProcessingError`. A document can be held out of chat after partial extraction, unresolved candidates, rejected observations, or a fact flagged for review.               |
| Fact exists in SQL, but chat returns no evidence | Check the document's ingestion status and conflict hold, fact mapping status, request scope, and the stored entity, metric, period, and reporting basis.                                      |
| Chat suggests unrelated companies                | Check whether the requested canonical entity is visible in the eligible chat catalog. When the full name is missing, the partial-name fallback can match a shared word in other entity names. |
| Mixed answer is missing its explanation          | Verify the document is eligible for search, indexing succeeded, and the explanatory text exists in an indexed chunk. Check the returned route and sources.                                    |
| Actual and Budget give the same figure           | Inspect `ReportingBasis` per fact and the source cells. If rows were ingested before an extraction fix, reprocess the original workbook and verify the new active facts.                      |

## Repository map

| Path                                                                       | Contents                                                           |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [`src/functions/`](src/functions/)                                         | HTTP endpoints, timers, and queue triggers                         |
| [`src/services/financial-extraction/`](src/services/financial-extraction/) | Tables, narrative, numeric normalization, and evidence validation  |
| [`src/services/`](src/services/)                                           | Ingestion, SQL persistence, search, chat routing, and calculations |
| [`database/`](database/)                                                   | The base schema and migration history                              |
| [`scripts/`](scripts/)                                                     | Migration, search index, and operational commands                  |
| [`tests/`](tests/)                                                         | Unit, acceptance, and financial extraction fixtures                |
| [`teams-app/`](teams-app/)                                                 | Microsoft Teams app manifest and assets                            |

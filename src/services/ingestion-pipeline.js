require('../utils/config');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validateDocumentBuffer } = require('../utils/validation');
const { ValidationError, sanitizeErrorMessage } = require('../utils/errors');
const { analyzeDocument } = require('./document-intelligence');
const { normalizeContent } = require('./content-normalizer');
const { saveWorkbookSheets } = require('./workbook-storage');
const { startFileAttempt, updateFileAttempt } = require('./file-processing-history');
const { extractFinancialFactsUnified, isStorableFinancialFact } = require('./financial-extraction-client');
const { createChunks } = require('./chunking');
const { generateBatchEmbeddings } = require('./embeddings');
const { uploadChunks, deleteReplacedChunks } = require('./azure-search');
const { buildSearchDocument, blankToNull } = require('./search-document');
const {
    startIngestionRun,
    completeIngestionRun,
    createDocument,
    updateDocumentStatus,
    updateDocumentMetadata,
    insertFinancialFacts,
    deleteDocumentFacts,
    getConflictComparisonFacts,
    savePendingFactsAndConflicts
} = require('./sql');
const { detectFinancialFactConflicts, detectAndResolveConflicts } = require('./conflict-resolver');
let sendConflictNotification = null;
let sendBatchConflictNotification = null;
try {
    const notifier = require('./conflict-notifier');
    sendConflictNotification = notifier.sendConflictNotification;
    sendBatchConflictNotification = notifier.sendBatchConflictNotification;
} catch {
    // conflict-notifier is optional on branches where conflict notification is not yet merged
}

/**
 * Saves full extracted and normalized content to a temporary JSON file in the project folder.
 */
function saveExtractedContentToTemp({
    documentId,
    fileName,
    correlationId,
    authorityRank,
    docIntelResult,
    normalized,
    extractedFacts,
    conflicts,
    chunks
}) {
    try {
        const tempDir = path.resolve(process.cwd(), 'temp');
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }
        const safeBaseName = (fileName || 'doc').replace(/[^a-zA-Z0-9_\-\.]/g, '_');
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const fileTarget = `extracted-${timestamp}-doc-${documentId || 'unassigned'}-${safeBaseName}.json`;
        const fullPath = path.join(tempDir, fileTarget);

        const payload = {
            metadata: {
                timestamp: new Date().toISOString(),
                correlationId,
                documentId,
                fileName,
                authorityRank
            },
            rawExtraction: {
                pageCount: docIntelResult?.pages?.length || 0,
                tableCount: docIntelResult?.tables?.length || 0,
                paragraphCount: docIntelResult?.paragraphs?.length || 0,
                contentLength: (docIntelResult?.content || '').length,
                pages: docIntelResult?.pages || [],
                tables: docIntelResult?.tables || [],
                paragraphs: docIntelResult?.paragraphs || [],
                rawContent: docIntelResult?.content || ''
            },
            normalizedContent: {
                document_id: normalized?.document_id,
                tables: normalized?.tables || [],
                paragraphs: normalized?.paragraphs || [],
                fullMarkdown: normalized?.fullMarkdown || ''
            },
            extractedFacts: extractedFacts || [],
            conflicts: conflicts || [],
            chunks: chunks || []
        };

        fs.writeFileSync(fullPath, JSON.stringify(payload, null, 2), 'utf8');

        // Also save latest copy for quick access
        const latestPath = path.join(tempDir, 'latest-extracted-content.json');
        fs.writeFileSync(latestPath, JSON.stringify(payload, null, 2), 'utf8');

        return { fullPath, relativePath: path.join('temp', fileTarget) };
    } catch (err) {
        console.warn(`[TempWriter] Failed to write extracted content to temp file: ${err.message}`);
        return null;
    }
}

/**
 * Orchestrates the full 10-step enterprise ingestion pipeline.
 * Used by both HTTP ingestion endpoint (ingestDocument) and 
 * scheduled SharePoint queue processor (processDocumentQueue).
 * 
 * Guarantees:
 * 1. Scope enforcement (PDF & Excel IFRS/HR reports only; Word, CSV, images excluded)
 * 2. Status tracking per file in Azure SQL (dbo.Documents, dbo.IngestionRuns)
 * 3. Structured fact extraction into dbo.FinancialFacts (metric, entity, period, value, unit, source, location, as-of date)
 * 4. Conflict detection across documents with authority ranks & equal-rank review flags
 * 5. Multilingual 1536-dim vector embeddings & hybrid search indexing in Azure AI Search
 * 6. Exclusion of failed files: on error, status is marked 'Failed' and partial facts are rolled back.
 */
async function processDocumentIngestion({
    fileBuffer,
    fileName,
    sourceType = 'ManualUpload',
    authorityRank = 4,
    allowedUserGroups = null,
    correlationId = null,
    context = console,
    documentKey = null,
    queueKey = null,
    documentVersionId = null,
    fileLink = null,
    department = null,
    jobTitle = null,
    modifiedDate = null,
    createdDate = null,
    fileAttemptId = undefined,
    authoritySource = null,
    existingRunId = null,
    manageRun = null,
    existingDocumentId = null,
    modifiedByEmail = null,
    modifiedByName = null,
    modifiedByUserId = null,
    createdByEmail = null,
    createdByName = null,
    createdByUserId = null,
    uploaderEmail = null,
    modifiedUserEmail = null,
    sharePointFileId = null,
    fileVersion = null,
    blobUri = null,
    baseUrl = null
}) {
    const corrId = correlationId || `ingest-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const log = (msg) => (context.log ? context.log(`[${corrId}] ${msg}`) : console.log(`[${corrId}] ${msg}`));
    const errorLog = (msg) => (context.error ? context.error(`[${corrId}] ${msg}`) : console.error(`[${corrId}] ${msg}`));

    const shouldManageRun = manageRun !== null ? Boolean(manageRun) : (existingRunId === null);
    let currentStep = 'INITIALIZATION';
    let runId = existingRunId || null;
    let documentId = null;
    const attemptId = fileAttemptId === undefined
        ? await startFileAttempt({ fileName, sourceType, allowedUserGroups, correlationId: corrId,
            sharePointFileId, fileVersion, createdDate, modifiedDate }, context)
        : fileAttemptId;

    try {
        // STEP 1: VALIDATION & SCOPE ENFORCEMENT
        currentStep = 'STEP 1: VALIDATION & SCOPE ENFORCEMENT';
        log(`=== ${currentStep} ===`);

        await validateDocumentBuffer(fileBuffer, fileName);

        log(`Step 1 Output: File "${fileName}" validated successfully (${(fileBuffer.length / 1024).toFixed(1)} KB, Rank ${authorityRank}).`);

        // STEP 2: INGESTION LIFECYCLE REGISTRATION (AZURE SQL)
        currentStep = 'STEP 2: INGESTION LIFECYCLE REGISTRATION (AZURE SQL)';
        log(`=== ${currentStep} ===`);

        const contentHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
        await updateFileAttempt(attemptId, { contentHash }, context);
        const fileExt = path.extname(fileName || '').replace('.', '').toUpperCase();
        const fileType = fileExt === 'PDF' ? 'PDF' : (['XLSX', 'XLS', 'XLSM'].includes(fileExt) ? 'Excel' : (fileExt || 'PDF'));
        const effectiveUploader = uploaderEmail || modifiedUserEmail || modifiedByEmail || createdByEmail || null;

        if (shouldManageRun && !runId) {
            runId = await startIngestionRun(1);
        }
        if (existingDocumentId) {
            documentId = existingDocumentId;
        } else {
            documentId = await createDocument({
                fileName,
                sourceType,
                authorityRank,
                allowedUserGroups,
                logicalDocumentId: documentKey || `DOC-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
                fileType,
                documentType: authoritySource || (authorityRank === 1 ? 'Audited Financials' : (authorityRank === 2 ? 'Board Pack' : 'Financial Statement')),
                sharePointFileId: sharePointFileId || null,
                sourceUrl: fileLink || null,
                fileVersion: fileVersion || '1.0',
                versionNumber: 1,
                documentStatus: authorityRank === 1 ? 'Final' : 'Draft',
                contentHash,
                fileHash: contentHash,
                indexingStatus: 'NotIndexed',
                uploaderEmail: effectiveUploader,
                createdByEmail: createdByEmail || effectiveUploader,
                createdByName: createdByName || null,
                createdByUserId: createdByUserId || null,
                createdByDepartment: department || null,
                modifiedByEmail: modifiedByEmail || effectiveUploader,
                modifiedByName: modifiedByName || null,
                modifiedByUserId: modifiedByUserId || null,
                modifiedAt: modifiedDate ? new Date(modifiedDate) : null,
                blobUri: blobUri || null
            });
        }

        await updateFileAttempt(attemptId, { documentId }, context);
        log(`Step 2 Output: dbo.IngestionRuns ID=${runId || 'N/A'}, dbo.Documents ID=${documentId} (Status: Processing).`);

        // STEP 3: DOCUMENT EXTRACTION (PDF / EXCEL EXTRACTOR)
        currentStep = 'STEP 3: DOCUMENT EXTRACTION (PDF / EXCEL)';
        log(`=== ${currentStep} ===`);

        const docIntelResult = await analyzeDocument(fileBuffer, fileName, { log });
        const extractedPages = docIntelResult.pages || [];
        const extractedTables = docIntelResult.tables || [];
        const extractedParagraphs = docIntelResult.paragraphs || [];
        const rawContentLen = (docIntelResult.content || '').length;

        log(`Step 3 Output: Extracted ${extractedPages.length} page(s), ${extractedTables.length} table(s), ${extractedParagraphs.length} paragraph(s), ${rawContentLen} chars raw content.`);

        if (extractedTables.length > 0) {
            log(`Step 3 Extracted Tables Summary (${extractedTables.length} table(s)):`);
            extractedTables.forEach((t, i) => {
                const sheetInfo = t.sheetName ? `Sheet="${t.sheetName}", ` : '';
                const pageInfo = t.boundingRegions?.[0]?.pageNumber ? `Page=${t.boundingRegions[0].pageNumber}, ` : '';
                log(`  [Table ${i + 1}] ${sheetInfo}${pageInfo}Dimensions=${t.rowCount} rows x ${t.columnCount} cols (${t.cells?.length || 0} cells)`);
            });
        } else {
            log('Step 3 Notice: 0 structured tables detected by extractor (document will be processed via paragraph text stream).');
        }

        if (extractedParagraphs.length > 0) {
            const sampleParaLimit = Math.min(extractedParagraphs.length, 2);
            log(`Step 3 Extracted Paragraphs Sample (First ${sampleParaLimit} of ${extractedParagraphs.length}):`);
            for (let i = 0; i < sampleParaLimit; i++) {
                const snippet = (extractedParagraphs[i].content || '').slice(0, 120).replace(/\r?\n/g, ' ');
                log(`  [Para ${i + 1}] Page ${extractedParagraphs[i].boundingRegions?.[0]?.pageNumber || 1}: "${snippet}${extractedParagraphs[i].content?.length > 120 ? '...' : ''}"`);
            }
        }

        // STEP 4: CONTENT NORMALIZATION
        currentStep = 'STEP 4: CONTENT NORMALIZATION';
        log(`=== ${currentStep} ===`);

        const normalized = normalizeContent(docIntelResult, documentId, { log });
        const nonFinancialWorkbookPages = await saveWorkbookSheets(documentId, extractedTables, corrId).catch(error => {
            log(`Workbook source storage unavailable for DocumentId=${documentId}: ${error.code || error.name}`);
            return [];
        });
        const financialInput = nonFinancialWorkbookPages.length
            ? { ...normalized, tables: normalized.tables.filter(table => !nonFinancialWorkbookPages.includes(table.page_number)) }
            : normalized;
        const normMarkdownLen = (normalized.fullMarkdown || normalized.content || '').length;

        log(`Step 4 Output: Normalized ${normalized.tables.length} table(s), ${normalized.paragraphs.length} paragraph(s) (${normMarkdownLen} chars markdown).`);

        if (normalized.tables.length > 0) {
            log(`Step 4 Normalized Tables Detail (${normalized.tables.length} table(s)):`);
            normalized.tables.forEach((t, i) => {
                const headerStr = (t.headers || []).join(' | ');
                log(`  [Norm Table ${i + 1}] ElementID="${t.element_id}", Page=${t.page_number}, Rows=${t.rows?.length || 0}, Headers: [${headerStr}]`);
                if (t.rows && t.rows.length > 0) {
                    const firstRowVals = (t.rows[0].rawValues || []).slice(0, 4).join(', ');
                    log(`    Sample Row 1: [${firstRowVals}${t.rows[0].rawValues?.length > 4 ? ', ...' : ''}]`);
                }
            });
        } else {
            log('Step 4 Notice: 0 normalized tables (markdown text only).');
        }

        if (normalized.paragraphs.length > 0) {
            const sampleNormLimit = Math.min(normalized.paragraphs.length, 2);
            log(`Step 4 Normalized Paragraphs Detail (First ${sampleNormLimit} of ${normalized.paragraphs.length}):`);
            for (let i = 0; i < sampleNormLimit; i++) {
                const p = normalized.paragraphs[i];
                const snippet = (p.content || '').slice(0, 100).replace(/\r?\n/g, ' ');
                log(`  [Norm Para ${i + 1}] ElementID="${p.element_id}", Page=${p.page_number}: "${snippet}${p.content?.length > 100 ? '...' : ''}"`);
            }
        }

        // Save raw extraction & normalized content to temp file immediately after Step 4
        const savedTemp = saveExtractedContentToTemp({
            documentId,
            fileName,
            correlationId: corrId,
            authorityRank,
            docIntelResult,
            normalized
        });
        if (savedTemp) {
            log(`[Artifact] Extracted & normalized content saved to temp file: "${savedTemp.relativePath}" (and "temp/latest-extracted-content.json").`);
        }

        // STEP 5: STRUCTURED FACT EXTRACTION (HYBRID LOCAL OLLAMA + FALLBACK)
        currentStep = 'STEP 5: STRUCTURED FACT EXTRACTION';
        log(`=== ${currentStep} ===`);

        const rawExtractedFacts = await extractFinancialFactsUnified(financialInput, {
            documentId,
            fileName,
            authorityRank,
            correlationId: corrId,
            fileLink,
            logger: log
        });
        const extractionMeta = rawExtractedFacts._extractionMeta || {};

        log(`Step 5 Diagnostics: Method="${extractionMeta.provider || 'unknown'}", Status="${extractionMeta.status || 'ok'}", Model="${extractionMeta.model || 'N/A'}", Duration=${extractionMeta.durationMs ?? 0}ms.`);
        log(`Step 5 Ollama Telemetry: Attempted=${Boolean(extractionMeta.ollamaAttempted)}, Succeeded=${Boolean(extractionMeta.ollamaSucceeded)}, LLMCalls=${extractionMeta.llmCalls ?? 0}, CacheHits=${extractionMeta.cacheHits ?? 0}, CacheMisses=${extractionMeta.cacheMisses ?? 0}.`);
        log(`Step 5 Coverage & Validation: Candidates=${extractionMeta.totalCandidates ?? 0}, ValidatedFacts=${extractionMeta.validatedFactsCount ?? rawExtractedFacts.length}, NeedsReview=${extractionMeta.needsReviewCount ?? 0}, Rejected=${extractionMeta.rejectedCount ?? 0}, UnresolvedCandidates=${extractionMeta.unresolvedCandidatesCount ?? 0}.`);
        log(`Step 5 Fallback Status: FallbackUsed=${Boolean(extractionMeta.fallbackUsed)}${extractionMeta.fallbackReason ? `, Reason="${extractionMeta.fallbackReason}"` : ''}.`);

        // Ensure only financial facts (excluding Rejected / non-financial observations) are stored in SQL tables
        const extractedFacts = rawExtractedFacts.filter(isStorableFinancialFact);
        const excludedNonFinancialCount = rawExtractedFacts.length - extractedFacts.length;
        if (excludedNonFinancialCount > 0) {
            log(`Step 5 Filter: Excluded ${excludedNonFinancialCount} non-financial or rejected observation(s) before SQL persistence.`);
        }

        const completenessIssues = [];
        if (extractionMeta.status === 'partial') {
            completenessIssues.push(`Partial extraction reported by Python ML service${extractionMeta.errors?.length ? `: ${extractionMeta.errors.join('; ')}` : ''}.`);
        }
        if ((extractionMeta.unresolvedCandidatesCount || 0) > 0) {
            completenessIssues.push(`${extractionMeta.unresolvedCandidatesCount} financial candidate(s) remained unresolved.`);
        }
        if ((extractionMeta.rejectedCount || 0) > 0) {
            completenessIssues.push(`${extractionMeta.rejectedCount} extracted observation(s) failed evidence validation (Rejected).`);
        }
        if ((extractionMeta.needsReviewCount || 0) > 0) {
            completenessIssues.push(`${extractionMeta.needsReviewCount} extracted fact(s) flagged NeedsReview.`);
        }
        const completenessWarning = completenessIssues.length > 0 ? completenessIssues.join(' ') : null;
        if (completenessWarning) {
            log(`Step 5 Warning: ${completenessWarning}`);
        }

        log(`Step 5 Output (Extracted Financial Facts Count): ${extractedFacts.length}`);
        if (extractedFacts.length > 0) {
            const sampleLimit = Math.min(extractedFacts.length, 4);
            log(`Step 5 Fact Samples (First ${sampleLimit}):`);
            for (let i = 0; i < sampleLimit; i++) {
                const f = extractedFacts[i];
                log(`  [Fact ${i + 1}] Metric="${f.metric}", Entity="${f.entity || 'N/A'}", Value=${f.numericValue ?? f.textValue} ${f.currency || f.unit || ''}, Location="${f.sourceLocation || 'N/A'}"`);
            }
        } else {
            log('Step 5 Notice: No structured financial metrics discovered in document text/tables.');
        }

        // STEP 6: FACT PERSISTENCE & CONFLICT AUDITING (AZURE SQL)
        currentStep = 'STEP 6: FACT PERSISTENCE & CONFLICT AUDITING';
        log(`=== ${currentStep} ===`);

        let conflicts = [];
        let insertedFactIds = [];
        let hasUnresolvedConflicts = false;
        const effectiveModifiedEmail = uploaderEmail || modifiedUserEmail || modifiedByEmail || createdByEmail || null;

        if (extractedFacts.length > 0) {
            // 1. Fetch existing active/held baseline facts from database for dynamic conflict comparison
            let existingApprovedFacts = [];
            try {
                existingApprovedFacts = await getConflictComparisonFacts();
            } catch (err) {
                log(`Step 6 Warning: Could not retrieve existing facts for conflict comparison: ${err.message}`);
            }

            // 2. Run dynamic conflict detection
            conflicts = detectFinancialFactConflicts(extractedFacts, existingApprovedFacts, {
                authorityRank,
                authoritySource,
                fileName,
                documentId,
                modifiedUserEmail: effectiveModifiedEmail
            });

            log(`Step 6 Conflict Detection: Discovered ${conflicts.length} conflict(s).`);

            if (conflicts.length > 0) {
                hasUnresolvedConflicts = true;
                log(`Step 6 Notice: Document contains ${conflicts.length} unresolved financial conflict(s). Staging all facts as Pending and holding document in PendingApproval.`);

                // 3. Stage facts with MappingStatus = 'Pending' and create FactConflicts with decision tokens
                const staged = await savePendingFactsAndConflicts({
                    documentId,
                    incomingFacts: extractedFacts,
                    conflicts,
                    authorityRank,
                    fileName,
                    modifiedUserEmail: effectiveModifiedEmail
                });

                insertedFactIds = staged.insertedFactIds;
                conflicts = staged.conflicts;

                const notifiable = conflicts.filter(c => c.token).map(c => ({ ...c, blobUri: c.blobUri || blobUri || null, sourceUrl: c.sourceUrl || fileLink || null }));
                for (const c of conflicts) log(`  - Discrepancy on "${c.metric}": Held for review (Existing [${c.existingFileName}]: ${c.existingValue} vs Incoming: ${c.incomingValue})`);
                if (notifiable.length > 0) {
                    try {
                        const res = sendBatchConflictNotification
                            ? await sendBatchConflictNotification({ conflicts: notifiable, fileName, recipientEmail: notifiable[0].recipientEmail || effectiveModifiedEmail, baseUrl })
                            : await sendConflictNotification({ conflict: notifiable[0], token: notifiable[0].token, recipientEmail: notifiable[0].recipientEmail || effectiveModifiedEmail });
                        log(`  - Dispatched consolidated conflict notification (${notifiable.length} item(s)) to ${res.recipient}: Success=${res.success}`);
                    } catch (notifErr) {
                        log(`  - Notification warning: ${notifErr.message}`);
                    }
                }
            } else {
                // No conflicts detected: insert facts as Approved
                const insertedCount = await insertFinancialFacts(documentId, extractedFacts, authorityRank, fileName, { mappingStatus: 'Approved' });
                insertedFactIds = insertedCount;
                log(`Step 6 Output (dbo.FinancialFacts): Inserted ${insertedCount.length || extractedFacts.length} approved row(s).`);
            }
        } else {
            log('Step 6 Output: Skipped SQL fact insertion (0 facts extracted).');
        }

        // If conflicts were detected, hold ingestion in PendingApproval status (do not index into search)
        if (hasUnresolvedConflicts) {
            await updateFileAttempt(attemptId, { documentId, status: 'PendingApproval' }, context);
            log(`Step 7-9 Notice: Retrieval chunking and vector search indexing deferred while document has pending conflicts.`);
            currentStep = 'STEP 10: INGESTION HOLD (PENDING APPROVAL)';
            log(`=== ${currentStep} ===`);
            log(`Step 10 Output: DocumentId=${documentId} held in PendingApproval due to ${conflicts.length} active conflict(s).`);

            return {
                status: 'PendingApproval',
                documentId,
                runId,
                fileName,
                authorityRank,
                factsExtracted: extractedFacts.length,
                chunksIndexed: 0,
                conflictsProcessed: conflicts.length,
                conflicts,
                correlationId: corrId
            };
        }

        /// STEP 7: RETRIEVAL CHUNKING
        currentStep = 'STEP 7: RETRIEVAL CHUNKING';
        log(`=== ${currentStep} ===`);

        const chunks = createChunks(normalized, fileName, null, null, { queueKey });
        log(`Step 7 Output (Created Chunks): ${chunks.length} retrieval chunk(s).`);
        if (chunks.length > 0) {
            log(`  - Chunk 0: ID="${chunks[0].id}", Title="${chunks[0].title}", Length=${chunks[0].content.length} chars`);
            if (chunks.length > 1) {
                const lastIdx = chunks.length - 1;
                log(`  - Chunk ${lastIdx}: ID="${chunks[lastIdx].id}", Title="${chunks[lastIdx].title}", Length=${chunks[lastIdx].content.length} chars`);
            }
        }

        // Update temp file with complete pipeline artifacts (facts, conflicts, chunks)
        const updatedTemp = saveExtractedContentToTemp({
            documentId,
            fileName,
            correlationId: corrId,
            authorityRank,
            docIntelResult,
            normalized,
            extractedFacts,
            conflicts,
            chunks
        });
        if (updatedTemp) {
            log(`[Artifact] Pipeline artifacts updated in temp file: "${updatedTemp.relativePath}" (and "temp/latest-extracted-content.json").`);
        }

        // STEP 8 & 9: MULTILINGUAL EMBEDDINGS & AZURE AI SEARCH INDEXING
        currentStep = 'STEP 8 & 9: MULTILINGUAL EMBEDDINGS & AZURE AI SEARCH';
        log(`=== ${currentStep} ===`);

        if (chunks.length > 0) {
            const chunkTexts = chunks.map(c => `${c.title}\n${c.content}`);
            const embeddings = await generateBatchEmbeddings(chunkTexts);
            const vectorDimensions = embeddings[0] ? embeddings[0].length : 0;

            log(`Step 8 Output (Embeddings): Produced ${embeddings.length} vector(s) of ${vectorDimensions} dimensions.`);

            const searchIndex = process.env.AZURE_SEARCH_INDEX || 'finance-hr-documents';
            const searchMetadata = {
                documentId,
                documentVersionId: blankToNull(documentVersionId),
                documentKey: blankToNull(documentKey),
                queueKey: blankToNull(queueKey),
                fileName,
                fileLink: blankToNull(fileLink),
                department: blankToNull(department),
                jobTitle: blankToNull(jobTitle),
                authorityRank,
                authoritySource: blankToNull(authoritySource),
                modifiedDate: blankToNull(modifiedDate)
            };
            const searchDocuments = chunks.map((chunk, idx) => buildSearchDocument({
                chunk,
                contentVector: embeddings[idx],
                metadata: searchMetadata
            }));

            await uploadChunks(searchDocuments);
            const deleted = await deleteReplacedChunks(
                searchMetadata.documentKey,
                searchDocuments.map(document => document.id)
            );
            log(`Step 9 Output (Azure AI Search): Uploaded ${searchDocuments.length} hybrid vector chunk(s) to index "${searchIndex}". Deleted replaced chunks: ${deleted}.`);
        } else {
            log('Step 8 & 9 Output: Skipped search indexing (0 chunks).');
        }

        // STEP 10: INGESTION COMPLETION & FINAL STATUS UPDATE
        currentStep = 'STEP 10: INGESTION COMPLETION';
        log(`=== ${currentStep} ===`);

        // Enrich document record with extracted financial metadata & facts summary
        const primaryFact = extractedFacts[0] || {};
        await updateDocumentMetadata(documentId, {
            DocumentIssuer: primaryFact.entity || primaryFact.entityName || null,
            Currency: primaryFact.currency || 'USD',
            ReportingBasis: primaryFact.reportingBasis || 'Actual',
            ReportingScope: primaryFact.reportingScope || 'Consolidated',
            AsOfDate: primaryFact.asOfDate || primaryFact.factDate || null,
            PeriodStart: primaryFact.periodStart || null,
            PeriodEnd: primaryFact.periodEnd || null,
            DocumentType: authoritySource || (authorityRank === 1 ? 'Audited Financials' : (authorityRank === 2 ? 'Board Pack' : 'Financial Statement')),
            DocumentStatus: authorityRank === 1 ? 'Final' : 'Active',
            IndexingStatus: chunks.length > 0 ? 'Indexed' : 'NotIndexed',
            MetadataJson: {
                pageCount: extractedPages.length,
                tableCount: extractedTables.length,
                paragraphCount: extractedParagraphs.length,
                factCount: extractedFacts.length,
                chunkCount: chunks.length,
                conflictCount: conflicts.length
            }
        }).catch(err => log(`Step 10 Warning: Document metadata enrichment notice: ${err.message}`));

        const finalDocStatus = completenessWarning ? 'NeedsReview' : 'Succeeded';
        await updateDocumentStatus(documentId, finalDocStatus, completenessWarning);
        if (shouldManageRun && runId) {
            await completeIngestionRun(runId, 1, 0, 'Succeeded');
            log(`Step 10 Output: Ingestion finalized as ${finalDocStatus} for DocumentId=${documentId}, RunId=${runId}.`);
        } else {
            log(`Step 10 Output: Ingestion finalized as ${finalDocStatus} for DocumentId=${documentId} (Batch RunId=${runId || 'N/A'}).`);
        }
        log(`>>> INGESTION FINISHED SUCCESSFULLY <<< DocumentId=${documentId}, Facts=${extractedFacts.length}, Chunks=${chunks.length}`);

        const finalResult = {
            status: 'success',
            documentId,
            runId,
            fileName,
            authorityRank,
            factsExtracted: extractedFacts.length,
            chunksIndexed: chunks.length,
            conflictsProcessed: conflicts.length,
            tempArtifactPath: savedTemp?.relativePath || null,
            correlationId: corrId
        };

        await updateFileAttempt(attemptId, { documentId, status: finalDocStatus, error: completenessWarning }, context);
        return finalResult;

    } catch (err) {
        errorLog(`!!! INGESTION FAILED AT [${currentStep}] !!!`);
        await updateFileAttempt(attemptId, { documentId, status: 'Failed', error: err }, context);
        errorLog(`Error Name: ${err.name || 'Error'}`);
        errorLog(`Error Message: ${err.message}`);
        if (err.stack) {
            errorLog(`Error Stack Trace: ${err.stack}`);
        }

        if (documentId) {
            errorLog(`Rolling back partial facts and setting DocumentId=${documentId} status to 'Failed'...`);
            await deleteDocumentFacts(documentId).catch(e => {
                errorLog(`Failed to delete partial facts: ${e.message}`);
            });
            await updateDocumentStatus(documentId, 'Failed').catch(e => {
                errorLog(`Failed to update document status to Failed: ${e.message}`);
            });
        }

        if (shouldManageRun && runId) {
            await completeIngestionRun(runId, 0, 1, 'Failed', sanitizeErrorMessage(err)).catch(e => {
                errorLog(`Failed to update ingestion run to Failed: ${e.message}`);
            });
        }

        throw err;
    }
}

module.exports = {
    processDocumentIngestion
};

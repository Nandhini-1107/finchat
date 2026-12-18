const { app } = require('@azure/functions');
const { validateChatRequest } = require('../utils/validation');
const { toErrorResponse, NotFoundError } = require('../utils/errors');
const { getDocumentById, getApprovedDimensionCatalog, getSearchAllowList } = require('../services/sql');
const { getFileHistoryIntent, getLatestFileAttempt } = require('../services/file-processing-history');
const { answerCatalogQuestion, lookupWorkbookCell } = require('../services/workbook-storage');
const { classifyIntent } = require('../services/intent-classifier');
const embeddingsService = require('../services/embeddings');
const azureSearchService = require('../services/azure-search');
const { getFactsWithConflictContext } = require('../services/conflict-resolver');
const {
    evaluateDeterministicCalculations,
    computePeriodComparison
} = require('../services/calculation-engine');
const {
    findRelevantStructuredFacts,
    filterRelevantChunks,
    buildDistinctSources
} = require('../services/evidence-validation');
const { generateAnswer, formatSourcesFooter } = require('../services/answer-generation');
const { getActiveModelInfo } = require('../services/model-client');
const { isArabicText } = require('../services/arabic-normalizer');
const { preprocessQuery } = require('../services/query-preprocessor');
const { isConversationLlmEnabled, interpretConversation } = require('../services/conversation-interpreter');
const { canUseContext, continueQuestion, buildClarificationContext, buildFactContext } = require('../services/chat-follow-up');


const chatHandler = async (request, context) => {
    const generatedCorrelationId = `chat-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    let correlationId = generatedCorrelationId;
    context.log(`[${correlationId}] >>> START CHAT REQUEST <<< URL=${request.url}`);

    let currentStep = 'INITIALIZATION';

    try {
        // STEP 0: Parse request, validate permissions, and resolve active LLM
        currentStep = 'STEP 0: REQUEST PARSING & VALIDATION';
        const body = await request.json().catch(() => null);
        const requestInput = validateChatRequest(body);
        const useConversationLlm = isConversationLlmEnabled();
        const previous = body.conversationContext;
        const originalQuestion = requestInput.question;
        const compatibleContext = canUseContext(requestInput.documentId, previous);
        const interpreted = useConversationLlm
            ? await interpretConversation(preprocessQuery(originalQuestion).preprocessedQuestion,
                compatibleContext ? previous : null, correlationId)
            : null;
        if (interpreted?.answer) {
            return {
                status: 200,
                jsonBody: {
                    status: 'SUCCESS',
                    governanceStatus: 'SUCCESS',
                    routeUsed: 'SOCIAL',
                    answer: interpreted.answer,
                    sources: [],
                    insufficientEvidence: false,
                    correlationId
                }
            };
        }
        const acknowledge = answer => interpreted?.acknowledgement && answer
            ? interpreted.acknowledgement + '\n\n' + answer : answer;
        const { question, documentId } = continueQuestion(originalQuestion, requestInput.documentId, previous, interpreted);
        const basisFollowUp = interpreted?.kind === 'REPORTING_BASIS';
        if ((basisFollowUp || interpreted?.kind === 'ENTITY_REFERENCE') && question === originalQuestion) {
            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status: 'NEEDS_CLARIFICATION',
                    governanceStatus: 'NEEDS_CLARIFICATION',
                    answer: acknowledge('Which entity, metric, and period do you mean?'),
                    documentId,
                    sources: [],
                    sqlSources: [],
                    ragSources: [],
                    factsUsed: [],
                    insufficientEvidence: true,
                    correlationId
                })
            };
        }
        const userGroupsHeader = request.headers.get('x-user-groups') || (body && body.userGroups) || null;
        const isArabic = isArabicText(question);

        const jobId = (body && (body.jobId || body.job_id || body.correlationId)) ||
            request.headers.get('x-job-id') ||
            request.headers.get('x-correlation-id') ||
            generatedCorrelationId;
        correlationId = jobId;

        // Log the chosen LLM for this current job ID
        let activeModelInfo = { model: 'unknown', provider: 'unknown' };
        try {
            activeModelInfo = getActiveModelInfo();
            context.log(`[${jobId}] [Job: ${jobId}] Chosen LLM: Provider="${activeModelInfo.provider}", Model="${activeModelInfo.model}"`);
        } catch (modelErr) {
            context.warn(`[${jobId}] [Job: ${jobId}] Could not resolve active LLM: ${modelErr.message}`);
        }

        context.log(`[${correlationId}] Step 0 Output: Question="${question}", TargetDocument=${documentId || 'ALL'}, UserGroups=${userGroupsHeader || 'Public'}`);

        const historyIntent = getFileHistoryIntent(question, documentId);
        if (historyIntent) {
            currentStep = 'FILE PROCESSING HISTORY';
            const history = await getLatestFileAttempt(historyIntent);
            const latest = history?.latest || null;
            const previous = history?.previous || null;
            const displayDate = value => value ? new Date(value).toISOString() : 'unavailable';
            const describeVersion = (record, label) =>
                `${label}: ${record.FileName}${record.FileVersion ? ` (version ${record.FileVersion})` : ''}. ` +
                `Source created ${displayDate(record.SourceCreatedAt)}. Source modified ${displayDate(record.SourceModifiedAt)}. ` +
                `Processing status ${record.Status}. Attempt started ${displayDate(record.StartedAt)}. ` +
                `Attempt finished ${displayDate(record.FinishedAt)}.`;
            const answer = latest
                ? `${describeVersion(latest, 'Latest version')}${previous
                    ? ` ${describeVersion(previous, 'Previous version')}`
                    : ' No previous version with a source modification timestamp is available.'}`
                : 'No accessible matching file version with a source modification timestamp was found.';
            const status = latest ? 'SUCCESS' : 'NO_APPROVED_EVIDENCE';
            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status, governanceStatus: status, routeUsed: 'DIRECT_SQL', answer: acknowledge(answer),
                    documentId, fileMetadata: latest, previousFileMetadata: previous,
                    insufficientEvidence: !latest, correlationId
                })
            };
        }

        let targetDoc = null;
        let searchFilter = null;

        if (documentId) {
            targetDoc = await getDocumentById(documentId);
            if (!targetDoc) {
                throw new NotFoundError(`Document with ID or name "${documentId}" was not found.`);
            }

            // TODO(PHASE2): In Phase 2, enforce document-level ACLs against caller's validated Entra ID group claims.
            // In Phase 1, the x-user-groups header is client-supplied and untrusted (see KNOWN_LIMITATIONS.md).
            if (targetDoc.AllowedUserGroups && userGroupsHeader) {
                const allowed = targetDoc.AllowedUserGroups.split(',').map(g => g.trim().toLowerCase());
                const userGroups = userGroupsHeader.split(',').map(g => g.trim().toLowerCase());
                const hasAccess = userGroups.some(ug => allowed.includes(ug)) || allowed.includes('*');
                if (!hasAccess) {
                    return {
                        status: 403,
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            status: 'FORBIDDEN',
                            answer: 'Access denied: You do not have the required permissions to access this document.',
                            documentId: targetDoc.DocumentId,
                            insufficientEvidence: true,
                            correlationId
                        })
                    };
                }
            }

            if (targetDoc.IngestionStatus === 'Processing' || targetDoc.IndexingStatus === 'Indexing' || targetDoc.IndexingStatus === 'NotIndexed' || targetDoc.DocumentStatus === 'Preparing') {
                return {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        status: 'DOCUMENT_BEING_PREPARED',
                        governanceStatus: 'DOCUMENT_BEING_PREPARED',
                        answer: isArabic
                            ? `المستند "${targetDoc.FileName}" قيد الإعداد حاليًا. يرجى إعادة المحاولة بعد قليل.`
                            : `Document "${targetDoc.FileName}" is currently being prepared. Please check back shortly.`,
                        documentId: targetDoc.DocumentId,
                        sources: [],
                        insufficientEvidence: true,
                        correlationId
                    })
                };
            }

            // Rule A.8 & WP17: Conflict Hold - while conflict is open, NO answers are given for either conflicted document (HTTP 409, CONFLICT_PENDING)
            if (targetDoc.ConflictHold === true || targetDoc.ConflictHold === 1) {
                return {
                    status: 409,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        status: 'CONFLICT_PENDING',
                        answer: `Document "${targetDoc.FileName}" is held under active conflict governance review. Answers cannot be provided for this document until the conflict is resolved.`,
                        documentId: targetDoc.DocumentId,
                        openConflictId: targetDoc.OpenConflictId || null,
                        sources: [],
                        insufficientEvidence: true,
                        correlationId
                    })
                };
            }

            if (targetDoc.IngestionStatus === 'PendingApproval' || targetDoc.IngestionStatus === 'PendingReview' || targetDoc.IngestionStatus === 'Pending') {
                return {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        status: 'PENDING_APPROVAL',
                        answer: `Document "${targetDoc.FileName}" has financial fact conflicts awaiting human approval and is not yet available for querying.`,
                        documentId: targetDoc.DocumentId,
                        sources: [],
                        insufficientEvidence: true,
                        correlationId
                    })
                };
            }

            if (targetDoc.IngestionStatus === 'Rejected') {
                return {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        status: 'REJECTED',
                        answer: `Document "${targetDoc.FileName}" was rejected during conflict governance review and its facts are excluded from reporting.`,
                        documentId: targetDoc.DocumentId,
                        sources: [],
                        insufficientEvidence: true,
                        correlationId
                    })
                };
            }

            if (targetDoc.IngestionStatus === 'Superseded') {
                return {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        status: 'SUPERSEDED',
                        answer: `Document "${targetDoc.FileName}" has been superseded by a more authoritative or restated financial filing and its facts are excluded from reporting.`,
                        documentId: targetDoc.DocumentId,
                        sources: [],
                        insufficientEvidence: true,
                        correlationId
                    })
                };
            }

            if (targetDoc.IngestionStatus === 'PartiallyApproved') {
                // Check if the query asks about a rejected or pending fact in this document
                try {
                    const { getPool } = require('../services/sql');
                    const sql = require('mssql');
                    const pool = await getPool();
                    const unapprovedFactsRes = await pool.request()
                        .input('DocId', sql.BigInt, targetDoc.DocumentId)
                        .query(`
                                SELECT ISNULL(m.CanonicalMetric, f.Metric) AS Metric, f.NormalizedValue, f.Currency, f.MappingStatus 
                                FROM dbo.FinancialFacts f 
                                LEFT JOIN dbo.Metrics m ON f.MetricId = m.MetricId
                                WHERE f.DocumentId = @DocId AND f.MappingStatus IN ('Rejected', 'Pending')
                            `);
                    const unapprovedFacts = unapprovedFactsRes.recordset || [];
                    const qLower = question.toLowerCase();
                    const matchedFact = unapprovedFacts.find(uf =>
                        uf.Metric && qLower.includes(uf.Metric.toLowerCase())
                    );
                    if (matchedFact) {
                        const isRejected = matchedFact.MappingStatus === 'Rejected';
                        return {
                            status: 200,
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                status: isRejected ? 'REJECTED_FACT' : 'PENDING_FACT',
                                answer: isRejected
                                    ? `The figure for "${matchedFact.Metric}" in "${targetDoc.FileName}" was explicitly rejected during financial conflict resolution and cannot be cited in reporting.`
                                    : `The figure for "${matchedFact.Metric}" in "${targetDoc.FileName}" is currently pending human conflict review and is not yet approved for reporting.`,
                                documentId: targetDoc.DocumentId,
                                sources: [],
                                insufficientEvidence: true,
                                correlationId
                            })
                        };
                    }
                } catch {
                    // ignore
                }
            }

            if (targetDoc.IngestionStatus === 'Failed') {
                return {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        status: 'FAILED',
                        answer: `Ingestion previously failed for document "${targetDoc.FileName}". Please re-ingest the document.`,
                        documentId: targetDoc.DocumentId,
                        sources: [],
                        insufficientEvidence: true,
                        correlationId
                    })
                };
            }

            searchFilter = `source eq '${targetDoc.FileName.replace(/'/g, "''")}'`;
        }

        if ((!targetDoc || /\.xlsx?$/i.test(targetDoc.FileName)) && !basisFollowUp) {
            try {
                const match = await lookupWorkbookCell(targetDoc?.DocumentId ?? null, question);
                if (match) {
                    const status = match.needsClarification ? 'NEEDS_CLARIFICATION'
                        : match.insufficientEvidence ? 'NO_APPROVED_EVIDENCE' : 'SUCCESS';
                    const resolvedDocumentId = match.documentId ?? targetDoc?.DocumentId ?? null;
                    return {
                        status: 200,
                        jsonBody: {
                            status,
                            governanceStatus: status,
                            routeUsed: 'WORKBOOK_SQL',
                            answer: acknowledge(match.answer),
                            sources: match.source ? [{ documentId: resolvedDocumentId, fileName: match.fileName, sourceLocation: match.source }] : [],
                            documentId: resolvedDocumentId,
                            insufficientEvidence: Boolean(match.insufficientEvidence || match.needsClarification),
                            ...(match.needsClarification ? { clarificationDetails: { candidateOptions: { workbooks: match.choices } } } : {}),
                            correlationId
                        }
                    };
                }
            } catch (error) {
                context.warn(`[${correlationId}] Direct workbook lookup unavailable: ${error.code || error.name}`);
            }
        }

        // STEP 1: Dynamic catalog load + Intent classification & disambiguation
        currentStep = 'STEP 1: INTENT CLASSIFICATION';
        context.log(`[${correlationId}] === ${currentStep} ===`);

        const userGroupsList = userGroupsHeader ? userGroupsHeader.split(',').map(g => g.trim()).filter(Boolean) : null;
        const catalog = await getApprovedDimensionCatalog({
            documentId: targetDoc ? targetDoc.DocumentId : null,
            userGroups: userGroupsList
        }).catch(() => null);

        const intent = await classifyIntent(question, {
            correlationId,
            catalog,
            documentId: targetDoc ? targetDoc.DocumentId : null
        });
        context.log(`[${correlationId}] Step 1 Output (Intent Routing):`);
        context.log(`[${correlationId}]   - Selected Route: ${intent.route}`);
        context.log(`[${correlationId}]   - Intent Type: ${intent.intentType}`);
        context.log(`[${correlationId}]   - Operation: ${intent.operation || 'SINGLE_FACT'}`);
        context.log(`[${correlationId}]   - Is Comparison: ${intent.isComparison}`);
        context.log(`[${correlationId}]   - Target Entities: [${(intent.entities || []).join(', ')}]`);
        context.log(`[${correlationId}]   - Target Periods/Dates: [${(intent.periods || []).join(', ')}]`);
        context.log(`[${correlationId}]   - Target Metrics: [${(intent.metrics || []).join(', ')}]`);
        context.log(`[${correlationId}]   - Routing Confidence: ${intent.confidence}`);
        context.log(`[${correlationId}]   - Reasoning: ${intent.reasoning}`);

        // WP17: Check for OUT_OF_SCOPE_QUESTION or NEEDS_CLARIFICATION
        if (intent.intentType === 'OUT_OF_SCOPE' || intent.route === 'OUT_OF_SCOPE') {
            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status: 'OUT_OF_SCOPE_QUESTION',
                    governanceStatus: 'OUT_OF_SCOPE_QUESTION',
                    answer: isArabic
                        ? 'هذا السؤال خارج نطاق الخدمة. يجيب نظام فينورا فقط على الأسئلة المتعلقة بالقوائم المالية المعتمدة وفق معايير التقارير المالية الدولية وتقارير الموارد البشرية.'
                        : 'This question is out of scope. Finora AI only answers questions regarding approved financial statements and HR reports.',
                    documentId: targetDoc ? targetDoc.DocumentId : null,
                    sources: [],
                    sqlSources: [],
                    ragSources: [],
                    factsUsed: [],
                    insufficientEvidence: true,
                    correlationId
                })
            };
        }

        if (intent.needsClarification || intent.intentType === 'NEEDS_CLARIFICATION' || intent.route === 'NEEDS_CLARIFICATION') {
            const clarificationAnswer = intent.clarificationQuestion || (isArabic
                ? 'يرجى توضيح سؤالك: حدد اسم الكيان بدقة، أو الفترة المالية، أو المؤشر المالي المطلوب.'
                : 'Please clarify your question: specify the exact entity, period (e.g., Q1 2026), or metric you are referring to.');
            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status: 'NEEDS_CLARIFICATION',
                    governanceStatus: 'NEEDS_CLARIFICATION',
                    answer: acknowledge(clarificationAnswer),
                    clarificationDetails: {
                        reason: intent.reasoning || null,
                        candidateOptions: intent.candidateOptions || null
                    },
                    conversationContext: buildClarificationContext(question, targetDoc?.DocumentId ?? null, intent),
                    documentId: targetDoc ? targetDoc.DocumentId : null,
                    sources: [],
                    sqlSources: [],
                    ragSources: [],
                    factsUsed: [],
                    insufficientEvidence: true,
                    correlationId
                })
            };
        }

        const routeUsed = basisFollowUp ? 'DIRECT_SQL' : intent.route;
        const needSql = routeUsed === 'DIRECT_SQL' || routeUsed === 'MIXED';
        const needRag = routeUsed === 'AZURE_SEARCH' || routeUsed === 'MIXED';

        let finalAnswer = '';
        let formattedSources = [];
        let sqlSources = [];
        let ragSources = [];
        let relevantFacts = [];
        let relevantChunks = [];
        let calculations = [];
        let insufficientEvidence = false;
        let totalInputTokens = intent?.usage?.inputTokens || 0;
        let totalOutputTokens = intent?.usage?.outputTokens || 0;

        // SQL LEG: Retrieve parameterized SQL facts & compute deterministic calculations
        if (needSql) {
            currentStep = 'FLOW A: PARAMETERIZED SQL RETRIEVAL & CALCULATIONS';
            context.log(`[${correlationId}] === ${currentStep} ===`);

            const sqlFilters = {
                metrics: (intent.sqlMetrics && intent.sqlMetrics.length > 0) ? intent.sqlMetrics : (intent.metrics || []),
                entities: (intent.sqlEntities && intent.sqlEntities.length > 0) ? intent.sqlEntities : (intent.entities || []),
                periods: intent.periods || [],
                reportingBases: intent.reportingBases || [],
                allowSubPeriodsForYear: Boolean(intent.allowSubPeriodsForYear || ['TREND', 'PERIOD_COMPARISON', 'TOTAL'].includes(intent.operation))
            };

            const scopedSqlFacts = await getFactsWithConflictContext(
                targetDoc ? targetDoc.DocumentId : null,
                userGroupsList,
                sqlFilters
            );
            relevantFacts = findRelevantStructuredFacts(question, scopedSqlFacts, intent);

            // For PartiallyApproved documents, only consider facts that specifically matched the query
            if (targetDoc && targetDoc.IngestionStatus === 'PartiallyApproved' && scopedSqlFacts.length > 0) {
                const qWords = question.toLowerCase().split(/[\s,?;:()"]+/).filter(w => w.length > 2);
                const strictlyMatched = relevantFacts.filter(f => {
                    const m = String(f.Metric || f.metric || f.CanonicalMetric || '').toLowerCase();
                    return qWords.some(w => m.includes(w));
                });
                if (strictlyMatched.length === 0) {
                    relevantFacts = [];
                }
            }

            context.log(`[${correlationId}] Step 2A Output: Retrieved ${relevantFacts.length} matching structured fact(s) from SQL`);

            if (relevantFacts.length > 0) {
                // Evaluate deterministic math strictly using selected SQL facts
                const mathCalcs = evaluateDeterministicCalculations(question, relevantFacts, intent);
                if (mathCalcs.length > 0) {
                    calculations.push(...mathCalcs);
                    context.log(`[${correlationId}]   - Evaluated ${mathCalcs.length} deterministic calculation(s).`);
                } else if (intent.isComparison && intent.periods && intent.periods.length >= 2) {
                    const periodDiffs = computePeriodComparison(relevantFacts, intent.periods[0], intent.periods[1]);
                    if (periodDiffs.length > 0) {
                        calculations.push(...periodDiffs);
                        context.log(`[${correlationId}]   - Computed ${periodDiffs.length} period-over-period comparison variance(s).`);
                    }
                }

                const conflictsPresent = relevantFacts.filter(f => f.hasConflict);
                if (conflictsPresent.length > 0) {
                    context.log(`[${correlationId}]   - Active Conflicts Found: ${conflictsPresent.length}`);
                }
            } else if (targetDoc && targetDoc.IngestionStatus === 'PartiallyApproved' && routeUsed === 'DIRECT_SQL') {
                context.log(`[${correlationId}] Flow A Notice: Target document is PartiallyApproved and 0 approved SQL facts matched. Narrative RAG suppressed.`);
                finalAnswer = `Document "${targetDoc.FileName}" has partial approval status. Only approved financial facts may be cited in reporting, and no approved figures matched your query. Unapproved narrative content cannot be cited.`;
                insufficientEvidence = true;
            }
        }

        // RAG LEG: Execute Azure AI Search ONLY when user asks for narrative information or mixed context
        if (needRag && !(targetDoc && targetDoc.IngestionStatus === 'PartiallyApproved' && routeUsed === 'AZURE_SEARCH')) {
            if (targetDoc && targetDoc.IngestionStatus === 'PartiallyApproved') {
                context.log(`[${correlationId}] Mixed Query Notice: Narrative RAG suppressed for PartiallyApproved document "${targetDoc.FileName}".`);
                relevantChunks = [];
            } else {
                currentStep = 'FLOW B: AZURE AI SEARCH (NARRATIVE)';
                context.log(`[${correlationId}] === ${currentStep} ===`);

                try {
                    const queryVector = await embeddingsService.generateEmbedding(question, correlationId);

                    let allowedDocumentIds = [];
                    try {
                        allowedDocumentIds = await getSearchAllowList(userGroupsList);
                    } catch (dbErr) {
                        context.warn(`[${correlationId}] Failed to retrieve SQL search allow-list: ${dbErr.message}`);
                    }

                    context.log(`[${correlationId}] Step 2B: Searching Azure AI Search index (Allow-list size: ${allowedDocumentIds.length})...`);
                    const rawChunks = await azureSearchService.searchSimilar(queryVector, {
                        top: 4,
                        filter: searchFilter,
                        allowedDocumentIds,
                        searchText: question
                    });

                    relevantChunks = filterRelevantChunks(question, rawChunks || [], intent);
                } catch (searchErr) {
                    context.warn(`[${correlationId}] Search flow error: ${searchErr.message}`);
                    relevantChunks = [];
                }
                context.log(`[${correlationId}] Step 2B Output: Retained ${relevantChunks.length} relevant narrative chunk(s).`);
            }
        } else if (needRag && targetDoc && targetDoc.IngestionStatus === 'PartiallyApproved' && routeUsed === 'AZURE_SEARCH') {
            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status: 'SUCCESS',
                    answer: `Document "${targetDoc.FileName}" has partial approval status. Narrative document excerpts cannot be cited to prevent exposing rejected or unapproved financial figures.`,
                    documentId: targetDoc.DocumentId,
                    sources: [],
                    sqlSources: [],
                    ragSources: [],
                    insufficientEvidence: true,
                    correlationId
                })
            };
        }

        // SYNTHESIS STEP: Ground answer strictly in selected SQL facts/calculations and/or RAG narrative chunks
        const hasSqlEvidence = relevantFacts.length > 0 || calculations.length > 0;
        const hasRagEvidence = relevantChunks.length > 0;

        if (!finalAnswer && ((routeUsed === 'DIRECT_SQL' && hasSqlEvidence) ||
            (routeUsed === 'AZURE_SEARCH' && hasRagEvidence) ||
            (routeUsed === 'MIXED' && (hasSqlEvidence || hasRagEvidence)))) {
            currentStep = 'ANSWER SYNTHESIS';
            context.log(`[${correlationId}] === ${currentStep} (${routeUsed}) ===`);

            let llmResult = null;
            let usedSqlFactIndices = null;
            let usedChunkIndices = null;

            try {
                llmResult = await generateAnswer(question, relevantChunks, relevantFacts, calculations, correlationId);
                finalAnswer = llmResult.answer;
                insufficientEvidence = llmResult.insufficientEvidence;
                usedSqlFactIndices = llmResult.usedSqlFactIndices && llmResult.usedSqlFactIndices.length > 0
                    ? llmResult.usedSqlFactIndices
                    : null;
                usedChunkIndices = llmResult.usedChunkIndices && llmResult.usedChunkIndices.length > 0
                    ? llmResult.usedChunkIndices
                    : null;
                if (llmResult.usage) {
                    totalInputTokens += llmResult.usage.inputTokens || 0;
                    totalOutputTokens += llmResult.usage.outputTokens || 0;
                }
            } catch (err) {
                context.warn(`[${correlationId}] LLM synthesis unavailable (${err.message}). Using deterministic answer formulation.`);
                const parts = [];
                if (calculations.length > 0) {
                    parts.push(calculations.map(c => {
                        if (c.type === 'TOTAL' || c.type === 'CATEGORY_SUM') return `Total ${c.metric}: ${c.calculatedTotal} ${c.currency || ''}`.trim();
                        if (c.type === 'PERIOD_COMPARISON') return `Comparison for ${c.metric} (${c.entity || 'Global'}): ${c.period1} (${c.period1Value}) vs ${c.period2} (${c.period2Value}), difference = ${c.difference} ${c.currency || ''}`.trim();
                        if (c.type === 'VARIANCE') return `Variance for ${c.metric} (${c.entity || 'Global'}): difference = ${c.difference} ${c.currency || ''}`.trim();
                        if (c.type === 'TREND') return `Trend for ${c.metric} (${c.entity || 'Global'}): ${(c.points || []).map(p => `${p.period}: ${p.value}`).join(', ')} (Overall: ${c.overallDirection}, ${c.overallChange})`;
                        if (c.type === 'CROSS_ENTITY_COMPARISON') return `Cross-entity ${c.metric} (${c.period}): ${(c.rankings || []).map(r => `${r.entity}: ${r.value}`).join(', ')}`;
                        if (c.type === 'CONFLICT_CHECK') return `Conflict check (${c.status}): ${c.conflictCount} conflict(s) found`;
                        return JSON.stringify(c);
                    }).join('. '));
                } else if (relevantFacts.length > 0) {
                    parts.push(relevantFacts.map(f => `${f.Metric} for ${f.Entity || 'Global'} (${f.PeriodLabel || 'N/A'}): ${f.NumericValue !== null && f.NumericValue !== undefined ? f.NumericValue : f.TextValue} ${f.Currency || f.Unit || ''}`.trim()).join('; '));
                }
                if (relevantChunks.length > 0) {
                    parts.push(relevantChunks.map((c, idx) => `[TEXT-${idx + 1}] ${c.content}`).join('\n'));
                }
                finalAnswer = parts.join('\n\n');
                insufficientEvidence = parts.length === 0;
            }

            // Ensure facts backing deterministic calculations are always preserved in usedSqlFactIndices
            if (usedSqlFactIndices && calculations.length > 0) {
                const calcFactIds = new Set();
                for (const c of calculations) {
                    if (c.provenance?.baseFactId) calcFactIds.add(c.provenance.baseFactId);
                    if (c.provenance?.comparisonFactId) calcFactIds.add(c.provenance.comparisonFactId);
                    if (c.provenance?.period1FactId) calcFactIds.add(c.provenance.period1FactId);
                    if (c.provenance?.period2FactId) calcFactIds.add(c.provenance.period2FactId);
                    for (const id of (c.provenance?.componentFactIds || c.provenance?.factIds || [])) calcFactIds.add(id);
                }
                const mergedSet = new Set(usedSqlFactIndices);
                relevantFacts.forEach((f, idx) => {
                    if (f.FactId && calcFactIds.has(f.FactId)) mergedSet.add(idx);
                });
                usedSqlFactIndices = Array.from(mergedSet).sort((a, b) => a - b);
            }

            if (insufficientEvidence) {
                finalAnswer = '';
                formattedSources = [];
                sqlSources = [];
                ragSources = [];
            } else {
                const distinct = buildDistinctSources({
                    relevantFacts,
                    relevantChunks,
                    usedSqlFactIndices,
                    usedChunkIndices
                });
                sqlSources = distinct.sqlSources;
                ragSources = distinct.ragSources;
                formattedSources = distinct.sources;
                relevantFacts = distinct.activeFacts;

                if (finalAnswer && !/(?:\*\*Sources|\bSources\s*:|\*\*المصادر|مصادر)/i.test(finalAnswer) && (sqlSources.length > 0 || ragSources.length > 0)) {
                    const footer = formatSourcesFooter({ sqlSources, ragSources, isArabic });
                    if (footer) {
                        finalAnswer = `${finalAnswer.trim()}\n\n${footer}`;
                    }
                }
            }
        } else if (!finalAnswer) {
            insufficientEvidence = true;
            formattedSources = [];
            sqlSources = [];
            ragSources = [];
        }

        if (targetDoc && /\.xlsx?$/i.test(targetDoc.FileName) && !basisFollowUp && insufficientEvidence
            && !hasSqlEvidence && ['SINGLE_FACT', 'NARRATIVE'].includes(intent.operation)) {
            try {
                const catalogAnswer = await answerCatalogQuestion(targetDoc.DocumentId, question, correlationId);
                if (catalogAnswer) {
                    return {
                        status: 200,
                        jsonBody: {
                            status: 'SUCCESS',
                            governanceStatus: 'SUCCESS',
                            routeUsed: 'WORKBOOK_SQL',
                            answer: acknowledge(catalogAnswer),
                            documentId: targetDoc.DocumentId,
                            insufficientEvidence: false,
                            correlationId
                        }
                    };
                }
            } catch (error) {
                context.warn(`[${correlationId}] Workbook lookup unavailable: ${error.message}`);
            }
        }

        const tokenUsage = {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens: totalInputTokens + totalOutputTokens
        };

        // STEP 3: Assemble response and log token usage
        context.log(`[${correlationId}] [Job: ${correlationId}] === TOKEN USAGE PER REQUEST ===`);
        context.log(`[${correlationId}]   - LLM Provider:               ${activeModelInfo.provider}`);
        context.log(`[${correlationId}]   - LLM Model:                  ${activeModelInfo.model}`);
        context.log(`[${correlationId}]   - Input (Prompt) Tokens:      ${tokenUsage.inputTokens}`);
        context.log(`[${correlationId}]   - Output (Completion) Tokens: ${tokenUsage.outputTokens}`);
        context.log(`[${correlationId}]   - Total Tokens:               ${tokenUsage.totalTokens}`);
        context.log(`[${correlationId}] >>> CHAT REQUEST COMPLETED SUCCESSFULLY <<< JobID=${correlationId}, Route=${routeUsed}, LLM=${activeModelInfo.model}`);

        const isNoEvidence = insufficientEvidence || (!finalAnswer && formattedSources.length === 0 && relevantFacts.length === 0);
        const status = isNoEvidence ? 'NO_APPROVED_EVIDENCE' : 'SUCCESS';
        const governanceStatus = status;

        if (isNoEvidence && (!finalAnswer || finalAnswer.length === 0)) {
            finalAnswer = isArabic
                ? 'لم يتم العثور على أي أدلة أو بيانات معتمدة في السجلات المالية المعتمدة للإجابة على هذا السؤال.'
                : 'No approved evidence was found in the authoritative financial records to answer this question.';
        }

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                status,
                governanceStatus,
                routeUsed,
                intentType: intent.intentType,
                operation: intent.operation || 'SINGLE_FACT',
                answer: acknowledge(finalAnswer),
                conversationContext: isNoEvidence ? undefined : buildFactContext(relevantFacts, targetDoc?.DocumentId ?? null),
                documentId: targetDoc ? targetDoc.DocumentId : (relevantFacts[0]?.DocumentId || null),
                sources: formattedSources,
                sqlSources,
                ragSources,
                factsUsed: relevantFacts.map(f => ({
                    metric: f.Metric,
                    entity: f.Entity,
                    period: f.PeriodLabel,
                    reportingBasis: f.ReportingBasis || 'Actual',
                    value: f.NumericValue !== null && f.NumericValue !== undefined ? f.NumericValue : f.TextValue,
                    unit: f.Unit,
                    currency: f.Currency,
                    location: f.SourceLocation,
                    sourceFile: f.SourceFileName,
                    authorityRank: f.AuthorityRank,
                    authorityType: f.AuthorityType,
                    hasConflict: f.hasConflict || false,
                    conflictStatus: f.conflictStatus || null,
                    conflictExplanation: f.conflictExplanation || null
                })),
                calculations,
                insufficientEvidence,
                tokenUsage,
                llmProvider: activeModelInfo.provider,
                llmModel: activeModelInfo.model,
                jobId: correlationId,
                correlationId
            })
        };

    } catch (error) {
        context.error(`[${correlationId}] !!! CHAT FAILED AT [${currentStep}] !!!`);
        context.error(`[${correlationId}] Error: ${error.message}`);
        if (error.stack) context.error(`[${correlationId}] Stack: ${error.stack}`);
        return toErrorResponse(error, correlationId);
    }
};

app.http('chat', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: chatHandler
});

module.exports = {
    chatHandler
};

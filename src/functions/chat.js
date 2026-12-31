const { app } = require('@azure/functions');
const { validateChatRequest } = require('../utils/validation');
const { toErrorResponse, NotFoundError } = require('../utils/errors');
const { getDocumentById, getApprovedDimensionCatalog, getSearchAllowList } = require('../services/sql');
const { getFileHistoryIntent, resolveFileNameStem, getLatestFileAttempt } = require('../services/file-processing-history');
const { interpretTimestampFallback } = require('../services/timestamp-intent-interpreter');
const { hasFactMetadataDimensions, resolveFactMetadataSources } = require('../services/fact-metadata-resolver');
const { answerCatalogQuestion, lookupWorkbookCell } = require('../services/workbook-storage');
const { classifyIntent, classifyIntentByRules } = require('../services/intent-classifier');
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
const { canUseContext, continueQuestion, buildResolvedSlots, buildClarificationContext, buildFactContext, buildAttemptContext, buildRagContext, detectLocalFollowUp, resolveFollowUpSlots } = require('../services/chat-follow-up');
const {
    isResetCommand,
    checkDuplicateActivity,
    loadRecentTurnsAndContext,
    buildNextContext,
    toFollowUpContext,
    buildCompactEvidence,
    saveTurn
} = require('../services/chat-turns');
const {
    detectMemoryCommand,
    extractMemoryCandidates,
    upsertMemory,
    listActiveMemories,
    retrieveRelevantMemories,
    forgetMatchingMemories,
    forgetAllMemories,
    formatMemoryContext
} = require('../services/user-memory');

function timestampIso(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function formatProcessingDuration(milliseconds) {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
    if (milliseconds < 1000) return `${milliseconds} milliseconds`;
    const seconds = milliseconds / 1000;
    if (seconds < 60) return `${seconds.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} seconds`;
    const wholeSeconds = Math.floor(seconds);
    const hours = Math.floor(wholeSeconds / 3600);
    const minutes = Math.floor((wholeSeconds % 3600) / 60);
    const remainingSeconds = wholeSeconds % 60;
    return [hours && `${hours} hour${hours === 1 ? '' : 's'}`,
        minutes && `${minutes} minute${minutes === 1 ? '' : 's'}`,
        remainingSeconds && `${remainingSeconds} second${remainingSeconds === 1 ? '' : 's'}`]
        .filter(Boolean).join(' ');
}

function buildFileTimestampResponse(intent, record) {
    const requested = intent.timestampType || 'all';
    if (Array.isArray(requested)) {
        const parts = requested.map(timestampType => buildFileTimestampResponse({ timestampType }, record));
        const available = parts.some(part => part.status === 'SUCCESS');
        return {
            status: available ? 'SUCCESS' : 'NO_APPROVED_EVIDENCE',
            answer: parts.map(part => part.answer).join('\n'),
            fileMetadata: Object.assign({}, ...parts.map(part => part.fileMetadata)),
            insufficientEvidence: !available
        };
    }
    if (requested === 'longestProcessing') {
        const result = buildFileTimestampResponse({ timestampType: 'processingDuration' }, record);
        return { ...result, answer: 'Longest accessible completed attempt. ' + result.answer,
            fileMetadata: { ...result.fileMetadata, VersionSelection: 'Longest completed processing attempt' } };
    }
    if (['sourceAge', 'modificationAge', 'modifiedBeforeCreated', 'modifiedAfterCreated'].includes(requested)) {
        const age = requested.endsWith('Age');
        const created = buildFileTimestampResponse({ timestampType: 'sourceCreated' }, record);
        const modified = buildFileTimestampResponse({ timestampType: 'sourceModified' }, record);
        if (age) {
            const selected = requested === 'sourceAge' ? created : modified;
            if (selected.insufficientEvidence) return selected;
            const date = selected.fileMetadata[requested === 'sourceAge' ? 'SourceCreatedAt' : 'SourceModifiedAt'];
            const elapsed = Date.now() - Date.parse(date);
            const days = Math.floor(elapsed / 86400000);
            return elapsed < 0
                ? { ...selected, status: 'NO_APPROVED_EVIDENCE', insufficientEvidence: true,
                    answer: `The recorded timestamp for ${record.FileName} is in the future (${date}).` }
                : { ...selected, answer: `${record.FileName} was ${requested === 'sourceAge' ? 'created' : 'modified'} ${days > 0 ? `${days} day(s)` : formatProcessingDuration(elapsed)} ago (${date}).` };
        }
        const c = created.fileMetadata.SourceCreatedAt;
        const m = modified.fileMetadata.SourceModifiedAt;
        const available = Boolean(c && m);
        const yes = requested === 'modifiedBeforeCreated' ? m < c : m > c;
        return { status: available ? 'SUCCESS' : 'NO_APPROVED_EVIDENCE',
            answer: available ? `${yes ? 'Yes' : 'No'}. ${record.FileName} was created at ${c} and modified at ${m}.`
                : `Both source timestamps are needed to compare creation and modification for ${record.FileName}.`,
            fileMetadata: { ...created.fileMetadata, ...modified.fileMetadata }, insufficientEvidence: !available };
    }
    const timestampFields = {
        sourceCreated: ['SourceCreatedAt', 'Source-created time'],
        sourceModified: ['SourceModifiedAt', 'Source-modified time'],
        processingStarted: ['StartedAt', 'Processing start time'],
        processingFinished: ['FinishedAt', 'Processing finish time']
    };
    const base = {
        FileName: record.FileName,
        FileVersion: record.FileVersion || null,
        SourceType: record.SourceType,
        Status: record.Status,
        VersionSelection: Number(record.VersionRank) === 0
            ? 'Latest processing attempt; latest source version cannot be verified'
            : 'Latest source version by SourceModifiedAt'
    };
    const warnings = [];
    if (record.SourceDatesInconsistent) {
        warnings.push('The stored source-created time is later than the source-modified time; please verify the source metadata.');
    }

    if (requested === 'latestVersion') {
        if (Number(record.VersionRank) === 0) {
            return {
                status: 'NO_APPROVED_EVIDENCE',
                answer: `I found a processing record for ${record.FileName}, but no source-modified timestamp is available to verify which version is latest.`,
                fileMetadata: base,
                insufficientEvidence: true
            };
        }
        const modifiedAt = timestampIso(record.SourceModifiedAt);
        const version = record.FileVersion || null;
        return {
            status: version ? 'SUCCESS' : 'NO_APPROVED_EVIDENCE',
            answer: `The latest version of ${record.FileName} is ${version || 'not recorded'}, selected by source-modified time${modifiedAt ? ` (${modifiedAt} UTC)` : ''}.${warnings.length ? ` Warning: ${warnings.join(' ')}` : ''}`,
            fileMetadata: { ...base, SourceModifiedAt: modifiedAt },
            insufficientEvidence: !version
        };
    }

    if (requested === 'uploadReceived') {
        return {
            status: 'NO_APPROVED_EVIDENCE',
            answer: 'A separate file-received/uploaded timestamp is not recorded. FinChat can report the processing start time, but that is not the same as the exact upload time.',
            fileMetadata: base,
            insufficientEvidence: true
        };
    }

    if (['sourceCreated', 'sourceModified', 'all'].includes(requested) && Number(record.VersionRank) === 0) {
        return {
            status: 'NO_APPROVED_EVIDENCE',
            answer: `I found a processing record for ${record.FileName}, but it has no source-modified timestamp. I can't verify which source version is latest, so I can't safely report its ${requested === 'sourceCreated' ? 'creation' : 'modification'} time.`,
            fileMetadata: base,
            insufficientEvidence: true
        };
    }

    if (requested === 'processingDuration') {
        const started = timestampIso(record.StartedAt);
        const finished = timestampIso(record.FinishedAt);
        const durationMs = started && finished
            ? new Date(finished).getTime() - new Date(started).getTime()
            : null;
        if (durationMs === null) {
            const stillProcessing = !record.FinishedAt && record.Status === 'Processing';
            return {
                status: stillProcessing ? 'SUCCESS' : 'NO_APPROVED_EVIDENCE',
                answer: stillProcessing
                    ? `Processing has not finished for ${record.FileName}; a completed duration is not available yet.`
                    : 'Processing duration is unavailable because a valid stored start and finish timestamp are required.',
                fileMetadata: base,
                insufficientEvidence: !stillProcessing
            };
        }
        if (durationMs < 0) {
            return {
                status: 'NO_APPROVED_EVIDENCE',
                answer: 'Processing duration is unavailable because the stored finish time is earlier than the start time. Please verify the processing timestamps.',
                fileMetadata: base,
                insufficientEvidence: true
            };
        }
        const duration = formatProcessingDuration(durationMs);
        return {
            status: 'SUCCESS',
            answer: `${record.FileName} took ${duration} to process.`,
            fileMetadata: { ...base, ProcessingDuration: duration, ProcessingDurationMs: durationMs },
            insufficientEvidence: false
        };
    }

    if (requested === 'processingFinished' && !record.FinishedAt) {
        return {
            status: record.Status === 'Processing' ? 'SUCCESS' : 'NO_APPROVED_EVIDENCE',
            answer: record.Status === 'Processing'
                ? `Processing has not finished for ${record.FileName}, so there is no finish timestamp yet.`
                : `A processing finish timestamp was not recorded for ${record.FileName}.`,
            fileMetadata: base,
            insufficientEvidence: record.Status !== 'Processing'
        };
    }

    const selectedFields = requested === 'all'
        ? Object.keys(timestampFields)
        : [requested];
    const metadata = { ...base };
    const labels = [];
    for (const key of selectedFields) {
        const [column, label] = timestampFields[key];
        const value = timestampIso(record[column]);
        metadata[column] = value;
        labels.push(`${label}: ${value || 'not recorded'}`);
    }
    const missingRequestedValue = selectedFields.some(key => !metadata[timestampFields[key][0]]);
    const answer = `${record.FileName}${record.FileVersion ? ` (version ${record.FileVersion})` : ''}. ${labels.join('. ')}.${warnings.length ? ` Warning: ${warnings.join(' ')}` : ''}`;
    return {
        status: missingRequestedValue ? 'NO_APPROVED_EVIDENCE' : 'SUCCESS',
        answer,
        fileMetadata: metadata,
        insufficientEvidence: missingRequestedValue
    };
}

function resolveFileTimestampClarification(question, conversationContext) {
    const clarification = conversationContext?.fileTimestampClarification;
    const candidates = Array.isArray(clarification?.candidates) ? clarification.candidates : [];
    const selected = candidates.find(candidate =>
        String(candidate).trim().toLowerCase() === String(question || '').trim().replace(/["“”]/g, '').replace(/[?.!]+$/, '').toLowerCase()
    );
    if (!selected) return null;
    return {
        fileName: selected,
        timestampType: clarification.timestampType || 'all'
    };
}

function buildFactMetadataResult(timestampType, resolution, acknowledge, requestDocumentId = null) {
    const { matchedFacts = [], authoritativeFacts = [], conflictedFacts = [], fileAttempts = [] } = resolution || {};
    if (matchedFacts.length === 0) {
        return {
            status: 'NO_APPROVED_EVIDENCE',
            answer: 'No authorized approved financial fact matched the entity and metric in your question.',
            fileMetadata: null,
            previousFileMetadata: null,
            sources: [],
            factsUsed: [],
            insufficientEvidence: true
        };
    }
    if (authoritativeFacts.length === 0 && conflictedFacts.length > 0) {
        return {
            status: 'NEEDS_CLARIFICATION',
            answer: 'The matching fact has an unresolved conflict, so I cannot identify an authoritative source file timestamp yet.',
            fileMetadata: null,
            previousFileMetadata: null,
            sources: [],
            factsUsed: [],
            insufficientEvidence: true
        };
    }
    if (fileAttempts.length === 0) {
        return {
            status: 'NO_APPROVED_EVIDENCE',
            answer: 'I found matching approved facts, but no accessible file processing metadata was found for their source files.',
            fileMetadata: null,
            previousFileMetadata: null,
            sources: [],
            factsUsed: [],
            insufficientEvidence: true
        };
    }

    const entries = fileAttempts.map(({ latest, previous, matchedDocumentIds = [] }) => {
        const response = buildFileTimestampResponse({ timestampType }, latest);
        const previousResponse = previous
            ? buildFileTimestampResponse({ timestampType }, previous)
            : null;
        const sourceDocumentIds = new Set(matchedDocumentIds.map(Number));
        const factSourceVersions = authoritativeFacts
            .filter(fact => sourceDocumentIds.has(Number(fact.DocumentId)))
            .map(fact => ({
                documentId: fact.DocumentId,
                fileName: fact.SourceFileName || null,
                fileVersion: fact.SourceFileVersion || null
            }));
        return { latest, previous, response, previousResponse, factSourceVersions };
    });
    const successfulEntries = entries.filter(entry => entry.response.status === 'SUCCESS');
    const allRequestedValuesAvailable = successfulEntries.length === entries.length;
    const answer = entries.map(entry => {
        const versions = [...new Set(entry.factSourceVersions.map(item => item.fileVersion).filter(Boolean))];
        const latestVersion = entry.latest.FileVersion || null;
        const versionNote = versions.length || latestVersion
            ? ` Fact source version(s): ${versions.join(', ') || 'not recorded'}. Latest available file version: ${latestVersion || 'not recorded'}.`
            : '';
        return `${entry.response.answer}${versionNote}`;
    }).join('\n');
    const toMetadata = entry => ({
        ...entry.response.fileMetadata,
        FactSourceVersions: entry.factSourceVersions,
        ...(entry.previousResponse?.fileMetadata ? { PreviousVersion: entry.previousResponse.fileMetadata } : {})
    });
    const sources = entries.map((entry, index) => ({
        id: `FILE-META-${index + 1}`,
        citationType: 'FILE_METADATA',
        documentId: entry.latest.DocumentId || null,
        fileName: entry.latest.FileName,
        source: entry.latest.FileName,
        fileVersion: entry.latest.FileVersion || null,
        sourceModifiedAt: timestampIso(entry.latest.SourceModifiedAt),
        citation: `[FILE-META-${index + 1}] ${entry.latest.FileName}${entry.latest.FileVersion ? ` (version ${entry.latest.FileVersion})` : ''}`
    }));
    const status = allRequestedValuesAvailable ? 'SUCCESS' : 'NO_APPROVED_EVIDENCE';
    return {
        status,
        answer: acknowledge(answer),
        documentId: requestDocumentId || (entries.length === 1 ? (entries[0].latest.DocumentId || null) : null),
        fileMetadata: entries.length === 1 ? toMetadata(entries[0]) : entries.map(toMetadata),
        previousFileMetadata: entries.length === 1
            ? (entries[0].previousResponse?.fileMetadata || null)
            : entries.map(entry => entry.previousResponse?.fileMetadata || null),
        sources,
        factsUsed: [],
        insufficientEvidence: successfulEntries.length === 0
    };
}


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
        const requestConversationId = requestInput.conversationId || null;
        const sessionTenantId = request.headers.get('x-user-tenant-id') || body?.tenantId || null;
        const sessionUserId = request.headers.get('x-user-id') || body?.userId || null;
        context.log(`[${correlationId}] [ChatSession] conversationId=${requestConversationId || 'N/A'}, activityId=${requestInput.activityId || 'N/A'}, conversationType=${requestInput.conversationType || 'N/A'}, tenantId=${sessionTenantId || 'N/A'}, userId=${sessionUserId || 'N/A'}`);

        let turnSession = null;
        if (requestConversationId && sessionTenantId && sessionUserId) {
            turnSession = await loadRecentTurnsAndContext({
                tenantId: sessionTenantId,
                conversationId: requestConversationId,
                userId: sessionUserId,
                conversationType: requestInput.conversationType
            }).catch(err => {
                context.warn(`[${correlationId}] [ChatTurns] loadRecentTurnsAndContext unavailable: ${err.message}`);
                return null;
            });
            if (turnSession) {
                context.log(`[${correlationId}] [ChatTurns] Loaded sessionKey=${turnSession.sessionKey.slice(0, 12)}..., expired=${turnSession.expired}, recentTurns=${turnSession.turns.length}`);
                if (requestInput.activityId) {
                    const dupTurn = await checkDuplicateActivity({
                        sessionKey: turnSession.sessionKey,
                        activityId: requestInput.activityId
                    }).catch(() => null);
                    if (dupTurn) {
                        context.log(`[${correlationId}] [ChatTurns] Duplicate activityId=${requestInput.activityId}, returning stored turnId=${dupTurn.turnId}`);
                        return {
                            status: 200,
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                status: dupTurn.status,
                                governanceStatus: dupTurn.status,
                                routeUsed: dupTurn.route,
                                intentType: dupTurn.intent,
                                answer: dupTurn.assistantAnswer,
                                conversationId: requestConversationId,
                                duplicate: true,
                                correlationId
                            })
                        };
                    }
                }
            }
        }

        const persistAndRespond = async (payload, resolvedQuestionText = requestInput.question) => {
            let savedTurn = null;
            if (turnSession) {
                const nextContext = buildNextContext(turnSession.workingContext, {
                    ...payload,
                    question: requestInput.question
                });
                const evidenceJson = buildCompactEvidence(payload);
                savedTurn = await saveTurn({
                    sessionKey: turnSession.sessionKey,
                    tenantId: sessionTenantId,
                    conversationId: requestConversationId,
                    userId: sessionUserId,
                    conversationType: requestInput.conversationType,
                    activityId: requestInput.activityId,
                    userQuestion: requestInput.question,
                    resolvedQuestion: resolvedQuestionText,
                    assistantAnswer: payload.answer,
                    contextJson: nextContext,
                    status: payload.status,
                    route: payload.routeUsed || null,
                    intent: payload.intentType || null,
                    correlationId,
                    evidenceJson
                }).catch(err => {
                    context.warn(`[${correlationId}] [ChatTurns] saveTurn error: ${err.message}`);
                    return null;
                });
            }

            // Automatic long-term memory extraction after successful exchange (non-blocking failure)
            if (sessionTenantId && sessionUserId && payload.status === 'SUCCESS' &&
                !['MEMORY', 'SESSION_RESET', 'SOCIAL'].includes(payload.routeUsed)) {
                const candidates = extractMemoryCandidates(requestInput.question);
                for (const candidate of candidates) {
                    await upsertMemory({
                        tenantId: sessionTenantId,
                        userId: sessionUserId,
                        candidate,
                        sourceTurnId: savedTurn?.turnId || null
                    }).catch(err => context.warn(`[${correlationId}] [UserMemory] auto-upsert failed: ${err.message}`));
                }
            }

            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestConversationId ? { ...payload, conversationId: requestConversationId } : payload)
            };
        };

        // Handle conversation reset command (clears active context only, never deletes memories or history)
        if (turnSession && isResetCommand(requestInput.question)) {
            return await persistAndRespond({
                status: 'SUCCESS',
                governanceStatus: 'SUCCESS',
                routeUsed: 'SESSION_RESET',
                intentType: 'RESET',
                answer: 'Conversation context cleared. Your saved long-term preferences are still intact.',
                sources: [],
                insufficientEvidence: false,
                correlationId
            }, requestInput.question);
        }

        // Handle explicit natural-language memory commands before financial intent processing
        const memoryCommand = (sessionTenantId && sessionUserId) ? detectMemoryCommand(requestInput.question) : null;
        if (memoryCommand) {
            let memAnswer = '';
            let memStatus = 'SUCCESS';
            try {
                if (memoryCommand.action === 'DO_NOT_REMEMBER') {
                    memAnswer = 'Okay, I will not save that to your long-term memory.';
                } else if (memoryCommand.action === 'LIST') {
                    const list = await listActiveMemories({ tenantId: sessionTenantId, userId: sessionUserId });
                    memAnswer = list.length
                        ? `Here is what I remember about you:\n${list.map(m => `- [${m.memoryType}] ${m.memoryContent}`).join('\n')}`
                        : 'I do not have any saved long-term memories for you yet.';
                } else if (memoryCommand.action === 'FORGET_ALL') {
                    const count = await forgetAllMemories({ tenantId: sessionTenantId, userId: sessionUserId });
                    memAnswer = count > 0
                        ? `I have deactivated all ${count} saved memory item(s) for your account.`
                        : 'You had no active saved memories to remove.';
                } else if (memoryCommand.action === 'FORGET') {
                    const result = await forgetMatchingMemories({
                        tenantId: sessionTenantId,
                        userId: sessionUserId,
                        target: memoryCommand.target
                    });
                    if (result.status === 'DELETED') {
                        memAnswer = `Forgotten: "${result.matches[0].memoryContent}"`;
                    } else if (result.status === 'AMBIGUOUS') {
                        memStatus = 'NEEDS_CLARIFICATION';
                        memAnswer = `Multiple memories match "${memoryCommand.target}". Please specify which one to forget:\n${result.matches.map(m => `- ${m.memoryContent}`).join('\n')}`;
                    } else {
                        memAnswer = `I could not find an active memory matching "${memoryCommand.target}".`;
                    }
                } else if (memoryCommand.action === 'UPDATE') {
                    const updated = await upsertMemory({
                        tenantId: sessionTenantId,
                        userId: sessionUserId,
                        candidate: { content: `${memoryCommand.target}: ${memoryCommand.value}`, explicit: true }
                    });
                    memAnswer = updated
                        ? `Updated your saved preference: "${updated.memoryContent}"`
                        : 'I could not save that preference (sensitive or financial values cannot be stored in memory).';
                } else if (memoryCommand.action === 'REMEMBER') {
                    const saved = await upsertMemory({
                        tenantId: sessionTenantId,
                        userId: sessionUserId,
                        candidate: { content: memoryCommand.content, explicit: true }
                    });
                    memAnswer = saved
                        ? `Saved to your long-term memory: "${saved.memoryContent}"`
                        : 'I cannot save that to memory (sensitive credentials and financial figures are not stored).';
                }
            } catch (memErr) {
                context.warn(`[${correlationId}] [UserMemory] command failed: ${memErr.message}`);
                memAnswer = 'Unable to update your long-term memory right now. Please try again later.';
            }
            return await persistAndRespond({
                status: memStatus,
                governanceStatus: memStatus,
                routeUsed: 'MEMORY',
                intentType: `MEMORY_${memoryCommand.action}`,
                answer: memAnswer,
                sources: [],
                insufficientEvidence: false,
                correlationId
            }, requestInput.question);
        }

        // Retrieve relevant long-term user memories (independent of ConversationId)
        const relevantMemories = (sessionTenantId && sessionUserId)
            ? await retrieveRelevantMemories({
                tenantId: sessionTenantId,
                userId: sessionUserId,
                question: requestInput.question
            }).catch(err => {
                context.warn(`[${correlationId}] [UserMemory] retrieve failed: ${err.message}`);
                return [];
            })
            : [];
        const memoryContextSummary = formatMemoryContext(relevantMemories);
        if (memoryContextSummary) {
            context.log(`[${correlationId}] [UserMemory] Loaded ${relevantMemories.length} relevant memory item(s)`);
        }

        const hasSessionIdentity = Boolean(requestConversationId && sessionTenantId && sessionUserId);
        const previous = turnSession
            ? toFollowUpContext(turnSession.workingContext, requestConversationId)
            : (hasSessionIdentity ? undefined : body.conversationContext);
        const recentTurns = turnSession?.turns || [];
        context.log(`[${correlationId}] [ChatTurns] Context passed in (source=${turnSession ? 'SQL' : (hasSessionIdentity ? 'SQL_UNAVAILABLE' : 'BODY')}, recentTurns=${recentTurns.length}): ${JSON.stringify(previous || null)}`);
        const originalQuestion = requestInput.question;
        const preprocessedOriginalQuestion = preprocessQuery(originalQuestion).preprocessedQuestion;
        const fileTimestampChoice = resolveFileTimestampClarification(originalQuestion, previous);
        const catalogHistoryIntent = getFileHistoryIntent(preprocessedOriginalQuestion, requestInput.documentId);
        const fallbackHistoryIntent = fileTimestampChoice ? null : await interpretTimestampFallback(
            preprocessedOriginalQuestion, requestInput.documentId, catalogHistoryIntent, correlationId);
        const isFileHistoryQuestion = Boolean(fileTimestampChoice || fallbackHistoryIntent || catalogHistoryIntent);
        const userGroupsHeader = request.headers.get('x-user-groups') || (body && body.userGroups) || null;
        const followUpGroups = (typeof userGroupsHeader === 'string' && userGroupsHeader.trim())
            ? userGroupsHeader.split(',').map(g => g.trim()).filter(Boolean)
            : null;
        const compatibleContext = canUseContext(requestInput.documentId, previous, requestConversationId);
        const followUpCatalog = (!isFileHistoryQuestion && (compatibleContext || recentTurns.length > 0 || originalQuestion.length <= 160))
            ? await getApprovedDimensionCatalog({
                documentId: requestInput.documentId,
                userGroups: followUpGroups
            }).catch(() => null)
            : null;
        const topicMetadata = compatibleContext && previous ? {
            activeTopic: previous.activeTopic || (previous.fact ? 'FINANCIAL' : (previous.ragTopic ? 'NARRATIVE' : null)),
            hasFinancialContext: Boolean(previous.fact),
            hasNarrativeContext: Boolean(previous.ragTopic)
        } : null;
        let interpreted = !isFileHistoryQuestion
            ? await interpretConversation(preprocessedOriginalQuestion,
                compatibleContext ? previous : null, correlationId, {
                    catalog: followUpCatalog,
                    reportingBases: followUpCatalog?.bases || followUpCatalog?.reportingBases,
                    topicMetadata,
                    logger: context.log?.bind(context),
                    forceLlm: useConversationLlm
                })
            : null;
        if (!interpreted && !isFileHistoryQuestion) {
            interpreted = detectLocalFollowUp(originalQuestion, compatibleContext ? previous : null, followUpCatalog);
        }
        if ((compatibleContext && (previous?.fact || previous?.lastAttempt) || recentTurns.length > 0) &&
            ['CORRECTION', 'PERIOD_CHANGE', 'COMPARISON_FOLLOWUP', 'TEMPORAL_QUERY'].includes(interpreted?.kind)) {
            interpreted = resolveFollowUpSlots(interpreted, followUpCatalog, previous, recentTurns);
        }
        if (interpreted?.answer) {
            return await persistAndRespond({
                status: 'SUCCESS',
                governanceStatus: 'SUCCESS',
                routeUsed: 'SOCIAL',
                answer: interpreted.answer,
                sources: [],
                insufficientEvidence: false,
                correlationId
            }, originalQuestion);
        }
        const acknowledge = answer => interpreted?.acknowledgement && answer
            ? interpreted.acknowledgement + '\n\n' + answer : answer;
        const { question, documentId } = continueQuestion(originalQuestion, requestInput.documentId, previous, interpreted, requestConversationId);
        const resolvedSlots = (question !== originalQuestion)
            ? buildResolvedSlots(compatibleContext ? previous : null, interpreted)
            : null;
        context.log(`[${correlationId}] [ChatTurns] Follow-up resolution: interpreted=${JSON.stringify(interpreted || null)}, originalQuestion=${JSON.stringify(originalQuestion)}, resolvedQuestion=${JSON.stringify(question)}, resolvedSlots=${JSON.stringify(resolvedSlots)}`);
        const basisFollowUp = interpreted?.kind === 'REPORTING_BASIS';
        if ((basisFollowUp || ['ENTITY_REFERENCE', 'PERIOD_CHANGE', 'COMPARISON_FOLLOWUP', 'CORRECTION', 'TEMPORAL_QUERY', 'NARRATIVE_FOLLOWUP', 'UNRESOLVED_FOLLOWUP'].includes(interpreted?.kind)) && question === originalQuestion) {
            const amb = interpreted?.ambiguous;
            const ambChoices = Array.isArray(amb?.choices) && amb.choices.length > 1 ? amb.choices : null;
            const ambDim = amb?.dimension;
            const baseFact = previous?.fact || previous?.lastAttempt || {};
            const term = interpreted?.requestText || 'that';
            const basisPrefix = baseFact.reportingBasis && baseFact.reportingBasis.toLowerCase() !== 'actual'
                ? baseFact.reportingBasis + ' ' : '';
            let templateQuestion = originalQuestion;
            if (ambChoices && baseFact.entity && baseFact.metric && baseFact.period) {
                if (ambDim === 'periods') templateQuestion = `What was ${basisPrefix}${baseFact.metric} for ${baseFact.entity} in ${term}?`;
                else if (ambDim === 'metrics') templateQuestion = `What was ${basisPrefix}${term} for ${baseFact.entity} in ${baseFact.period}?`;
                else if (ambDim === 'entities') templateQuestion = `What was ${basisPrefix}${baseFact.metric} for ${term} in ${baseFact.period}?`;
            }
            const followUpClarification = ambChoices && ambDim
                ? {
                    question: templateQuestion,
                    documentId: documentId ?? null,
                    clarification: { choices: { [ambDim]: ambChoices }, term },
                    ...(requestConversationId ? { conversationId: requestConversationId } : {})
                }
                : undefined;
            const dimLabel = { periods: 'period', metrics: 'metric', entities: 'entity' }[ambDim] || 'option';
            const invalidQuarter = interpreted?.kind === 'UNRESOLVED_FOLLOWUP' && /\bQ(?:0|[5-9]|\d{2,})\b/i.test(term);
            return await persistAndRespond({
                status: 'NEEDS_CLARIFICATION',
                governanceStatus: 'NEEDS_CLARIFICATION',
                answer: acknowledge(ambChoices
                    ? `Which ${dimLabel} did you mean: ${ambChoices.join(', ')}?`
                    : (invalidQuarter
                        ? `Invalid period "${term}". Please specify a valid quarter (Q1–Q4) or fiscal year.`
                        : 'Which entity, metric, and period do you mean?')),
                ...(ambChoices && ambDim ? { clarificationDetails: { candidateOptions: { [ambDim]: ambChoices } } } : {}),
                ...(followUpClarification ? { conversationContext: followUpClarification } : {}),
                documentId,
                sources: [],
                sqlSources: [],
                ragSources: [],
                factsUsed: [],
                insufficientEvidence: true,
                correlationId
            }, question);
        }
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

        let historyIntent = fileTimestampChoice
            ? { documentId, fileName: fileTimestampChoice.fileName, timestampType: fileTimestampChoice.timestampType }
            : fallbackHistoryIntent || getFileHistoryIntent(question, documentId);
        let deferredFactMetadataIntent = null;
        if (historyIntent) {
            currentStep = 'FILE PROCESSING HISTORY';
            if (historyIntent.needsFileClarification) {
                return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
                    status: 'NEEDS_CLARIFICATION', governanceStatus: 'NEEDS_CLARIFICATION', routeUsed: 'DIRECT_SQL',
                    answer: 'Which file do you mean? Please provide its filename or document ID.',
                    documentId, fileMetadata: null, previousFileMetadata: null, insufficientEvidence: true, correlationId
                }) };
            }
            if (historyIntent?.allowStemMatch) {
                const matchedFileNames = await resolveFileNameStem(historyIntent);
                if (matchedFileNames.length > 1) {
                    const answer = `I found multiple files matching "${historyIntent.fileName}": ${matchedFileNames.join(', ')}. Which file do you mean?`;
                    return {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            status: 'NEEDS_CLARIFICATION',
                            governanceStatus: 'NEEDS_CLARIFICATION',
                            routeUsed: 'DIRECT_SQL',
                            answer: acknowledge(answer),
                            documentId,
                            fileMetadata: null,
                            previousFileMetadata: null,
                            clarificationDetails: {
                                reason: 'The filename without an extension matches multiple accessible files.',
                                candidateOptions: { files: matchedFileNames }
                            },
                            conversationContext: {
                                fileTimestampClarification: {
                                    fileNameStem: historyIntent.fileName,
                                    timestampType: historyIntent.timestampType || 'all',
                                    candidates: matchedFileNames
                                }
                            },
                            insufficientEvidence: true,
                            correlationId
                        })
                    };
                }
                if (matchedFileNames.length === 0) {
                    // Unquoted, extensionless text may be an entity/metric phrase
                    // (e.g. "Northbay revenue"), not a filename. Defer it to the
                    // existing SQL intent and fact matching flow before failing it.
                    deferredFactMetadataIntent = historyIntent;
                    historyIntent = null;
                }
                if (historyIntent && matchedFileNames.length === 1) historyIntent.fileName = matchedFileNames[0];
                if (historyIntent) historyIntent.allowStemMatch = false;
            }
            if (historyIntent) {
                const history = await getLatestFileAttempt(historyIntent);
                const latest = history?.latest || null;
                const timestampResponse = history?.attempts?.length ? {
                    status: 'SUCCESS', insufficientEvidence: false,
                    answer: `Processing history for ${latest.FileName}. Showing ${history.attempts.length} of ${latest.TotalAttempts || history.attempts.length} attempts.`,
                    fileMetadata: { FileName: latest.FileName, TotalAttempts: latest.TotalAttempts,
                        Attempts: history.attempts.map(attempt => ({
                            FileVersion: attempt.FileVersion, Status: attempt.Status,
                            SourceCreatedAt: timestampIso(attempt.SourceCreatedAt), SourceModifiedAt: timestampIso(attempt.SourceModifiedAt),
                            StartedAt: timestampIso(attempt.StartedAt), FinishedAt: timestampIso(attempt.FinishedAt)
                        })) }
                } : latest
                    ? buildFileTimestampResponse(historyIntent, latest)
                    : {
                        status: 'NO_APPROVED_EVIDENCE',
                        answer: 'No accessible matching file processing record was found.',
                        fileMetadata: null,
                        insufficientEvidence: true
                    };
                return {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        status: timestampResponse.status,
                        governanceStatus: timestampResponse.status,
                        routeUsed: 'DIRECT_SQL',
                        answer: acknowledge(timestampResponse.answer),
                        documentId,
                        fileMetadata: timestampResponse.fileMetadata,
                        previousFileMetadata: null,
                        ...(fileTimestampChoice ? { conversationContext: { fileTimestampClarification: null } } : {}),
                        insufficientEvidence: timestampResponse.insufficientEvidence,
                        correlationId
                    })
                };
            }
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

        const classify = deferredFactMetadataIntent ? classifyIntentByRules : classifyIntent;
        const intent = await classify(question, {
            correlationId,
            catalog,
            documentId: targetDoc ? targetDoc.DocumentId : null,
            metadataQuery: Boolean(deferredFactMetadataIntent)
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

        const factMetadataRequest = Boolean(deferredFactMetadataIntent && hasFactMetadataDimensions(intent));
        if (deferredFactMetadataIntent && !factMetadataRequest) {
            const answer = deferredFactMetadataIntent.needsFileClarification
                ? 'Which file do you mean? Please provide its filename or document ID so I can look up the correct metadata.'
                : `I couldn't find an accessible file named "${deferredFactMetadataIntent.fileName}". Check the name, or provide its full filename including the extension.`;
            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status: deferredFactMetadataIntent.needsFileClarification ? 'NEEDS_CLARIFICATION' : 'NO_APPROVED_EVIDENCE',
                    governanceStatus: deferredFactMetadataIntent.needsFileClarification ? 'NEEDS_CLARIFICATION' : 'NO_APPROVED_EVIDENCE',
                    routeUsed: 'DIRECT_SQL',
                    answer: acknowledge(answer),
                    documentId,
                    fileMetadata: null,
                    previousFileMetadata: null,
                    insufficientEvidence: true,
                    correlationId
                })
            };
        }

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
            return await persistAndRespond({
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
            }, question);
        }

        if (factMetadataRequest) {
            intent.route = 'DIRECT_SQL';
            intent.intentType = 'FACT_METADATA';
            intent.operation = 'FACT_METADATA';
            currentStep = 'FACT-BASED FILE METADATA LOOKUP';
            context.log(`[${correlationId}] Resolving file metadata from approved fact source documents.`);
            const metadataResolution = await resolveFactMetadataSources({
                question,
                intent,
                documentId: targetDoc?.DocumentId ?? null,
                userGroups: userGroupsList
            });
            const metadataResult = buildFactMetadataResult(
                deferredFactMetadataIntent.timestampType || 'sourceModified',
                metadataResolution,
                acknowledge,
                targetDoc?.DocumentId ?? null
            );
            const sources = metadataResult.sources || [];
            const responseStatus = metadataResult.status;
            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    status: responseStatus,
                    governanceStatus: responseStatus,
                    routeUsed: 'DIRECT_SQL',
                    intentType: 'FACT_METADATA',
                    operation: 'FACT_METADATA',
                    answer: metadataResult.answer,
                    documentId: metadataResult.documentId,
                    fileMetadata: metadataResult.fileMetadata,
                    previousFileMetadata: metadataResult.previousFileMetadata,
                    sources,
                    sqlSources: sources,
                    ragSources: [],
                    factsUsed: metadataResult.factsUsed || [],
                    calculations: [],
                    insufficientEvidence: metadataResult.insufficientEvidence,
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

            const rawMetrics = (intent.sqlMetrics && intent.sqlMetrics.length > 0) ? intent.sqlMetrics : (intent.metrics || []);
            const rawEntities = (intent.sqlEntities && intent.sqlEntities.length > 0) ? intent.sqlEntities : (intent.entities || []);
            const rawPeriods = intent.dateRange ? [] : (intent.periods || []);
            const rawBases = intent.reportingBases || [];
            const sqlFilters = {
                metrics: rawMetrics.length > 0 ? rawMetrics : (resolvedSlots?.metrics || []),
                entities: rawEntities.length > 0 ? rawEntities : (resolvedSlots?.entities || []),
                periods: rawPeriods.length > 0 ? rawPeriods : (resolvedSlots?.periods || []),
                dateRange: intent.dateRange || null,
                reportingBases: rawBases.length > 0 ? rawBases : (resolvedSlots?.reportingBases || []),
                allowSubPeriodsForYear: Boolean(intent.allowSubPeriodsForYear || ['TREND', 'PERIOD_COMPARISON', 'TOTAL'].includes(intent.operation))
            };

            const scopedSqlFacts = await getFactsWithConflictContext(
                targetDoc ? targetDoc.DocumentId : null,
                userGroupsList,
                sqlFilters
            );
            relevantFacts = findRelevantStructuredFacts(question, scopedSqlFacts, intent);

            // Narrow SINGLE_FACT responses to exact requested (entity, metric, period[, basis]) when multiple rows are returned,
            // preserving conflict facts so governance warnings are never dropped.
            if (intent.operation === 'SINGLE_FACT' && relevantFacts.length > 1 &&
                Array.isArray(intent.entities) && intent.entities.length === 1 &&
                Array.isArray(intent.metrics) && intent.metrics.length === 1 &&
                Array.isArray(intent.periods) && intent.periods.length === 1) {
                const norm = v => String(v || '').trim().toLowerCase();
                const tEnt = norm(intent.entities[0]);
                const tMet = norm(intent.metrics[0]);
                const tPer = norm(intent.periods[0]).replace(/\s+/g, ' ');
                const tBasis = Array.isArray(intent.reportingBases) && intent.reportingBases.length === 1
                    ? norm(intent.reportingBases[0]) : null;
                let exact = relevantFacts.filter(f =>
                    f.hasConflict || (
                        norm(f.Entity || f.EntityName) === tEnt &&
                        norm(f.Metric || f.CanonicalMetric) === tMet &&
                        norm(f.PeriodLabel || f.PeriodName).replace(/\s+/g, ' ') === tPer
                    )
                );
                if (exact.length > 1) {
                    const preferredBasis = tBasis || 'actual';
                    const byBasis = exact.filter(f => f.hasConflict || norm(f.ReportingBasis || 'Actual') === preferredBasis);
                    if (byBasis.length > 0) exact = byBasis;
                }
                if (exact.length > 0 && exact.length < relevantFacts.length) {
                    relevantFacts = exact;
                }
            }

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

        return await persistAndRespond({
            status,
            governanceStatus,
            routeUsed,
            intentType: intent.intentType,
            operation: intent.operation || 'SINGLE_FACT',
            answer: acknowledge(finalAnswer),
            conversationContext: isNoEvidence
                ? buildAttemptContext(question, targetDoc?.DocumentId ?? null, intent)
                : (() => {
                    const factCtx = buildFactContext(relevantFacts, targetDoc?.DocumentId ?? null);
                    const ragCtx = buildRagContext(question, relevantChunks, targetDoc?.DocumentId ?? null);
                    if (factCtx && ragCtx) {
                        return { ...factCtx, ragTopic: ragCtx.ragTopic };
                    }
                    return factCtx || ragCtx;
                })(),
            documentId: targetDoc ? targetDoc.DocumentId : (relevantFacts[0]?.DocumentId || null),
            sources: formattedSources,
            sqlSources,
            ragSources,
            ...(relevantMemories.length > 0 ? { memoriesUsed: relevantMemories.map(m => ({ memoryType: m.memoryType, memoryKey: m.memoryKey, memoryContent: m.memoryContent })) } : {}),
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
        }, question);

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

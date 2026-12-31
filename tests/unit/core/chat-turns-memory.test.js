const test = require('node:test');
const assert = require('node:assert/strict');
const { setPool, resetPool } = require('../../../src/services/sql');
const model = require('../../../src/services/model-client');
const { chatHandler } = require('../../../src/functions/chat');
const {
    computeSessionKey,
    loadRecentTurnsAndContext,
    checkDuplicateActivity,
    deriveWorkingContext,
    saveTurn,
    purgeExpiredTurns
} = require('../../../src/services/chat-turns');

function createInMemoryPool(factRows = []) {
    const turns = [];

    return {
        turns,
        pool: {
            connected: true,
            request() {
                const params = {};
                return {
                    input(name, _type, val) {
                        params[name] = val;
                        return this;
                    },
                    async query(sqlText) {
                        // ChatTurns
                        if (sqlText.includes('SELECT TOP 10 TurnId') && sqlText.includes('FROM dbo.ChatTurns')) {
                            const rows = turns
                                .filter(t => t.SessionKey === params.SessionKey)
                                .sort((a, b) => b.TurnNumber - a.TurnNumber)
                                .slice(0, 10);
                            return { recordset: rows };
                        }
                        if (sqlText.includes('SELECT TOP 1 TurnId') && sqlText.includes('ActivityId = @ActivityId')) {
                            const hit = turns.find(t => t.SessionKey === params.SessionKey && t.ActivityId === params.ActivityId);
                            return { recordset: hit ? [hit] : [] };
                        }
                        if (sqlText.includes('ISNULL(MAX(TurnNumber), 0) + 1')) {
                            const max = turns
                                .filter(t => t.SessionKey === params.SessionKey)
                                .reduce((acc, t) => Math.max(acc, t.TurnNumber), 0);
                            return { recordset: [{ NextTurn: max + 1 }] };
                        }
                        if (sqlText.includes('INSERT INTO dbo.ChatTurns')) {
                            if (params.ActivityId && turns.some(t => t.SessionKey === params.SessionKey && t.ActivityId === params.ActivityId)) {
                                const err = new Error('Unique constraint violation');
                                err.number = 2601;
                                throw err;
                            }
                            turns.push({
                                TurnId: params.TurnId,
                                SessionKey: params.SessionKey,
                                TenantId: params.TenantId,
                                ConversationId: params.ConversationId,
                                UserId: params.UserId,
                                ConversationType: params.ConversationType,
                                ActivityId: params.ActivityId,
                                TurnNumber: params.TurnNumber,
                                UserQuestion: params.UserQuestion,
                                ResolvedQuestion: params.ResolvedQuestion,
                                AssistantAnswer: params.AssistantAnswer,
                                ContextJson: params.ContextJson,
                                Status: params.Status,
                                Route: params.Route,
                                Intent: params.Intent,
                                CorrelationId: params.CorrelationId,
                                EvidenceJson: params.EvidenceJson,
                                CreatedAt: params.Now
                            });
                            return { rowsAffected: [1] };
                        }
                        if (sqlText.includes('UPDATE TOP (@BatchSize) dbo.ChatTurns')) {
                            let count = 0;
                            for (const t of turns) {
                                const hasText = t.UserQuestion !== null || t.ResolvedQuestion !== null || t.AssistantAnswer !== null || t.ContextJson !== null || t.EvidenceJson !== null;
                                if (hasText && new Date(t.CreatedAt) < params.TurnTextCutoff) {
                                    t.UserQuestion = null;
                                    t.ResolvedQuestion = null;
                                    t.AssistantAnswer = null;
                                    t.ContextJson = null;
                                    t.EvidenceJson = null;
                                    count++;
                                }
                            }
                            return { rowsAffected: [count] };
                        }
                        if (sqlText.includes('DELETE TOP (@BatchSize) FROM dbo.ChatTurns')) {
                            const before = turns.length;
                            for (let i = turns.length - 1; i >= 0; i--) {
                                if (new Date(turns[i].CreatedAt) < params.AuditCutoff) turns.splice(i, 1);
                            }
                            return { rowsAffected: [before - turns.length] };
                        }

                        // Facts / catalog mocks
                        if (sqlText.includes('SELECT DISTINCT') || sqlText.includes('ORDER BY f.FactId')) {
                            return { recordset: factRows };
                        }
                        return { recordset: [] };
                    }
                };
            }
        }
    };
}

test('Single-table ChatTurns handles isolation, idempotency, expiry, reset, and retention cleanup', async () => {
    const store = createInMemoryPool();
    const now = new Date('2026-12-31T10:00:00Z');

    const k1 = computeSessionKey('tenant-a', 'conv-1', 'user-1');
    const k2 = computeSessionKey('tenant-a', 'conv-1', 'user-2');
    const k3 = computeSessionKey('tenant-b', 'conv-1', 'user-1');
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);

    const saved1 = await saveTurn({
        sessionKey: k1,
        tenantId: 'tenant-a',
        conversationId: 'conv-1',
        userId: 'user-1',
        conversationType: 'groupChat',
        activityId: 'act-1',
        userQuestion: 'What is Revenue for Contoso in FY 2026 Q1?',
        resolvedQuestion: 'What is Revenue for Contoso in FY 2026 Q1?',
        assistantAnswer: 'Revenue is 5M.',
        contextJson: { lastFact: { entity: 'Contoso', metric: 'Revenue', period: 'FY 2026 Q1' } },
        status: 'SUCCESS',
        route: 'DIRECT_SQL',
        intent: 'SINGLE_PERIOD_FACT',
        pool: store.pool,
        now
    });
    assert.equal(saved1.duplicate, false);

    // Duplicate ActivityId rejected
    const dup = await saveTurn({
        sessionKey: k1, tenantId: 'tenant-a', conversationId: 'conv-1', userId: 'user-1',
        activityId: 'act-1', userQuestion: 'dup', assistantAnswer: 'dup', status: 'SUCCESS', pool: store.pool, now
    });
    assert.equal(dup.duplicate, true);
    const foundDup = await checkDuplicateActivity({ sessionKey: k1, activityId: 'act-1', pool: store.pool });
    assert.equal(foundDup.assistantAnswer, 'Revenue is 5M.');

    // Group user isolation
    const u2 = await loadRecentTurnsAndContext({ tenantId: 'tenant-a', conversationId: 'conv-1', userId: 'user-2', pool: store.pool, now });
    assert.equal(u2.turns.length, 0);
    assert.deepEqual(u2.workingContext, {});

    // 24h expiry clears derived context without deleting history
    const after25h = new Date(now.getTime() + 25 * 3600 * 1000);
    const expired = await loadRecentTurnsAndContext({ tenantId: 'tenant-a', conversationId: 'conv-1', userId: 'user-1', pool: store.pool, now: after25h });
    assert.equal(expired.expired, true);
    assert.deepEqual(expired.workingContext, {});
    assert.equal(expired.turns.length, 1);

    // Reset clears context from that turn forward
    const resetCtx = deriveWorkingContext([
        { route: 'DIRECT_SQL', context: { lastFact: { entity: 'Contoso' } }, createdAt: now },
        { route: 'SESSION_RESET', context: {}, createdAt: now }
    ], now);
    assert.deepEqual(resetCtx.workingContext, {});

    // 30-day text redaction & 365-day audit deletion
    const after40d = await purgeExpiredTurns({ pool: store.pool, now: new Date(now.getTime() + 40 * 24 * 3600 * 1000) });
    assert.equal(after40d.redactedTurns, 1);
    assert.equal(store.turns[0].UserQuestion, null);
    assert.equal(store.turns[0].AssistantAnswer, null);
    assert.equal(store.turns[0].ContextJson, null);
    const after400d = await purgeExpiredTurns({ pool: store.pool, now: new Date(now.getTime() + 400 * 24 * 3600 * 1000) });
    assert.equal(after400d.deletedAuditTurns, 1);
    assert.equal(store.turns.length, 0);
});

test('chatHandler integrates single-table ChatTurns reset, idempotency, and direct single-turn mode', async t => {
    const store = createInMemoryPool([
        { FactId: 1, DocumentId: 101, Entity: 'Juniper Retail LLC', Metric: 'Revenue', PeriodLabel: 'FY 2026 Q1', ReportingBasis: 'Actual', NumericValue: 8000000, Currency: 'AED', SourceFileName: 'J.xlsx', IngestionStatus: 'Succeeded', MappingStatus: 'Approved' }
    ]);
    setPool(store.pool);
    t.after(resetPool);
    const prevFlag = process.env.CONVERSATION_LLM_ENABLED;
    process.env.CONVERSATION_LLM_ENABLED = 'false';
    t.after(() => {
        if (prevFlag === undefined) delete process.env.CONVERSATION_LLM_ENABLED;
        else process.env.CONVERSATION_LLM_ENABLED = prevFlag;
    });
    t.mock.method(model, 'chatCompletion', async options => ({
        text: options.responseFormat ? '{}' : 'Revenue is 8,000,000 AED. [SQL-1]'
    }));

    async function ask(question, { conversationId = 'c-2', activityId, tenantId = 't-1', userId = 'u-1' } = {}) {
        const res = await chatHandler({
            url: 'http://localhost/api/chat',
            headers: new Headers(),
            json: async () => ({ question, conversationId, activityId, tenantId, userId, conversationType: 'personal' })
        }, { log() {}, warn() {}, error() {} });
        assert.equal(res.status, 200);
        return res.jsonBody || JSON.parse(res.body);
    }

    // 1. Reset clears active context
    const reset = await ask('start over', { conversationId: 'c-2', activityId: 'a-3' });
    assert.equal(reset.routeUsed, 'SESSION_RESET');
    const q = await ask('What is Juniper Retail LLC Actual Revenue in FY 2026 Q1?', { conversationId: 'c-2', activityId: 'a-4' });
    assert.equal(q.status, 'SUCCESS');

    // 2. Duplicate activityId returns stored turn without creating another ChatTurns row
    const turnsBefore = store.turns.length;
    const dup = await ask('What is Juniper Retail LLC Actual Revenue in FY 2026 Q1?', { conversationId: 'c-2', activityId: 'a-4' });
    assert.equal(dup.duplicate, true);
    assert.equal(store.turns.length, turnsBefore);

    // 3. Direct non-Teams API call still works single-turn
    const directRes = await chatHandler({
        url: 'http://localhost/api/chat',
        headers: new Headers(),
        json: async () => ({ question: 'What is Juniper Retail LLC Actual Revenue in FY 2026 Q1?' })
    }, { log() {}, warn() {}, error() {} });
    assert.equal(directRes.status, 200);
    assert.equal(JSON.parse(directRes.body).status, 'SUCCESS');
});

test('Single-table ChatTurns saves rebuilt ResolvedQuestion, updates ContextJson on every turn, and passes 10 turns for Compare both', async t => {
    const store = createInMemoryPool([
        { FactId: 1, DocumentId: 101, Entity: 'Juniper Retail LLC', Metric: 'Revenue', PeriodLabel: 'FY 2026 Q1', ReportingBasis: 'Actual', NumericValue: 8000000, Currency: 'AED', SourceFileName: 'J.xlsx', IngestionStatus: 'Succeeded', MappingStatus: 'Approved' },
        { FactId: 2, DocumentId: 101, Entity: 'Juniper Retail LLC', Metric: 'Revenue', PeriodLabel: 'FY 2026 Q1', ReportingBasis: 'Budget', NumericValue: 7900000, Currency: 'AED', SourceFileName: 'J.xlsx', IngestionStatus: 'Succeeded', MappingStatus: 'Approved' },
        { FactId: 3, DocumentId: 101, Entity: 'Juniper Retail LLC', Metric: 'Revenue', PeriodLabel: 'FY 2026 Q2', ReportingBasis: 'Actual', NumericValue: 8500000, Currency: 'AED', SourceFileName: 'J.xlsx', IngestionStatus: 'Succeeded', MappingStatus: 'Approved' },
        { FactId: 4, DocumentId: 102, Entity: 'Brightest Retail LLC', Metric: 'Revenue', PeriodLabel: 'FY 2026 Q1', ReportingBasis: 'Actual', NumericValue: 6100000, Currency: 'AED', SourceFileName: 'B.xlsx', IngestionStatus: 'Succeeded', MappingStatus: 'Approved' },
        { FactId: 5, DocumentId: 102, Entity: 'Brightest Retail LLC', Metric: 'Revenue', PeriodLabel: 'FY 2026 Q2', ReportingBasis: 'Actual', NumericValue: 6800000, Currency: 'AED', SourceFileName: 'B.xlsx', IngestionStatus: 'Succeeded', MappingStatus: 'Approved' }
    ]);
    setPool(store.pool);
    t.after(resetPool);
    const prevFlag = process.env.CONVERSATION_LLM_ENABLED;
    process.env.CONVERSATION_LLM_ENABLED = 'false';
    t.after(() => {
        if (prevFlag === undefined) delete process.env.CONVERSATION_LLM_ENABLED;
        else process.env.CONVERSATION_LLM_ENABLED = prevFlag;
    });
    t.mock.method(model, 'chatCompletion', async options => ({
        text: options.responseFormat ? '{}' : 'Answer [SQL-1] [SQL-2]'
    }));

    async function ask(question, activityId) {
        const res = await chatHandler({
            url: 'http://localhost/api/chat',
            headers: new Headers(),
            json: async () => ({ question, conversationId: 'conv-hist', activityId, tenantId: 't-1', userId: 'u-1', conversationType: 'personal' })
        }, { log() {}, warn() {}, error() {} });
        assert.equal(res.status, 200);
        return res.jsonBody || JSON.parse(res.body);
    }

    // Turn 1: Q1 Juniper
    const t1 = await ask('What is Juniper Retail LLC Actual Revenue in FY 2026 Q1?', 'h-1');
    assert.equal(t1.status, 'SUCCESS');

    // Turn 2: Follow-up "What about Budget?" rebuilds ResolvedQuestion in dbo.ChatTurns
    const t2 = await ask('What about Budget?', 'h-2');
    assert.equal(t2.status, 'SUCCESS');
    assert.equal(t2.factsUsed[0]?.value, 7900000);
    const turn2Row = store.turns.find(r => r.ActivityId === 'h-2');
    assert.match(turn2Row.ResolvedQuestion, /Budget Revenue for Juniper Retail LLC in FY 2026 Q1/i);
    assert.ok(JSON.parse(turn2Row.ContextJson).lastFact);

    // Turn 3-4: Q2 pair for both entities
    await ask('What is Juniper Retail LLC Actual Revenue in FY 2026 Q2?', 'h-3');
    const t4 = await ask('What about Brightest Retail LLC?', 'h-4');
    assert.equal(t4.status, 'SUCCESS');
    assert.equal(t4.factsUsed[0]?.entity, 'Brightest Retail LLC');

    // Turn 5: "Compare both" reads the loaded 10 turns and rebuilds a comparison question
    const t5 = await ask('Compare both', 'h-5');
    assert.equal(t5.status, 'SUCCESS');
    assert.equal(t5.factsUsed.length, 2);
    assert.ok(t5.factsUsed.every(f => f.period === 'FY 2026 Q2'));
    const turn5Row = store.turns.find(r => r.ActivityId === 'h-5');
    assert.match(turn5Row.ResolvedQuestion, /Compare Revenue for Juniper Retail LLC vs Brightest Retail LLC in FY 2026 Q2/i);

    // Turn 6: NO_APPROVED_EVIDENCE stores ContextJson with lastAttempt while keeping lastFact intact
    const t6 = await ask('What is Juniper Retail LLC Actual Revenue in FY 2026 Q4?', 'h-6');
    assert.equal(t6.status, 'NO_APPROVED_EVIDENCE');
    const turn6Row = store.turns.find(r => r.ActivityId === 'h-6');
    const ctx6 = JSON.parse(turn6Row.ContextJson);
    assert.ok(ctx6.lastAttempt);
    assert.equal(ctx6.lastFact?.period, 'FY 2026 Q2');

    // Turn 7: Standalone "What about revenue of Juniper Retail LLC in FY 2026 Q1" is treated as a NEW question (not UNRESOLVED_FOLLOWUP)
    const t7 = await ask('What about revenue of Juniper Retail LLC in FY 2026 Q1', 'h-7');
    assert.equal(t7.status, 'SUCCESS');
    assert.equal(t7.routeUsed, 'DIRECT_SQL');
    assert.equal(t7.factsUsed[0]?.period, 'FY 2026 Q1');
    assert.equal(t7.factsUsed[0]?.value, 8000000);

    // Turn 8: "Tell about FY 2026 Q2" resolves as a PERIOD_CHANGE follow-up (not AZURE_SEARCH)
    const t8 = await ask('Tell about FY 2026 Q2', 'h-8');
    assert.equal(t8.status, 'SUCCESS');
    assert.equal(t8.routeUsed, 'DIRECT_SQL');
    assert.equal(t8.factsUsed[0]?.period, 'FY 2026 Q2');
    assert.equal(t8.factsUsed[0]?.value, 8500000);
});

test('Generalized context-aware follow-ups preserve dual SQL/narrative context, resolve paraphrases, clarify ambiguity, and block untrusted BODY fallback', async t => {
    const { buildNextContext, toFollowUpContext } = require('../../../src/services/chat-turns');
    const {
        detectLocalFollowUp,
        resolveFollowUpSlots,
        resolveHistoricalComparison,
        continueQuestion,
        buildRagContext
    } = require('../../../src/services/chat-follow-up');
    const { interpretConversation } = require('../../../src/services/conversation-interpreter');

    // 1. Dual context preservation: SQL -> Narrative -> Financial -> Narrative
    const sqlCtx = buildNextContext({}, {
        status: 'SUCCESS',
        routeUsed: 'DIRECT_SQL',
        conversationContext: { documentId: 10, fact: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q2' } }
    });
    const ragDocA = buildRagContext('What is the travel policy?', [{ documentId: 201, fileName: 'Travel_Policy_A.pdf' }], null);
    const afterRagA = buildNextContext(sqlCtx, { status: 'SUCCESS', routeUsed: 'AZURE_SEARCH', conversationContext: ragDocA });
    assert.equal(afterRagA.activeTopic, 'NARRATIVE');
    assert.equal(afterRagA.lastFact.entity, 'Juniper Retail LLC');
    assert.equal(afterRagA.lastNarrative.fileNames[0], 'Travel_Policy_A.pdf');

    // toFollowUpContext exposes BOTH fact and ragTopic together
    const exposed = toFollowUpContext(afterRagA, 'conv-dual');
    assert.equal(exposed.activeTopic, 'NARRATIVE');
    assert.equal(exposed.fact.entity, 'Juniper Retail LLC');
    assert.equal(exposed.ragTopic.fileNames[0], 'Travel_Policy_A.pdf');

    // Switch narrative doc A -> doc B updates active narrative without erasing lastFact
    const ragDocB = buildRagContext('What is the expense cap?', [{ documentId: 202, fileName: 'Expense_Policy_B.pdf' }], null);
    const afterRagB = buildNextContext(afterRagA, { status: 'SUCCESS', routeUsed: 'AZURE_SEARCH', conversationContext: ragDocB });
    assert.equal(afterRagB.lastNarrative.fileNames[0], 'Expense_Policy_B.pdf');
    assert.equal(afterRagB.lastNarrative.documentId, 202);
    assert.equal(afterRagB.lastFact.entity, 'Juniper Retail LLC');

    // Financial follow-up right after narrative uses lastFact
    const finFollow = continueQuestion('What about Budget?', null, toFollowUpContext(afterRagB, 'conv-dual'), detectLocalFollowUp('What about Budget?', toFollowUpContext(afterRagB, 'conv-dual')));
    assert.match(finFollow.question, /Budget Revenue for Juniper Retail LLC in FY 2026 Q2/i);

    // Narrative follow-up right after narrative uses doc B and does NOT lock documentId
    const narrFollow = continueQuestion('What are the exceptions?', null, toFollowUpContext(afterRagB, 'conv-dual'), detectLocalFollowUp('What are the exceptions?', toFollowUpContext(afterRagB, 'conv-dual')));
    assert.match(narrFollow.question, /expense cap/i);
    assert.match(narrFollow.question, /Expense_Policy_B\.pdf/i);
    assert.equal(narrFollow.documentId, null);

    // Bare "Why?" with NO context returns UNRESOLVED_FOLLOWUP (never routes blindly to AZURE_SEARCH)
    assert.equal(detectLocalFollowUp('Why?', null)?.kind, 'UNRESOLVED_FOLLOWUP');

    // 2. Generalized financial follow-ups & 3-entity ambiguity
    const catalog = {
        entities: ['Brightest Retail LLC', 'Juniper Retail LLC', 'Contoso Ltd'],
        metrics: ['Revenue', 'Expenses'],
        periods: ['FY 2025', 'FY 2026 Q1', 'FY 2026 Q2', 'FY 2026 Q3'],
        bases: ['Actual', 'Budget']
    };
    const prevFin = { documentId: null, fact: { entity: 'Brightest Retail LLC', metric: 'Revenue', period: 'FY 2026 Q1' } };

    const andFy = resolveFollowUpSlots(detectLocalFollowUp('And FY 2025?', prevFin, catalog), catalog, prevFin);
    assert.match(andFy.replacements.period, /^FY\s*2025$/i);

    const sameFor = resolveFollowUpSlots(detectLocalFollowUp('Show the same for Contoso', prevFin, catalog), catalog, prevFin);
    assert.equal(sameFor.replacements.entity, 'Contoso Ltd');

    const q1q2 = resolveFollowUpSlots(detectLocalFollowUp('Compare Q1 and Q2', prevFin, catalog), catalog, prevFin);
    assert.equal(q1q2.replacements.comparePeriod, 'FY 2026 Q1');
    assert.equal(q1q2.replacements.period, 'FY 2026 Q2');

    const revExp = resolveFollowUpSlots(detectLocalFollowUp('Compare revenue and expenses', prevFin, catalog), catalog, prevFin);
    assert.deepEqual(revExp.replacements.compareMetrics, ['Revenue', 'Expenses']);

    assert.equal(detectLocalFollowUp('How much higher?', prevFin, catalog)?.kind, 'COMPARISON_FOLLOWUP');

    const threeTurns = [
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Brightest Retail LLC', metric: 'Revenue', period: 'FY 2026 Q3', reportingBasis: 'Actual' } } },
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q3', reportingBasis: 'Actual' } } },
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Contoso Ltd', metric: 'Revenue', period: 'FY 2026 Q3', reportingBasis: 'Actual' } } }
    ];
    const amb3 = resolveHistoricalComparison(threeTurns, catalog, prevFin, 'Compare both');
    assert.equal(amb3.ambiguous?.dimension, 'entities');
    assert.equal(amb3.ambiguous?.choices.length, 3);

    // 2b. T7 (Entity A, Q2) -> T8 (Entity A, Q3) -> T9 ("Compare both") compares Q2 vs Q3 (NOT older entity turns)
    const periodPairTurns = [
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Brightest Retail LLC', metric: 'Revenue', period: 'FY 2026 Q2', reportingBasis: 'Actual' } } },
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q2', reportingBasis: 'Actual' } } },
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q3', reportingBasis: 'Actual' } } }
    ];
    const pPair = resolveHistoricalComparison(periodPairTurns, catalog, prevFin, 'Compare both');
    assert.equal(pPair.replacements?.compareType, 'PERIOD');
    assert.equal(pPair.replacements?.entity, 'Juniper Retail LLC');
    assert.equal(pPair.replacements?.comparePeriod, 'FY 2026 Q2');
    assert.equal(pPair.replacements?.period, 'FY 2026 Q3');
    const pPairQ = continueQuestion('Compare both', null, prevFin, { kind: 'COMPARISON_FOLLOWUP', ...pPair });
    assert.match(pPairQ.question, /Compare Revenue for Juniper Retail LLC in FY 2026 Q2 and FY 2026 Q3/i);

    // 2c. Actual -> Budget -> "Compare both" compares Actual vs Budget
    const basisPairTurns = [
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q2', reportingBasis: 'Actual' } } },
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q2', reportingBasis: 'Budget' } } }
    ];
    const bPair = resolveHistoricalComparison(basisPairTurns, catalog, prevFin, 'Compare both');
    assert.equal(bPair.replacements?.compareType, 'BASIS');
    assert.deepEqual(bPair.replacements?.compareBases, ['Actual', 'Budget']);
    const bPairQ = continueQuestion('Compare both', null, prevFin, { kind: 'COMPARISON_FOLLOWUP', ...bPair });
    assert.match(bPairQ.question, /Compare Actual and Budget Revenue for Juniper Retail LLC in FY 2026 Q2/i);

    // 2d. Entity A Q3 (Actual) -> Entity B Q3 (Budget) -> "Compare both" still pairs both entities on Actual basis
    const mismatchBasisTurns = [
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Juniper Retail LLC', metric: 'Revenue', period: 'FY 2026 Q3', reportingBasis: 'Actual' } } },
        { status: 'SUCCESS', route: 'DIRECT_SQL', evidence: { resolved: { entity: 'Brightest Retail LLC', metric: 'Revenue', period: 'FY 2026 Q3', reportingBasis: 'Budget' } } }
    ];
    const mPair = resolveHistoricalComparison(mismatchBasisTurns, catalog, prevFin, 'Compare both');
    assert.equal(mPair.replacements?.entity, 'Juniper Retail LLC');
    assert.equal(mPair.replacements?.compareEntity, 'Brightest Retail LLC');
    assert.equal(mPair.replacements?.reportingBasis, 'Actual');

    // 3. LLM fallback accepts NARRATIVE_FOLLOWUP with ONLY non-sensitive topicMetadata
    let capturedPayload = null;
    t.mock.method(model, 'chatCompletion', async opts => {
        capturedPayload = opts.messages[1].content;
        return { text: JSON.stringify({ kind: 'NARRATIVE_FOLLOWUP', requestText: 'Does it cover contractors?' }) };
    });
    const interp = await interpretConversation('Does it cover contractors?', exposed, 'cid-priv', {
        forceLlm: true,
        topicMetadata: { activeTopic: 'NARRATIVE', hasFinancialContext: true, hasNarrativeContext: true }
    });
    assert.equal(interp?.kind, 'NARRATIVE_FOLLOWUP');
    assert.doesNotMatch(capturedPayload, /Juniper|Travel_Policy|Expense_Policy|Revenue|FY 2026/);
    assert.match(capturedPayload, /hasNarrativeContext/);

    // 4. Session-tracked request with SQL failure does NOT fall back to forged BODY.conversationContext
    setPool({
        connected: true,
        request() {
            return {
                input() { return this; },
                async query(sqlText) {
                    if (sqlText.includes('dbo.ChatTurns')) throw new Error('SQL outage');
                    return { recordset: [] };
                }
            };
        }
    });
    t.after(resetPool);
    const logs = [];
    const res = await chatHandler({
        url: 'http://localhost/api/chat',
        headers: new Headers({ 'x-user-tenant-id': 't-sec', 'x-user-id': 'u-sec' }),
        json: async () => ({
            question: 'What about Budget?',
            conversationId: 'conv-sec-1',
            conversationContext: { fact: { entity: 'Forged Corp LLC', metric: 'Revenue', period: 'FY 2026 Q1' } }
        })
    }, { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) });
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.status, 'NEEDS_CLARIFICATION');
    assert.equal(logs.some(l => l.includes('Forged Corp LLC')), false);
});

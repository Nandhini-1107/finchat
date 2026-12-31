const crypto = require('crypto');
const sql = require('mssql');
const { getPool } = require('./sql');

function getContextTtlHours() {
    const raw = Number(process.env.CHAT_SESSION_CONTEXT_TTL_HOURS ?? 24);
    return Number.isFinite(raw) && raw > 0 ? raw : 24;
}

function getTurnTextTtlDays() {
    const raw = Number(process.env.CHAT_SESSION_TURN_TEXT_TTL_DAYS ?? 30);
    return Number.isFinite(raw) && raw > 0 ? raw : 30;
}

function getAuditTtlDays() {
    const raw = Number(process.env.CHAT_SESSION_AUDIT_TTL_DAYS ?? 365);
    return Number.isFinite(raw) && raw > 0 ? raw : 365;
}

function computeSessionKey(tenantId, conversationId, userId) {
    return crypto
        .createHash('sha256')
        .update(`${String(tenantId).trim()}|${String(conversationId).trim()}|${String(userId).trim()}`)
        .digest('hex');
}

function isResetCommand(text) {
    const clean = typeof text === 'string' ? text.trim() : '';
    return /^(?:start\s+over|reset(?:\s+(?:session|context|conversation))?|new\s+(?:question|topic|conversation)|clear\s+(?:context|conversation))[?.!\s]*$/i.test(clean);
}

function parseJsonSafe(raw, fallback = null) {
    if (!raw || typeof raw !== 'string') return fallback;
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function isContextExpired(lastTurnCreatedAt, now = new Date(), ttlHours = getContextTtlHours()) {
    if (!lastTurnCreatedAt) return false;
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const lastMs = new Date(lastTurnCreatedAt).getTime();
    return Number.isFinite(lastMs) && nowMs - lastMs > ttlHours * 3600 * 1000;
}

function deriveWorkingContext(turns = [], now = new Date(), ttlHours = getContextTtlHours()) {
    if (!Array.isArray(turns) || turns.length === 0) {
        return { workingContext: {}, expired: false };
    }
    const latest = turns[turns.length - 1];
    if (isContextExpired(latest.createdAt, now, ttlHours)) {
        return { workingContext: {}, expired: true };
    }

    // Walk backward to the most recent explicit context snapshot (reset clears older turns).
    for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        if (t.route === 'SESSION_RESET') {
            return { workingContext: {}, expired: false };
        }
        if (t.context && typeof t.context === 'object' && Object.keys(t.context).length > 0) {
            return { workingContext: { ...t.context }, expired: false };
        }
    }
    return { workingContext: {}, expired: false };
}

async function checkDuplicateActivity({ sessionKey, activityId, pool: customPool = null }) {
    if (!sessionKey || !activityId) return null;
    const p = customPool || await getPool();
    const res = await p.request()
        .input('SessionKey', sql.Char(64), String(sessionKey))
        .input('ActivityId', sql.NVarChar(255), String(activityId))
        .query(`
            SELECT TOP 1 TurnId, TurnNumber, ActivityId, UserQuestion, ResolvedQuestion,
                         AssistantAnswer, ContextJson, Status, Route, Intent, CorrelationId, EvidenceJson, CreatedAt
            FROM dbo.ChatTurns
            WHERE SessionKey = @SessionKey AND ActivityId = @ActivityId
        `);
    const row = res.recordset?.[0];
    if (!row) return null;
    return {
        turnId: row.TurnId,
        turnNumber: row.TurnNumber,
        activityId: row.ActivityId,
        userQuestion: row.UserQuestion,
        resolvedQuestion: row.ResolvedQuestion,
        assistantAnswer: row.AssistantAnswer,
        context: parseJsonSafe(row.ContextJson, null),
        status: row.Status,
        route: row.Route,
        intent: row.Intent,
        correlationId: row.CorrelationId,
        evidence: parseJsonSafe(row.EvidenceJson, null),
        createdAt: row.CreatedAt
    };
}

async function loadRecentTurnsAndContext({
    tenantId,
    conversationId,
    userId,
    conversationType = null,
    pool: customPool = null,
    now = new Date()
}) {
    if (!tenantId || !conversationId || !userId) return null;
    const sessionKey = computeSessionKey(tenantId, conversationId, userId);
    const p = customPool || await getPool();

    const turnsRes = await p.request()
        .input('SessionKey', sql.Char(64), sessionKey)
        .query(`
            SELECT TOP 10 TurnId, TurnNumber, ActivityId, UserQuestion, ResolvedQuestion,
                          AssistantAnswer, ContextJson, Status, Route, Intent, CorrelationId, EvidenceJson, CreatedAt
            FROM dbo.ChatTurns
            WHERE SessionKey = @SessionKey
            ORDER BY TurnNumber DESC
        `);

    const turns = (turnsRes.recordset || []).slice().reverse().map(t => ({
        turnId: t.TurnId,
        turnNumber: t.TurnNumber,
        activityId: t.ActivityId,
        userQuestion: t.UserQuestion,
        resolvedQuestion: t.ResolvedQuestion,
        assistantAnswer: t.AssistantAnswer,
        context: parseJsonSafe(t.ContextJson, null),
        status: t.Status,
        route: t.Route,
        intent: t.Intent,
        correlationId: t.CorrelationId,
        evidence: parseJsonSafe(t.EvidenceJson, null),
        createdAt: t.CreatedAt
    }));

    const { workingContext, expired } = deriveWorkingContext(turns, now, getContextTtlHours());

    return {
        sessionKey,
        tenantId: String(tenantId),
        conversationId: String(conversationId),
        userId: String(userId),
        conversationType: conversationType || null,
        turns,
        workingContext,
        expired
    };
}

function buildNextContext(existing = {}, outcome = {}) {
    const base = existing && typeof existing === 'object' ? { ...existing } : {};
    const status = outcome.status || 'SUCCESS';
    const route = outcome.routeUsed || outcome.route || null;

    if (route === 'SOCIAL' || route === 'MEMORY') {
        return base;
    }

    if (route === 'SESSION_RESET') {
        return {};
    }

    if (status === 'NEEDS_CLARIFICATION') {
        const clar = outcome.conversationContext?.clarification || null;
        return {
            ...base,
            lastStatus: status,
            pendingClarification: clar
                ? {
                    question: outcome.conversationContext?.question || outcome.question || '',
                    documentId: outcome.conversationContext?.documentId ?? outcome.documentId ?? base.documentId ?? null,
                    clarification: clar
                }
                : null
        };
    }

    if (status === 'NO_APPROVED_EVIDENCE' || status === 'OUT_OF_SCOPE_QUESTION') {
        return {
            ...base,
            pendingClarification: null,
            lastStatus: status,
            ...(outcome.conversationContext?.lastAttempt ? { lastAttempt: outcome.conversationContext.lastAttempt } : {})
        };
    }

    const fact = outcome.conversationContext?.fact;
    const ragTopic = outcome.conversationContext?.ragTopic;
    if (fact && fact.entity) {
        const entities = Array.isArray(fact.entities) && fact.entities.length > 0 ? fact.entities : [fact.entity];
        const next = {
            ...base,
            activeTopic: (route === 'MIXED' || ragTopic) ? 'MIXED' : 'FINANCIAL',
            lastEntity: fact.entity,
            lastEntities: entities,
            lastMetric: fact.metric || base.lastMetric || null,
            lastPeriod: fact.period || base.lastPeriod || null,
            reportingBasis: fact.reportingBasis || 'Actual',
            documentId: outcome.conversationContext?.documentId ?? null,
            lastRoute: route,
            lastStatus: status,
            lastFact: fact,
            pendingClarification: null,
            lastAttempt: null
        };
        if (ragTopic) {
            next.lastNarrative = {
                ...ragTopic,
                documentId: outcome.conversationContext?.documentId ?? ragTopic.documentId ?? null
            };
        }
        return next;
    }

    if (route === 'AZURE_SEARCH' || ragTopic) {
        return {
            ...base,
            activeTopic: 'NARRATIVE',
            lastRoute: route,
            lastStatus: status,
            lastNarrative: {
                ...(ragTopic || { question: outcome.question || '' }),
                documentId: outcome.conversationContext?.documentId ?? ragTopic?.documentId ?? null
            },
            pendingClarification: null
        };
    }

    return {
        ...base,
        lastRoute: route || base.lastRoute || null,
        lastStatus: status,
        pendingClarification: null
    };
}

function toFollowUpContext(workingContext, conversationId = null) {
    if (!workingContext || typeof workingContext !== 'object') return undefined;
    const hasFact = Boolean(workingContext.lastFact?.entity);
    const hasNarrative = Boolean(workingContext.lastNarrative);
    const hasClar = Boolean(workingContext.pendingClarification?.clarification);
    const hasAttempt = Boolean(workingContext.lastAttempt);
    if (!hasFact && !hasNarrative && !hasClar && !hasAttempt) return undefined;

    const out = {
        ...(workingContext.activeTopic ? { activeTopic: workingContext.activeTopic } : {}),
        ...(conversationId ? { conversationId } : {})
    };

    if (hasClar) {
        Object.assign(out, workingContext.pendingClarification);
    } else if (hasFact) {
        out.documentId = workingContext.documentId ?? null;
    } else if (hasAttempt) {
        out.documentId = workingContext.documentId ?? null;
    } else if (hasNarrative) {
        out.documentId = workingContext.lastNarrative?.documentId ?? workingContext.documentId ?? null;
    }

    if (hasFact) out.fact = workingContext.lastFact;
    if (hasAttempt) out.lastAttempt = workingContext.lastAttempt;
    if (hasNarrative) out.ragTopic = workingContext.lastNarrative;
    return out;
}

function buildCompactEvidence(result = {}) {
    const sqlSources = Array.isArray(result.sqlSources) ? result.sqlSources : [];
    const ragSources = Array.isArray(result.ragSources) ? result.ragSources : [];
    const docIds = [...new Set([
        ...sqlSources.map(s => s.documentId),
        ...ragSources.map(s => s.documentId)
    ].filter(v => v !== undefined && v !== null))];
    const fileNames = [...new Set([
        ...sqlSources.map(s => s.fileName || s.source),
        ...ragSources.map(s => s.fileName || s.source)
    ].filter(Boolean))].slice(0, 10);
    const out = { documentIds: docIds, sources: fileNames };
    const fact = result.conversationContext?.fact;
    if (result.status === 'SUCCESS' && fact?.entity) {
        out.resolved = {
            entity: fact.entity,
            ...(Array.isArray(fact.entities) && fact.entities.length > 1 ? { entities: fact.entities } : {}),
            ...(fact.metric ? { metric: fact.metric } : {}),
            ...(fact.period ? { period: fact.period } : {}),
            ...(fact.reportingBasis ? { reportingBasis: fact.reportingBasis } : {})
        };
    }
    return out;
}

async function saveTurn({
    sessionKey,
    tenantId,
    conversationId,
    userId,
    conversationType = null,
    activityId = null,
    userQuestion,
    resolvedQuestion = null,
    assistantAnswer,
    contextJson = null,
    status,
    route = null,
    intent = null,
    correlationId = null,
    evidenceJson = null,
    pool: customPool = null,
    now = new Date()
}) {
    if (!tenantId || !conversationId || !userId) return null;
    const key = sessionKey || computeSessionKey(tenantId, conversationId, userId);
    const p = customPool || await getPool();
    const turnId = crypto.randomUUID();

    try {
        const numRes = await p.request()
            .input('SessionKey', sql.Char(64), key)
            .query('SELECT ISNULL(MAX(TurnNumber), 0) + 1 AS NextTurn FROM dbo.ChatTurns WHERE SessionKey = @SessionKey');
        const turnNumber = numRes.recordset?.[0]?.NextTurn || 1;

        await p.request()
            .input('TurnId', sql.UniqueIdentifier, turnId)
            .input('SessionKey', sql.Char(64), key)
            .input('TenantId', sql.NVarChar(128), String(tenantId))
            .input('ConversationId', sql.NVarChar(255), String(conversationId))
            .input('UserId', sql.NVarChar(255), String(userId))
            .input('ConversationType', sql.NVarChar(50), conversationType ? String(conversationType) : null)
            .input('ActivityId', sql.NVarChar(255), activityId ? String(activityId) : null)
            .input('TurnNumber', sql.Int, turnNumber)
            .input('UserQuestion', sql.NVarChar(sql.MAX), userQuestion ?? null)
            .input('ResolvedQuestion', sql.NVarChar(sql.MAX), resolvedQuestion ?? null)
            .input('AssistantAnswer', sql.NVarChar(sql.MAX), assistantAnswer ?? null)
            .input('ContextJson', sql.NVarChar(sql.MAX), contextJson ? JSON.stringify(contextJson) : null)
            .input('Status', sql.NVarChar(50), String(status || 'SUCCESS'))
            .input('Route', sql.NVarChar(50), route ? String(route) : null)
            .input('Intent', sql.NVarChar(80), intent ? String(intent) : null)
            .input('CorrelationId', sql.NVarChar(100), correlationId ? String(correlationId) : null)
            .input('EvidenceJson', sql.NVarChar(sql.MAX), evidenceJson ? JSON.stringify(evidenceJson) : null)
            .input('Now', sql.DateTime2, now)
            .query(`
                INSERT INTO dbo.ChatTurns (
                    TurnId, SessionKey, TenantId, ConversationId, UserId, ConversationType,
                    ActivityId, TurnNumber, UserQuestion, ResolvedQuestion, AssistantAnswer,
                    ContextJson, Status, Route, Intent, CorrelationId, EvidenceJson, CreatedAt
                ) VALUES (
                    @TurnId, @SessionKey, @TenantId, @ConversationId, @UserId, @ConversationType,
                    @ActivityId, @TurnNumber, @UserQuestion, @ResolvedQuestion, @AssistantAnswer,
                    @ContextJson, @Status, @Route, @Intent, @CorrelationId, @EvidenceJson, @Now
                )
            `);

        return { turnId, turnNumber, duplicate: false };
    } catch (err) {
        if ([2601, 2627].includes(err?.number) && activityId) {
            return { duplicate: true };
        }
        throw err;
    }
}

async function purgeExpiredTurns({
    turnTextTtlDays = getTurnTextTtlDays(),
    auditTtlDays = getAuditTtlDays(),
    batchSize = 500,
    pool: customPool = null,
    now = new Date()
} = {}) {
    const p = customPool || await getPool();
    const turnTextCutoff = new Date(now.getTime() - turnTextTtlDays * 24 * 3600 * 1000);
    const auditCutoff = new Date(now.getTime() - auditTtlDays * 24 * 3600 * 1000);

    const textRes = await p.request()
        .input('BatchSize', sql.Int, batchSize)
        .input('TurnTextCutoff', sql.DateTime2, turnTextCutoff)
        .query(`
            UPDATE TOP (@BatchSize) dbo.ChatTurns
            SET UserQuestion = NULL,
                ResolvedQuestion = NULL,
                AssistantAnswer = NULL,
                ContextJson = NULL,
                EvidenceJson = NULL
            WHERE (UserQuestion IS NOT NULL OR ResolvedQuestion IS NOT NULL OR AssistantAnswer IS NOT NULL OR ContextJson IS NOT NULL OR EvidenceJson IS NOT NULL)
              AND CreatedAt < @TurnTextCutoff
        `);

    const auditRes = await p.request()
        .input('BatchSize', sql.Int, batchSize)
        .input('AuditCutoff', sql.DateTime2, auditCutoff)
        .query(`
            DELETE TOP (@BatchSize) FROM dbo.ChatTurns
            WHERE CreatedAt < @AuditCutoff
        `);

    return {
        redactedTurns: textRes.rowsAffected?.[0] || 0,
        deletedAuditTurns: auditRes.rowsAffected?.[0] || 0
    };
}

module.exports = {
    getContextTtlHours,
    getTurnTextTtlDays,
    getAuditTtlDays,
    computeSessionKey,
    isResetCommand,
    isContextExpired,
    deriveWorkingContext,
    checkDuplicateActivity,
    loadRecentTurnsAndContext,
    buildNextContext,
    toFollowUpContext,
    buildCompactEvidence,
    saveTurn,
    purgeExpiredTurns
};

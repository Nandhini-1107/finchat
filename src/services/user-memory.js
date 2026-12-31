const crypto = require('crypto');
const sql = require('mssql');
const { getPool } = require('./sql');

const MEMORY_TYPES = Object.freeze({
    USER_PREFERENCE: 'USER_PREFERENCE',
    REPORTING_PREFERENCE: 'REPORTING_PREFERENCE',
    COMMUNICATION_STYLE: 'COMMUNICATION_STYLE',
    EXPLICIT_INSTRUCTION: 'EXPLICIT_INSTRUCTION',
    WORK_CONTEXT: 'WORK_CONTEXT',
    RECURRING_CONTEXT: 'RECURRING_CONTEXT'
});

const SENSITIVE_PATTERN = /\b(?:password|passwd|api[\s_-]*key|secret|token|bearer|ssn|credit\s*card|credential|private\s*key)\b/i;
const FINANCIAL_VALUE_PATTERN = /(?:[$€£₹]|aed|usd|eur|gbp|inr)\s*[\d,.]+|\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|\b\d+(?:\.\d+)?\s*(?:million|billion|thousand|crore|lakh|mn|bn)\b/i;

function getMemoryTtlDays() {
    const raw = Number(process.env.USER_MEMORY_TTL_DAYS ?? 365);
    return Number.isFinite(raw) && raw > 0 ? raw : 365;
}

function normalizeMemoryKey(rawKey) {
    return String(rawKey || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 120);
}

function containsSensitiveOrFinancialValue(text) {
    const value = String(text || '');
    return SENSITIVE_PATTERN.test(value) || FINANCIAL_VALUE_PATTERN.test(value);
}

function detectMemoryCommand(text) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) return null;

    if (/^don['’]?t\s+remember\s+(?:this|that)\b/i.test(clean)) {
        return { action: 'DO_NOT_REMEMBER', raw: clean };
    }
    if (/^(?:what\s+do\s+you\s+remember(?:\s+about\s+me)?|list\s+(?:my\s+)?memories|show\s+(?:my\s+)?(?:saved\s+)?(?:memories|preferences))[?.!\s]*$/i.test(clean)) {
        return { action: 'LIST' };
    }
    if (/^(?:forget|delete|clear)\s+(?:everything(?:\s+you\s+remember(?:\s+about\s+me)?)?|all\s+(?:my\s+)?(?:memories|preferences))[?.!\s]*$/i.test(clean)) {
        return { action: 'FORGET_ALL' };
    }
    const forgetMatch = /^(?:forget|delete|remove)\s+(?:my\s+)?(.+?)[?.!\s]*$/i.exec(clean);
    if (forgetMatch && forgetMatch[1]) {
        return { action: 'FORGET', target: forgetMatch[1].trim() };
    }
    const changeMatch = /^(?:change|update)\s+my\s+(.+?)\s+to\s+(.+?)[?.!\s]*$/i.exec(clean);
    if (changeMatch && changeMatch[1] && changeMatch[2]) {
        return { action: 'UPDATE', target: changeMatch[1].trim(), value: changeMatch[2].trim() };
    }
    const rememberMatch = /^remember\s+(?:that\s+)?(.+?)[?.!\s]*$/i.exec(clean);
    if (rememberMatch && rememberMatch[1]) {
        return { action: 'REMEMBER', content: rememberMatch[1].trim() };
    }
    return null;
}

function classifyMemoryText(text) {
    const lower = String(text || '').toLowerCase();
    if (/\b(?:concise|short|brief|detailed|bullet|bullets|table|tables|summary|tone|format)\b/.test(lower)) {
        return { memoryType: MEMORY_TYPES.COMMUNICATION_STYLE, memoryKey: 'communication_style' };
    }
    if (/\b(?:quarterly|annual|yearly|monthly|currency|reporting|basis|variance|comparison|comparisons|report|reports)\b/.test(lower)) {
        const subKey = /\bcurrency\b/.test(lower)
            ? 'reporting_currency'
            : /\b(?:quarterly|annual|yearly|monthly)\b/.test(lower)
                ? 'reporting_periodicity'
                : 'reporting_preference';
        return { memoryType: MEMORY_TYPES.REPORTING_PREFERENCE, memoryKey: subKey };
    }
    if (/\b(?:work\s+with|business\s+unit|department|team|focus\s+on|region)\b/.test(lower)) {
        return { memoryType: MEMORY_TYPES.WORK_CONTEXT, memoryKey: 'work_context' };
    }
    if (/\b(?:always|never|must|do\s+not|don't)\b/.test(lower)) {
        return { memoryType: MEMORY_TYPES.EXPLICIT_INSTRUCTION, memoryKey: `instruction_${normalizeMemoryKey(text).slice(0, 60)}` };
    }
    return { memoryType: MEMORY_TYPES.USER_PREFERENCE, memoryKey: `pref_${normalizeMemoryKey(text).slice(0, 60)}` };
}

function formatNormalizedContent(rawText, memoryKey) {
    const clean = String(rawText || '').trim().replace(/[.!]+$/, '');
    if (memoryKey === 'communication_style') {
        if (/\b(?:concise|short|brief)\b/i.test(clean)) return 'The user prefers concise responses.';
        if (/\b(?:detailed|in-depth|comprehensive)\b/i.test(clean)) return 'The user prefers detailed responses.';
        if (/\b(?:bullet|bullets)\b/i.test(clean)) return 'The user prefers bullet-point responses.';
        if (/\b(?:table|tables)\b/i.test(clean)) return 'The user prefers tabular responses.';
    }
    if (memoryKey === 'reporting_currency') {
        return 'The user wants financial reports to display their reporting currency.';
    }
    return clean.charAt(0).toUpperCase() + clean.slice(1) + '.';
}

function validateAndClassifyCandidate(candidate) {
    if (!candidate || !candidate.content) return null;
    const raw = String(candidate.content).trim();
    if (raw.length < 4 || raw.length > 500) return null;
    if (containsSensitiveOrFinancialValue(raw)) return null;

    const inferred = classifyMemoryText(raw);
    const memoryType = candidate.memoryType || inferred.memoryType;
    const memoryKey = normalizeMemoryKey(candidate.memoryKey || inferred.memoryKey);
    if (!memoryKey) return null;

    const content = formatNormalizedContent(raw, memoryKey);
    const explicit = Boolean(candidate.explicit);
    return {
        memoryKey,
        memoryType,
        memoryContent: content,
        memoryJson: { raw: raw.slice(0, 300), explicit },
        confidenceScore: explicit ? 0.95 : 0.75,
        importanceScore: explicit ? 0.90 : 0.65,
        explicit
    };
}

function extractMemoryCandidates(text) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean || clean.length > 500) return [];
    if (/^don['’]?t\s+remember\b/i.test(clean)) return [];

    // Explicit "Remember that ..." command
    const rem = /^remember\s+(?:that\s+)?(.+?)[?.!\s]*$/i.exec(clean);
    if (rem && rem[1]) {
        const c = validateAndClassifyCandidate({ content: rem[1], explicit: true });
        return c ? [c] : [];
    }

    // Do not auto-save ordinary financial lookup questions
    if (/\?$/.test(clean) && !/\b(?:prefer|always|usually|default|mainly)\b/i.test(clean)) {
        return [];
    }

    const prefPatterns = [
        /\b(?:i\s+(?:prefer|like|want)|please\s+(?:keep|always\s+keep|use|always\s+use|show|display)|always\s+(?:display|show|include|use))\b/i,
        /\b(?:by\s+default|i\s+mainly\s+work\s+with|i\s+usually\s+work\s+with)\b/i
    ];
    if (!prefPatterns.some(re => re.test(clean))) return [];

    const c = validateAndClassifyCandidate({ content: clean, explicit: false });
    return c ? [c] : [];
}

async function upsertMemory({
    tenantId,
    userId,
    candidate,
    sourceTurnId = null,
    pool: customPool = null,
    now = new Date()
}) {
    if (!tenantId || !userId || !candidate) return null;
    const valid = candidate.memoryKey && candidate.memoryContent ? candidate : validateAndClassifyCandidate(candidate);
    if (!valid) return null;

    const p = customPool || await getPool();
    const expiresAt = valid.explicit
        ? null
        : new Date(now.getTime() + getMemoryTtlDays() * 24 * 3600 * 1000);

    const existingRes = await p.request()
        .input('TenantId', sql.NVarChar(128), String(tenantId))
        .input('UserId', sql.NVarChar(255), String(userId))
        .input('MemoryKey', sql.NVarChar(200), valid.memoryKey)
        .query(`
            SELECT TOP 1 MemoryId, MemoryContent, ConfidenceScore, ImportanceScore, Version
            FROM dbo.UserMemories
            WHERE TenantId = @TenantId AND UserId = @UserId AND MemoryKey = @MemoryKey AND IsActive = 1
        `);

    const existing = existingRes.recordset?.[0] || null;
    if (existing) {
        const nextVersion = Number(existing.Version || 1) + 1;
        const nextConfidence = Math.min(1, Math.max(Number(existing.ConfidenceScore || 0.75), valid.confidenceScore));
        const nextImportance = Math.min(1, Math.max(Number(existing.ImportanceScore || 0.5), valid.importanceScore));
        await p.request()
            .input('MemoryId', sql.UniqueIdentifier, existing.MemoryId)
            .input('MemoryType', sql.NVarChar(60), valid.memoryType)
            .input('MemoryContent', sql.NVarChar(1000), valid.memoryContent)
            .input('MemoryJson', sql.NVarChar(sql.MAX), JSON.stringify(valid.memoryJson || {}))
            .input('SourceTurnId', sql.UniqueIdentifier, sourceTurnId || null)
            .input('ConfidenceScore', sql.Decimal(5, 4), nextConfidence)
            .input('ImportanceScore', sql.Decimal(5, 4), nextImportance)
            .input('UpdatedAt', sql.DateTime2, now)
            .input('ExpiresAt', sql.DateTime2, expiresAt)
            .input('Version', sql.Int, nextVersion)
            .query(`
                UPDATE dbo.UserMemories
                SET MemoryType = @MemoryType,
                    MemoryContent = @MemoryContent,
                    MemoryJson = @MemoryJson,
                    SourceTurnId = ISNULL(@SourceTurnId, SourceTurnId),
                    ConfidenceScore = @ConfidenceScore,
                    ImportanceScore = @ImportanceScore,
                    UpdatedAt = @UpdatedAt,
                    ExpiresAt = @ExpiresAt,
                    Version = @Version
                WHERE MemoryId = @MemoryId
            `);
        return { action: 'UPDATED', memoryId: existing.MemoryId, memoryKey: valid.memoryKey, memoryContent: valid.memoryContent, version: nextVersion };
    }

    const memoryId = crypto.randomUUID();
    await p.request()
        .input('MemoryId', sql.UniqueIdentifier, memoryId)
        .input('TenantId', sql.NVarChar(128), String(tenantId))
        .input('UserId', sql.NVarChar(255), String(userId))
        .input('MemoryKey', sql.NVarChar(200), valid.memoryKey)
        .input('MemoryType', sql.NVarChar(60), valid.memoryType)
        .input('MemoryContent', sql.NVarChar(1000), valid.memoryContent)
        .input('MemoryJson', sql.NVarChar(sql.MAX), JSON.stringify(valid.memoryJson || {}))
        .input('SourceTurnId', sql.UniqueIdentifier, sourceTurnId || null)
        .input('ConfidenceScore', sql.Decimal(5, 4), valid.confidenceScore)
        .input('ImportanceScore', sql.Decimal(5, 4), valid.importanceScore)
        .input('Now', sql.DateTime2, now)
        .input('ExpiresAt', sql.DateTime2, expiresAt)
        .query(`
            INSERT INTO dbo.UserMemories (
                MemoryId, TenantId, UserId, MemoryKey, MemoryType, MemoryContent, MemoryJson,
                SourceTurnId, ConfidenceScore, ImportanceScore, CreatedAt, UpdatedAt, LastAccessedAt,
                ExpiresAt, IsActive, Version
            ) VALUES (
                @MemoryId, @TenantId, @UserId, @MemoryKey, @MemoryType, @MemoryContent, @MemoryJson,
                @SourceTurnId, @ConfidenceScore, @ImportanceScore, @Now, @Now, NULL,
                @ExpiresAt, 1, 1
            )
        `);
    return { action: 'CREATED', memoryId, memoryKey: valid.memoryKey, memoryContent: valid.memoryContent, version: 1 };
}

async function listActiveMemories({ tenantId, userId, pool: customPool = null, now = new Date() }) {
    if (!tenantId || !userId) return [];
    const p = customPool || await getPool();
    const res = await p.request()
        .input('TenantId', sql.NVarChar(128), String(tenantId))
        .input('UserId', sql.NVarChar(255), String(userId))
        .input('Now', sql.DateTime2, now)
        .query(`
            SELECT MemoryId, TenantId, UserId, MemoryKey, MemoryType, MemoryContent,
                   MemoryJson, ConfidenceScore, ImportanceScore, CreatedAt, UpdatedAt, LastAccessedAt, ExpiresAt, Version
            FROM dbo.UserMemories
            WHERE TenantId = @TenantId
              AND UserId = @UserId
              AND IsActive = 1
              AND (ExpiresAt IS NULL OR ExpiresAt > @Now)
            ORDER BY ImportanceScore DESC, UpdatedAt DESC
        `);
    return (res.recordset || []).map(r => ({
        memoryId: r.MemoryId,
        memoryKey: r.MemoryKey,
        memoryType: r.MemoryType,
        memoryContent: r.MemoryContent,
        confidenceScore: Number(r.ConfidenceScore || 0),
        importanceScore: Number(r.ImportanceScore || 0),
        version: Number(r.Version || 1),
        updatedAt: r.UpdatedAt
    }));
}

async function retrieveRelevantMemories({ tenantId, userId, question = '', pool: customPool = null, maxItems = 5, now = new Date() }) {
    const active = await listActiveMemories({ tenantId, userId, pool: customPool, now });
    if (!active.length) return [];

    const qTokens = new Set(String(question || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3));
    const scored = active.map(m => {
        const mText = `${m.memoryKey} ${m.memoryType} ${m.memoryContent}`.toLowerCase();
        const hits = [...qTokens].filter(tok => mText.includes(tok)).length;
        const alwaysRelevant = m.memoryType === MEMORY_TYPES.COMMUNICATION_STYLE || m.memoryType === MEMORY_TYPES.EXPLICIT_INSTRUCTION;
        return { memory: m, score: hits * 2 + (alwaysRelevant ? 1 : 0) + m.importanceScore };
    });

    return scored
        .filter(s => s.score > 0.5)
        .sort((a, b) => b.score - a.score)
        .slice(0, maxItems)
        .map(s => s.memory);
}

async function forgetMatchingMemories({ tenantId, userId, target, pool: customPool = null, now = new Date() }) {
    const active = await listActiveMemories({ tenantId, userId, pool: customPool, now });
    const term = String(target || '').toLowerCase().trim();
    const tokens = term.split(/[^a-z0-9]+/).filter(w => w.length >= 3);
    const matches = active.filter(m => {
        const hay = `${m.memoryKey} ${m.memoryType} ${m.memoryContent}`.toLowerCase();
        return hay.includes(term) || (tokens.length > 0 && tokens.every(t => hay.includes(t)));
    });

    if (matches.length === 0) return { status: 'NOT_FOUND', deleted: 0, matches: [] };
    if (matches.length > 1) return { status: 'AMBIGUOUS', deleted: 0, matches };

    const p = customPool || await getPool();
    await p.request()
        .input('MemoryId', sql.UniqueIdentifier, matches[0].memoryId)
        .input('TenantId', sql.NVarChar(128), String(tenantId))
        .input('UserId', sql.NVarChar(255), String(userId))
        .input('Now', sql.DateTime2, now)
        .query(`
            UPDATE dbo.UserMemories
            SET IsActive = 0, UpdatedAt = @Now
            WHERE MemoryId = @MemoryId AND TenantId = @TenantId AND UserId = @UserId
        `);
    return { status: 'DELETED', deleted: 1, matches };
}

async function forgetAllMemories({ tenantId, userId, pool: customPool = null, now = new Date() }) {
    if (!tenantId || !userId) return 0;
    const p = customPool || await getPool();
    const res = await p.request()
        .input('TenantId', sql.NVarChar(128), String(tenantId))
        .input('UserId', sql.NVarChar(255), String(userId))
        .input('Now', sql.DateTime2, now)
        .query(`
            UPDATE dbo.UserMemories
            SET IsActive = 0, UpdatedAt = @Now
            WHERE TenantId = @TenantId AND UserId = @UserId AND IsActive = 1
        `);
    return res.rowsAffected?.[0] || 0;
}

async function purgeExpiredMemories({ batchSize = 500, pool: customPool = null, now = new Date() } = {}) {
    const p = customPool || await getPool();
    const res = await p.request()
        .input('BatchSize', sql.Int, batchSize)
        .input('Now', sql.DateTime2, now)
        .query(`
            UPDATE TOP (@BatchSize) dbo.UserMemories
            SET IsActive = 0, UpdatedAt = @Now
            WHERE IsActive = 1 AND ExpiresAt IS NOT NULL AND ExpiresAt <= @Now
        `);
    return { deactivatedExpiredMemories: res.rowsAffected?.[0] || 0 };
}

function formatMemoryContext(memories = []) {
    if (!Array.isArray(memories) || memories.length === 0) return '';
    return memories.map(m => `- [${m.memoryType}] ${m.memoryContent}`).join('\n');
}

module.exports = {
    MEMORY_TYPES,
    getMemoryTtlDays,
    normalizeMemoryKey,
    containsSensitiveOrFinancialValue,
    detectMemoryCommand,
    classifyMemoryText,
    validateAndClassifyCandidate,
    extractMemoryCandidates,
    upsertMemory,
    listActiveMemories,
    retrieveRelevantMemories,
    forgetMatchingMemories,
    forgetAllMemories,
    purgeExpiredMemories,
    formatMemoryContext
};

// conflict-resolver.js
// Purpose: Dynamic Multi-fact Conflict Detection and Human Approval Governance.
// Architecture: Fully dynamic business identity comparison without hardcoded metrics or entities.
// Strict Rule: NEVER automatically resolve conflicts. Source authority is displayed for reference only.

require('../utils/config');
const crypto = require('crypto');
const sql = require('mssql');
const { normalizeNumericDate } = require('../utils/reporting-date');
const { areValuesEqual } = require('./unit-normalizer');
const { getPool, createFactConflict } = require('./sql');

/**
 * Normalizes an identity string token (trims, collapses whitespace, lowercase).
 */
function normalizeToken(val) {
    if (val === null || val === undefined) return 'unknown';
    const s = String(val).trim().toLowerCase().replace(/\s+/g, ' ');
    return s.length > 0 ? s : 'unknown';
}

/**
 * Normalizes equivalent period notations (e.g. "2026 Q1", "FY 2026 Q1", "Q1 2026" -> "q1 2026").
 */
function normalizePeriodForIdentity(rawPeriod) {
    const t = normalizeToken(rawPeriod);
    if (t === 'unknown') return t;
    const partFirst = t.match(/^([qh][1-4])\s*(?:of\s*|[-/]\s*)?(?:fy\s*)?(20\d{2}|19\d{2})$/i);
    if (partFirst && !/^h[34]/i.test(partFirst[1])) return `${partFirst[1]} ${partFirst[2]}`;
    const yearFirst = t.match(/^(?:fy\s*)?(20\d{2}|19\d{2})\s*[-/]?\s*([qh][1-4])$/i);
    if (yearFirst && !/^h[34]/i.test(yearFirst[2])) return `${yearFirst[2]} ${yearFirst[1]}`;
    const fy = t.match(/^fy\s*(20\d{2}|19\d{2})$/i);
    return fy ? `fy ${fy[1]}` : t;
}

/**
 * Builds a deterministic canonical business identity string for a fact.
 * Identity fields: Metric, Entity, Period, ReportingBasis, ReportingScope, NormalizedUnit, Currency, Dimensions.
 */
function buildFactIdentityKey(fact) {
    if (!fact) return null;

    const metric = fact.canonicalMetric || fact.CanonicalMetric || fact.metric || fact.Metric || fact.originalLabel || fact.OriginalLabel;
    const entity = fact.entityName || fact.EntityName || fact.entity || fact.Entity || fact.entityLabel || fact.EntityLabel || 'Global';
    const period = fact.periodName || fact.PeriodName || fact.periodLabel || fact.PeriodLabel || fact.period || fact.Period || 'General';
    const basis = fact.reportingBasis || fact.ReportingBasis || 'Actual';
    const scope = fact.reportingScope || fact.ReportingScope || 'Consolidated';
    const unit = fact.normalizedUnit || fact.NormalizedUnit || fact.unit || fact.Unit || 'amount';
    const unitLower = String(unit).toLowerCase();
    const currency = (unitLower === 'amount' || unitLower === 'monetary' || unitLower === 'currency')
        ? (fact.currency || fact.Currency || null)
        : null;

    let dims = fact.dimensions || fact.Dimensions || {};
    if (typeof dims === 'string') {
        try {
            dims = JSON.parse(dims);
        } catch {
            dims = {};
        }
    }

    const parts = [
        `metric=${normalizeToken(metric)}`,
        `entity=${normalizeToken(entity)}`,
        `period=${normalizePeriodForIdentity(period)}`,
        `basis=${normalizeToken(basis)}`,
        `scope=${normalizeToken(scope)}`,
        `unit=${normalizeToken(unit)}`
    ];

    if (currency) {
        parts.push(`curr=${normalizeToken(currency)}`);
    }

    // Sort dimension keys alphabetically
    const dimKeys = Object.keys(dims).sort();
    dimKeys.forEach(k => {
        parts.push(`${normalizeToken(k)}=${normalizeToken(dims[k])}`);
    });

    const keyString = parts.join('|');
    const keyHash = crypto.createHash('sha256').update(keyString, 'utf8').digest('hex');

    return {
        keyString,
        keyHash,
        metric,
        entity,
        period,
        reportingBasis: basis,
        reportingScope: scope,
        unit,
        currency,
        dimensions: dims
    };
}

/**
 * Checks whether two facts have identical business identity.
 * Strictly:
 * - Different entities are NOT identical.
 * - Different periods are NOT identical.
 * - Different reporting bases (Actual vs Budget) are NOT identical.
 * - Different dimensions are NOT identical.
 * - Different currencies (AED vs USD) are NOT identical (never convert currencies).
 */
function areFactsIdenticalIdentity(factA, factB) {
    if (!factA || !factB) return false;

    const idA = buildFactIdentityKey(factA);
    const idB = buildFactIdentityKey(factB);

    if (!idA || !idB) return false;

    // Direct check of keyHash for exact identity match
    return idA.keyHash === idB.keyHash;
}

/**
 * Detects conflicts between incoming extracted facts and existing approved master facts.
 *
 * @param {Array<Object>} incomingFacts Array of extracted facts from incoming document
 * @param {Array<Object>} existingApprovedFacts Array of existing approved facts from database
 * @param {Object} [options]
 * @param {number} [options.tolerance=0.001]
 * @param {number} [options.tolerancePercentage=0.01]
 * @param {number} [options.authorityRank=4]
 * @param {string} [options.authoritySource='Preliminary']
 * @param {string} [options.fileName='Incoming Document']
 * @param {number|string} [options.documentId]
 * @param {string} [options.modifiedUserEmail]
 * @returns {Array<Object>} List of detected conflicts with status 'PendingApproval'
 */
function detectFinancialFactConflicts(incomingFacts = [], existingApprovedFacts = [], options = {}) {
    const tolerance = options.tolerance !== undefined ? Number(options.tolerance) : 0.001;
    const tolerancePct = options.tolerancePercentage !== undefined ? Number(options.tolerancePercentage) : 0.01;

    const conflicts = [];
    if (!Array.isArray(incomingFacts) || incomingFacts.length === 0) return conflicts;
    if (!Array.isArray(existingApprovedFacts) || existingApprovedFacts.length === 0) return conflicts;

    // Filter existing facts to only active, approved, pending, or needs-review facts
    // Prioritize Approved facts and newest DocumentId first so duplicate document copies resolve consistently
    const statusOrder = { Approved: 0, NeedsReview: 1, Pending: 2 };
    const activeExisting = existingApprovedFacts
        .filter(f => {
            const mappingStatus = f.MappingStatus || f.mappingStatus || 'Approved';
            const docStatus = f.IngestionStatus || f.ingestionStatus || 'Succeeded';
            return (mappingStatus === 'Approved' || mappingStatus === 'Pending' || mappingStatus === 'NeedsReview') &&
                   (docStatus === 'Succeeded' || docStatus === 'Completed' || docStatus === 'NeedsReview' || docStatus === 'PendingApproval' || docStatus === 'Processing' || docStatus === 'PartiallyApproved' || docStatus === null || docStatus === undefined);
        })
        .sort((a, b) => {
            const sa = statusOrder[a.MappingStatus || a.mappingStatus || 'Approved'] ?? 3;
            const sb = statusOrder[b.MappingStatus || b.mappingStatus || 'Approved'] ?? 3;
            if (sa !== sb) return sa - sb;
            return (Number(b.DocumentId ?? b.documentId) || 0) - (Number(a.DocumentId ?? a.documentId) || 0);
        });

    incomingFacts.forEach((incoming, idx) => {
        const incomingIdentity = buildFactIdentityKey(incoming);
        if (!incomingIdentity) return;

        const rawIncomingVal = incoming.normalizedValue ?? incoming.NormalizedValue ?? incoming.numericValue ?? incoming.NumericValue;
        const incomingVal = (rawIncomingVal !== undefined && rawIncomingVal !== null) ? Number(rawIncomingVal) : null;

        if (incomingVal === null || isNaN(incomingVal)) return;

        // Deduplicate identical master copies (e.g. same file ContentHash or FileName uploaded multiple times)
        const seenConflictSignatures = new Set();

        // Find matching existing facts with identical business identity
        for (const existing of activeExisting) {
            // Skip if comparing a fact against itself from the same document
            if (options.documentId && (existing.DocumentId === options.documentId || existing.documentId === options.documentId)) {
                continue;
            }

            const existingIdentity = buildFactIdentityKey(existing);
            if (!existingIdentity) continue;

            if (incomingIdentity.keyHash !== existingIdentity.keyHash) {
                // Not the same business identity (different metric, entity, period, basis, dims, or currency)
                continue;
            }

            const rawExistingVal = existing.normalizedValue ?? existing.NormalizedValue ?? existing.numericValue ?? existing.NumericValue;
            const existingVal = (rawExistingVal !== undefined && rawExistingVal !== null) ? Number(rawExistingVal) : null;

            if (existingVal === null || isNaN(existingVal)) continue;

            const existingFileName = existing.SourceFileName || existing.FileName || existing.fileName || 'Existing Master';
            const contentHashKey = existing.ContentHash || existing.contentHash || existingFileName.toLowerCase();
            const dupSignature = `${contentHashKey}|${existingVal}`;
            if (seenConflictSignatures.has(dupSignature)) {
                continue;
            }

            // Check numeric tolerance
            const diff = Number((incomingVal - existingVal).toFixed(4));
            const absDiff = Math.abs(diff);

            // Check absolute tolerance
            if (absDiff <= tolerance) {
                // Within rounding tolerance: NOT a conflict
                continue;
            }

            // Check percentage tolerance if applicable
            if (existingVal !== 0) {
                const diffPercentage = Number(((absDiff / Math.abs(existingVal)) * 100).toFixed(4));
                if (diffPercentage <= tolerancePct) {
                    // Within percentage tolerance: NOT a conflict
                    continue;
                }
            }

            seenConflictSignatures.add(dupSignature);

            // GENUINE CONFLICT DETECTED
            const diffPct = existingVal !== 0
                ? Number((Math.abs(diff / existingVal) * 100).toFixed(2))
                : null;

            const incomingFileName = options.fileName || incoming.sourceFileName || 'Incoming Document';

            const existingAuthCategory = existing.AuthorityCategory || existing.AuthorityType || 'Master Authority';
            const existingAuthRank = existing.AuthorityPriority ?? existing.AuthorityRank ?? 2;
            const incomingAuthRank = options.authorityRank ?? incoming.authorityRank ?? 4;
            const incomingAuthCategory = options.authoritySource || `Priority Rank ${incomingAuthRank}`;

            conflicts.push({
                conflictType: 'ValueMismatch',
                conflictStatus: 'PendingApproval', // Strictly NO auto-resolve!
                metric: incomingIdentity.metric,
                entity: incomingIdentity.entity,
                periodLabel: incomingIdentity.period,
                reportingBasis: incomingIdentity.reportingBasis,
                reportingScope: incomingIdentity.reportingScope,
                dimensions: incomingIdentity.dimensions,
                currency: incomingIdentity.currency,
                unit: incomingIdentity.unit,
                incomingValue: incomingVal,
                existingValue: existingVal,
                differenceValue: diff,
                differencePercentage: diffPct,
                toleranceApplied: tolerance,
                existingFact: existing,
                incomingFact: incoming,
                incomingFactIndex: idx,
                existingFactId: existing.FactId || existing.factId || null,
                existingDocumentId: existing.DocumentId || existing.documentId || null,
                incomingDocumentId: options.documentId || null,
                existingFileName,
                incomingFileName,
                existingAuthority: existingAuthCategory,
                existingAuthorityRank: existingAuthRank,
                incomingAuthority: incomingAuthCategory,
                incomingAuthorityRank: incomingAuthRank,
                modifiedUserEmail: options.modifiedUserEmail || null,
                conflictDescription: `Value mismatch on ${incomingIdentity.metric} (${incomingIdentity.entity}) for ${incomingIdentity.period}: Existing ${existingVal} vs Incoming ${incomingVal}`
            });
        }
    });

    return conflicts;
}

/**
 * Detects conflicts across existing documents in the database.
 * Preserved for backward compatibility, updated to set PendingApproval instead of AutoResolved.
 */
async function detectAndResolveConflicts(documentId = null) {
    const pool = await getPool();

    let query = `
        SELECT f.FactId, f.DocumentId,
               ISNULL(m.CanonicalMetric, f.Metric) AS Metric,
               ISNULL(e.EntityName, f.Entity) AS Entity,
               ISNULL(p.PeriodName, f.PeriodLabel) AS PeriodLabel,
               f.EntityId, f.MetricId, f.PeriodId,
               ISNULL(f.ReportingBasis, 'Actual') AS ReportingBasis,
               ISNULL(f.ReportingScope, 'Consolidated') AS ReportingScope,
               ISNULL(f.NormalizedValue, f.NumericValue) AS NormalizedValue,
               f.OriginalValue, f.Currency, f.SourceLocation,
               ISNULL(r.Priority, ISNULL(d.AuthorityRank, 4)) AS AuthorityPriority,
               ISNULL(f.AuthorityRank, d.AuthorityRank) AS AuthorityRank,
               d.FileName AS SourceFileName,
               r.SourceType AS AuthorityType,
               d.ModifiedByUserEmail, d.ModifiedByEmail, d.CreatedByUserEmail, d.CreatedByEmail
        FROM dbo.FinancialFacts f
        JOIN dbo.Documents d ON f.DocumentId = d.DocumentId
        LEFT JOIN dbo.Entities e ON f.EntityId = e.EntityId
        LEFT JOIN dbo.Metrics m ON f.MetricId = m.MetricId
        LEFT JOIN dbo.Periods p ON f.PeriodId = p.PeriodId
        LEFT JOIN dbo.SourceAuthorityRanks r ON d.AuthorityRank = r.AuthorityRank
        WHERE (f.NormalizedValue IS NOT NULL OR f.NumericValue IS NOT NULL)
          AND (f.MappingStatus = 'Approved' OR f.MappingStatus = 'Pending' OR f.MappingStatus IS NULL)
          AND (d.IngestionStatus = 'Succeeded' OR d.IngestionStatus = 'Completed' OR d.IngestionStatus = 'PendingApproval' OR d.IngestionStatus IS NULL)
    `;

    if (documentId) {
        const numId = Number(documentId);
        if (!isNaN(numId) && numId > 0) {
            query += ` AND f.DocumentId = ${numId}`;
        }
    }

    const result = await pool.request().query(query);
    const allFacts = result.recordset;

    // Group facts by complete business identity
    const grouped = new Map();
    for (const f of allFacts) {
        const identity = buildFactIdentityKey(f);
        if (!identity) continue;
        const key = identity.keyHash;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(f);
    }

    const detectedConflicts = [];

    for (const [, factsInGroup] of grouped.entries()) {
        if (factsInGroup.length < 2) continue;

        // Group across distinct documents
        const docMap = new Map();
        for (const f of factsInGroup) {
            if (!docMap.has(f.DocumentId)) docMap.set(f.DocumentId, []);
            docMap.get(f.DocumentId).push(f);
        }
        if (docMap.size < 2) continue;

        // Sort ascending by authority priority (Priority 1 is highest)
        factsInGroup.sort((a, b) => (a.AuthorityPriority || 4) - (b.AuthorityPriority || 4));
        const highestAuthFact = factsInGroup[0];

        for (let i = 1; i < factsInGroup.length; i++) {
            const compFact = factsInGroup[i];
            if (highestAuthFact.DocumentId === compFact.DocumentId) continue;

            const isIdentical = areValuesEqual(highestAuthFact.NormalizedValue, compFact.NormalizedValue);
            if (isIdentical) continue;

            const diff = Number((compFact.NormalizedValue - highestAuthFact.NormalizedValue).toFixed(4));
            const diffPct = highestAuthFact.NormalizedValue !== 0
                ? Number((Math.abs(diff / highestAuthFact.NormalizedValue) * 100).toFixed(2))
                : null;

            // STRICT PHASE 4.4 GOVERNANCE: Always set PendingApproval. Never AutoResolve!
            const conflictStatus = 'PendingApproval';
            const resolutionNotes = `Value mismatch on ${highestAuthFact.Metric} (${highestAuthFact.Entity}) in ${highestAuthFact.PeriodLabel}: Existing (${highestAuthFact.SourceFileName})=${highestAuthFact.NormalizedValue} vs Incoming (${compFact.SourceFileName})=${compFact.NormalizedValue}. Difference: ${diff}. Held for human approval.`;

            const conflictId = await createFactConflict({
                entityId: highestAuthFact.EntityId,
                metricId: highestAuthFact.MetricId,
                periodId: highestAuthFact.PeriodId,
                reportingBasis: highestAuthFact.ReportingBasis,
                reportingScope: highestAuthFact.ReportingScope,
                conflictType: 'ValueMismatch',
                conflictStatus,
                conflictDescription: `Value mismatch on ${highestAuthFact.Metric} (${highestAuthFact.Entity}): ${highestAuthFact.NormalizedValue} vs ${compFact.NormalizedValue}`,
                differenceValue: diff,
                differencePercentage: diffPct,
                toleranceApplied: 0.001,
                selectedFactId: null,
                resolutionReason: resolutionNotes,
                factIds: [highestAuthFact.FactId, compFact.FactId]
            });

            detectedConflicts.push({
                conflictId,
                fact1: highestAuthFact,
                fact2: compFact,
                difference: diff,
                status: conflictStatus,
                notes: resolutionNotes
            });
        }
    }

    return detectedConflicts;
}

/**
 * Generates normalized period match variants without broadening to other years/quarters.
 */
function buildPeriodMatchPatterns(periodStr) {
    const raw = String(periodStr || '').trim();
    if (!raw) return [];
    const variants = new Set([raw.toLowerCase()]);
    const date = normalizeNumericDate(raw);
    if (date) {
        const [year, month, day] = date.split('-');
        variants.add(date);
        variants.add(`${year}/${month}/${day}`);
        // Slash dates follow the application input convention (DD/MM/YYYY).
        // Keep historical MM/DD/YYYY stored-label variants readable for existing rows.
        for (const separator of ['-', '/']) {
            for (const m of new Set([month, String(Number(month))])) {
                for (const d of new Set([day, String(Number(day))])) {
                    variants.add((separator === '/' ? [d, m, year] : [m, d, year]).join(separator));
                    if (separator === '/') variants.add([m, d, year].join(separator));
                }
            }
        }
        return [...variants];
    }

    const fyQuarter = raw.match(/^(?:FY\s*)?(20\d{2}|19\d{2})\s*[-/]?\s*(Q[1-4])$/i);
    const qFirst = raw.match(/^(Q[1-4])\s*(?:of\s*|[-/]\s*)?(?:FY\s*)?(20\d{2}|19\d{2})$/i);
    if (fyQuarter) {
        const y = fyQuarter[1];
        const q = fyQuarter[2].toUpperCase();
        variants.add(`fy ${y} ${q}`.toLowerCase());
        variants.add(`fy${y} ${q}`.toLowerCase());
        variants.add(`${q} ${y}`.toLowerCase());
        variants.add(`${y} ${q}`.toLowerCase());
        variants.add(`${y}-${q}`.toLowerCase());
    } else if (qFirst) {
        const q = qFirst[1].toUpperCase();
        const y = qFirst[2];
        variants.add(`fy ${y} ${q}`.toLowerCase());
        variants.add(`fy${y} ${q}`.toLowerCase());
        variants.add(`${q} ${y}`.toLowerCase());
        variants.add(`${y} ${q}`.toLowerCase());
        variants.add(`${y}-${q}`.toLowerCase());
    }

    const fyHalf = raw.match(/^(?:FY\s*)?(20\d{2}|19\d{2})\s*[-/]?\s*(H[12])$/i);
    const hFirst = raw.match(/^(H[12])\s*(?:of\s*|[-/]\s*)?(?:FY\s*)?(20\d{2}|19\d{2})$/i);
    if (fyHalf || hFirst) {
        const y = fyHalf ? fyHalf[1] : hFirst[2];
        const h = (fyHalf ? fyHalf[2] : hFirst[1]).toUpperCase();
        variants.add(`fy ${y} ${h}`.toLowerCase());
        variants.add(`fy${y} ${h}`.toLowerCase());
        variants.add(`${h} ${y}`.toLowerCase());
        variants.add(`${y} ${h}`.toLowerCase());
    }

    const fyYear = raw.match(/^(?:FY\s*)?(20\d{2}|19\d{2})$/i);
    if (fyYear) {
        const y = fyYear[1];
        variants.add(`fy ${y}`.toLowerCase());
        variants.add(`fy${y}`.toLowerCase());
        variants.add(y);
    }

    return Array.from(variants);
}

/**
 * Retrieves facts enriched with conflict governance context.
 * Supports parameterized SQL filtering by metrics, entities, periods, and reporting bases.
 * Strict Phase 4.4 Rule: Unapproved facts (Pending, Rejected, Superseded) and facts from
 * documents with PendingApproval ingestion status are EXCLUDED from active retrieval.
 */
async function getFactsWithConflictContext(documentId = null, userGroups = null, filters = null) {
    const pool = await getPool();
    let req = pool.request();

    let query = `
        SELECT f.FactId, f.DocumentId,
               ISNULL(m.CanonicalMetric, f.Metric) AS Metric,
               ISNULL(e.EntityName, f.Entity) AS Entity,
               ISNULL(p.PeriodName, f.PeriodLabel) AS PeriodLabel,
               p.PeriodStart, p.PeriodEnd,
               f.FactDate, f.AsOfDate,
               ISNULL(f.ReportingBasis, 'Actual') AS ReportingBasis,
               ISNULL(f.ReportingScope, 'Consolidated') AS ReportingScope,
               ISNULL(f.NormalizedValue, f.NumericValue) AS NumericValue,
               f.NormalizedValue, f.OriginalValue, f.OriginalLabel,
               f.TextValue, f.Unit, f.NormalizedUnit, f.Currency, f.SourceLocation,
               ISNULL(r.Priority, ISNULL(d.AuthorityRank, 4)) AS AuthorityPriority,
               ISNULL(f.AuthorityRank, d.AuthorityRank) AS AuthorityRank,
               f.ValidationStatus, f.MappingStatus, f.CreatedAt,
               d.FileName AS SourceFileName,
               d.FileVersion AS SourceFileVersion,
               d.AllowedUserGroups,
               d.IngestionStatus,
               r.SourceType AS AuthorityType
        FROM dbo.FinancialFacts f
        JOIN dbo.Documents d ON f.DocumentId = d.DocumentId
        LEFT JOIN dbo.Entities e ON f.EntityId = e.EntityId
        LEFT JOIN dbo.Metrics m ON f.MetricId = m.MetricId
        LEFT JOIN dbo.Periods p ON f.PeriodId = p.PeriodId
        LEFT JOIN dbo.SourceAuthorityRanks r ON d.AuthorityRank = r.AuthorityRank
        WHERE f.MappingStatus = 'Approved'
          AND ISNULL(d.ConflictHold, 0) = 0
          AND (d.IngestionStatus IN ('Succeeded', 'Completed', 'PartiallyApproved') OR d.IngestionStatus IS NULL)
    `;

    if (documentId) {
        const numId = Number(documentId);
        if (!isNaN(numId) && numId > 0) {
            req = req.input('DocumentId', sql.BigInt, numId);
            query += ' AND f.DocumentId = @DocumentId';
        }
    }

    if (filters && typeof filters === 'object') {
        const metricTerms = Array.isArray(filters.metrics) ? filters.metrics.map(v => String(v).trim()).filter(Boolean) : [];
        if (metricTerms.length > 0) {
            const metricClauses = metricTerms.map((term, idx) => {
                const paramName = `Metric${idx}`;
                req = req.input(paramName, sql.NVarChar(200), term);
                return `(LOWER(ISNULL(m.CanonicalMetric, f.Metric)) = LOWER(@${paramName}) OR LOWER(ISNULL(f.OriginalLabel, '')) = LOWER(@${paramName}))`;
            });
            query += ` AND (${metricClauses.join(' OR ')})`;
        }

        const entityTerms = Array.isArray(filters.entities) ? filters.entities.map(v => String(v).trim()).filter(Boolean) : [];
        if (entityTerms.length > 0) {
            // Expand legal-suffix variants so "Contoso Logistics LLC" matches stored "Contoso Logistics"
            const expandedEntityTerms = Array.from(new Set(entityTerms.flatMap((term) => {
                const raw = String(term).trim();
                if (!raw) return [];
                const stripped = raw
                    .replace(/\b(?:LLC|Ltd|Inc|Corp|Corporation|Co|Company|Group|Holdings|Limited|PLC)\b\.?/gi, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                const variants = [raw];
                if (stripped && stripped.toLowerCase() !== raw.toLowerCase()) variants.push(stripped);
                if (stripped && stripped.toLowerCase() === raw.toLowerCase()) {
                    variants.push(`${stripped} LLC`);
                }
                return variants;
            })));
            const entityClauses = expandedEntityTerms.map((term, idx) => {
                const paramName = `Entity${idx}`;
                const likeParam = `EntityLike${idx}`;
                req = req.input(paramName, sql.NVarChar(200), term);
                req = req.input(likeParam, sql.NVarChar(200), `%${term}%`);
                return `(LOWER(ISNULL(e.EntityName, f.Entity)) = LOWER(@${paramName}) OR LOWER(ISNULL(e.EntityName, f.Entity)) LIKE LOWER(@${likeParam}))`;
            });
            query += ` AND (${entityClauses.join(' OR ')})`;
        }

        const dateRange = filters.dateRange && filters.dateRange.start && filters.dateRange.end
            ? filters.dateRange
            : null;
        if (dateRange) {
            req = req.input('RangeStart', sql.Date, dateRange.start);
            req = req.input('RangeEnd', sql.Date, dateRange.end);
            const factCalendarDate = `COALESCE(f.FactDate,
                TRY_CONVERT(date, f.PeriodLabel, 23), TRY_CONVERT(date, f.PeriodLabel, 103),
                TRY_CONVERT(date, f.PeriodLabel, 101),
                TRY_CONVERT(date, p.PeriodName, 23), TRY_CONVERT(date, p.PeriodName, 103),
                TRY_CONVERT(date, p.PeriodName, 101),
                f.AsOfDate)`;
            query += ` AND (
                (${factCalendarDate} >= @RangeStart AND ${factCalendarDate} <= @RangeEnd)
                OR (f.FactDate IS NULL AND p.PeriodStart IS NOT NULL AND p.PeriodEnd IS NOT NULL
                    AND p.PeriodStart >= @RangeStart AND p.PeriodEnd <= @RangeEnd)
            )`;
        }

        const periodTerms = dateRange ? [] : (Array.isArray(filters.periods) ? filters.periods.map(v => String(v).trim()).filter(Boolean) : []);
        if (periodTerms.length > 0) {
            const allVariants = new Set();
            const yearBroadPatterns = new Set();
            for (const pTerm of periodTerms) {
                for (const v of buildPeriodMatchPatterns(pTerm)) {
                    allVariants.add(v);
                }
                if (filters.allowSubPeriodsForYear && /^(?:FY\s*)?(20\d{2}|19\d{2})$/i.test(pTerm)) {
                    const yMatch = pTerm.match(/(20\d{2}|19\d{2})/);
                    if (yMatch) yearBroadPatterns.add(`%${yMatch[1]}%`);
                }
            }
            const variantList = Array.from(allVariants);
            const periodClauses = variantList.map((variant, idx) => {
                const paramName = `Period${idx}`;
                req = req.input(paramName, sql.NVarChar(100), variant);
                return `LOWER(ISNULL(p.PeriodName, ISNULL(f.PeriodLabel, ''))) = @${paramName}`;
            });
            let yIdx = 0;
            for (const pattern of yearBroadPatterns) {
                const paramName = `PeriodLike${yIdx++}`;
                req = req.input(paramName, sql.NVarChar(100), pattern);
                periodClauses.push(`LOWER(ISNULL(p.PeriodName, ISNULL(f.PeriodLabel, ''))) LIKE @${paramName}`);
            }
            if (periodClauses.length > 0) {
                query += ` AND (${periodClauses.join(' OR ')})`;
            }
        }

        const basisTerms = Array.isArray(filters.reportingBases) ? filters.reportingBases.map(v => String(v).trim()).filter(Boolean) : [];
        if (basisTerms.length > 0) {
            const basisClauses = basisTerms.map((term, idx) => {
                const paramName = `Basis${idx}`;
                req = req.input(paramName, sql.NVarChar(50), term);
                return `LOWER(ISNULL(f.ReportingBasis, 'Actual')) = LOWER(@${paramName})`;
            });
            query += ` AND (${basisClauses.join(' OR ')})`;
        }
    }

    query += ' ORDER BY f.FactId ASC';
    const factsResult = await req.query(query);
    let facts = factsResult.recordset || [];

    // Apply document ACL check if userGroups is provided
    if (userGroups && Array.isArray(userGroups)) {
        const cleanUserGroups = userGroups.map(g => String(g).trim().toLowerCase());
        facts = facts.filter(fact => {
            if (!fact.AllowedUserGroups) return true;
            const allowed = fact.AllowedUserGroups.split(',').map(g => g.trim().toLowerCase());
            return cleanUserGroups.some(ug => allowed.includes(ug)) || allowed.includes('*');
        });
    }

    // Retrieve active conflicts & conflict records (including Escalated conflicts awaiting admin decision)
    const conflictsResult = await pool.request().query(`
        SELECT c.ConflictId, c.ConflictStatus, c.ConflictDescription, c.ResolutionReason,
               c.SelectedFactId, cr.FactId, cr.FactRole
        FROM dbo.FactConflicts c
        LEFT JOIN dbo.FactConflictRecords cr ON c.ConflictId = cr.ConflictId
        WHERE c.ConflictStatus IN ('PendingApproval', 'PendingReview', 'Detected', 'Potential', 'Escalated')
    `);
    const conflictRecords = conflictsResult.recordset;

    return facts.map(fact => {
        const matchingConflict = conflictRecords.find(c => c.FactId === fact.FactId);
        if (matchingConflict) {
            return {
                ...fact,
                hasConflict: true,
                conflictId: matchingConflict.ConflictId,
                conflictStatus: matchingConflict.ConflictStatus,
                conflictExplanation: matchingConflict.ResolutionReason || matchingConflict.ConflictDescription,
                isAuthoritative: false // While conflict is pending, cannot be authoritative!
            };
        }
        return {
            ...fact,
            hasConflict: false,
            conflictStatus: null,
            conflictExplanation: null,
            isAuthoritative: true
        };
    });
}

module.exports = {
    detectFinancialFactConflicts,
    buildFactIdentityKey,
    normalizePeriodForIdentity,
    areFactsIdenticalIdentity,
    detectAndResolveConflicts,
    getFactsWithConflictContext,
    buildPeriodMatchPatterns
};

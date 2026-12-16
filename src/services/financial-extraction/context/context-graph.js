'use strict';

const { extractCurrency, extractScale } = require('../numeric-normalizer');

/**
 * Scoped Document Context Graph (Section 16).
 * Indexed JavaScript Maps: Document -> Section -> Table/Paragraph -> Row/Column/Sentence.
 *
 * Rules:
 *  - Explicit candidate/local context overrides inherited defaults.
 *  - Entity transition resets prior entity's period and currency unless explicitly restated.
 *  - Never assumes a missing currency is USD.
 *  - Tracks contextEvidenceIds for every inherited field.
 */

const PERIOD_RE = /\b(FY\s*(?:20|19)?\d{2,4}(?:\/\d{2,4})?|Q[1-4]\s*(?:FY)?\s*(?:20\d{2})?|H[12]\s*(?:FY)?\s*(?:20\d{2})?|20\d{2})\b/i;
const MONTH_FULL_RE = /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b/i;
const QUARTER_ENDED_RE = /\b(?:quarter|three\s+months)\s+ended\s+\d{1,2}\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b/i;
const BASIS_RE = /\b(Actuals?|Budget(?:ed)?|Forecast(?:ed)?|Projected|Estimated|Target(?:ed)?|Requirement|Threshold|Variance)\b/i;
const SCOPE_RE = /\b(Consolidated|Standalone|Entity|Regional|Group|Segment|Subsidiary|Division)\b/i;
const AS_OF_RE = /\b(?:as\s+of|as\s+at|dated?)\s*[:\-]?\s*(\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4}|\d{4}[-\/]\d{1,2}[-\/]\d{1,2}|[A-Za-z]+\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[A-Za-z]+\s+\d{4})/i;
const ORG_RE = /\b([A-Z][A-Za-z0-9&.\-]*(?:\s+[A-Z][A-Za-z0-9&.\-]*){0,4}\s+(?:Logistics|Technologies|Holdings|Industries|Ventures|Group|Corp|Corporation|Inc|Ltd|Limited|LLC|LLP|PLC|GmbH|Bank|Capital|Partners|Solutions|Energy|Properties|Retail|Enterprises|Systems))\b/;
const COMPANY_FIELD_RE = /\b(?:Reporting\s+Entity|Company|Organization|Entity|Org)\s*[:\-]\s*([A-Za-z0-9&'\-]+(?:\s+[A-Za-z0-9&'\-]+){0,4}?)(?=[.,;\n\r]|\s+(?:Currency|Reporting|Period|Fiscal|All|Date)|$)/i;
const CURRENCY_FIELD_RE = /\b(?:Reporting\s+Currency|Currency(?:\s+for\s+monetary\s+amounts)?)\s*[:\-]\s*([A-Za-z]{3})/i;

// Dynamic entity discovery & alias resolution patterns
const ALIAS_RE = /\b([A-Z][A-Za-z0-9&.\'\-]+(?:\s+[A-Za-z0-9&.\'\-]+){0,3})\s*,\s*(?:referred\s+to\s+as|hereafter\s+(?:referred\s+to\s+as\s+)?the|abbreviated\s+as)\s+["']?([A-Za-z0-9&.\'\-]+(?:\s+[A-Za-z0-9&.\'\-]+){0,2})["']?/i;
const SUBSIDIARY_REL_RE = /\b([A-Z][A-Za-z0-9&.\'\-]+(?:\s+[A-Za-z0-9&.\'\-]+){0,3})\s*,\s*a\s+subsidiary\s+of\s+([A-Z][A-Za-z0-9&.\'\-]+(?:\s+[A-Za-z0-9&.\'\-]+){0,3})/i;
const AUDITOR_CUE_RE = /\b(?:audited\s+by|independent\s+auditors?|statutory\s+auditors?|audit\s+report\s+by|preparer|prepared\s+by)\b/i;
const CUSTOMER_SUPPLIER_CUE_RE = /\b(?:customer|supplier|vendor|client|distributor)\b/i;
const SCOPE_WORDS = new Set(['Consolidated', 'Standalone', 'Entity', 'Regional', 'Group', 'Segment', 'Subsidiary', 'Division', 'Other', 'Operations']);
const HEADER_TITLE_ENTITY_RE = /^(?:[#\s]*)(?:(?:The\s+)?([A-Z][A-Za-z0-9&'\-]+(?:\s+[A-Za-z0-9&'\-]+){0,3}))\s+(?:Financial\s+Statements?|Management\s+Pack|Balance\s+Sheet|Income\s+Statement|Annual\s+Report|Interim\s+Report|Results|Performance|Overview)/i;

/**
 * Classifies the role of an entity given surrounding context.
 * Returns: { role: 'ReportingEntity'|'Auditor'|'Preparer'|'Customer'|'Vendor'|'Subsidiary', isReportingEntity: boolean }
 */
function classifyEntityRole(entityName, contextText = '') {
    if (!entityName) return { role: 'Unknown', isReportingEntity: false };
    if (SCOPE_WORDS.has(entityName)) return { role: 'Scope', isReportingEntity: false };
    const textLower = String(contextText || '').toLowerCase();
    const entLower = String(entityName || '').toLowerCase();

    // Check if context specifically marks it as auditor
    if (AUDITOR_CUE_RE.test(textLower)) {
        // If auditor cue is near or contains entity
        const auditorIdx = textLower.search(AUDITOR_CUE_RE);
        const entIdx = textLower.indexOf(entLower);
        if (auditorIdx !== -1 && entIdx !== -1 && Math.abs(auditorIdx - entIdx) < 80) {
            return { role: 'Auditor', isReportingEntity: false };
        }
    }
    // Check if entity is customer / supplier
    if (CUSTOMER_SUPPLIER_CUE_RE.test(textLower)) {
        const custIdx = textLower.search(CUSTOMER_SUPPLIER_CUE_RE);
        const entIdx = textLower.indexOf(entLower);
        if (custIdx !== -1 && entIdx !== -1 && Math.abs(custIdx - entIdx) < 60) {
            return { role: 'Counterparty', isReportingEntity: false };
        }
    }
    // Check subsidiary relationship
    const subMatch = contextText.match(SUBSIDIARY_REL_RE);
    if (subMatch) {
        if (subMatch[1].toLowerCase() === entLower) {
            return { role: 'Subsidiary', isReportingEntity: true, parentEntity: subMatch[2].trim() };
        }
        if (subMatch[2].toLowerCase() === entLower) {
            return { role: 'ParentEntity', isReportingEntity: true };
        }
    }

    return { role: 'ReportingEntity', isReportingEntity: true };
}

const { normalizeNumericDate } = require('../../../utils/reporting-date');

const MONTH_NAMES = 'January February March April May June July August September October November December'.split(' ');

function normalizeCalendarDate(raw) {
    const numeric = normalizeNumericDate(raw);
    if (numeric) return numeric;
    const text = String(raw ?? '').trim();
    const monthFirst = /^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})$/i.exec(text);
    const dayFirst = /^(\d{1,2})\s+([a-z]+)\s+(\d{4})$/i.exec(text);
    if (!monthFirst && !dayFirst) return null;
    const [, name, day, year] = monthFirst || [null, dayFirst[2], dayFirst[1], dayFirst[3]];
    const month = MONTH_NAMES.findIndex(m => [m.toLowerCase(), m.slice(0, 3).toLowerCase()].includes(name.toLowerCase())) + 1;
    return month ? normalizeNumericDate(`${year}-${String(month).padStart(2, '0')}-${day.padStart(2, '0')}`) : null;
}

function normalizePeriodLabel(raw) {
    const date = normalizeCalendarDate(raw);
    if (date) return date;
    if (!raw) return null;
    const s = String(raw).trim();
    const numericMonth = /^(\d{4})[-/](0?[1-9]|1[0-2])$/.exec(s);
    if (numericMonth) return `${MONTH_NAMES[Number(numericMonth[2]) - 1]} ${numericMonth[1]}`;
    const namedMonth = /^([a-z]+)[\s-]+(\d{4})$/i.exec(s);
    if (namedMonth) {
        const name = namedMonth[1].toLowerCase();
        const month = MONTH_NAMES.find(m => m.toLowerCase() === name || m.slice(0, 3).toLowerCase() === name);
        if (month) return `${month} ${namedMonth[2]}`;
    }
    const fySpan = s.match(/^FY\s*(\d{4}\/\d{2,4})$/i);
    if (fySpan) return `FY ${fySpan[1]}`;
    const fy = s.match(/^FY\s*(\d{2,4})$/i);
    if (fy) {
        const yr = fy[1].length === 2 ? `20${fy[1]}` : fy[1];
        return `FY ${yr}`;
    }
    const q = s.match(/^Q([1-4])\s*(?:FY)?\s*(\d{2,4})?$/i);
    if (q) {
        const yr = q[2] ? (q[2].length === 2 ? `20${q[2]}` : q[2]) : '';
        return yr ? `FY ${yr} Q${q[1]}` : `Q${q[1]}`;
    }
    return s;
}

/**
 * Extracts and combines complementary period components (fiscal/calendar year,
 * quarter, half-year, month) from an ordered list of header segments or text.
 */
function resolveHierarchicalPeriod(segmentsOrText) {
    const segments = Array.isArray(segmentsOrText)
        ? segmentsOrText.map(s => String(s || '').trim()).filter(Boolean)
        : [String(segmentsOrText || '').trim()].filter(Boolean);

    if (segments.length === 0) return { periodLabel: null, fiscalYear: null, quarter: null, halfYear: null, month: null, periodType: null };

    let fiscalYear = null;
    let calendarYear = null;
    let quarter = null;
    let halfYear = null;
    let month = null;

    for (const seg of segments) {
        const fySpanMatch = seg.match(/\bFY\s*(\d{4}\/\d{2,4})\b/i);
        if (fySpanMatch) {
            fiscalYear = `FY ${fySpanMatch[1]}`;
        } else {
            const fyMatch = seg.match(/\bFY\s*((?:20|19)?\d{2,4})\b/i);
            if (fyMatch) {
                const yr = fyMatch[1].length === 2 ? `20${fyMatch[1]}` : fyMatch[1];
                fiscalYear = `FY ${yr}`;
            }
        }

        const qMatch = seg.match(/\bQ([1-4])\b/i);
        if (qMatch) quarter = `Q${qMatch[1]}`;

        const hMatch = seg.match(/\bH([12])\b/i);
        if (hMatch) halfYear = `H${hMatch[1]}`;

        const mMatch = seg.match(MONTH_FULL_RE);
        if (mMatch) month = mMatch[1];

        const yrMatch = seg.match(/\b((?:20|19)\d{2})\b/);
        if (yrMatch && !fiscalYear) calendarYear = yrMatch[1];
    }

    const yearPart = fiscalYear || calendarYear;
    let periodLabel = null;
    let periodType = null;

    if (yearPart && quarter) {
        periodLabel = `${yearPart} ${quarter}`;
        periodType = 'Quarter';
    } else if (yearPart && halfYear) {
        periodLabel = `${yearPart} ${halfYear}`;
        periodType = 'HalfYear';
    } else if (yearPart && month) {
        periodLabel = `${month} ${yearPart.replace(/^FY\s+/i, '')}`;
        periodType = 'Month';
    } else if (quarter) {
        periodLabel = quarter;
        periodType = 'Quarter';
    } else if (halfYear) {
        periodLabel = halfYear;
        periodType = 'HalfYear';
    } else if (month) {
        periodLabel = month;
        periodType = 'Month';
    } else if (yearPart) {
        periodLabel = yearPart;
        periodType = 'Year';
    }

    return { periodLabel, fiscalYear: yearPart, quarter, halfYear, month, periodType };
}

function combinePeriodWithContext(localPeriod, contextPeriod) {
    const date = normalizeCalendarDate(localPeriod);
    if (date) return date;
    if (!localPeriod) return contextPeriod || null;
    if (!contextPeriod) return localPeriod;
    const localResolved = resolveHierarchicalPeriod([localPeriod]);
    const ctxResolved = resolveHierarchicalPeriod([contextPeriod]);

    // If local has quarter/halfYear/month without a year, inherit year from context
    if (!localResolved.fiscalYear && ctxResolved.fiscalYear) {
        return resolveHierarchicalPeriod([ctxResolved.fiscalYear, localPeriod]).periodLabel;
    }
    return localResolved.periodLabel || localPeriod;
}

function normalizeBasisLabel(raw) {
    if (!raw) return null;
    const l = String(raw).toLowerCase();
    if (l.startsWith('actual')) return 'Actual';
    if (l.startsWith('budget')) return 'Budget';
    if (l.startsWith('forecast') || l.startsWith('project') || l.startsWith('estimat')) return 'Forecast';
    if (l.startsWith('target')) return 'Target';
    if (l.startsWith('requirement')) return 'Requirement';
    if (l.startsWith('threshold')) return 'Threshold';
    if (l.startsWith('audit')) return 'Actual';
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
}

function extractContextSignals(text, evidencePrefix) {
    const signals = {
        entity: null,
        periodLabel: null,
        currency: null,
        scaleMultiplier: 1,
        reportingBasis: null,
        reportingScope: null,
        asOfDate: null,
        evidenceIds: []
    };
    if (!text) return signals;

    const curField = text.match(CURRENCY_FIELD_RE);
    if (curField) {
        signals.currency = curField[1].toUpperCase();
        signals.evidenceIds.push(`${evidencePrefix}-CURRENCY`);
    } else {
        const cur = extractCurrency(text);
        if (cur) {
            signals.currency = cur;
            signals.evidenceIds.push(`${evidencePrefix}-CURRENCY`);
        }
    }

    const { scaleMultiplier } = extractScale(text);
    if (scaleMultiplier > 1) {
        signals.scaleMultiplier = scaleMultiplier;
        signals.evidenceIds.push(`${evidencePrefix}-SCALE`);
    }

    const qeMatch = text.match(QUARTER_ENDED_RE);
    if (qeMatch) {
        const monthMap = {
            january: 1, february: 1, march: 1,
            april: 2, may: 2, june: 2,
            july: 3, august: 3, september: 3,
            october: 4, november: 4, december: 4
        };
        const qNum = monthMap[qeMatch[1].toLowerCase()];
        if (qNum) {
            signals.periodLabel = `Q${qNum} ${qeMatch[2]}`;
            signals.evidenceIds.push(`${evidencePrefix}-PERIOD`);
        }
    }
    if (!signals.periodLabel) {
        const pMatch = text.match(PERIOD_RE);
        if (pMatch) {
            signals.periodLabel = normalizePeriodLabel(pMatch[1]);
            signals.evidenceIds.push(`${evidencePrefix}-PERIOD`);
        }
    }

    const bMatch = text.match(BASIS_RE);
    if (bMatch) {
        signals.reportingBasis = normalizeBasisLabel(bMatch[1]);
        signals.evidenceIds.push(`${evidencePrefix}-BASIS`);
    }

    const sMatch = text.match(SCOPE_RE);
    if (sMatch) {
        signals.reportingScope = sMatch[1].charAt(0).toUpperCase() + sMatch[1].slice(1).toLowerCase();
        signals.evidenceIds.push(`${evidencePrefix}-SCOPE`);
    }

    const aMatch = text.match(AS_OF_RE);
    if (aMatch) {
        signals.asOfDate = aMatch[1].trim();
        signals.evidenceIds.push(`${evidencePrefix}-ASOF`);
    }

    // Dynamic Entity Discovery:
    // 1. Explicit Reporting Entity field
    const compMatch = text.match(COMPANY_FIELD_RE);
    if (compMatch) {
        const rawEnt = compMatch[1].trim();
        const roleInfo = classifyEntityRole(rawEnt, text);
        if (roleInfo.isReportingEntity) {
            signals.entity = rawEnt;
            signals.entityRole = roleInfo.role;
            signals.parentEntity = roleInfo.parentEntity || null;
            signals.evidenceIds.push(`${evidencePrefix}-ENTITY`);
        }
    }

    // 2. Title / Header entity discovery (e.g. "Contoso Management Pack" or "Asterline Financial Statements")
    if (!signals.entity) {
        const headerTitleMatch = text.match(HEADER_TITLE_ENTITY_RE);
        if (headerTitleMatch) {
            const rawEnt = headerTitleMatch[1].trim();
            const roleInfo = classifyEntityRole(rawEnt, text);
            if (roleInfo.isReportingEntity) {
                signals.entity = rawEnt;
                signals.entityRole = roleInfo.role;
                signals.evidenceIds.push(`${evidencePrefix}-ENTITY`);
            }
        }
    }

    // 3. Organization with legal suffix or standard business suffix (ORG_RE), checked against role (e.g. not auditor)
    if (!signals.entity) {
        const eMatch = text.match(ORG_RE);
        if (eMatch) {
            const rawEnt = eMatch[1].trim();
            const roleInfo = classifyEntityRole(rawEnt, text);
            if (roleInfo.isReportingEntity) {
                signals.entity = rawEnt;
                signals.entityRole = roleInfo.role;
                signals.evidenceIds.push(`${evidencePrefix}-ENTITY`);
            }
        }
    }

    // 4. Check for explicit aliases (e.g. "Contoso Global, hereafter the Company" or "Company X, referred to as ABC")
    const aliasMatch = text.match(ALIAS_RE);
    if (aliasMatch) {
        signals.alias = {
            canonical: aliasMatch[1].trim(),
            aliasLabel: aliasMatch[2].trim()
        };
        if (!signals.entity) {
            signals.entity = signals.alias.canonical;
            signals.evidenceIds.push(`${evidencePrefix}-ENTITY-ALIAS`);
        }
    }

    return signals;
}

function buildContextGraph(layout) {
    const meta = layout.metadata || {};
    const combinedDocText = [
        meta.documentTitle,
        meta.issuer,
        meta.documentName ? String(meta.documentName).replace(/_/g, ' ') : '',
        meta.fullMarkdown ? String(meta.fullMarkdown).slice(0, 600) : ''
    ].filter(Boolean).join('\n');
    const docSignals = extractContextSignals(combinedDocText, 'DOC');

    const docContext = {
        entity: meta.entityHint || meta.issuer || docSignals.entity || null,
        periodLabel: meta.periodHint ? normalizePeriodLabel(meta.periodHint) : (meta.reportingPeriod ? normalizePeriodLabel(meta.reportingPeriod) : docSignals.periodLabel),
        currency: meta.currencyHint || docSignals.currency || null,
        scaleMultiplier: docSignals.scaleMultiplier || 1,
        reportingBasis: meta.reportingBasisHint ? normalizeBasisLabel(meta.reportingBasisHint) : (docSignals.reportingBasis || 'Actual'),
        reportingScope: meta.reportingScope || docSignals.reportingScope || null,
        asOfDate: meta.asOfDate || docSignals.asOfDate || null,
        dimensions: {},
        evidenceIds: [...docSignals.evidenceIds]
    };

    const tableContexts = new Map();
    for (const table of (layout.tables || [])) {
        const captionText = `${table.caption || ''} ${table.contextText || ''} ${table.note || ''} ${table.sheetName || ''}`.trim();
        const sig = extractContextSignals(captionText, `${table.tableId}-CAPTION`);

        // Check for isolated section or independent unattributed schedule
        const isStandaloneSchedule = /\b(?:Standalone\s+Schedule|Independent\s+Schedule|Unattributed|Other\s+Companies)\b/i.test(captionText);

        // Entity switch guard: if table caption introduces a new entity or is a standalone schedule, do NOT leak prior entity or period
        const entitySwitched = Boolean(
            isStandaloneSchedule || (sig.entity && docContext.entity && sig.entity.toLowerCase() !== docContext.entity.toLowerCase())
        );
        const effEntity = isStandaloneSchedule ? (sig.entity || null) : (sig.entity || docContext.entity);
        const effPeriod = sig.periodLabel || (entitySwitched ? null : docContext.periodLabel);
        const effCurrency = sig.currency || (entitySwitched ? null : docContext.currency);
        const effScale = sig.scaleMultiplier > 1 ? sig.scaleMultiplier : (entitySwitched ? 1 : docContext.scaleMultiplier);

        tableContexts.set(table.tableId, {
            entity: effEntity,
            entityRole: sig.entityRole || (isStandaloneSchedule ? null : (docContext.entityRole || 'ReportingEntity')),
            parentEntity: sig.parentEntity || (isStandaloneSchedule ? null : (docContext.parentEntity || null)),
            periodLabel: effPeriod,
            currency: effCurrency,
            scaleMultiplier: effScale,
            reportingBasis: sig.reportingBasis || docContext.reportingBasis,
            reportingScope: sig.reportingScope || docContext.reportingScope,
            asOfDate: sig.asOfDate || docContext.asOfDate,
            dimensions: { ...docContext.dimensions },
            evidenceIds: [...new Set([...docContext.evidenceIds, ...sig.evidenceIds])]
        });
    }

    const paragraphContexts = new Map();
    for (const para of (layout.paragraphs || [])) {
        const headingText = para.heading || '';
        const sig = extractContextSignals(headingText, `${para.blockId}-HEADING`);
        const isStandaloneSection = /\b(?:Independent\s+Section|Other\s+Operations|Non-Consolidated)\b/i.test(headingText);
        const entitySwitched = Boolean(
            isStandaloneSection || (sig.entity && docContext.entity && sig.entity.toLowerCase() !== docContext.entity.toLowerCase())
        );
        paragraphContexts.set(para.blockId, {
            entity: isStandaloneSection ? (sig.entity || null) : (sig.entity || docContext.entity),
            entityRole: sig.entityRole || (isStandaloneSection ? null : (docContext.entityRole || 'ReportingEntity')),
            parentEntity: sig.parentEntity || (isStandaloneSection ? null : (docContext.parentEntity || null)),
            periodLabel: sig.periodLabel || (entitySwitched ? null : docContext.periodLabel),
            currency: sig.currency || (entitySwitched ? null : docContext.currency),
            scaleMultiplier: sig.scaleMultiplier > 1 ? sig.scaleMultiplier : docContext.scaleMultiplier,
            reportingBasis: sig.reportingBasis || docContext.reportingBasis,
            reportingScope: sig.reportingScope || docContext.reportingScope,
            asOfDate: sig.asOfDate || docContext.asOfDate,
            dimensions: { ...docContext.dimensions },
            evidenceIds: [...new Set([...docContext.evidenceIds, ...sig.evidenceIds])]
        });
    }

    return {
        document: docContext,
        tables: tableContexts,
        paragraphs: paragraphContexts
    };
}

module.exports = {
    buildContextGraph,
    extractContextSignals,
    classifyEntityRole,
    normalizePeriodLabel,
    normalizeCalendarDate,
    normalizeBasisLabel,
    resolveHierarchicalPeriod,
    combinePeriodWithContext,
    PERIOD_RE,
    BASIS_RE,
    SCOPE_RE,
    AS_OF_RE,
    ORG_RE,
    COMPANY_FIELD_RE,
    ALIAS_RE
};

const { MONTHS } = require('../utils/reporting-date');

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function getFiscalYearStartMonth() {
    const raw = Number(process.env.FISCAL_YEAR_START_MONTH || 1);
    return Number.isInteger(raw) && raw >= 1 && raw <= 12 ? raw : 1;
}

function endOfMonthIso(year, month) {
    const d = new Date(Date.UTC(year, month, 0));
    return d.toISOString().slice(0, 10);
}

function fiscalSubPeriodEndDate(fiscalYear, gran, index, fyStartMonth) {
    const startOffset = fyStartMonth - 1;
    const calYearBase = fyStartMonth === 1 ? fiscalYear : fiscalYear - 1;
    if (gran === 'YEAR') {
        const endMonthTotal = startOffset + 12;
        const endYear = calYearBase + Math.floor((endMonthTotal - 1) / 12);
        const endMonth = ((endMonthTotal - 1) % 12) + 1;
        return endOfMonthIso(endYear, endMonth);
    }
    if (gran === 'HALF') {
        const endMonthTotal = startOffset + index * 6;
        const endYear = calYearBase + Math.floor((endMonthTotal - 1) / 12);
        const endMonth = ((endMonthTotal - 1) % 12) + 1;
        return endOfMonthIso(endYear, endMonth);
    }
    if (gran === 'QUARTER') {
        const endMonthTotal = startOffset + index * 3;
        const endYear = calYearBase + Math.floor((endMonthTotal - 1) / 12);
        const endMonth = ((endMonthTotal - 1) % 12) + 1;
        return endOfMonthIso(endYear, endMonth);
    }
    return endOfMonthIso(fiscalYear, index);
}

function parseCatalogPeriod(period, fyStartMonth = getFiscalYearStartMonth()) {
    const text = String(period || '').trim();
    if (!text) return null;

    const qMatch = /^(?:FY\s*)?(\d{4})\s*[-/]?\s*Q([1-4])$/i.exec(text)
        || /^Q([1-4])\s*(?:of\s*|[-/]\s*)?(?:FY\s*)?(\d{4})$/i.exec(text);
    if (qMatch) {
        const isYearFirst = qMatch[1].length === 4;
        const year = Number(isYearFirst ? qMatch[1] : qMatch[2]);
        const index = Number(isYearFirst ? qMatch[2] : qMatch[1]);
        return {
            raw: text, gran: 'QUARTER', year, index,
            sortKey: year * 100 + index * 10,
            endDate: fiscalSubPeriodEndDate(year, 'QUARTER', index, fyStartMonth)
        };
    }

    const hMatch = /^(?:FY\s*)?(\d{4})\s*[-/]?\s*H([12])$/i.exec(text)
        || /^H([12])\s*(?:of\s*|[-/]\s*)?(?:FY\s*)?(\d{4})$/i.exec(text);
    if (hMatch) {
        const isYearFirst = hMatch[1].length === 4;
        const year = Number(isYearFirst ? hMatch[1] : hMatch[2]);
        const index = Number(isYearFirst ? hMatch[2] : hMatch[1]);
        return {
            raw: text, gran: 'HALF', year, index,
            sortKey: year * 100 + index * 20,
            endDate: fiscalSubPeriodEndDate(year, 'HALF', index, fyStartMonth)
        };
    }

    const mMatch = /^([A-Za-z]+)\s+(\d{4})$/.exec(text);
    if (mMatch && MONTHS[mMatch[1].toLowerCase()]) {
        const month = MONTHS[mMatch[1].toLowerCase()];
        const year = Number(mMatch[2]);
        return {
            raw: text, gran: 'MONTH', year, index: month,
            sortKey: year * 100 + month,
            endDate: endOfMonthIso(year, month)
        };
    }

    const fyMatch = /^(?:FY\s*)?(\d{4})$/i.exec(text);
    if (fyMatch) {
        const year = Number(fyMatch[1]);
        return {
            raw: text, gran: 'YEAR', year, index: 1,
            sortKey: year * 100,
            endDate: fiscalSubPeriodEndDate(year, 'YEAR', 1, fyStartMonth)
        };
    }

    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (isoMatch) {
        const year = Number(isoMatch[1]);
        const month = Number(isoMatch[2]);
        return {
            raw: text, gran: 'DATE', year, index: month,
            sortKey: Number(isoMatch[1] + isoMatch[2] + isoMatch[3]),
            endDate: text
        };
    }

    return null;
}

function periodSortKey(period) {
    const parsed = parseCatalogPeriod(period);
    if (parsed) return parsed.sortKey;
    const dt = Date.parse(String(period || ''));
    return Number.isNaN(dt) ? 0 : dt;
}

function formatPeriodFromParsed(gran, year, index) {
    if (gran === 'QUARTER') return `FY ${year} Q${index}`;
    if (gran === 'HALF') return `FY ${year} H${index}`;
    if (gran === 'MONTH') return `${MONTH_NAMES[index - 1]} ${year}`;
    return `FY ${year}`;
}

function stepSequential(parsed, unit, offset) {
    if (!parsed || !Number.isInteger(offset)) return null;
    const targetUnit = unit === 'REPORTING_PERIOD' ? parsed.gran : unit;
    if (targetUnit === 'YEAR') {
        if (parsed.gran === 'QUARTER') return `FY ${parsed.year + offset} Q${parsed.index}`;
        if (parsed.gran === 'HALF') return `FY ${parsed.year + offset} H${parsed.index}`;
        if (parsed.gran === 'MONTH') return `${MONTH_NAMES[parsed.index - 1]} ${parsed.year + offset}`;
        return `FY ${parsed.year + offset}`;
    }
    if (targetUnit === 'QUARTER' && parsed.gran === 'QUARTER') {
        const total = parsed.year * 4 + (parsed.index - 1) + offset;
        const y = Math.floor(total / 4);
        const q = ((total % 4) + 4) % 4 + 1;
        return `FY ${y} Q${q}`;
    }
    if (targetUnit === 'HALF' && parsed.gran === 'HALF') {
        const total = parsed.year * 2 + (parsed.index - 1) + offset;
        const y = Math.floor(total / 2);
        const h = ((total % 2) + 2) % 2 + 1;
        return `FY ${y} H${h}`;
    }
    if (targetUnit === 'MONTH' && parsed.gran === 'MONTH') {
        const total = parsed.year * 12 + (parsed.index - 1) + offset;
        const y = Math.floor(total / 12);
        const m = ((total % 12) + 12) % 12 + 1;
        return `${MONTH_NAMES[m - 1]} ${y}`;
    }
    return null;
}

function currentPeriodForUnit(unit, now, fyStartMonth) {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth() + 1;
    const fyOffset = fyStartMonth > 1 && m >= fyStartMonth ? 1 : 0;
    const fy = y + fyOffset;
    const fyMonthIdx = ((m - fyStartMonth + 12) % 12) + 1;
    if (unit === 'MONTH') return `${MONTH_NAMES[m - 1]} ${y}`;
    if (unit === 'HALF') return `FY ${fy} H${fyMonthIdx <= 6 ? 1 : 2}`;
    if (unit === 'YEAR') return `FY ${fy}`;
    return `FY ${fy} Q${Math.ceil(fyMonthIdx / 3)}`;
}

function matchCatalogEquivalent(candidateRaw, parsedCatalog) {
    const candParsed = parseCatalogPeriod(candidateRaw);
    if (!candParsed) return null;
    const hit = parsedCatalog.find(p =>
        p.gran === candParsed.gran && p.year === candParsed.year && p.index === candParsed.index);
    return hit ? hit.raw : null;
}

function resolveTemporalExpression(expr, { anchorPeriod = null, catalogPeriods = [], currentDate = new Date(), fyStartMonth = getFiscalYearStartMonth() } = {}) {
    if (!expr || typeof expr !== 'object') return null;
    const mode = String(expr.mode || '').toUpperCase();
    const unit = String(expr.unit || 'REPORTING_PERIOD').toUpperCase();
    const scope = String(expr.calendarScope || 'SEQUENTIAL').toUpperCase();
    const anchor = String(expr.anchor || 'CONTEXT_PERIOD').toUpperCase();
    const offset = Number.isInteger(expr.offset) ? expr.offset : 0;
    const nowIso = (currentDate instanceof Date ? currentDate : new Date(currentDate)).toISOString().slice(0, 10);

    const parsedCatalog = (Array.isArray(catalogPeriods) ? catalogPeriods : [])
        .map(p => parseCatalogPeriod(p, fyStartMonth))
        .filter(Boolean)
        .sort((a, b) => a.sortKey - b.sortKey);

    const anchorParsed = anchorPeriod ? parseCatalogPeriod(anchorPeriod, fyStartMonth) : null;
    const effectiveUnit = unit === 'REPORTING_PERIOD' ? (anchorParsed?.gran || 'QUARTER') : unit;

    const filterByUnit = list => {
        if (unit === 'REPORTING_PERIOD' && anchorParsed) {
            const same = list.filter(p => p.gran === anchorParsed.gran);
            if (same.length) return same;
        }
        if (['MONTH', 'QUARTER', 'HALF', 'YEAR'].includes(effectiveUnit)) {
            const matched = list.filter(p => p.gran === effectiveUnit);
            if (matched.length) return matched;
        }
        return list;
    };

    if (mode === 'LATEST' || (mode === 'CURRENT' && scope === 'COMPLETED' && !expr.compareWithAnchor)) {
        const candidates = filterByUnit(parsedCatalog);
        const scoped = (scope === 'COMPLETED' || mode === 'CURRENT')
            ? candidates.filter(p => p.endDate < nowIso)
            : candidates;
        const pool = scoped.length ? scoped : candidates;
        if (!pool.length) return null;
        const targetIdx = Math.max(0, Math.min(pool.length - 1, pool.length - 1 + offset));
        return { period: pool[targetIdx].raw, anchorPeriod: anchorParsed?.raw || null };
    }

    if (mode === 'CURRENT') {
        const currentCand = currentPeriodForUnit(effectiveUnit, currentDate, fyStartMonth);
        const matchedCurrent = matchCatalogEquivalent(currentCand, parsedCatalog) || currentCand;
        if (expr.compareWithAnchor) {
            const candidates = filterByUnit(parsedCatalog);
            const completed = candidates.filter(p => p.endDate < nowIso && p.raw !== matchedCurrent);
            const compTarget = completed.length
                ? completed[Math.max(0, completed.length - 1 + (offset < 0 ? offset + 1 : 0))].raw
                : stepSequential(parseCatalogPeriod(matchedCurrent, fyStartMonth), effectiveUnit, offset || -1);
            return { period: matchedCurrent, comparePeriod: compTarget, anchorPeriod: matchedCurrent };
        }
        return { period: matchedCurrent, anchorPeriod: matchedCurrent };
    }

    let baseParsed = anchorParsed;
    if (anchor === 'CURRENT_DATE' || !baseParsed) {
        if (anchor === 'CATALOG_MAX' && parsedCatalog.length) {
            baseParsed = parsedCatalog[parsedCatalog.length - 1];
        } else if (anchor === 'CURRENT_DATE') {
            baseParsed = parseCatalogPeriod(currentPeriodForUnit(effectiveUnit, currentDate, fyStartMonth), fyStartMonth);
        }
    }
    if (!baseParsed) return null;

    if (scope === 'AVAILABLE_IN_CATALOG') {
        const candidates = filterByUnit(parsedCatalog);
        const idx = candidates.findIndex(p =>
            p.gran === baseParsed.gran && p.year === baseParsed.year && p.index === baseParsed.index);
        if (idx >= 0) {
            const targetIdx = idx + offset;
            if (targetIdx >= 0 && targetIdx < candidates.length) {
                return { period: candidates[targetIdx].raw, anchorPeriod: baseParsed.raw };
            }
            return null;
        }
    }

    if (mode === 'SAME_PERIOD_SHIFT') {
        const shifted = stepSequential(baseParsed, 'YEAR', offset);
        const matched = matchCatalogEquivalent(shifted, parsedCatalog) || shifted;
        return matched ? { period: matched, anchorPeriod: baseParsed.raw } : null;
    }

    if (mode === 'RELATIVE_OFFSET') {
        const shifted = stepSequential(baseParsed, effectiveUnit, offset);
        const matched = matchCatalogEquivalent(shifted, parsedCatalog) || shifted;
        return matched ? { period: matched, anchorPeriod: baseParsed.raw } : null;
    }

    return null;
}

module.exports = {
    parseCatalogPeriod,
    periodSortKey,
    formatPeriodFromParsed,
    resolveTemporalExpression
};

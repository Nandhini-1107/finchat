const { normalizeArabicDigits } = require('../services/arabic-normalizer');

const MONTHS = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
    sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
    dec: 12, december: 12
};
const MONTH_PATTERN = '(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)';
const NUMERIC_DATE_PATTERN = /\b(?:\d{4}([/-])\d{1,2}\1\d{1,2}|\d{1,2}([/-])\d{1,2}\2\d{2,4})\b/g;

function toIsoDate(year, month, day) {
    const y = Number(year);
    const m = Number(month);
    const d = Number(day);
    if (y < 1000 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const timestamp = Date.parse(`${iso}T00:00:00Z`);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === iso ? iso : null;
}

function expandTwoDigitYear(year) {
    const y = Number(year);
    if (y >= 100) return y;
    return y <= 49 ? 2000 + y : 1900 + y;
}

function normalizeNumericDate(value) {
    const text = normalizeArabicDigits(String(value ?? '')).trim().replace(/\s+/g, ' ');
    const iso = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(text);
    const slashDate = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(text);
    const hyphenDate = /^(\d{1,2})-(\d{1,2})-(\d{2,4})$/.exec(text);
    if (iso) return toIsoDate(iso[1], iso[2], iso[3]);
    if (slashDate) return toIsoDate(expandTwoDigitYear(slashDate[3]), slashDate[2], slashDate[1]);
    if (hyphenDate) return toIsoDate(expandTwoDigitYear(hyphenDate[3]), hyphenDate[1], hyphenDate[2]);

    const monthFirst = new RegExp(`^(${MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(\\d{4})$`, 'i').exec(text);
    if (monthFirst) return toIsoDate(monthFirst[3], MONTHS[monthFirst[1].toLowerCase()], monthFirst[2]);
    const dayFirst = new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_PATTERN})[,]?\\s+(\\d{4})$`, 'i').exec(text);
    if (dayFirst) return toIsoDate(dayFirst[3], MONTHS[dayFirst[2].toLowerCase()], dayFirst[1]);

    const ordinalWords = {
        first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9,
        tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15,
        sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20,
        twentyfirst: 21, twentysecond: 22, twentythird: 23, twentyfourth: 24, twentyfifth: 25,
        twentysixth: 26, twentyseventh: 27, twentyeighth: 28, twentyninth: 29, thirtieth: 30, thirtyfirst: 31
    };
    const ordinal = new RegExp(`^the\\s+([a-z]+)\\s+of\\s+(${MONTH_PATTERN})[,]?\\s+(\\d{4})$`, 'i').exec(text);
    if (ordinal) {
        const day = ordinalWords[ordinal[1].toLowerCase().replace(/[- ]/g, '')];
        if (day) return toIsoDate(ordinal[3], MONTHS[ordinal[2].toLowerCase()], day);
    }
    return null;
}

function looksLikeDateCandidate(text) {
    const s = String(text ?? '').trim();
    if (!s) return false;
    return new RegExp(NUMERIC_DATE_PATTERN.source).test(s) ||
        new RegExp(`\\b${MONTH_PATTERN}\\b`, 'i').test(s);
}

function extractDateRange(question) {
    const text = String(question ?? '').trim();
    const patterns = [
        /\bfrom\s+(.+?)\s+(?:to|through|until|till)\s+(.+?)(?=$|[?.!,;])/i,
        /\bbetween\s+(.+?)\s+and\s+(.+?)(?=$|[?.!,;])/i
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(text);
        if (!match) continue;
        const startText = match[1].trim().replace(/[\s,]+$/, '');
        const endText = match[2].trim().replace(/[\s,]+$/, '');
        const start = normalizeNumericDate(startText);
        const end = normalizeNumericDate(endText);
        // Do not treat entity/metric comparisons ("difference between Company A and Company B") as invalid date ranges.
        if (!start && !end && !looksLikeDateCandidate(startText) && !looksLikeDateCandidate(endText)) {
            continue;
        }
        return { start, end, startText, endText, invalid: !start || !end || start > end };
    }
    return null;
}

function extractInvalidDateExpressions(question) {
    const text = normalizeArabicDigits(String(question ?? ''));
    const patterns = [
        new RegExp(NUMERIC_DATE_PATTERN.source, 'g'),
        new RegExp(`\\b${MONTH_PATTERN}\\s+\\d{1,2}(?:st|nd|rd|th)?[,]?\\s+(?:20\\d{2}|19\\d{2})\\b`, 'gi'),
        new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_PATTERN}[,]?\\s+(?:20\\d{2}|19\\d{2})\\b`, 'gi')
    ];
    const invalid = [];
    for (const pattern of patterns) {
        let match;
        while ((match = pattern.exec(text)) !== null) {
            if (!normalizeNumericDate(match[0])) invalid.push(match[0]);
        }
    }
    return [...new Set(invalid)];
}

module.exports = { MONTHS, NUMERIC_DATE_PATTERN, normalizeNumericDate, extractDateRange, extractInvalidDateExpressions };

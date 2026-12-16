const { normalizeArabicDigits } = require('../services/arabic-normalizer');

const NUMERIC_DATE_PATTERN = /\b(?:\d{4}([/-])\d{2}\1\d{2}|\d{1,2}([/-])\d{1,2}\2\d{4})\b/g;

function normalizeNumericDate(value) {
    const text = normalizeArabicDigits(String(value ?? '')).trim();
    const iso = /^(\d{4})([/-])(\d{2})\2(\d{2})$/.exec(text);
    const mdy = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/.exec(text);
    if (!iso && !mdy) return null;
    const [year, month, day] = iso ? [iso[1], iso[3], iso[4]] : [mdy[4], mdy[1], mdy[3]];
    const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const timestamp = Date.parse(`${date}T00:00:00Z`);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date ? date : null;
}

module.exports = { NUMERIC_DATE_PATTERN, normalizeNumericDate };

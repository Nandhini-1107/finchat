/**
 * Query Preprocessor for Finora Retrieval Pipeline
 *
 * Implements Stage 1 (Query Input) and Stage 2 (Query Preprocessing):
 * - Input validation and original text preservation.
 * - Arabic and English language detection.
 * - Arabic-Indic to Western ASCII numeral normalization (e.g. ٢٠٢٦ -> 2026).
 * - Safe sanitization of control characters.
 */

/**
 * Stage 1: Validate and preserve query input.
 *
 * @param {string} rawQuestion - Raw input question
 * @returns {Object} { originalQuestion, timestamp }
 */
function validateAndPreserveInput(rawQuestion) {
    const originalQuestion = (rawQuestion || '').trim();
    if (!originalQuestion) {
        throw new Error('Field "question" is required and cannot be empty.');
    }
    return {
        originalQuestion,
        timestamp: new Date().toISOString()
    };
}

/**
 * Detect language of query: Arabic ('ar') vs English ('en').
 * Checks for characters in the Arabic Unicode blocks.
 *
 * @param {string} text - Text to analyze
 * @returns {'ar'|'en'} Detected language
 */
function detectLanguage(text) {
    if (!text || typeof text !== 'string') return 'en';
    const arabicRegex = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
    return arabicRegex.test(text) ? 'ar' : 'en';
}

/**
 * Convert Arabic-Indic numerals (٠-٩) to ASCII digits (0-9)
 * for consistent financial arithmetic and date parsing.
 *
 * @param {string} text
 * @returns {string} Text with normalized numerals
 */
function normalizeArabicNumerals(text) {
    if (!text || typeof text !== 'string') return '';
    const arabicIndicDigits = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
    return text.replace(/[٠-٩]/g, d => arabicIndicDigits.indexOf(d).toString());
}

/**
 * Clean control characters while preserving valid newlines, tabs, and unicode.
 *
 * @param {string} text
 * @returns {string} Sanitized text
 */
function cleanQuestionText(text) {
    if (!text || typeof text !== 'string') return '';
    return text
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .trim();
}

/**
 * Stage 2: Full query preprocessing pipeline.
 *
 * @param {string} rawQuestion - Raw input question
 * @returns {Object} { originalQuestion, preprocessedQuestion, language, timestamp }
 */
function preprocessQuery(rawQuestion) {
    const inputStage = validateAndPreserveInput(rawQuestion);
    const cleaned = cleanQuestionText(inputStage.originalQuestion);
    const language = detectLanguage(cleaned);
    const preprocessedQuestion = normalizeArabicNumerals(cleaned);

    return {
        originalQuestion: inputStage.originalQuestion,
        preprocessedQuestion,
        language,
        timestamp: inputStage.timestamp
    };
}

module.exports = {
    validateAndPreserveInput,
    detectLanguage,
    normalizeArabicNumerals,
    cleanQuestionText,
    preprocessQuery
};


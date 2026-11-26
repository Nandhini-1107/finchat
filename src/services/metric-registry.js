// src/services/metric-registry.js
/**
 * Dynamic Open-Schema Metric Registry.
 * Complies with Section 26 of local_extraction_ollama.md.
 * Resolves financial metrics against approved canonical dictionaries, aliases,
 * and dynamically registers novel metrics without requiring code changes.
 */

const { getPool } = require('./sql');

const APPROVED_CORE_METRICS = {
    'total revenue': 'Total Revenue',
    'revenue': 'Revenue',
    'net income': 'Net Income',
    'gross profit': 'Gross Profit',
    'operating profit': 'Operating Profit',
    'ebitda': 'EBITDA',
    'total assets': 'Total Assets',
    'total liabilities': 'Total Liabilities',
    'headcount': 'Headcount',
    'salary expense': 'Salary Expense'
};

/**
 * Resolves a raw metric label against known metrics and aliases.
 * If unseen, registers as a provisional novel metric.
 *
 * @param {string} metricLabel Raw metric string extracted from document
 * @param {string} [category='Financial'] Suggested metric category
 * @returns {Promise<{ canonicalMetric: string, mappingStatus: string, isNovel: boolean }>}
 */
async function resolveMetric(metricLabel, category = 'Financial') {
    if (!metricLabel || typeof metricLabel !== 'string') {
        return {
            canonicalMetric: 'Unspecified Metric',
            mappingStatus: 'Unmapped',
            isNovel: true
        };
    }

    const clean = metricLabel.trim();
    const lower = clean.toLowerCase();

    // 1. In-memory fast path for standard core metrics
    if (APPROVED_CORE_METRICS[lower]) {
        return {
            canonicalMetric: APPROVED_CORE_METRICS[lower],
            mappingStatus: 'Approved',
            isNovel: false
        };
    }

    // 2. Query database for approved canonical metric or alias
    try {
        const pool = await getPool();
        if (pool) {
            const result = await pool.request()
                .input('name', clean)
                .query(`
                    SELECT CanonicalMetric, 'Approved' AS Status
                    FROM dbo.Metrics
                    WHERE LOWER(CanonicalMetric) = LOWER(@name)
                    UNION
                    SELECT m.CanonicalMetric, 'Approved' AS Status
                    FROM dbo.MetricAliases a
                    JOIN dbo.Metrics m ON a.MetricId = m.MetricId
                    WHERE LOWER(a.AliasText) = LOWER(@name) AND a.IsApproved = 1
                `);

            if (result.recordset && result.recordset.length > 0) {
                return {
                    canonicalMetric: result.recordset[0].CanonicalMetric,
                    mappingStatus: 'Approved',
                    isNovel: false
                };
            }

            // 3. Register provisional novel metric if MetricRegistry table exists
            await pool.request()
                .input('metricName', clean)
                .input('category', category)
                .batch(`
                    IF EXISTS (SELECT 1 FROM sys.tables WHERE name = 'MetricRegistry')
                    BEGIN
                        IF NOT EXISTS (SELECT 1 FROM dbo.MetricRegistry WHERE LOWER(MetricName) = LOWER(@metricName))
                        BEGIN
                            INSERT INTO dbo.MetricRegistry (MetricName, MetricCategory, Status)
                            VALUES (@metricName, @category, 'Provisional');
                        END
                    END
                `);
        }
    } catch (err) {
        // Concurrency-safe and non-blocking if offline/unreachable
    }

    // Return as novel metric preserving exact source label
    return {
        canonicalMetric: clean,
        mappingStatus: 'NewMetric',
        isNovel: true
    };
}

module.exports = {
    resolveMetric,
    APPROVED_CORE_METRICS
};

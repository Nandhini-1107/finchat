// finchat/tests/unit/financial-facts/hybrid-extraction.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const {
    extractFinancialFactsUnified,
    buildExtractionPayload,
    isStorableFinancialFact
} = require('../../../src/services/financial-extraction-client');
const { normalizeContent } = require('../../../src/services/content-normalizer');
const { resolveMetric } = require('../../../src/services/metric-registry');
const { resolveEntity } = require('../../../src/services/entity-registry');

test('Dynamic Hybrid Financial Fact Extraction & Registry Suite', async (t) => {
    await t.test('1. Metric Registry: Resolves approved core metrics and registers novel metrics', async () => {
        const approved = await resolveMetric('Total Revenue');
        assert.equal(approved.canonicalMetric, 'Total Revenue');
        assert.equal(approved.mappingStatus, 'Approved');
        assert.equal(approved.isNovel, false);

        const novel = await resolveMetric('Carbon Credit Revenue', 'Income');
        assert.equal(novel.canonicalMetric, 'Carbon Credit Revenue');
        assert.equal(novel.mappingStatus, 'NewMetric');
        assert.equal(novel.isNovel, true);
    });

    await t.test('2. Entity Registry: Resolves known entities and handles dynamic novel entities', async () => {
        const known = await resolveEntity('Northwind AI');
        assert.equal(known.entityName, 'Northwind AI');
        assert.equal(known.entityMappingStatus, 'Approved');
        assert.equal(known.isNovel, false);

        const novel = await resolveEntity('Alpha Sustainable Energy Ltd', 'Company');
        assert.equal(novel.entityName, 'Alpha Sustainable Energy Ltd');
        assert.equal(novel.entityMappingStatus, 'NewEntity');
        assert.equal(novel.isNovel, true);
    });

    await t.test('3. Payload Builder: Converts normalized content-normalizer structure into ExtractionRequest', () => {
        const normalized = normalizeContent({
            content: 'Sample Company: Northwind AI\nNorthwind AI recorded AED 8 million revenue in FY 2026.',
            tables: [
                {
                    rowCount: 2,
                    columnCount: 2,
                    caption: 'Impairment Summary (AED Millions)',
                    boundingRegions: [{ pageNumber: 2 }],
                    cells: [
                        { rowIndex: 0, columnIndex: 0, content: 'Metric' },
                        { rowIndex: 0, columnIndex: 1, content: 'FY 2026' },
                        { rowIndex: 1, columnIndex: 0, content: 'Digital Asset Impairment' },
                        { rowIndex: 1, columnIndex: 1, content: '2.5' }
                    ]
                }
            ],
            paragraphs: [
                {
                    content: 'Northwind AI recorded AED 8 million revenue in FY 2026.',
                    boundingRegions: [{ pageNumber: 2 }]
                }
            ]
        }, 505);

        const payload = buildExtractionPayload(normalized, {
            documentId: 505,
            fileName: 'Sample_Financials.pdf'
        });

        assert.equal(payload.metadata.documentId, 505);
        assert.equal(payload.metadata.documentType, 'pdf');
        assert.equal(payload.tables.length, 1);
        assert.equal(payload.tables[0].tableId, '1');
        assert.equal(payload.tables[0].pageNumber, 2);
        assert.equal(payload.tables[0].rowCount, 2);
        assert.deepEqual(payload.tables[0].grid, [
            ['Metric', 'FY 2026'],
            ['Digital Asset Impairment', '2.5']
        ]);
        assert.equal(payload.paragraphs.length, 1);
        assert.equal(payload.paragraphs[0].blockId, 'doc_505_p_1');
        assert.equal(payload.paragraphs[0].pageNumber, 2);
        assert.ok(payload.rawText.includes('Northwind AI'));
    });

    await t.test('4. Extraction Client: Legacy extraction mode compatibility', async () => {
        const normalized = {
            tables: [
                {
                    tableId: 'T1',
                    headers: ['Metric', 'FY 2025', 'FY 2026'],
                    rows: [
                        { rawValues: ['Revenue', '10.0', '15.0'] },
                        { rawValues: ['Net Income', '2.0', '3.5'] }
                    ],
                    grid: [
                        ['Metric', 'FY 2025', 'FY 2026'],
                        ['Revenue', '10.0', '15.0'],
                        ['Net Income', '2.0', '3.5']
                    ],
                    caption: 'Financial Statement (USD Millions)'
                }
            ],
            text: 'Acme Corp recorded Revenue of 15.0 in FY 2026.'
        };

        const facts = await extractFinancialFactsUnified(normalized, {
            provider: 'legacy',
            fileName: 'statement.xlsx',
            documentId: 606
        });

        assert.ok(Array.isArray(facts));
        assert.ok(facts.length > 0);
        assert.equal(facts._extractionMeta.provider, 'legacy');
        assert.equal(facts._extractionMeta.fallbackUsed, false);
    });

    await t.test('5. Hybrid Local Mode: Invokes Python service, maps SQL fields & preserves partial results', async () => {
        const mockResponse = {
            status: 'partial',
            documentId: 707,
            extractionRunId: 'RUN-TEST-001',
            facts: [
                {
                    candidateId: 'P1-B1-C0',
                    documentId: 707,
                    metric: 'Carbon Credit Revenue',
                    originalMetricLabel: 'Carbon Credit Revenue',
                    metricCategory: 'Financial',
                    mappingStatus: 'NewMetric',
                    entity: 'Alpha Sustainable Energy Ltd',
                    entityType: 'Company',
                    entityMappingStatus: 'NewEntity',
                    periodLabel: 'FY 2026',
                    rawValue: 'AED 8 million',
                    numericValue: 8000000,
                    currency: 'AED',
                    unit: 'Currency',
                    scaleMultiplier: 1000000,
                    reportingBasis: 'Actual',
                    sourceType: 'Paragraph',
                    sourcePage: 1,
                    sourceEvidence: 'Alpha Sustainable Energy Ltd generated AED 8 million in Carbon Credit Revenue in FY 2026.',
                    sourceLocation: {
                        sourceType: 'Paragraph',
                        pageNumber: 1,
                        blockId: 'B1',
                        locationText: 'Page 1, Paragraph B1'
                    },
                    extractionMethod: 'Ollama',
                    extractionModel: 'qwen2.5:7b',
                    validationStatus: 'Validated',
                    confidenceScore: 0.98
                }
            ],
            coverage: {
                totalPages: 1,
                processedPages: 1,
                totalCandidates: 2,
                validatedFinancialCandidates: 1,
                nonFinancialCandidates: 0,
                unresolvedCandidates: 1,
                candidateResolutionCoverage: 0.5
            },
            unresolvedCandidates: [
                { candidateId: 'P1-B1-C1', rawValue: '12%', isResolved: false }
            ],
            processing: {
                correlationId: 'CORR-TEST',
                documentId: 707,
                factsExtracted: 1,
                tablesProcessed: 0,
                paragraphsProcessed: 1,
                errors: ['Paragraph B2 timed out'],
                warnings: [],
                processingTimeMs: 1240,
                fallbackUsed: false,
                extractionModel: 'qwen2.5:7b',
                ollamaAttempted: true,
                ollamaSucceeded: true,
                llmResolvedCount: 1,
                retriedCount: 0,
                fallbackResolvedCount: 0,
                unresolvedCount: 1,
                performance: {
                    ollama_calls: 1,
                    cache_hits: 0,
                    cache_misses: 1
                }
            }
        };

        let receivedRequest = null;
        const originalRequest = http.request;

        http.request = (url, opts, cb) => {
            const req = new EventEmitter();
            let reqBody = '';
            req.write = (chunk) => { reqBody += chunk; };
            req.destroy = () => {};
            req.end = () => {
                receivedRequest = JSON.parse(reqBody);
                const res = new EventEmitter();
                res.statusCode = 200;
                cb(res);
                res.emit('data', JSON.stringify(mockResponse));
                res.emit('end');
            };
            return req;
        };

        try {
            const logs = [];
            const facts = await extractFinancialFactsUnified(
                {
                    paragraphs: [{ element_id: 'doc_707_p_1', page_number: 1, content: 'Alpha Sustainable Energy Ltd generated AED 8 million in Carbon Credit Revenue in FY 2026.' }]
                },
                {
                    provider: 'hybrid_local',
                    serviceUrl: 'http://127.0.0.1:8000',
                    documentId: 707,
                    fileName: 'esg_report.pdf',
                    logger: (m) => logs.push(m)
                }
            );

            assert.ok(receivedRequest, 'Python /extract endpoint must be invoked');
            assert.equal(receivedRequest.metadata.documentId, 707);
            assert.equal(facts.length, 1);
            assert.equal(facts[0].metric, 'Carbon Credit Revenue');
            assert.equal(facts[0].originalLabel, 'Carbon Credit Revenue');
            assert.equal(facts[0].entity, 'Alpha Sustainable Energy Ltd');
            assert.equal(facts[0].periodLabel, 'FY 2026');
            assert.equal(facts[0].numericValue, 8000000);
            assert.equal(facts[0].sourceLocation, 'Page 1, Paragraph B1');
            assert.equal(facts[0].extractionMethod, 'Ollama');

            assert.equal(facts._extractionMeta.status, 'partial');
            assert.equal(facts._extractionMeta.ollamaAttempted, true);
            assert.equal(facts._extractionMeta.ollamaSucceeded, true);
            assert.equal(facts._extractionMeta.llmCalls, 1);
            assert.equal(facts._extractionMeta.unresolvedCandidatesCount, 1);
            assert.equal(facts._extractionMeta.fallbackUsed, false);
            assert.ok(logs.some(l => l.includes('Python ML service request initiated')));
            assert.ok(logs.some(l => l.includes('Python ML service response received')));
        } finally {
            http.request = originalRequest;
        }
    });

    await t.test('6. Hybrid Local Mode: Controlled rule-based fallback when Python service is unavailable', async () => {
        const normalized = {
            fullMarkdown: 'Sample Company: Acme Corp\n● Total Revenue: $12 million',
            tables: [],
            paragraphs: []
        };

        const facts = await extractFinancialFactsUnified(normalized, {
            provider: 'hybrid_local',
            serviceUrl: 'http://127.0.0.1:59999',
            timeoutMs: 1500,
            documentId: 808,
            fileName: 'fallback_test.pdf'
        });

        assert.ok(Array.isArray(facts));
        assert.ok(facts.length > 0);
        assert.equal(facts._extractionMeta.status, 'fallback');
        assert.equal(facts._extractionMeta.fallbackUsed, true);
        assert.ok(facts._extractionMeta.fallbackReason.includes('Python ML service unavailable'));
    });

    await t.test('7. SQL Persistence Filter: Only valid/reviewable financial facts are stored in tables', () => {
        assert.equal(isStorableFinancialFact({ metric: 'Revenue', numericValue: 1000, validationStatus: 'Validated' }), true);
        assert.equal(isStorableFinancialFact({ metric: 'Net Income', numericValue: 500, validationStatus: 'NeedsReview' }), true);
        assert.equal(isStorableFinancialFact({ metric: 'Revenue', numericValue: 1000, validationStatus: 'Rejected' }), false);
        assert.equal(isStorableFinancialFact({ metric: 'Page', numericValue: 4, validationStatus: 'Validated' }), false);
        assert.equal(isStorableFinancialFact({ metric: 'Note', numericValue: 12, validationStatus: 'Validated' }), false);
        assert.equal(isStorableFinancialFact({ metric: 'Year', numericValue: 2026, candidateType: 'FinancialPeriod', validationStatus: 'Validated' }), false);
        assert.equal(isStorableFinancialFact({ metric: 'Employee ID', numericValue: 99, factCategory: 'NonFinancial', validationStatus: 'Validated' }), false);
    });
});

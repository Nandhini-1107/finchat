'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Ensure local model path is set
if (!process.env.DOCLING_MODELS_DIR) {
    process.env.DOCLING_MODELS_DIR = path.join(__dirname, '..', '..', '.models');
}

const {
    buildContextGraph,
    classifyEntityRole,
    extractContextSignals,
    resolveHierarchicalPeriod
} = require('../../src/services/financial-extraction/context/context-graph');
const { extractStructuredFinancialFacts } = require('../../src/services/financial-extraction/extraction-orchestrator');
const { validateEvidence } = require('../../src/services/financial-extraction/validation/evidence-validator');

describe('Financial Fact Extraction Improvements (factimprove.md)', () => {

    it('recognizes previously unseen company names without legal suffixes (e.g., Contoso, Asterline)', () => {
        const textWithHeader = '# Asterline Financial Statements\nReporting Period: FY 2026';
        const sigs = extractContextSignals(textWithHeader, 'TEST-HEADER');
        assert.equal(sigs.entity, 'Asterline');
        assert.equal(sigs.entityRole, 'ReportingEntity');

        const textWithExplicitField = 'Reporting Entity: Contoso\nReporting Currency: USD';
        const sigsField = extractContextSignals(textWithExplicitField, 'TEST-FIELD');
        assert.equal(sigsField.entity, 'Contoso');
        assert.equal(sigsField.entityRole, 'ReportingEntity');
    });

    it('correctly classifies entity roles and excludes auditors/preparers from owning facts', () => {
        const auditText = 'The financial statements were audited by Deloitte LLP for FY 2025.';
        const roleInfo = classifyEntityRole('Deloitte LLP', auditText);
        assert.equal(roleInfo.role, 'Auditor');
        assert.equal(roleInfo.isReportingEntity, false);

        // Evidence validator rejects fact if assigned to an auditor
        const mockFact = {
            candidateId: 'P1-C1',
            metric: 'Revenue',
            entity: 'Deloitte LLP',
            entityRole: 'Auditor',
            isVerifiedReportingEntity: false,
            periodLabel: 'FY 2025',
            currency: 'USD',
            unit: 'Amount',
            numericValue: 5000000,
            exactDecimal: '5000000',
            rawValue: '5000000',
            sourceType: 'Paragraph',
            sourceEvidence: '5000000'
        };
        const validation = validateEvidence({ facts: [mockFact], layout: { tables: [], paragraphs: [] } });
        const evaluated = validation.facts[0];
        assert.equal(evaluated.validationStatus, 'NeedsReview');
        assert.ok(evaluated.reviewReasons.includes('INVALID_ENTITY_ROLE'));
    });

    it('resolves explicit entity aliases and parent-subsidiary relationships', () => {
        const aliasText = 'Asterline Global, hereafter the Company, reported Q1 revenue.';
        const sigs = extractContextSignals(aliasText, 'TEST-ALIAS');
        assert.ok(sigs.alias);
        assert.equal(sigs.alias.canonical, 'Asterline Global');
        assert.equal(sigs.alias.aliasLabel, 'Company');

        const subText = 'Asterline Logistics, a subsidiary of Asterline Global, expanded operations.';
        const subRole = classifyEntityRole('Asterline Logistics', subText);
        assert.equal(subRole.role, 'Subsidiary');
        assert.equal(subRole.parentEntity, 'Asterline Global');
    });

    it('prevents context leakage across independent sections or standalone schedules', () => {
        const layout = {
            metadata: {
                documentTitle: 'Group Report',
                entityHint: 'Parent Corp',
                reportingPeriod: 'FY 2025',
                currencyHint: 'USD'
            },
            tables: [
                {
                    tableId: 'T1',
                    caption: 'Consolidated Performance FY 2025'
                },
                {
                    tableId: 'T2',
                    caption: 'Standalone Schedule: Other Operations'
                }
            ],
            paragraphs: []
        };
        const graph = buildContextGraph(layout);
        const t1Ctx = graph.tables.get('T1');
        assert.equal(t1Ctx.entity, 'Parent Corp');
        assert.equal(t1Ctx.currency, 'USD');

        const t2Ctx = graph.tables.get('T2');
        // Independent / Standalone schedule resets context
        assert.equal(t2Ctx.entity, null);
        assert.equal(t2Ctx.periodLabel, null);
    });

    it('end-to-end extraction validates non-suffixed entity and reports complete candidate accounting', async () => {
        const payload = {
            documentId: 'DOC-FACTIMPROVE-01',
            metadata: {
                documentTitle: 'Contoso Financial Overview',
                entityHint: 'Contoso',
                currency: 'AED'
            },
            tables: [
                {
                    tableId: 'T1',
                    pageNumber: 1,
                    caption: 'Revenue by Segment — FY 2026 Q1',
                    grid: [
                        ['Segment', 'FY 2026 Q1'],
                        ['Logistics', '1500000']
                    ]
                }
            ],
            paragraphs: [
                {
                    blockId: 'B1',
                    pageNumber: 1,
                    content: 'Contoso recorded net profit of AED 250,000 for FY 2026 Q1.'
                }
            ]
        };

        const result = await extractStructuredFinancialFacts(payload);
        assert.equal(result.status, 'ok');
        assert.ok(result.facts.length >= 2);

        // Verify entity 'Contoso' was extracted and validated
        const tableFact = result.facts.find(f => f.sourceType === 'Table');
        assert.ok(tableFact);
        assert.equal(tableFact.entity, 'Contoso');
        assert.equal(tableFact.numericValue, 1500000);
        assert.equal(tableFact.periodLabel, 'FY 2026 Q1');
        assert.equal(tableFact.validationStatus, 'Validated');

        const paraFact = result.facts.find(f => f.sourceType === 'Paragraph');
        assert.ok(paraFact);
        assert.equal(paraFact.entity, 'Contoso');
        assert.equal(paraFact.numericValue, 250000);
        assert.equal(paraFact.validationStatus, 'Validated');

        // Completeness tracking verification
        assert.ok(result.coverage);
        assert.equal(result.coverage.totalCandidates >= 2, true);
        assert.equal(result.coverage.candidateAccountingRatio, 1.0);
    });
});

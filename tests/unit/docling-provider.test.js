'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { validateTableStructure } = require('../../src/services/table-structure-validator');
const { mapDoclingDocument } = require('../../src/services/document-structure-mapper');
const { checkDoclingReadiness, extractPdfWithDocling } = require('../../src/services/docling-extractor');
const { extractDocumentWithProvider, isPdfInput } = require('../../src/services/extraction-provider');
const { normalizeContent } = require('../../src/services/content-normalizer');

describe('Docling.rs Extraction Provider & Structure Mapper', () => {
    test('verifyDoclingReadiness reports layout, tableformer, and onnxRuntime ready', () => {
        const readiness = checkDoclingReadiness();
        assert.strictEqual(readiness.ready, true, readiness.error || 'Expected Docling.rs to be ready');
        assert.strictEqual(readiness.dependencies.layout, true);
        assert.strictEqual(readiness.dependencies.tableformer, true);
        assert.strictEqual(readiness.dependencies.onnxRuntime, true);
    });

    test('validateTableStructure detects out-of-bounds and overlapping cells', () => {
        const valid = validateTableStructure({
            tableId: 'T1',
            rowCount: 2,
            columnCount: 2,
            cells: [
                { rowIndex: 0, columnIndex: 0, rowSpan: 1, columnSpan: 2, content: 'FY 2026' },
                { rowIndex: 1, columnIndex: 0, rowSpan: 1, columnSpan: 1, content: 'Revenue' },
                { rowIndex: 1, columnIndex: 1, rowSpan: 1, columnSpan: 1, content: '1,050,000' }
            ]
        });
        assert.strictEqual(valid.valid, true);
        assert.strictEqual(valid.warnings.length, 0);

        const overlapping = validateTableStructure({
            tableId: 'T2',
            rowCount: 2,
            columnCount: 2,
            cells: [
                { rowIndex: 0, columnIndex: 0, rowSpan: 1, columnSpan: 2, content: 'Header' },
                { rowIndex: 0, columnIndex: 1, rowSpan: 1, columnSpan: 1, content: 'Overlap' },
                { rowIndex: 2, columnIndex: 0, rowSpan: 1, columnSpan: 1, content: 'OutOfBounds' }
            ]
        });
        assert.strictEqual(overlapping.valid, false);
        assert.ok(overlapping.warnings.some(w => w.code === 'OVERLAPPING_CELL_BOUNDARIES'));
        assert.ok(overlapping.warnings.some(w => w.code === 'INVALID_CELL_ASSOCIATION'));
    });

    test('mapDoclingDocument preserves spans, headers, captions, footnotes, and reading order', () => {
        const sampleDoc = {
            pages: { '1': { size: { width: 595, height: 842 } } },
            body: { children: [{ $ref: '#/texts/0' }, { $ref: '#/texts/1' }] },
            texts: [
                { self_ref: '#/texts/0', label: 'section_header', text: 'Consolidated Income Statement', level: 1, prov: [{ page_no: 1 }] },
                { self_ref: '#/texts/1', label: 'text', text: 'Digital transformation expenditure was AED 87,000 in Q2 2026.', prov: [{ page_no: 1 }] },
                { self_ref: '#/texts/2', label: 'caption', text: 'Table 1: Quarterly Summary', prov: [{ page_no: 1 }] },
                { self_ref: '#/texts/3', label: 'footnote', text: 'Amounts in AED.', prov: [{ page_no: 1 }] }
            ],
            tables: [
                {
                    self_ref: '#/tables/0',
                    prov: [{ page_no: 1, bbox: { l: 10, t: 700, r: 500, b: 500, coord_origin: 'BOTTOMLEFT' } }],
                    captions: [{ $ref: '#/texts/2' }],
                    footnotes: [{ $ref: '#/texts/3' }],
                    data: {
                        num_rows: 3,
                        num_cols: 3,
                        table_cells: [
                            { start_row_offset_idx: 0, end_row_offset_idx: 1, start_col_offset_idx: 0, end_col_offset_idx: 1, row_span: 1, col_span: 1, text: 'Metric', column_header: true, row_header: false },
                            { start_row_offset_idx: 0, end_row_offset_idx: 1, start_col_offset_idx: 1, end_col_offset_idx: 3, row_span: 1, col_span: 2, text: 'FY 2026', column_header: true, row_header: false },
                            { start_row_offset_idx: 1, end_row_offset_idx: 2, start_col_offset_idx: 0, end_col_offset_idx: 1, row_span: 1, col_span: 1, text: '', column_header: true, row_header: false },
                            { start_row_offset_idx: 1, end_row_offset_idx: 2, start_col_offset_idx: 1, end_col_offset_idx: 2, row_span: 1, col_span: 1, text: 'Actual', column_header: true, row_header: false },
                            { start_row_offset_idx: 1, end_row_offset_idx: 2, start_col_offset_idx: 2, end_col_offset_idx: 3, row_span: 1, col_span: 1, text: 'Budget', column_header: true, row_header: false },
                            { start_row_offset_idx: 2, end_row_offset_idx: 3, start_col_offset_idx: 0, end_col_offset_idx: 1, row_span: 1, col_span: 1, text: 'Fleet Maintenance Cost', column_header: false, row_header: true },
                            { start_row_offset_idx: 2, end_row_offset_idx: 3, start_col_offset_idx: 1, end_col_offset_idx: 2, row_span: 1, col_span: 1, text: '45,000', column_header: false, row_header: false },
                            { start_row_offset_idx: 2, end_row_offset_idx: 3, start_col_offset_idx: 2, end_col_offset_idx: 3, row_span: 1, col_span: 1, text: '50,000', column_header: false, row_header: false }
                        ]
                    }
                }
            ]
        };

        const mapped = mapDoclingDocument(sampleDoc, { providerVersion: '2.89.1', conversionStatus: 'success' });
        assert.strictEqual(mapped.provider, 'docling-rs');
        assert.strictEqual(mapped.pageCount, 1);
        assert.strictEqual(mapped.tables.length, 1);
        assert.strictEqual(mapped.tables[0].caption, 'Table 1: Quarterly Summary');
        assert.strictEqual(mapped.tables[0].note, 'Amounts in AED.');
        assert.strictEqual(mapped.tables[0].structuralValid, true);
        assert.strictEqual(mapped.tables[0].grid[0][1], 'FY 2026');
        assert.strictEqual(mapped.tables[0].grid[0][2], 'FY 2026');
        assert.strictEqual(mapped.tables[0].grid[2][0], 'Fleet Maintenance Cost');
        assert.strictEqual(mapped.tables[0].grid[2][1], '45,000');

        const normalized = normalizeContent(mapped, 999);
        assert.strictEqual(normalized.tables.length, 1);
        assert.strictEqual(normalized.paragraphs.length, 2);
    });

    test('extractDocumentWithProvider extracts real test PDF via Docling.rs and routes Excel to local-extractor', async () => {
        const ktDir = path.resolve(__dirname, '..', '..', '..', 'Test files KT');
        const pdfPath = path.join(ktDir, '04_Contoso_Logistics_Management_Pack_Q2_2026_v1_DRAFT.pdf');
        const xlsxPath = path.join(ktDir, '08_Contoso_Retail_Budget_FY2026.xlsx');

        if (fs.existsSync(pdfPath)) {
            const pdfBuf = fs.readFileSync(pdfPath);
            assert.strictEqual(isPdfInput(pdfBuf, path.basename(pdfPath)), true);

            const res = await extractDocumentWithProvider(pdfBuf, path.basename(pdfPath), { provider: 'docling-rs' });
            assert.strictEqual(res.provider, 'docling-rs');
            assert.strictEqual(res.conversionStatus, 'success');
            assert.ok(res.pageCount >= 1);
            assert.ok(res.tables.length >= 1);
            assert.ok(res.paragraphs.length >= 1);
            assert.ok(res.content.length > 0);
        }

        if (fs.existsSync(xlsxPath)) {
            const xlsxBuf = fs.readFileSync(xlsxPath);
            assert.strictEqual(isPdfInput(xlsxBuf, path.basename(xlsxPath)), false);

            const res = await extractDocumentWithProvider(xlsxBuf, path.basename(xlsxPath), { provider: 'docling-rs' });
            assert.notStrictEqual(res.provider, 'docling-rs');
            assert.ok(res.tables.length >= 1);
        }
    });

    test('extractPdfWithDocling rejects non-PDF buffer cleanly', async () => {
        await assert.rejects(
            () => extractPdfWithDocling(Buffer.from('not a pdf'), 'bad.pdf'),
            /valid %PDF signature/i
        );
    });
});

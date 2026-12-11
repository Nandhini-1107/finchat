'use strict';

/**
 * Excel Layout Adapter (Section 10).
 * Preserves sheets, merged cells, headers, formatted values, and table boundaries.
 */

const xlsx = require('xlsx');

function readExcelCellDate(cell, date1904) {
    if (cell?.t !== 'n' || cell.v < 1 || !cell.z || !xlsx.SSF.is_date(cell.z)) return null;
    const format = cell.z.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '');
    if (!/y|d|m{3,}/i.test(format)) return null;
    const date = xlsx.SSF.parse_date_code(cell.v, { date1904 });
    if (!date) return null;
    return [date.y, date.m, date.d].map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0')).join('-');
}

function extractExcelLayout(excelBuffer, options = {}) {
    const workbook = xlsx.read(excelBuffer, { type: 'buffer', cellNF: true });
    const date1904 = workbook.Workbook?.WBProps?.date1904 === true;
    const tables = [];
    const paragraphs = [];
    const pages = [];

    workbook.SheetNames.forEach((sheetName, sIdx) => {
        const sheet = workbook.Sheets[sheetName];
        if (!sheet || !sheet['!ref']) return;

        const range = xlsx.utils.decode_range(sheet['!ref']);
        const rawGrid = [];

        for (let R = range.s.r; R <= range.e.r; R++) {
            const row = [];
            for (let C = range.s.c; C <= range.e.c; C++) {
                const cellAddress = xlsx.utils.encode_cell({ r: R, c: C });
                const cell = sheet[cellAddress];
                row.push(readExcelCellDate(cell, date1904) || String(cell?.w ?? cell?.v ?? '').trim());
            }
            rawGrid.push(row);
        }

        // Filter completely empty rows at start and end
        const nonEmptyRows = rawGrid.filter(r => r.some(c => c !== ''));
        if (nonEmptyRows.length >= 2) {
            const maxCols = Math.max(...nonEmptyRows.map(r => r.length));
            const paddedGrid = nonEmptyRows.map(r => {
                while (r.length < maxCols) r.push('');
                return r;
            });

            tables.push({
                tableId: `S${sIdx + 1}-T1`,
                pageNumber: sIdx + 1,
                sheetName,
                caption: sheetName,
                grid: paddedGrid,
                rowCount: paddedGrid.length,
                columnCount: maxCols,
                isNonFinancial: false
            });
        }

        pages.push({
            pageNumber: sIdx + 1,
            sheetName,
            text: `Sheet: ${sheetName}`
        });
    });

    return {
        pageCount: workbook.SheetNames.length,
        tables,
        paragraphs,
        pages
    };
}

module.exports = { extractExcelLayout, readExcelCellDate };

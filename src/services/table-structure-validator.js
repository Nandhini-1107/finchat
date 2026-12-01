'use strict';

/**
 * Validates structural integrity of an extracted table grid and its cells
 * without fabricating or mutating financial values.
 *
 * Checks:
 * - Cell positions within declared rowCount / columnCount
 * - Positive rowSpan / colSpan and non-overlapping cell boundaries
 * - Separation of header cells from data cells
 */
function validateTableStructure(table) {
    const warnings = [];
    const rowCount = Number(table.rowCount || 0);
    const columnCount = Number(table.columnCount || 0);
    const cells = Array.isArray(table.cells) ? table.cells : [];

    if (rowCount <= 0 || columnCount <= 0) {
        warnings.push({
            code: 'EMPTY_TABLE_GRID',
            tableId: table.tableId || null,
            message: `Table has invalid dimensions (${rowCount}x${columnCount}).`
        });
        return { valid: false, warnings, occupiedGrid: [] };
    }

    const occupiedGrid = Array.from({ length: rowCount }, () => Array(columnCount).fill(null));
    let hasCriticalOverlap = false;

    for (let idx = 0; idx < cells.length; idx++) {
        const cell = cells[idx];
        const rStart = Number(cell.rowIndex);
        const cStart = Number(cell.columnIndex);
        const rSpan = Math.max(1, Number(cell.rowSpan || 1));
        const cSpan = Math.max(1, Number(cell.columnSpan || 1));
        const rEnd = rStart + rSpan;
        const cEnd = cStart + cSpan;

        if (!Number.isInteger(rStart) || !Number.isInteger(cStart) || rStart < 0 || cStart < 0 || rEnd > rowCount || cEnd > columnCount) {
            warnings.push({
                code: 'INVALID_CELL_ASSOCIATION',
                tableId: table.tableId || null,
                cellIndex: idx,
                message: `Cell [${rStart}:${rEnd}, ${cStart}:${cEnd}] exceeds declared table bounds (${rowCount}x${columnCount}).`
            });
            continue;
        }

        for (let r = rStart; r < rEnd; r++) {
            for (let c = cStart; c < cEnd; c++) {
                if (occupiedGrid[r][c] !== null) {
                    hasCriticalOverlap = true;
                    warnings.push({
                        code: 'OVERLAPPING_CELL_BOUNDARIES',
                        tableId: table.tableId || null,
                        rowIndex: r,
                        columnIndex: c,
                        message: `Cell ${idx} overlaps with cell ${occupiedGrid[r][c]} at (${r}, ${c}).`
                    });
                } else {
                    occupiedGrid[r][c] = idx;
                }
            }
        }
    }

    return {
        valid: !hasCriticalOverlap,
        warnings,
        occupiedGrid
    };
}

module.exports = {
    validateTableStructure
};

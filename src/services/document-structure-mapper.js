'use strict';

const { validateTableStructure } = require('./table-structure-validator');

/**
 * Maps a DoclingDocument JSON (from docling.rs `to: 'json'`) into Finora AI's
 * normalized document structure, preserving pages, sections, paragraphs,
 * captions, footnotes, and structured tables with cell spans and bounding boxes.
 */

function resolveRefIndex(refObj, prefix) {
    const ref = refObj && refObj.$ref;
    if (typeof ref !== 'string' || !ref.startsWith(prefix)) return -1;
    const idx = Number(ref.slice(prefix.length));
    return Number.isInteger(idx) && idx >= 0 ? idx : -1;
}

function buildTextGridFromCells(rowCount, columnCount, cells) {
    const grid = Array.from({ length: rowCount }, () => Array(columnCount).fill(''));
    for (const cell of cells) {
        const r = cell.rowIndex;
        const c = cell.columnIndex;
        const rSpan = Math.max(1, cell.rowSpan || 1);
        const cSpan = Math.max(1, cell.columnSpan || 1);
        const text = (cell.rawText || cell.content || '').replace(/\r?\n/g, ' ').trim();

        if (r < 0 || c < 0 || r >= rowCount || c >= columnCount) continue;

        // Place the primary value at its origin cell; only propagate header labels
        // across their declared span so data cells are never duplicated.
        grid[r][c] = text;
        if (cell.isColumnHeader || cell.isRowHeader) {
            for (let rr = r; rr < Math.min(rowCount, r + rSpan); rr++) {
                for (let cc = c; cc < Math.min(columnCount, c + cSpan); cc++) {
                    if (!grid[rr][cc]) {
                        grid[rr][cc] = text;
                    }
                }
            }
        }
    }
    return grid;
}

function tableToMarkdown(grid) {
    if (!Array.isArray(grid) || grid.length === 0) return '';
    const headers = grid[0].map((h, i) => (h || `Col_${i + 1}`).replace(/\|/g, '\\|'));
    const sep = headers.map(() => '---');
    const lines = [
        `| ${headers.join(' | ')} |`,
        `| ${sep.join(' | ')} |`
    ];
    for (let r = 1; r < grid.length; r++) {
        const rowVals = grid[r].map(v => String(v || '').replace(/\|/g, '\\|'));
        lines.push(`| ${rowVals.join(' | ')} |`);
    }
    return lines.join('\n');
}

function mapDoclingDocument(doclingJson, meta = {}) {
    const doc = typeof doclingJson === 'string' ? JSON.parse(doclingJson) : (doclingJson || {});
    const warnings = [];

    // 1. Pages and dimensions
    const rawPages = doc.pages && typeof doc.pages === 'object' ? doc.pages : {};
    const pageKeys = Object.keys(rawPages)
        .map(k => Number(k))
        .filter(n => Number.isInteger(n) && n > 0)
        .sort((a, b) => a - b);

    const processedPages = pageKeys.map(pageNo => {
        const p = rawPages[String(pageNo)] || {};
        return {
            pageNumber: pageNo,
            width: p.size?.width ?? null,
            height: p.size?.height ?? null,
            text: ''
        };
    });
    const pageCount = processedPages.length;

    // 2. Texts, sections, captions, footnotes in reading order
    const rawTexts = Array.isArray(doc.texts) ? doc.texts : [];
    const orderedTextIndices = [];
    const seenTextIndices = new Set();

    const bodyChildren = Array.isArray(doc.body?.children) ? doc.body.children : [];
    for (const child of bodyChildren) {
        const idx = resolveRefIndex(child, '#/texts/');
        if (idx >= 0 && idx < rawTexts.length && !seenTextIndices.has(idx)) {
            seenTextIndices.add(idx);
            orderedTextIndices.push(idx);
        }
    }
    for (let i = 0; i < rawTexts.length; i++) {
        if (!seenTextIndices.has(i)) {
            seenTextIndices.add(i);
            orderedTextIndices.push(i);
        }
    }

    const sections = [];
    const paragraphs = [];
    const captions = [];
    const footnotes = [];
    let activeHeading = null;
    const pageTextBuckets = new Map();

    for (const idx of orderedTextIndices) {
        const item = rawTexts[idx];
        if (!item) continue;
        const text = String(item.text ?? item.orig ?? '').trim();
        if (!text) continue;

        const prov = Array.isArray(item.prov) && item.prov[0] ? item.prov[0] : {};
        const pageNumber = Number(prov.page_no || 1);
        const label = String(item.label || 'text').toLowerCase();
        const boundingBox = prov.bbox || null;

        if (!pageTextBuckets.has(pageNumber)) pageTextBuckets.set(pageNumber, []);
        pageTextBuckets.get(pageNumber).push(text);

        if (label === 'section_header' || label === 'title') {
            activeHeading = text;
            sections.push({
                title: text,
                level: item.level || 1,
                pageNumber,
                boundingBox,
                selfRef: item.self_ref || null
            });
            paragraphs.push({
                content: text,
                heading: text,
                label,
                boundingRegions: [{ pageNumber }],
                boundingBox,
                selfRef: item.self_ref || null
            });
        } else if (label === 'caption') {
            captions.push({ text, pageNumber, boundingBox, selfRef: item.self_ref || null });
        } else if (label === 'footnote') {
            footnotes.push({ text, pageNumber, boundingBox, selfRef: item.self_ref || null });
        } else if (label !== 'page_header' && label !== 'page_footer') {
            paragraphs.push({
                content: text,
                heading: activeHeading,
                label,
                boundingRegions: [{ pageNumber }],
                boundingBox,
                selfRef: item.self_ref || null
            });
        }
    }

    for (const p of processedPages) {
        const lines = pageTextBuckets.get(p.pageNumber) || [];
        p.text = lines.join('\n');
    }

    // 3. Structured tables with spans, header flags, and bounding boxes
    const rawTables = Array.isArray(doc.tables) ? doc.tables : [];
    const tables = rawTables.map((t, tIdx) => {
        const data = t.data || {};
        const rowCount = Number(data.num_rows || 0);
        const columnCount = Number(data.num_cols || 0);
        const prov = Array.isArray(t.prov) && t.prov[0] ? t.prov[0] : {};
        const pageNumber = Number(prov.page_no || 1);

        const captionTexts = (Array.isArray(t.captions) ? t.captions : [])
            .map(ref => {
                const cIdx = resolveRefIndex(ref, '#/texts/');
                return cIdx >= 0 && rawTexts[cIdx] ? String(rawTexts[cIdx].text || '').trim() : '';
            })
            .filter(Boolean);

        const footnoteTexts = (Array.isArray(t.footnotes) ? t.footnotes : [])
            .map(ref => {
                const fIdx = resolveRefIndex(ref, '#/texts/');
                return fIdx >= 0 && rawTexts[fIdx] ? String(rawTexts[fIdx].text || '').trim() : '';
            })
            .filter(Boolean);

        const rawCells = Array.isArray(data.table_cells) ? data.table_cells : [];
        const cells = rawCells.map(c => {
            const rowIndex = Number(c.start_row_offset_idx ?? 0);
            const columnIndex = Number(c.start_col_offset_idx ?? 0);
            const endRowIndex = Number(c.end_row_offset_idx ?? (rowIndex + Number(c.row_span || 1)));
            const endColumnIndex = Number(c.end_col_offset_idx ?? (columnIndex + Number(c.col_span || 1)));
            const rowSpan = Math.max(1, Number(c.row_span || (endRowIndex - rowIndex) || 1));
            const columnSpan = Math.max(1, Number(c.col_span || (endColumnIndex - columnIndex) || 1));
            const rawText = String(c.text ?? '');

            return {
                rowIndex,
                columnIndex,
                endRowIndex,
                endColumnIndex,
                rowSpan,
                columnSpan,
                content: rawText.replace(/\r?\n/g, ' ').trim(),
                rawText,
                isColumnHeader: Boolean(c.column_header),
                isRowHeader: Boolean(c.row_header),
                isRowSection: Boolean(c.row_section),
                boundingBox: c.bbox || null,
                pageNumber
            };
        });

        const tableObj = {
            tableId: `T${tIdx + 1}`,
            selfRef: t.self_ref || null,
            caption: captionTexts.join(' ') || null,
            footnotes: footnoteTexts,
            note: footnoteTexts.join(' ') || null,
            rowCount,
            columnCount,
            cells,
            boundingRegions: [{ pageNumber }],
            boundingBox: prov.bbox || null,
            pageNumbers: [pageNumber]
        };

        const validation = validateTableStructure(tableObj);
        if (validation.warnings.length > 0) {
            warnings.push(...validation.warnings);
        }

        tableObj.grid = buildTextGridFromCells(rowCount, columnCount, cells);
        tableObj.structuralValid = validation.valid;
        return tableObj;
    });

    // 4. Assemble full markdown representation for downstream chunking/artifacts
    const markdownParts = [];
    for (const p of processedPages) {
        markdownParts.push(`<!-- Page ${p.pageNumber} -->`);
        if (p.text) markdownParts.push(p.text);
        const pageTables = tables.filter(tbl => tbl.boundingRegions?.[0]?.pageNumber === p.pageNumber);
        for (const tbl of pageTables) {
            if (tbl.caption) markdownParts.push(`### ${tbl.caption}`);
            const md = tableToMarkdown(tbl.grid);
            if (md) markdownParts.push(md);
        }
    }

    return {
        provider: 'docling-rs',
        providerVersion: meta.providerVersion || null,
        parser: 'docling-rs',
        conversionStatus: meta.conversionStatus || 'success',
        pageCount,
        processedPages: processedPages.map(p => p.pageNumber),
        pages: processedPages,
        sections,
        paragraphs,
        captions,
        footnotes,
        tables,
        warnings,
        content: markdownParts.join('\n\n').trim()
    };
}

module.exports = {
    mapDoclingDocument,
    buildTextGridFromCells,
    tableToMarkdown
};

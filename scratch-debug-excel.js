const fs = require('fs');
const path = require('path');
const { extractDocumentWithProvider } = require('./src/services/extraction-provider');
const { extractStructuredFinancialFacts } = require('./src/services/financial-extraction');

async function debugAnalysis() {
    const xlsxPath = path.resolve(__dirname, '../Test files KT/Excel testing data .xlsx');
    const xlsxBuf = fs.readFileSync(xlsxPath);
    const xlsxExtracted = await extractDocumentWithProvider(xlsxBuf, 'Excel testing data .xlsx');
    
    console.log('Tables extracted:', xlsxExtracted.tables.map(t => ({ id: t.tableId || t.sheetName, sheet: t.sheetName, rows: t.rowCount || t.grid?.length })));
    console.log('Paragraphs extracted:', xlsxExtracted.paragraphs.length);
    xlsxExtracted.paragraphs.forEach(p => console.log('  [P]', p.content.slice(0, 100)));

    const xlsxFacts = await extractStructuredFinancialFacts(xlsxExtracted);
    console.log('\n--- ALL EXCEL FACTS:');
    xlsxFacts.facts.forEach(f => {
        console.log(`[${f.entity}] ${f.metric} | ${f.periodLabel || f.asOfDate} | ${f.reportingBasis} | ${f.reportingScope || ''} | ${JSON.stringify(f.dimensions || {})} | val: ${f.numericValue} ${f.unit || f.currency} | loc: ${f.sourceLocation}`);
    });
}
debugAnalysis().catch(console.error);

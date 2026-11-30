const fs = require('fs');
const path = require('path');
const { extractDocumentLocally } = require('./src/services/local-extractor');
const { extractStructuredFinancialFacts } = require('./src/services/financial-extraction');

async function debugPdf() {
    const pdfPath = path.resolve(__dirname, '../Test files KT/Financial_Entity_Regression_Test (1).pdf');
    const pdfBuf = fs.readFileSync(pdfPath);
    const pdfExtracted = await extractDocumentLocally(pdfBuf, 'Financial_Entity_Regression_Test.pdf');
    
    console.log('PDF tables extracted:', pdfExtracted.tables.length);
    console.log('PDF paragraphs extracted:', pdfExtracted.paragraphs.length);
    pdfExtracted.paragraphs.forEach(p => console.log('  [P]', p.content.slice(0, 100)));

    const pdfFacts = await extractStructuredFinancialFacts(pdfExtracted);
    console.log('\n--- ALL PDF FACTS:');
    pdfFacts.facts.forEach(f => {
        console.log(`[${f.entity}] ${f.metric} | ${f.periodLabel || f.asOfDate} | ${f.reportingBasis} | ${f.reportingScope || ''} | ${JSON.stringify(f.dimensions || {})} | val: ${f.numericValue} ${f.unit || f.currency} | loc: ${f.sourceLocation}`);
    });
}
debugPdf().catch(console.error);

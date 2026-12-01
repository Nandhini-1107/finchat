const fs = require('fs');
const path = require('path');
const { extractDocumentWithProvider } = require('./src/services/extraction-provider');
const { extractStructuredFinancialFacts } = require('./src/services/financial-extraction');

async function testFullPipeline() {
    // 1. PDF
    const pdfPath = path.resolve(__dirname, '../Test files KT/Financial_Entity_Regression_Test (1).pdf');
    const pdfBuf = fs.readFileSync(pdfPath);
    const pdfExtracted = await extractDocumentWithProvider(pdfBuf, 'Financial_Entity_Regression_Test.pdf');
    const pdfFacts = await extractStructuredFinancialFacts(pdfExtracted);
    console.log('\n--- PDF FACTS EXTRACTED:', pdfFacts.facts?.length);
    pdfFacts.facts.slice(0, 10).forEach(f => {
        console.log(`[PDF] Metric="${f.metric}" Entity="${f.entity}" Period="${f.periodLabel}" Value=${f.numericValue} Loc="${f.sourceLocation}"`);
    });

    // 2. Excel
    const xlsxPath = path.resolve(__dirname, '../Test files KT/Excel testing data .xlsx');
    const xlsxBuf = fs.readFileSync(xlsxPath);
    const xlsxExtracted = await extractDocumentWithProvider(xlsxBuf, 'Excel testing data .xlsx');
    const xlsxFacts = await extractStructuredFinancialFacts(xlsxExtracted);
    console.log('\n--- EXCEL FACTS EXTRACTED:', xlsxFacts.facts?.length);
    xlsxFacts.facts.slice(0, 10).forEach(f => {
        console.log(`[XLSX] Metric="${f.metric}" Entity="${f.entity}" Period="${f.periodLabel}" Value=${f.numericValue} Loc="${f.sourceLocation}"`);
    });
}
testFullPipeline().catch(console.error);

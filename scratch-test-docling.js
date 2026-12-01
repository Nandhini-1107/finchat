const fs = require('fs');
const path = require('path');
const { extractDocumentWithProvider } = require('./src/services/extraction-provider');

async function testPdfExtraction() {
    const pdfPath = path.resolve(__dirname, '../Test files KT/Financial_Entity_Regression_Test (1).pdf');
    const buf = fs.readFileSync(pdfPath);
    const res = await extractDocumentWithProvider(buf, 'Financial_Entity_Regression_Test.pdf');
    console.log('Provider used. Pages:', res.pages?.length, 'Tables:', res.tables?.length, 'Paras:', res.paragraphs?.length);
    console.log('Sample content (first 800 chars):');
    console.log((res.content || '').slice(0, 800));
}
testPdfExtraction().catch(console.error);

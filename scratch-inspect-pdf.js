const fs = require('fs');
const path = require('path');
const pdf = require('./node_modules/pdf-parse');

async function checkPdf() {
    const pdfPath = path.resolve(__dirname, '../Test files KT/Financial_Entity_Regression_Test (1).pdf');
    const buf = fs.readFileSync(pdfPath);
    const data = await pdf(buf);
    console.log('PDF pages:', data.numpages);
    console.log('PDF text length:', data.text.length);
    console.log('PDF text sample (first 1000 chars):');
    console.log(data.text.slice(0, 1000));
}
checkPdf();

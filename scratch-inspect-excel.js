const path = require('path');
const xlsx = require('./node_modules/xlsx');
const wb = xlsx.readFile(path.resolve(__dirname, '../Test files KT/Excel testing data .xlsx'));
console.log('SHEETS:', wb.SheetNames);
for (const s of wb.SheetNames) {
    const ws = wb.Sheets[s];
    const data = xlsx.utils.sheet_to_json(ws, { header: 1, defval: '' });
    console.log(`\n=== SHEET: ${s} (rows: ${data.length}) ===`);
    data.slice(0, 15).forEach((row, idx) => {
        if (row.some(c => c !== '')) {
            console.log(`[R${idx + 1}]`, JSON.stringify(row.slice(0, 10)));
        }
    });
}

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [deliveryPage, invoicePage, pdfSource, styles] = await Promise.all([
  readFile(new URL('../src/pages/DeliveryChallanPage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/pages/CustomerInvoicePage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/services/pdfGenerator.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/styles/quotation.css', import.meta.url), 'utf8')
]);

const getPrintableSection = (source) => {
  const start = source.indexOf('transaction-document-header');
  const end = source.indexOf('doc-sheet-footer', start);
  assert.ok(start >= 0 && end > start, 'printable transaction document section exists');
  return source.slice(start, end);
};

const assertNoDrawingNumberInPrint = (source, formLabel) => {
  const printed = getPrintableSection(source);
  assert.doesNotMatch(printed, /Drawing No\./, 'Drawing No. is omitted from the print-only document');
  assert.ok(source.indexOf(formLabel) >= 0, 'Drawing No. remains available on the entry form');
};

assertNoDrawingNumberInPrint(deliveryPage, 'Drawing No.');
assertNoDrawingNumberInPrint(invoicePage, 'Drawing No.');

for (const [source, expected] of [
  [deliveryPage, ['SL.No', 'Item / Part No.', 'Item Description', 'HSN/SAC', 'Dispatch Qty', 'Unit', 'Rate', 'GST%', 'Amount']],
  [invoicePage, ['SL.No', 'Item / Part No.', 'Item Description', 'Lot No.', 'HSN/SAC', 'Qty', 'Unit', 'Price', 'GST%', 'Amount']]
]) {
  const printed = getPrintableSection(source);
  let lastIndex = -1;
  for (const header of expected) {
    const index = printed.indexOf(`>${header}</th>`);
    if (header === 'Lot No.' && index < 0) continue;
    assert.ok(index > lastIndex, `${header} is in the expected print column order`);
    lastIndex = index;
  }
}

assert.match(styles, /@page transaction-document\s*\{\s*size:\s*A4 portrait;/);
assert.match(styles, /\.transaction-document \.doc-items-table thead\s*\{\s*display:\s*table-header-group;/);
assert.match(styles, /\.transaction-document \.doc-items-table tr\s*\{[^}]*page-break-inside:\s*avoid;/s);
assert.match(styles, /\.transaction-document \.doc-sheet-footer\s*\{\s*position:\s*fixed;/);
assert.match(styles, /counter\(page\).*counter\(pages\)/);
assert.match(pdfSource, /export const generateTransactionDocumentPDF/);
assert.match(pdfSource, /thead\.cloneNode\(true\)/, 'PDF pages repeat the item table header');
assert.match(pdfSource, /pdf\.addPage\(\)/, 'PDF generation supports multiple A4 pages');
assert.match(pdfSource, /Page \$\{index \+ 1\} of \$\{pages\.length\}/, 'downloaded PDFs include page numbering');
assert.match(deliveryPage, /generateTransactionDocumentPDF\(/);
assert.match(invoicePage, /generateTransactionDocumentPDF\(/);

console.log('Delivery Challan and Tax Invoice print layout checks passed.');

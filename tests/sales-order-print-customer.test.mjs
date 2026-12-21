import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const page = await readFile(new URL('../src/pages/SalesOrderPage.jsx', import.meta.url), 'utf8');
const customerBlockStart = page.indexOf('<div className="doc-box-header">Customer Information:</div>');
const customerBlockEnd = page.indexOf('<div className="doc-half-box doc-half-right">', customerBlockStart);
assert.ok(customerBlockStart >= 0 && customerBlockEnd > customerBlockStart, 'Sales Order print view has its existing two-column customer block');
const customerBlock = page.slice(customerBlockStart, customerBlockEnd);

assert.match(customerBlock, /String\(selectedOrder\.customerDetails\?\.customerName \|\| ''\)\.trim\(\) &&/);
assert.match(customerBlock, /Kind Attn: \{selectedOrder\.customerDetails\.customerName\}/);
assert.match(customerBlock, /selectedOrder\.customerDetails\?\.companyName \|\| selectedOrder\.customerDetails\?\.customerName \|\| '-'/);
assert.match(customerBlock, /selectedOrder\.customerDetails\?\.address/);
assert.match(customerBlock, /Contact: \{selectedOrder\.customerDetails\.contactNumber\}/);
assert.match(customerBlock, /GSTIN: \{selectedOrder\.customerDetails\.gstNumber\}/);
assert.match(customerBlock, /State: \{selectedOrder\.customerDetails\.state\}/);
assert.match(page, /const handlePrintPDF = \(\) => \{\s*window\.print\(\);/);
assert.match(page, /\.\.\.selectedOrder,[\s\S]*?await generateQuotationPDF\(pdfPayload\)/);

console.log('PASS: Sales Order preview, browser print, and PDF use saved customer details; blank contact hides Kind Attn.');

import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { generateMaterialReceiptPDF } from '../src/services/pdfGenerator.js';
import { listMasters } from '../src/services/masterApi.js';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.has(key) ? storage.get(key) : null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key)
};

const itemCount = 28;
const poItems = Array.from({ length: itemCount }, (_, index) => ({
  itemCode: index === 0 ? 'RAW-EXTREMELY-LONG-CODE-9988-TEST' : `RAW-${index + 1}`,
  itemName: `Precision Bearing Assembly ${index + 1}`,
  description: `Long description for precision bearing assembly ${index + 1}, including hardened steel race, sealed lubrication channel and dimensional inspection requirements`,
  quantity: 5,
  unitPrice: 12.5,
  gst: 18
}));
storage.set('supplierPOHistory', JSON.stringify([{
  reference: 'PO-MR-PDF-TEST',
  payload: {
    vendorDetails: {
      companyName: 'Horizon Electrical Products',
      gstNumber: '29VENDORGST1234A1Z5',
      address: 'Unit 4, Pragati Industrial Estate, Plot 27, Survey 14/2, Service Road, Belagavi, Karnataka 590016, Warehouse 6, North Industrial Gate'
    },
    items: poItems
  }
}]));

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  assert.ok(String(url).endsWith('/masters/company-settings'));
  return new Response(JSON.stringify({
    records: [{
      companyName: 'Pragmatic Test Manufacturing',
      address: '100 Industrial Estate Road, Belagavi, Karnataka 590016',
      phone: '+91 98765 43210',
      email: 'accounts@company.example.test',
      gstin: '29TESTGST0000A1Z5'
    }]
  }), { headers: { 'Content-Type': 'application/json' } });
};
try {
  await listMasters('company-settings');
} finally {
  globalThis.fetch = originalFetch;
}

const receipt = {
  receiptNumber: 'REC-MR-PDF-TEST',
  receiptDate: '09-12-2026',
  poNumber: 'PO-MR-PDF-TEST',
  invoiceNumber: 'INV-VENDOR-9281',
  invoiceDate: '08-12-2026',
  dcNumber: 'DC-8821',
  dcDate: '08-12-2026',
  vehicleNumber: 'KA-22-AB-1234',
  deliveredBy: 'Store Department',
  contactNumber: '+91 90000 12345',
  transporter: 'Reliable Logistics',
  projectId: 'PE-2627-0002',
  soNumber: 'SO-261203-125',
  indentNumber: 'PI-2026-118',
  qcNumber: 'QC-2026-418',
  qcStatus: 'Approved',
  postedToInventory: true,
  createdBy: 'store',
  createdAt: '08 Dec 2026, 11:29:03 am',
  status: 'Received / Awaiting Quality Check',
  remarks: 'Received in good condition. Please verify the long material specifications before put-away.',
  items: poItems.map((item, index) => ({
    materialCode: item.itemCode,
    materialName: item.itemName,
    description: item.description,
    unit: 'Nos',
    orderedQty: 5,
    receivedQty: 2,
    batchNumber: `BATCH-${String(index + 1).padStart(3, '0')}`,
    lotNumber: `LOT-${String(index + 1).padStart(3, '0')}`,
    mfgDate: '2026-11-01',
    expiryDate: '2028-11-01'
  }))
};

const qcRecord = {
  qcNumber: 'QC-2026-418',
  status: 'Approved',
  inspector: 'Quality Inspector',
  inspectionDate: '09-12-2026',
  approvedBy: 'Quality Manager',
  approvedAt: '09-12-2026 10:30 AM'
};
const base64 = await generateMaterialReceiptPDF(receipt, { returnBase64: true, qcRecord });
assert.ok(base64, 'Material Receipt generator returns PDF data');

const document = await getDocument({
  data: new Uint8Array(Buffer.from(base64, 'base64')),
  useSystemFonts: true
}).promise;
assert.ok(document.numPages > 1 && document.numPages < 6, `Expected compact multi-page output, got ${document.numPages} pages`);

const pages = [];
for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
  pages.push((await (await document.getPage(pageNumber)).getTextContent()).items);
}
const firstPageTitle = pages[0].find((item) => item.str === 'TAX INVOICE / MATERIAL RECEIPT');
const firstPageCompany = pages[0].find((item) => item.str === 'Pragmatic Test Manufacturing');
const firstPageAddress = pages[0].find((item) => item.str.includes('Industrial Estate Road'));
assert.ok(firstPageTitle && firstPageCompany && firstPageTitle.transform[5] > firstPageCompany.transform[5],
  'Receipt title is positioned above the company header');
assert.ok(firstPageAddress && firstPageCompany.transform[4] === firstPageAddress.transform[4],
  'Company name and address share the same left alignment');
const qcTextItems = pages.flat().map((item) => item.str);
assert.ok(qcTextItems.some((line) => line.includes('Inspection Date: 09-12-2026')),
  'Quality Check fields remain on aligned, readable lines');
const pageText = pages.map((page) => page.map((item) => item.str).join(' '));
const text = pageText.join(' ');

const expectedContent = [
  'TAX INVOICE / MATERIAL RECEIPT',
  'Pragmatic Test Manufacturing',
  'Industrial Estate Road',
  'Phone: +91 98765 43210',
  'Email: accounts@company.example.test',
  'GSTIN: 29TESTGST0000A1Z5',
  'Horizon Electrical Products',
  '29VENDORGST1234A1Z5',
  'Warehouse 6, North Industrial Gate',
  'REC-MR-PDF-TEST',
  '09-12-2026',
  'PO-MR-PDF-TEST',
  'INV-VENDOR-9281',
  '08-12-2026',
  'DC-8821',
  'KA-22-AB-1234',
  'PE-2627-0002',
  'SO-261203-125',
  'PI-2026-118',
  'QC-2026-418',
  'Inventory Posted',
  'Precision Bearing Assembly 1',
  'Long description for precision bearing assembly 1',
  'PO Qty',
  'Received',
  'Batch Number',
  'Lot Number',
  'Manufacturing Date',
  'Expiry Date',
  'Taxable Amount',
  'Total GST',
  '700.00',
  '126.00',
  'INR 826.00',
  'Total Invoice Value',
  'Amount In Words',
  'Quality Manager',
  'Quality Check',
  'For Pragmatic Engineers',
  'Store signature',
  'Generated By VYAVASTA SOFTWARE'
];
for (const value of expectedContent) {
  assert.ok(text.includes(value), `Expected printed content: ${value}`);
}

for (const removed of [
  'Status: Received / Awaiting Quality Check',
  'Added to inventory',
  'Entered by:',
  'Generated on:',
  'Pragmatic Engineers — Material Receipt REC-MR-PDF-TEST',
  'REMARKS',
  'Received in good condition. Please verify the long material specifications before put-away.'
]) {
  assert.ok(!text.includes(removed), `Print output must omit: ${removed}`);
}

pages.forEach((page, index) => {
  const content = page.map((item) => item.str).join(' ');
  assert.ok(content.includes('TAX INVOICE / MATERIAL RECEIPT'), `Page ${index + 1} repeats the receipt title`);
  assert.ok(content.includes('Pragmatic Test Manufacturing'), `Page ${index + 1} repeats the company header`);
  assert.ok(content.includes(`Page ${index + 1} of ${document.numPages}`), `Page ${index + 1} has its page number`);
});
assert.ok(pageText.some((content) => content.includes('Precision Bearing Assembly 28')));
for (let index = 1; index <= itemCount; index += 1) {
  const code = index === 1 ? 'RAW-EXTREMELY-LONG-CODE-9988-TEST' : `RAW-${index}`;
  assert.ok(text.replace(/\s+/g, '').includes(code), `Material row ${index} remains in the output`);
}

const singleBase64 = await generateMaterialReceiptPDF(
  { ...receipt, receiptNumber: 'REC-MR-SINGLE-TEST', remarks: '', items: [receipt.items[0]] },
  { returnBase64: true, qcRecord }
);
const singleDocument = await getDocument({
  data: new Uint8Array(Buffer.from(singleBase64, 'base64')),
  useSystemFonts: true
}).promise;
assert.equal(singleDocument.numPages, 1, 'A single material row fits on one A4 page');
const singleText = (await (await singleDocument.getPage(1)).getTextContent()).items.map((item) => item.str).join(' ');
assert.ok(singleText.includes('REC-MR-SINGLE-TEST'));
assert.ok(singleText.includes('TAX INVOICE / MATERIAL RECEIPT'));
assert.ok(singleText.includes('Pragmatic Test Manufacturing'));
assert.ok(singleText.includes('Page 1 of 1'));
assert.ok(singleText.includes('For Pragmatic Engineers'));
assert.ok(singleText.includes('Generated By VYAVASTA SOFTWARE'));

console.log(`Material Receipt PDF checks passed (${document.numPages} pages).`);

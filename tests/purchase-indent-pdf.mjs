import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { generatePurchaseIndentPDF } from '../src/services/pdfGenerator.js';
import { listMasters } from '../src/services/masterApi.js';
import { hydrateSalesOrderAuthority } from '../src/utils/workflowService.js';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.has(key) ? storage.get(key) : null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key)
};

const salesOrder = {
  reference: 'SO-PDF-9',
  payload: {
    customerDetails: {
      companyName: 'Horizon Electrical Products',
      address: 'Unit 4, Pragati Industrial Estate, Plot 27, Survey No 14/2, Service Road, Belagavi, Karnataka 590016, India'
    }
  }
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (String(url).endsWith('/masters/company-settings')) {
    return new Response(JSON.stringify({
      records: [{
        companyName: 'Pragmatic Test Manufacturing',
        address: '100 Industrial Estate Road, Belagavi, Karnataka 590016',
        phone: '+91 98765 43210',
        email: 'accounts@company.example.test',
        website: 'www.company.example.test',
        state: 'Karnataka',
        gstin: '29TESTGST0000A1Z5',
        pan: 'TESTP1234A'
      }]
    }), { headers: { 'Content-Type': 'application/json' } });
  }
  assert.equal(url, '/api/sales-orders');
  return new Response(JSON.stringify({ records: [salesOrder] }), {
    headers: { 'Content-Type': 'application/json' }
  });
};

try {
  await listMasters('company-settings');
  await hydrateSalesOrderAuthority();
} finally {
  globalThis.fetch = originalFetch;
}

const fixture = {
  indentNumber: 'IND-PDF-TEST',
  indentDate: '2026-11-11',
  requirementNumber: 'PR-2026-88',
  soNumber: 'SO-PDF-9',
  customer: 'Horizon Electrical Products',
  requiredDate: '2026-11-20',
  createdBy: 'Test Preparer',
  createdByDept: 'Store Department',
  status: 'Submitted',
  adminApprovedBy: 'Test Approver',
  adminApprovedAt: '03 Dec 2026, 03:41:46 pm',
  submittedAt: '03 Dec 2026, 03:18:17 pm',
  reason: 'Long document pagination fixture',
  history: Array.from({ length: 45 }, (_, index) => ({
    at: `2026-11-11 12:${String(index).padStart(2, '0')}`,
    action: `Workflow entry ${index}`,
    name: 'Test Approver',
    details: 'Recorded workflow history for pagination verification.'
  })),
  items: Array.from({ length: 38 }, (_, index) => ({
    materialCode: `MAT-${index}`,
    materialName: `Test Material ${index}`,
    description: `Long specification for line ${index} with verified dimensions and material grade`,
    unit: index % 2 ? 'Kg' : 'Nos',
    requiredQty: index + 1,
    orderedQty: index + 2,
    availableQty: 1,
    purchaseQty: index + 1,
    requiredDate: '2026-11-20',
    source: 'Production Requirement Shortage'
  }))
};
storage.set('qualityChecks', JSON.stringify([{
  indentNumber: fixture.indentNumber,
  items: [{
    materialCode: 'QC-MAT-1',
    materialName: 'QC Sample Material',
    unit: 'Nos',
    receivedQty: 10,
    acceptedQty: 9,
    rejectedQty: 1,
    result: 'PASS'
  }]
}]));

const base64 = await generatePurchaseIndentPDF(fixture, { returnBase64: true });
assert.ok(base64, 'Purchase Indent generator returns PDF data');

const document = await getDocument({
  data: new Uint8Array(Buffer.from(base64, 'base64')),
  useSystemFonts: true
}).promise;
assert.ok(document.numPages > 1 && document.numPages < 5, `Expected compact pagination, got ${document.numPages} pages`);

const pages = [];
for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
  pages.push((await (await document.getPage(pageNumber)).getTextContent()).items);
}
const text = pages.flat().map((item) => item.str).join(' ');
const customerPanel = pages[0].find((item) => item.str.trim() === 'Customer Details');
const indentPanel = pages[0].find((item) => item.str.trim() === 'Indent Details');
assert.ok(customerPanel && indentPanel);
assert.ok(Math.abs(customerPanel.transform[5] - indentPanel.transform[5]) < 0.1);
assert.ok(customerPanel.transform[4] < indentPanel.transform[4]);
const addressLines = pages[0].filter((item) => /Unit 4|Survey No|Service Road|India/.test(item.str));
assert.ok(addressLines.length > 1, 'Long address wraps into multiple lines');
assert.ok(new Set(addressLines.map((item) => item.transform[5])).size > 1);
assert.ok(addressLines.every((item) => item.transform[4] < indentPanel.transform[4]), 'Wrapped address remains within the customer panel');
assert.ok(!text.includes('Document Information'));
assert.ok(!text.includes('Recorded Value') && !/\bField\b/.test(text));
assert.ok([
  'Customer Name:', 'Horizon Electrical Products', 'Unit 4', 'Survey No 14/2', 'Belagavi',
  'State:', 'GSTIN:', 'Contact Number:', 'Email:', 'Indent Number:', 'IND-PDF-TEST',
  'Indent Date:', '11-11-2026', 'PR Reference:', 'PR-2026-88', 'Sales Order Number:',
  'SO-PDF-9', 'Required Date:', '20-11-2026', 'Created By:', 'Approval Status:',
  'Submitted At:', '03-12-2026, 03:18 PM'
].every((value) => text.includes(value)), 'Expected panel fields, long address and normalized timestamp');
assert.ok(['State', 'GSTIN', 'Contact Number', 'Email'].every((label) =>
 new RegExp(`${label}:\\s+-`).test(text)
));
const companyHeaderValues = [
  'Pragmatic Test Manufacturing', 'Industrial Estate Road', 'GSTIN: 29TESTGST0000A1Z5',
  'Phone: +91 98765 43210', 'Email: accounts@company.example.test', 'www.company.example.test'
];
const missingCompanyHeaderValues = companyHeaderValues.filter((value) => !text.includes(value));
assert.deepEqual(missingCompanyHeaderValues, [], 'Company name, contact details and address appear in the letterhead');
assert.ok(!text.includes('Approved By:') && !text.includes('Approved At:'));
assert.ok(text.includes('Test Material 0') && text.includes('Production Requirement Shortage'));
assert.ok(text.includes('QC Sample Material') && text.includes('QC Material'));
const firstPageItems = pages[0].map((item) => item.str.trim());
assert.ok(['Required', 'Ordered', 'Available'].every((label) => firstPageItems.includes(label)),
  'Quantity table headings remain intact and do not split into clipped fragments');
const printedLabels = pages.flat().map((item) => item.str.trim());
assert.ok(
  !text.includes('Approval / Workflow History') &&
  !text.includes('Workflow entry') &&
  !text.includes('Recorded workflow history') &&
  !['Date / Time', 'Action', 'By', 'Details'].some((label) => printedLabels.includes(label))
);
assert.ok(text.includes('Reason / Remarks') && text.includes('Prepared By') && text.includes('Approved By'));
assert.ok(text.includes('Purchase Indent IND-PDF-TEST') && text.includes(`Page 1 of ${document.numPages}`));
assert.ok(text.includes('Generated By VYAVASTA SOFTWARE'));
pages.forEach((page, index) => {
  const pageText = page.map((item) => item.str).join(' ');
  assert.ok(pageText.includes('PURCHASE INDENT'), `Page ${index + 1} repeats the document header`);
  assert.ok(page.some((item) => item.str.trim() === 'Pragmatic Test Manufacturing'),
    `Page ${index + 1} includes the complete company header`);
  assert.ok(pageText.includes('Email: accounts@company.example.test'),
    `Page ${index + 1} repeats company contact details`);
  assert.ok(pageText.includes(`Page ${index + 1} of ${document.numPages}`), `Page ${index + 1} has its page number`);
});

const remarksPageIndex = pages.findIndex((page) => page.some((item) => item.str.trim() === 'Reason / Remarks'));
const signaturePageIndex = pages.findIndex((page) => page.some((item) => item.str.trim() === 'Prepared By'));
assert.ok(remarksPageIndex >= 0 && signaturePageIndex === pages.length - 1);
assert.ok(signaturePageIndex - remarksPageIndex <= 1, 'Signatures immediately follow remarks without reserving workflow-history space');

console.log(`Purchase Indent PDF checks passed (${document.numPages} pages).`);

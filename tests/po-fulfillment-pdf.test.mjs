import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'vite';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(String(key)) ?? null,
  setItem: (key, value) => storage.set(String(key), String(value)),
  removeItem: (key) => storage.delete(String(key)),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() { return storage.size; }
};
const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));

const po = {
  reference: 'PO-PDF-FULFILLMENT', status: 'Partially Received', vendor: 'National Bearing Suppliers',
  payload: {
    poDetails: { poNumber: 'PO-PDF-FULFILLMENT', poDate: '2026-11-17', poStatus: 'Partially Received' },
    vendorDetails: { companyName: 'National Bearing Suppliers', address: 'Test address' },
    items: [{ itemCode: 'BRG-1', itemName: 'Bearing', quantity: 216, unit: 'Nos', unitPrice: 100 }],
    totals: { subtotal: 21600, grandTotal: 21600 }
  }
};
save('supplierPOHistory', [po]);
save('materialReceipts', [
  { receiptNumber: 'REC-ORIGINAL', poNumber: po.reference, items: [{ materialCode: 'BRG-1', receivedQty: 216 }] },
  { receiptNumber: 'RR-REPLACEMENT', poNumber: po.reference, isReplacement: true, rejectionNumber: 'RRN-ORIGINAL',
    items: [{ materialCode: 'BRG-1', receivedQty: 20 }] }
]);
save('qualityChecks', [
  { qcNumber: 'QC-ORIGINAL', poNumber: po.reference, receiptNumber: 'REC-ORIGINAL', postedToInventory: true,
    items: [{ materialCode: 'BRG-1', receivedQty: 216, acceptedQty: 196, rejectedQty: 20 }] },
  { qcNumber: 'QC-REPLACEMENT', receiptNumber: 'RR-REPLACEMENT', postedToInventory: false,
    items: [{ materialCode: 'BRG-1', receivedQty: 20, acceptedQty: 20, rejectedQty: 0 }] }
]);
save('rejectionReports', [{ rejectionNumber: 'RRN-ORIGINAL', poNumber: po.reference, qcNumber: 'QC-ORIGINAL',
  items: [{ materialCode: 'BRG-1', rejectedQty: 20, replacementQty: 20, pendingReplacementQty: 0 }] }]);

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
try {
  const workflow = await vite.ssrLoadModule('/src/utils/workflowService.js');
  const progress = workflow.getPOProgress(po.reference);
  assert.equal(progress.originalAccepted, 196);
  assert.equal(progress.replacementAccepted, 20);
  assert.equal(progress.finalAccepted, 216);
  assert.equal(progress.physicalReceiptBalance, 0);
  assert.equal(progress.acceptedQuantityShortage, 0);
  assert.equal(progress.status, workflow.PO_STATUS.FULL);
  assert.equal(progress.closureReady, false, 'PDF status does not imply invoice/inventory closure');

  const pdfSource = await readFile(new URL('../src/services/pdfGenerator.js', import.meta.url), 'utf8');
  const pageSource = await readFile(new URL('../src/pages/PurchaseOrderPage.jsx', import.meta.url), 'utf8');
  const detailsStart = pageSource.indexOf('<div className="doc-half-box doc-half-right">');
  const detailsEnd = pageSource.indexOf('{/* Ship To', detailsStart);
  assert.ok(detailsStart >= 0 && detailsEnd > detailsStart, 'the Purchase Order Details block is present');
  const detailsBlock = pageSource.slice(detailsStart, detailsEnd);
  const detailLabels = [...detailsBlock.matchAll(/<strong>([^<]+)<\/strong>/g)].map((match) => match[1]);
  assert.deepEqual(detailLabels, ['PO Number:', 'PO Date:', 'Payment Terms:'], 'print and PDF Purchase Order Details contain exactly the requested fields');
  assert.match(pdfSource, /html2canvas\(element/, 'PO PDF captures the rendered preview');
  assert.match(pageSource, /progressOf\(history\.find/, 'the PO preview uses canonical progress');
  assert.match(pageSource, /ref={purchaseOrderPreviewRef}/, 'the visible PO preview is the PDF source element');
  assert.match(pageSource, /generatePurchaseOrderPDF\(selectedPO, \{ print: true, element: purchaseOrderPreviewRef\.current \}\)/, 'Print PO renders the common preview PDF');
  assert.match(pageSource, /generatePurchaseOrderPDF\(selectedPO, \{ element: purchaseOrderPreviewRef\.current \}\)/, 'Download PDF renders the common preview PDF');
  assert.match(pageSource, /generatePurchaseOrderPDF\(selectedPO, \{ blob: true, element: purchaseOrderPreviewRef\.current \}\)/, 'Share PO uses the common preview PDF bytes');
  assert.match(pageSource, /generatePurchaseOrderPDF\(documentPayload, \{ blob: true, element: previewElement \}\)/, 'the Store document uses the common preview PDF bytes');
  assert.match(pageSource, /const handleRefreshAndOpenStorePDF = async \(\) => \{[\s\S]*?sendPODocumentToStore\(poNumber, selectedPO\)/, 'the Store action regenerates and persists the current preview PDF');
  assert.match(pageSource, /const pdfDocument = updatedPO\.poDocuments\?\.\[0\]/, 'the Store action opens the newly persisted document reference');
  const receiptsSource = await readFile(new URL('../src/pages/MaterialReceiptsPage.jsx', import.meta.url), 'utf8');
  assert.match(receiptsSource, /const currentPO = await getPurchaseOrder\(poNumber\)/, 'Store fetches the latest PO document metadata from PostgreSQL before opening it');
  assert.match(receiptsSource, /openLatestPODocument\(p\.poNumber/, 'the Store PO list opens the latest document reference');
  assert.match(receiptsSource, /openLatestPODocument\(poNumber, onError\)/, 'receipt form PO links open the latest document reference');
  assert.match(pdfSource, /footerText = ERP_REPORT_FOOTER/, 'register PDFs default to the canonical ERP footer');
  for (const label of ['Your Ref No.:', 'Your Ref Date:', 'Project Ref:', 'Status:', 'Purchase Indent:', 'Sales Order:',
    'Ordered:', 'Physical receipt balance:', 'Original Received:', 'Original Accepted:', 'Rejected:', 'Replacement Received:',
    'Replacement Accepted:', 'Total Accepted:', 'QC Pending:', 'Unresolved Rejected:']) {
    assert.ok(!detailsBlock.includes(label), `Purchase Order Details excludes ${label}`);
  }
  console.log('PO fulfillment and PDF status regression passed.');
} finally {
  await vite.close();
}

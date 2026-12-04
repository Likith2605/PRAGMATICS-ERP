import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'vite';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(String(key)) ?? null,
  setItem: (key, value) => storage.set(String(key), String(value)),
  removeItem: (key) => storage.delete(String(key)),
  clear: () => storage.clear()
};

const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
try {
  const { normalizeProgress, isFullyReceived, canCreateVendorDeliveryRecord, shouldRefreshOnFocus } =
    await vite.ssrLoadModule('/src/pages/VendorSupplierRecordPage.jsx');
  const pageSource = readFileSync('src/pages/VendorSupplierRecordPage.jsx', 'utf8');
  const receiptSource = readFileSync('src/pages/MaterialReceiptsPage.jsx', 'utf8');
  const fileApiSource = readFileSync('src/services/fileApi.js', 'utf8');
  const workflowFilesSource = readFileSync('src/utils/workflowFiles.js', 'utf8');

  const progress = normalizeProgress({ reference: 'PO-NO-PROGRESS', status: 'Submitted' });
  assert.deepEqual(progress, {
    ordered: 0,
    received: 0,
    pending: 0,
    lines: [],
    receiptCount: 0,
    qcPending: 0,
    replacementReceived: 0,
    accepted: 0,
    rejected: 0,
    originalReceived: 0,
    computedStatus: 'Submitted',
    status: 'Submitted'
  });
  assert.doesNotThrow(() => progress.lines.map((line) => line.materialName));
  assert.equal(canCreateVendorDeliveryRecord(progress), false, 'a PO with no material lines has no available action');

  const partialProgress = normalizeProgress({
    status: 'Submitted',
    progress: { ordered: 5, received: 2, pending: 3, lines: { length: 1 } }
  });
  assert.equal(partialProgress.ordered, 5);
  assert.equal(partialProgress.received, 2);
  assert.deepEqual(partialProgress.lines, []);
  assert.equal(isFullyReceived(partialProgress), false);
  assert.equal(canCreateVendorDeliveryRecord(partialProgress), false, 'pending quantity disables Vendor Delivery Record creation');

  const replacementProgress = normalizeProgress({
    reference: 'PO-000003',
    progress: {
      ordered: 105,
      received: 115,
      originalReceived: 105,
      replacementReceived: 10,
      pending: 0,
      status: 'Received / Awaiting QC',
      computedStatus: 'Received / Awaiting QC',
      lines: [{
        orderedQty: 105,
        receivedQty: 115,
        originalReceivedQty: 105,
        replacementReceivedQty: 10,
        acceptedQty: 100,
        rejectedQty: 5,
        pendingQty: 0
      }]
    }
  });
  assert.equal(replacementProgress.received, 105, 'replacement delivery does not inflate original Received');
  assert.equal(replacementProgress.replacementReceived, 10);
  assert.equal(replacementProgress.lines[0].receivedQty, 105);
  assert.equal(replacementProgress.lines[0].replacementReceivedQty, 10);
  assert.equal(isFullyReceived(replacementProgress), true, 'zero pending is fully received even while QC is pending');
  assert.equal(canCreateVendorDeliveryRecord(replacementProgress), true);
  assert.equal(shouldRefreshOnFocus(true, false), false, 'focus does not refresh while the form is open');
  assert.equal(shouldRefreshOnFocus(false, true), false, 'focus does not refresh while an upload is active');
  assert.equal(shouldRefreshOnFocus(false, false), true, 'focus refreshes the list when no form is open');

  assert.match(pageSource, /pos\.map\(\(po\) => \(\{ po, progress: normalizeProgress\(po\) \}\)\)/);
  assert.match(pageSource, /selected \? normalizeProgress\(selected\) : null/);
  assert.match(pageSource, /const vendorDeliveryRecords = vendorDeliveryRecordsFor\(selected\)/,
    'Vendor Delivery Records are read from the top-level PO API record as well as legacy nested responses');
  assert.match(pageSource, /Array\.isArray\(r\.items\)/);
  assert.match(pageSource, /Array\.isArray\(r\.documents\)/);
  assert.match(pageSource, /key=\{selected\.reference\}/, 'focus refresh does not change the form key');
  assert.match(pageSource, /shouldRefreshOnFocus\(Boolean\(selectedPORef\.current\), uploadingRef\.current\)/);
  assert.match(pageSource, /Not fully received/);
  assert.match(pageSource, /No materials/);
  assert.match(pageSource, /canCreateVendorDeliveryRecord\(prog\)/);
  assert.match(pageSource, /const freshPO = await getPurchaseOrder\(selectedPO\)/, 'Open re-fetches the selected Purchase Order from PostgreSQL');
  assert.match(pageSource, /openVendorDeliveryRecord\(record\.recordNumber\)/, 'Vendor Delivery Record rows have an Open action');
  assert.match(pageSource, /openedVendorDeliveryRecord\.documents\.map/, 'Open displays the saved document references for the selected record');
  assert.match(pageSource, /openedReceipt\?\.receiptNumber/, 'Open joins read-only receipt fields by the saved invoice number');
  assert.match(receiptSource, /mode === 'receipt' && progress/, 'quantity and Receive Now table remain receipt-mode only');
  assert.match(receiptSource, /mode === 'vendorRecord'\s*\?\s*serverProgress/, 'Vendor Delivery Record progress comes from PostgreSQL');
  assert.match(receiptSource, /const \[docs, setDocs\] = useState/, 'attached documents remain local form state');
  assert.match(receiptSource, /createVendorDeliveryRecordApi/);
  assert.match(receiptSource, /vendorDeliverySubmitInFlight\.current/, 'repeated Vendor Delivery Record submissions are synchronously blocked');
  assert.match(receiptSource, /vendorDeliveryCreateToken\.current/, 'idempotency token is reused for failed-save retries');
  assert.match(receiptSource, /disabled=\{uploading \|\| savingVendorRecord\}/, 'save is disabled while uploading or saving');
  assert.match(receiptSource, /Upload failed.*HTTP/);
  assert.match(fileApiSource, /method: 'POST'/, 'workflow documents use the /api/files POST endpoint');
  const getWorkflowDocument = workflowFilesSource.slice(
    workflowFilesSource.indexOf('export const getWorkflowDocument'),
    workflowFilesSource.indexOf('export const deleteWorkflowDocument')
  );
  assert.ok(getWorkflowDocument.indexOf('await getFile(id)') < getWorkflowDocument.indexOf('openDB()'),
    'workflow document reads use PostgreSQL before refreshing the IndexedDB cache');

  console.log('Vendor Supplier Record progress normalization checks passed.');
} finally {
  await vite.close();
}

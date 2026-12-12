import assert from 'node:assert/strict';
import { buildMaterialReceiptRejectionReports } from '../src/utils/rejectionReportView.js';
import { buildReplacementOptions } from '../src/utils/replacementEligibility.js';
import { filterReceiptQualityCheckResultsFromModuleSync } from '../src/services/recordsSync.js';

const receipt = {
  receiptNumber: 'REC-1793777016962',
  poNumber: 'PO-000004',
  vendor: 'Circuitline Electricals',
  items: [
    {
      receiptLineNumber: 1,
      materialCode: 'MAT-1',
      materialName: 'Abrasive Grinding Wheel 7in',
      lotNumber: 'LOT-A',
      receivedQty: 12
    },
    {
      receiptLineNumber: 2,
      materialCode: 'MAT-1',
      materialName: 'Abrasive Grinding Wheel 7in',
      lotNumber: 'LOT-B',
      receivedQty: 12
    }
  ]
};
const qc = {
  qcNumber: 'QC-1793777016963',
  receiptNumber: receipt.receiptNumber,
  status: 'Partially Approved',
  inspectionDate: '2026-12-07',
  items: [
    { receiptLineNumber: 1, materialCode: 'MAT-1', receivedQty: 12, acceptedQty: 12, rejectedQty: 0 },
    {
      receiptLineNumber: 2,
      materialCode: 'MAT-1',
      receivedQty: 12,
      acceptedQty: 9,
      rejectedQty: 3,
      lotNumber: 'LOT-B',
      rejectionReason: ''
    }
  ]
};

const projected = buildMaterialReceiptRejectionReports({
  receipts: [receipt],
  qualityChecks: [qc],
  storedReports: []
});
assert.equal(projected.length, 1, 'a completed partial QC with rejection creates one read-only report view');
assert.equal(projected[0].rejectionNumber, 'RRN-QC-1793777016963', 'the fallback report identifier is stable by QC');
assert.equal(projected[0].readOnlyProjection, true, 'the projection does not claim a persisted report exists');
assert.equal(projected[0].items.length, 1, 'zero-rejection lines are excluded');
assert.equal(projected[0].items[0].receiptLineNumber, 2, 'the exact receipt line is retained');
assert.equal(projected[0].items[0].lotNumber, 'LOT-B', 'lot is resolved by receipt-line reference, not material name');
assert.equal(projected[0].items[0].receivedQty, 12);
assert.equal(projected[0].items[0].acceptedQty, 9);
assert.equal(projected[0].items[0].rejectedQty, 3);
assert.equal(projected[0].items[0].reason, 'Not recorded', 'an absent QC rejection reason is reported transparently');

const partialReplacement = {
  receiptNumber: 'RR-PARTIAL',
  poNumber: receipt.poNumber,
  isReplacement: true,
  replacementForQc: qc.qcNumber,
  replacementForReceiptNumber: receipt.receiptNumber,
  items: [{ receiptLineNumber: 1, replacementForReceiptLineNumber: 2, materialCode: 'MAT-1', receivedQty: 2 }]
};
const afterPartialReplacement = buildMaterialReceiptRejectionReports({
  receipts: [receipt, partialReplacement],
  qualityChecks: [qc],
  storedReports: []
});
assert.equal(afterPartialReplacement[0].items[0].replacementReceivedQty, 2, 'projected reports show replacement receipts without a stored report');
assert.equal(afterPartialReplacement[0].items[0].replacementAwaitingQCQty, 2, 'replacement units remain marked as awaiting QC');
assert.equal(afterPartialReplacement[0].items[0].pendingReplacementQty, 1, 'the projected rejection report shows one unit still pending');

const finalReplacement = {
  ...partialReplacement,
  receiptNumber: 'RR-FINAL',
  items: [{ receiptLineNumber: 1, replacementForReceiptLineNumber: 2, materialCode: 'MAT-1', receivedQty: 1 }]
};
const replacementQualityChecks = [
  qc,
  {
    qcNumber: 'QC-RR-PARTIAL',
    receiptNumber: partialReplacement.receiptNumber,
    status: 'Approved',
    items: [{ receiptLineNumber: 1, acceptedQty: 2, rejectedQty: 0 }]
  }
];
assert.equal(
  buildReplacementOptions({
    receipts: [receipt, partialReplacement, finalReplacement],
    qualityChecks: replacementQualityChecks,
    poNumber: receipt.poNumber
  }).length,
  0,
  'receiving the final outstanding unit removes the replacement option'
);
const afterAllReceived = buildMaterialReceiptRejectionReports({
  receipts: [receipt, partialReplacement, finalReplacement],
  qualityChecks: replacementQualityChecks,
  storedReports: []
});
assert.equal(afterAllReceived[0].items[0].replacementReceivedQty, 3, 'projected reports include all replacement receipts');
assert.equal(afterAllReceived[0].items[0].replacementAcceptedQty, 2, 'approved replacement quantities are reflected immediately');
assert.equal(afterAllReceived[0].items[0].pendingReplacementQty, 0, 'all received replacement units satisfy the open balance while the final QC is pending');
const afterFinalApproval = buildMaterialReceiptRejectionReports({
  receipts: [receipt, partialReplacement, finalReplacement],
  qualityChecks: [
    ...replacementQualityChecks,
    {
      qcNumber: 'QC-RR-FINAL',
      receiptNumber: finalReplacement.receiptNumber,
      status: 'Approved',
      items: [{ receiptLineNumber: 1, acceptedQty: 1, rejectedQty: 0 }]
    }
  ],
  storedReports: []
});
assert.equal(afterFinalApproval[0].items[0].replacementAcceptedQty, 3, 'approval of the final replacement completes the replaced quantity');
assert.equal(afterFinalApproval[0].items[0].pendingReplacementQty, 0, 'the report remains fully replaced after final QC approval');

const persistedReport = {
  rejectionNumber: 'RRN-000123',
  qcNumber: qc.qcNumber,
  status: 'Raised',
  items: [{ receiptLineNumber: 2, replacementQty: 1, reason: 'Wheel damaged' }]
};
const persisted = buildMaterialReceiptRejectionReports({
  receipts: [receipt],
  qualityChecks: [qc],
  storedReports: [persistedReport, { ...persistedReport, rejectionNumber: 'RRN-DUPLICATE' }]
});
assert.equal(persisted.length, 1, 'multiple stored reports for one QC do not duplicate the report');
assert.equal(persisted[0].rejectionNumber, 'RRN-000123', 'the persisted report number is preferred');
assert.equal(persisted[0].items[0].replacementQty, 1);
assert.equal(persisted[0].items[0].reason, 'Wheel damaged');

const excluded = buildMaterialReceiptRejectionReports({
  receipts: [receipt],
  qualityChecks: [
    { ...qc, qcNumber: 'QC-ZERO', items: [{ receiptLineNumber: 1, rejectedQty: 0 }] },
    { ...qc, qcNumber: 'QC-CANCELLED', status: 'Cancelled' }
  ],
  storedReports: [
    { rejectionNumber: 'RRN-CANCELLED', qcNumber: 'QC-CANCELLED', status: 'Cancelled', items: [{ rejectedQty: 3 }] }
  ]
});
assert.deepEqual(excluded, [], 'zero-rejection and cancelled records are excluded');

const syncableQualityChecks = filterReceiptQualityCheckResultsFromModuleSync([
  {
    id: 'QC-RECEIPT-APPROVED',
    data: { receiptNumber: receipt.receiptNumber, status: 'Partially Approved', items: [{ acceptedQty: 9, rejectedQty: 3 }] }
  },
  {
    id: 'QC-RECEIPT-PENDING',
    data: { receiptNumber: 'REC-PENDING', status: 'Pending Quality Check' }
  },
  {
    id: 'QC-ARRIVAL',
    data: { arrivalNumber: 'ARR-1', status: 'Partially Approved' }
  }
]);
assert.deepEqual(
  syncableQualityChecks.map((entry) => entry.id),
  ['QC-RECEIPT-PENDING', 'QC-ARRIVAL'],
  'completed receipt inspections are not sent through the generic QC sync path'
);

console.log('Rejection report view tests passed.');

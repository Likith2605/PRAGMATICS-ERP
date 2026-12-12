import assert from 'node:assert/strict';
import { buildReplacementOptions, getReceiptTypeOptions } from '../src/utils/replacementEligibility.js';

const report = {
  rejectionNumber: 'RRN-QC-TEST',
  qcNumber: 'QC-TEST',
  receiptNumber: 'REC-TEST',
  poNumber: 'PO-TEST',
  status: 'Raised',
  readOnlyProjection: true,
  items: [
    { receiptLineNumber: 1, materialCode: 'MAT-1', materialName: 'Plate', rejectedQty: 3, replacementQty: 0 },
    { receiptLineNumber: 2, materialCode: 'MAT-2', materialName: 'Rod', rejectedQty: 5, replacementQty: 0 }
  ]
};
const originalReceipt = {
  receiptNumber: 'REC-TEST',
  poNumber: 'PO-TEST',
  status: 'Received / Awaiting Quality Check',
  items: [
    { receiptLineNumber: 1, materialCode: 'MAT-1', receivedQty: 12, batchNumber: 'BATCH-1', lotNumber: 'LOT-1' },
    { receiptLineNumber: 2, materialCode: 'MAT-2', receivedQty: 10 }
  ]
};
const qcs = [{
  qcNumber: 'QC-TEST',
  receiptNumber: 'REC-TEST',
  status: 'Partially Approved',
  items: [
    { receiptLineNumber: 1, materialCode: 'MAT-1', receivedQty: 12, acceptedQty: 9, rejectedQty: 3 },
    { receiptLineNumber: 2, materialCode: 'MAT-2', receivedQty: 10, acceptedQty: 5, rejectedQty: 5 }
  ]
}];

const optionsFor = (receipts = [originalReceipt], selectedReports = [report], checks = qcs) =>
  buildReplacementOptions({
    reports: selectedReports,
    receipts,
    qualityChecks: checks,
    poNumber: 'PO-TEST'
  });

assert.deepEqual(
  getReceiptTypeOptions(6, []),
  [{ value: 'original', type: 'original', label: 'Original delivery' }],
  'only original delivery is offered when the PO has only original balance'
);

const replacementOptions = optionsFor();
assert.equal(replacementOptions.length, 1, 'a completed QC rejection creates one replacement source');
assert.equal(replacementOptions[0].pendingReplacementQty, 8, 'rejected lines remain separately available');
assert.equal(replacementOptions[0].items[0].qcLineNumber, 1, 'QC material line identity is retained');
assert.equal(replacementOptions[0].items[0].originalReceiptNumber, 'REC-TEST', 'source receipt identity is retained');
assert.equal(replacementOptions[0].items[0].qualityCheckLineId, 'QC-TEST:1', 'composite QC line identity is retained');
assert.equal(replacementOptions[0].items[0].batchNumber, 'BATCH-1', 'replacement delivery carries the original batch number');
assert.equal(replacementOptions[0].items[0].lotNumber, 'LOT-1', 'replacement delivery carries the original lot number');
assert.deepEqual(
  getReceiptTypeOptions(0, replacementOptions).map(({ type }) => type),
  ['replacement'],
  'replacement delivery is offered when original delivery is complete'
);
assert.match(getReceiptTypeOptions(0, replacementOptions)[0].label, /^Replacement delivery — QC-TEST \(8 outstanding\)$/);

const oneRejectedLineReport = { ...report, items: [report.items[0]] };
const oneRejectedLineReceipt = {
  ...originalReceipt,
  items: [originalReceipt.items[0]]
};
const oneRejectedLineQc = { ...qcs[0], items: [qcs[0].items[0]] };
const threeOutstanding = buildReplacementOptions({
  reports: [oneRejectedLineReport],
  receipts: [oneRejectedLineReceipt],
  qualityChecks: [oneRejectedLineQc],
  poNumber: 'PO-TEST'
});
assert.equal(threeOutstanding.length, 1, 'a completed original QC creates one replacement row');
assert.equal(threeOutstanding[0].items.length, 1, 'only the rejected material is included in the replacement row');
assert.equal(threeOutstanding[0].items[0].pendingReplacementQty, 3, 'the replacement row is capped at all three outstanding units');
assert.deepEqual(
  getReceiptTypeOptions(0, threeOutstanding).map(({ value }) => value),
  ['RRN-QC-TEST'],
  'the replacement is the default receipt type when the original PO balance is zero'
);

assert.deepEqual(
  getReceiptTypeOptions(6, replacementOptions).map(({ type }) => type),
  ['original', 'replacement'],
  'both receipt types are offered when both balances remain'
);

const partialReplacement = {
  receiptNumber: 'RR-TEST-1',
  poNumber: 'PO-TEST',
  status: 'Received / Awaiting Quality Check',
  isReplacement: true,
  replacementForQc: 'QC-TEST',
  replacementForReceiptNumber: 'REC-TEST',
  originalReceiptNumber: 'REC-TEST',
  items: [{ receiptLineNumber: 1, replacementForReceiptLineNumber: 1, materialCode: 'MAT-1', receivedQty: 1 }]
};
const afterPartial = optionsFor([originalReceipt, partialReplacement]);
assert.deepEqual(
  afterPartial[0].items.map((item) => item.pendingReplacementQty),
  [2, 5],
  'a replacement receipt reduces only its exact rejected receipt line'
);
assert.deepEqual(
  afterPartial[0].items.map((item) => item.replacementReceivedQty),
  [1, 0],
  'replacement received totals do not leak across material lines'
);

const awaitingReplacement = {
  ...partialReplacement,
  receiptNumber: 'RR-TEST-AWAITING',
  items: [{
    receiptLineNumber: 1,
    replacementForReceiptLineNumber: 1,
    materialCode: 'MAT-1',
    receivedQty: 2
  }]
};
assert.equal(
  optionsFor([originalReceipt, awaitingReplacement])[0].items[0].pendingReplacementQty,
  1,
  'replacement quantities awaiting QC reserve the matching rejected balance'
);

const completeReplacement = {
  ...partialReplacement,
  receiptNumber: 'RR-TEST-2',
  items: [
    { receiptLineNumber: 1, replacementForReceiptLineNumber: 1, materialCode: 'MAT-1', receivedQty: 3 },
    { receiptLineNumber: 2, replacementForReceiptLineNumber: 2, materialCode: 'MAT-2', receivedQty: 5 }
  ]
};
const exhausted = optionsFor([originalReceipt, completeReplacement]);
assert.equal(exhausted.length, 0, 'fully replaced rejected lines no longer offer replacement delivery');

const qcApprovedReplacement = {
  ...partialReplacement,
  receiptNumber: 'RR-TEST-ACCEPTED',
  items: [{
    receiptLineNumber: 1,
    replacementForReceiptLineNumber: 1,
    materialCode: 'MAT-1',
    receivedQty: 1
  }]
};
const withAcceptedReplacement = optionsFor(
  [originalReceipt, qcApprovedReplacement],
  [report],
  [...qcs, {
    qcNumber: 'QC-REPLACEMENT',
    receiptNumber: 'RR-TEST-ACCEPTED',
    status: 'Partially Approved',
    items: [{ receiptLineNumber: 1, acceptedQty: 1, rejectedQty: 0 }]
  }]
);
assert.equal(withAcceptedReplacement[0].items[0].replacementAcceptedQty, 1, 'accepted replacement quantities come from its completed QC line');
assert.equal(withAcceptedReplacement[0].items[1].replacementAcceptedQty, 0, 'accepted replacement totals stay on their exact source receipt line');

const recursivelyRejectedReplacement = {
  ...partialReplacement,
  receiptNumber: 'RR-TEST-SECOND',
  items: [{
    receiptLineNumber: 1,
    replacementForReceiptLineNumber: 1,
    materialCode: 'MAT-1',
    receivedQty: 3
  }]
};
const afterRecursiveQC = optionsFor(
  [originalReceipt, recursivelyRejectedReplacement],
  [report],
  [...qcs, {
    qcNumber: 'QC-SECOND',
    receiptNumber: 'RR-TEST-SECOND',
    status: 'Partially Approved',
    items: [{ receiptLineNumber: 1, acceptedQty: 2, rejectedQty: 1 }]
  }]
);
assert.equal(afterRecursiveQC[0].items[0].totalRejectedQty, 4, 'rejections from replacement quality checks add to the total obligation');
assert.equal(afterRecursiveQC[0].items[0].replacementAcceptedQty, 2, 'accepted quantities from replacement quality checks fulfill the obligation');
assert.equal(afterRecursiveQC[0].items[0].pendingReplacementQty, 2, 'the formula is applied across original and replacement QC events');

const chainedReplacement = {
  ...partialReplacement,
  receiptNumber: 'RR-TEST-THIRD',
  replacementForQc: 'QC-REPLACEMENT',
  replacementForReceiptNumber: 'RR-TEST-ACCEPTED',
  items: [{
    receiptLineNumber: 1,
    replacementForReceiptLineNumber: 1,
    materialCode: 'MAT-1',
    receivedQty: 1
  }]
};
const afterChainedReplacement = optionsFor(
  [originalReceipt, qcApprovedReplacement, chainedReplacement],
  [report],
  [...qcs, {
    qcNumber: 'QC-REPLACEMENT',
    receiptNumber: 'RR-TEST-ACCEPTED',
    status: 'Partially Approved',
    items: [{ receiptLineNumber: 1, acceptedQty: 0, rejectedQty: 1 }]
  }]
);
assert.equal(afterChainedReplacement[0].items[0].replacementReceivedQty, 2, 'replacement deliveries across generations are traced by receipt-line references');
assert.equal(afterChainedReplacement[0].items[0].pendingReplacementQty, 3, 'a new rejection becomes an additional replacement obligation');

const cancelledReplacement = { ...partialReplacement, status: 'Cancelled' };
const afterCancelled = optionsFor([originalReceipt, cancelledReplacement]);
assert.deepEqual(
  afterCancelled[0].items.map((item) => item.pendingReplacementQty),
  [3, 5],
  'cancelled replacement receipts do not consume eligible rejected quantity'
);

assert.equal(
  buildReplacementOptions({
    reports: [report],
    receipts: [{ ...originalReceipt, status: 'Cancelled' }],
    qualityChecks: qcs,
    poNumber: 'PO-TEST'
  }).length,
  0,
  'a cancelled source receipt cannot create replacement eligibility'
);
assert.equal(
  buildReplacementOptions({
    reports: [{ ...report, receiptNumber: 'REC-MISSING' }],
    receipts: [],
    qualityChecks: qcs,
    poNumber: 'PO-TEST'
  }).length,
  0,
  'a projected QC without its original receipt cannot create replacement eligibility'
);
assert.deepEqual(
  getReceiptTypeOptions(0, []).map((option) => option.disabled),
  [true],
  'the dropdown explains when neither receipt type has a pending balance'
);

console.log('Replacement eligibility projection tests passed.');

import assert from 'node:assert/strict';
import {
  calculateMaxMaterialRequestQty,
  calculateMaterialRequestScopeQuantities,
  calculateRemainingMaterialQty,
  isMaterialRequestReservationStatus,
  isValidMaterialRequestQuantity
} from '../src/utils/materialRequestQuantity.js';

const scope = {
  salesOrderRef: 'SO-QTY',
  jobCardNumber: 'JC-QTY',
  requirementLineIdsByMaterial: { mat: ['req-line'] }
};
const request = (mrNumber, quantity, options = {}) => ({
  mrNumber,
  salesOrderRef: 'SO-QTY',
  jobCardNumber: 'JC-QTY',
  status: options.status || 'Draft',
  items: [{
    materialId: 'MAT',
    requiredQty: quantity,
    termsRequirementItemId: options.lineId || 'req-line',
    ...(options.item || {})
  }],
  ...(options.deletedAt ? { deletedAt: options.deletedAt } : {})
});
const issue = (mrNumber, quantity, options = {}) => ({
  issueNumber: `SI-${mrNumber}`,
  mrNumber,
  salesOrderRef: options.salesOrderRef || 'SO-QTY',
  jobCardNumber: options.jobCardNumber || 'JC-QTY',
  items: [{ materialId: 'MAT', quantity }]
});
const progress = (requests = [], issues = [], options = {}) =>
  calculateMaterialRequestScopeQuantities({ ...scope, requests, issues, ...options });
const balance = (required, quantities) =>
  calculateRemainingMaterialQty(required, quantities.requested.mat || 0, quantities.issued.mat || 0);

const empty = progress();
assert.equal(balance(12, empty), 12, 'new request has the full requirement available');

const five = progress([request('MR-5', 5)]);
assert.equal(five.requested.mat, 5);
assert.equal(balance(12, five), 7, 'a prior request of 5 leaves 7');

const full = progress([request('MR-12', 12)]);
assert.equal(balance(12, full), 0, 'a prior request of 12 leaves no balance');
assert.equal(full.requestReferences.mat[0].mrNumber, 'MR-12', 'active reservation references identify their request');

const editing = progress([request('MR-EDIT', 12)], [], { excludeMrNumber: 'MR-EDIT' });
assert.equal(balance(12, editing), 12, 'editing excludes its own reservation');

for (const status of ['Draft', 'Submitted', 'Approved', 'Pending Store', 'Partially Issued', 'Pending Approval', 'Partially Approved']) {
  assert.equal(isMaterialRequestReservationStatus(status), true, `${status} follows the existing reservation policy`);
}

for (const status of ['Cancelled', 'Rejected', 'Deleted', 'Voided', 'Completed', 'Closed', 'Fully Issued']) {
  assert.equal(isMaterialRequestReservationStatus(status), false, `${status} does not reserve remaining requirement`);
  const released = progress([request(`MR-${status}`, 12, { status })]);
  assert.equal(released.requested.mat || 0, 0, `${status} requests release their reservation`);
  assert.equal(balance(12, released), 12);
}

const duplicateLines = progress([{
  ...request('MR-DUPLICATE-LINES', 12),
  items: [
    { materialId: 'MAT', requiredQty: 12, termsRequirementItemId: 'req-line' },
    { materialId: 'MAT', requiredQty: 12, termsRequirementItemId: 'req-line' }
  ]
}]);
assert.equal(duplicateLines.requested.mat, 12, 'duplicate material lines in one request are not summed twice');

const partialIssue = progress([request('MR-PARTIAL', 12)], [issue('MR-PARTIAL', 5)]);
assert.equal(partialIssue.requested.mat, 7, 'issued quantity is removed from the pending request');
assert.equal(partialIssue.issued.mat, 5, 'actual issue is counted separately');
assert.equal(balance(12, partialIssue), 0, 'partial issue is not subtracted twice');

const partialRequestIssue = progress([request('MR-5-PARTIAL', 5)], [issue('MR-5-PARTIAL', 2)]);
assert.equal(partialRequestIssue.requested.mat, 3);
assert.equal(partialRequestIssue.issued.mat, 2);
assert.equal(balance(12, partialRequestIssue), 7, 'partial issue leaves the uncommitted requirement available');

const partialApproval = progress([
  request('MR-APPROVED', 12, {
    status: 'Partially Approved',
    item: { approvedQty: 5 }
  })
], [issue('MR-APPROVED', 2)]);
assert.equal(partialApproval.requested.mat, 3);
assert.equal(partialApproval.issued.mat, 2);
assert.equal(balance(12, partialApproval), 7, 'only approved/reserved quantity is committed');

const cachedIssueOnly = progress([{
  ...request('MR-CACHED', 12),
  items: [{ materialId: 'MAT', requiredQty: 12, issuedQty: 7, termsRequirementItemId: 'req-line' }]
}]);
assert.equal(cachedIssueOnly.issued.mat || 0, 0, 'cached issuedQty is not mistaken for a Store Issue');
assert.equal(balance(12, cachedIssueOnly), 0, 'the full active request remains reserved without an issue record');

const siblingCard = progress([{
  ...request('MR-SIBLING', 12, { lineId: 'sibling-line' }),
  jobCardNumber: 'JC-SIBLING'
}]);
assert.equal(siblingCard.requested.mat || 0, 0, 'a sibling Job Card line is not charged to this requirement');

const sharedRequirement = progress([{
  ...request('MR-SHARED', 5),
  jobCardNumber: 'JC-SIBLING'
}]);
assert.equal(sharedRequirement.requested.mat, 5, 'a sibling request for the same stable requirement line is counted');

const fiveMaterials = ['electrode', 'wheel', 'brass-rod', 'drill-bit', 'plate'];
const fiveRequirements = Object.fromEntries(fiveMaterials.map((material, index) => [
  material,
  [`line-${index + 1}`]
]));
const fiveRequests = fiveMaterials.map((material, index) => ({
  mrNumber: `MR-FIVE-${index + 1}`,
  salesOrderRef: 'SO-QTY',
  jobCardNumber: 'JC-QTY',
  status: 'Draft',
  items: [{
    materialId: material,
    requiredQty: index === 0 ? 5 : 12,
    termsRequirementItemId: `line-${index + 1}`
  }]
}));
const fiveProgress = calculateMaterialRequestScopeQuantities({
  requests: fiveRequests,
  salesOrderRef: 'SO-QTY',
  jobCardNumber: 'JC-QTY',
  requirementLineIdsByMaterial: fiveRequirements
});
assert.equal(calculateRemainingMaterialQty(12, fiveProgress.requested.electrode || 0, 0), 7);
for (const material of fiveMaterials.slice(1)) {
  assert.equal(fiveProgress.requested[material], 12, `${material} is calculated independently`);
  assert.equal(calculateRemainingMaterialQty(12, fiveProgress.requested[material], 0), 0);
}

const deleted = progress([request('MR-DELETED', 12, { deletedAt: '2026-01-01' })]);
assert.equal(deleted.requested.mat || 0, 0, 'soft-deleted requests do not reserve quantity');

assert.equal(isValidMaterialRequestQuantity(0.0001), true);
assert.equal(calculateMaxMaterialRequestQty(12, 12), 12);
assert.equal(calculateMaxMaterialRequestQty(12, 5), 5, 'maximum is capped by eligible stock');
assert.equal(calculateMaxMaterialRequestQty(0, 12), 0, 'no requirement balance means no request quantity');
assert.equal(calculateMaxMaterialRequestQty(12, 0), 0, 'no eligible stock means no request quantity');
assert.equal(isValidMaterialRequestQuantity(1.23456), false);
assert.equal(isValidMaterialRequestQuantity(-1), false);
assert.equal(isValidMaterialRequestQuantity(Infinity), false);

console.log('PASS material request balance, scope, status, edit and partial-issue calculations');

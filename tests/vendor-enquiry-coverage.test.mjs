import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { getIndentVendorMaterialCoverage } from '../src/utils/vendorEnquiryCoverage.js';

const indent = {
  indentNumber: 'IND-COVERAGE-1',
  items: [
    { materialCode: 'MAT-1', materialName: 'Steel Plate' },
    { materialCode: 'MAT-2', materialName: 'Bearing' },
    { materialCode: 'MAT-3', materialName: 'Seal' }
  ]
};
const enquiries = [
  { enquiryNumber: 'VE-1', indentNumber: indent.indentNumber, status: 'Quotation Received', vendorId: 'V1', vendorName: 'Vendor One', items: [{ sourceLineNumber: 1 }] },
  { enquiryNumber: 'VE-2', indentNumber: indent.indentNumber, status: 'Draft', vendorId: 'V2', vendorName: 'Vendor Two', items: [{ sourceLineNumber: 2 }] },
  { enquiryNumber: 'VE-3', indentNumber: indent.indentNumber, status: 'Cancelled', vendorId: 'V3', vendorName: 'Vendor Three', items: [{ sourceLineNumber: 3 }] }
];
const quotations = [
  { enquiryNumber: 'VE-1', status: 'Approved' },
  { enquiryNumber: 'VE-2', status: 'Received' }
];

let coverage = getIndentVendorMaterialCoverage(indent, enquiries, quotations);
assert.equal(coverage.coveredCount, 2, 'coverage is counted per active vendor/material pair');
assert.equal(coverage.pendingCount, 1, 'only material lines with no active enquiry remain pending');
assert.equal(coverage.approvedCount, 1, 'approved quotation pairs are counted separately');
assert.deepEqual(coverage.pendingMaterials.map((item) => item.materialName), ['Seal']);
assert.equal(coverage.complete, false);

coverage = getIndentVendorMaterialCoverage(indent, enquiries, [quotations[0], { enquiryNumber: 'VE-2', status: 'Rejected' }]);
assert.equal(coverage.coveredCount, 1, 'a rejected quotation reopens only its vendor/material pair');
assert.equal(coverage.pendingCount, 2, 'cancelled and rejected lines do not count as active coverage');

coverage = getIndentVendorMaterialCoverage(indent, [
  ...enquiries,
  { enquiryNumber: 'VE-4', indentNumber: indent.indentNumber, status: 'Draft', vendorId: 'V4', vendorName: 'Vendor Four', items: [{ sourceLineNumber: 3 }] }
], quotations);
assert.equal(coverage.pendingCount, 0, 'coverage completes when every material line has an active vendor enquiry');
assert.equal(coverage.complete, true);

const page = await readFile(new URL('../src/pages/VendorEnquiryPage.jsx', import.meta.url), 'utf8');
assert.match(page, /<h2>Pending Vendor\/Material Coverage<\/h2>/, 'coverage section uses the requested heading');
assert.match(page, /pendingCoverageRows\.map/, 'only indents with outstanding coverage render');
assert.match(page, /coverage\.pendingCount > 0 && <button/, 'the enquiry action is hidden when no material coverage remains');
assert.match(page, /setQuotations\(latestQuotations\)/, 'quotation decisions refresh coverage state');

console.log('Vendor Enquiry coverage calculation checks passed.');

import assert from 'node:assert/strict';
import { normalizeSalesOrderItemLines, normalizeSalesOrderRecord } from '../src/services/salesOrderApi.js';
import { buildSalesOrderRequirementItems } from '../src/utils/salesOrderRequirementItems.js';

const multiple = normalizeSalesOrderRecord({
  reference: 'SO-MULTI',
  payload: {
    soDetails: { soNumber: 'SO-MULTI', projectId: 'PRJ-MULTI' },
    customerDetails: { customerName: 'Customer', companyName: 'Company' },
    items: [
      { itemCode: 'RAW-1', itemName: 'Plate', drawingNo: 'DWG-1', quantity: 2, unit: 'Nos' },
      { itemCode: 'RAW-2', itemName: 'Bracket', drawingNo: 'DWG-2', quantity: 4, unit: 'Nos' }
    ]
  }
});
assert.equal(normalizeSalesOrderItemLines(multiple).length, 2);
assert.equal(normalizeSalesOrderItemLines(multiple)[0].drawingNo, 'DWG-1');
assert.equal(normalizeSalesOrderItemLines(multiple)[1].quantity, 4);

const legacy = normalizeSalesOrderRecord({
  reference: 'SO-LEGACY',
  payload: {
    soDetails: { soNumber: 'SO-LEGACY', projectId: 'PRJ-LEGACY' },
    customerDetails: { customerName: 'Legacy Customer' },
    orderItems: [
      { itemCode: 'LEG-1', itemName: 'Legacy Item', drawingNumber: 'LEG-DWG', quantity: 7, unit: 'Kg' }
    ]
  }
});
const legacyLines = normalizeSalesOrderItemLines(legacy);
assert.equal(legacyLines.length, 1);
assert.equal(legacyLines[0].drawingNo, 'LEG-DWG');
assert.equal(legacyLines[0].quantity, 7);

const missing = normalizeSalesOrderRecord({
  reference: 'SO-MISSING',
  payload: {
    soDetails: { soNumber: 'SO-MISSING' },
    customerDetails: { customerName: 'Missing Customer' }
  }
});
assert.equal(normalizeSalesOrderItemLines(missing).length, 0);

const actualOrderLines = normalizeSalesOrderItemLines(normalizeSalesOrderRecord({
  reference: 'SO-261217-536',
  payload: {
    items: [
      { itemPartNo: 'AN-ENC-NGS-N-TOP', itemName: 'NGS enclosure Top- N variant', quantity: 200, unit: 'Nos' },
      { itemPartNo: 'AN-ENC-NGS-D-TOP', itemName: 'NGS enclosure Top- N variant', quantity: 300, unit: 'Nos' },
      { itemPartNo: 'AN-ENC-NGS-A-TOP', itemName: 'NGS enclosure Top- N variant', quantity: 500, unit: 'Nos' },
      { itemPartNo: 'AN-ENC-NGS-BM', itemName: 'NGS enclosure Top- N variant', quantity: 500, unit: 'Nos' }
    ]
  }
}));
assert.deepEqual(
  buildSalesOrderRequirementItems(actualOrderLines, 'SO-261217-536').map((line) => line.itemPartNo),
  ['AN-ENC-NGS-N-TOP', 'AN-ENC-NGS-D-TOP', 'AN-ENC-NGS-A-TOP', 'AN-ENC-NGS-BM'],
  'each Requirement row keeps the Part Number from its corresponding Sales Order line'
);
assert.equal(
  buildSalesOrderRequirementItems(actualOrderLines, 'SO-261217-536').length,
  4,
  'the mapper preserves the original four-line count'
);
assert.deepEqual(
  buildSalesOrderRequirementItems([
    { itemPartNo: 'ONE-ITEM-PART', itemName: 'One item', quantity: 7, unit: 'Set' }
  ], 'SO-ANOTHER').map((line) => ({
    partNo: line.itemPartNo,
    source: line.sourceSalesOrderRef
  })),
  [{ partNo: 'ONE-ITEM-PART', source: 'SO-ANOTHER' }],
  'another Sales Order with one item maps independently'
);
assert.deepEqual(
  buildSalesOrderRequirementItems(actualOrderLines, 'SO-261217-536').map((line) => ({
    quantity: line.quantity,
    unit: line.unit,
    description: line.materialDescription
  })),
  actualOrderLines.map((line) => ({
    quantity: String(line.quantity),
    unit: line.unit,
    description: line.description
  })),
  'the extracted mapper preserves description, quantity and unit mapping'
);

console.log('Sales Order item normalization: 4 scenarios passed.');

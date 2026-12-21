import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  getDeliveryChallanSalesOrderFormData,
  getDeliveryChallanSalesOrderReference,
  getEligibleDeliveryChallanSalesOrders
} from '../src/utils/deliveryChallanSalesOrders.js';

const salesOrders = [
  {
    reference: 'SO-PE-1',
    status: 'Confirmed',
    payload: {
      soDetails: {
        soNumber: 'SO-PE-1',
        projectId: 'PE-2627-0003',
        quotationRef: 'QT-101',
        customerPoNumber: 'CPO-101',
        currency: 'INR',
        exchangeRate: 1
      },
      customerDetails: {
        customerName: 'Customer One',
        companyName: 'Customer One Ltd',
        address: 'Unit 4, Example Road'
      },
      companyDetails: { companyName: 'ERP Supplier' },
      items: [{ itemPartNo: 'PART-1', itemCode: 'MAT-1', itemName: 'Bracket', description: 'Steel Bracket', drawingNo: 'DWG-1', hsnSac: '7308', quantity: 4, eligibleQuantity: 3, unit: 'Nos' }]
    }
  },
  {
    reference: 'SO-PE-2',
    status: 'In Production',
    projectId: 'PE-2627-0004',
    payload: { soDetails: { soNumber: 'SO-PE-2', projectId: 'PE-2627-0004' }, items: [{ itemCode: 'MAT-2', itemName: 'Plate', quantity: 2 }] }
  },
  {
    reference: 'SO-CANCELLED',
    status: 'Cancelled',
    payload: { soDetails: { projectId: 'PE-2627-0003' } }
  },
  {
    reference: 'SO-DELETED',
    status: 'Confirmed',
    deleted_at: '2026-12-01T00:00:00.000Z',
    payload: { soDetails: { projectId: 'PE-2627-0003' } }
  }
];

assert.equal(getDeliveryChallanSalesOrderReference(salesOrders[0]), 'SO-PE-1');
assert.deepEqual(
  getEligibleDeliveryChallanSalesOrders(salesOrders, ' pe-2627-0003 ').map(getDeliveryChallanSalesOrderReference),
  ['SO-PE-1']
);
assert.deepEqual(
  getEligibleDeliveryChallanSalesOrders(salesOrders).map(getDeliveryChallanSalesOrderReference),
  ['SO-PE-1', 'SO-PE-2']
);

const selected = getDeliveryChallanSalesOrderFormData(salesOrders[0]);
assert.equal(selected.dcDetails.salesOrderRef, 'SO-PE-1');
assert.equal(selected.dcDetails.projectId, 'PE-2627-0003');
assert.equal(selected.dcDetails.customerPoRef, 'QT-101');
assert.equal(selected.dcDetails.customerPoNumber, 'CPO-101');
assert.equal(selected.customerDetails.customerName, 'Customer One');
assert.equal(selected.customerDetails.companyName, 'Customer One Ltd');
assert.equal(selected.dcDetails.deliveryLocation, 'Unit 4, Example Road');
assert.equal(selected.companyDetails.companyName, 'ERP Supplier');
assert.equal(selected.items[0].itemCode, 'MAT-1');
assert.equal(selected.items[0].itemPartNo, 'PART-1');
assert.equal(selected.items[0].description, 'Steel Bracket');
assert.equal(selected.items[0].drawingNo, 'DWG-1');
assert.equal(selected.items[0].hsnSac, '7308');
assert.equal(selected.items[0].salesOrderLineNumber, 1);
assert.equal(selected.items[0].quantity, 3, 'only the eligible balance is prefilled for dispatch');
assert.equal(selected.items[0].orderQuantity, 4, 'the original Sales Order quantity is retained separately');
const multiLineSelection = getDeliveryChallanSalesOrderFormData({
  reference: 'SO-MULTILINE', status: 'Confirmed',
  payload: { soDetails: { soNumber: 'SO-MULTILINE', projectId: 'PE-MULTI' }, items: [
    { itemPartNo: 'PART-A', itemName: 'Part A description', drawingNo: 'DWG-A', quantity: 5, lineNumber: 1 },
    { itemPartNo: 'PART-B', itemName: 'Part B description', drawingNo: 'DWG-B', quantity: 7, lineNumber: 2 }
  ] }
});
assert.deepEqual(multiLineSelection.items.map(({ itemPartNo, description, drawingNo, salesOrderLineNumber }) =>
  ({ itemPartNo, description, drawingNo, salesOrderLineNumber })), [
  { itemPartNo: 'PART-A', description: 'Part A description', drawingNo: 'DWG-A', salesOrderLineNumber: 1 },
  { itemPartNo: 'PART-B', description: 'Part B description', drawingNo: 'DWG-B', salesOrderLineNumber: 2 }
], 'multiple Sales Order items keep their own part numbers, descriptions, drawings and line mapping');

const page = await readFile(new URL('../src/pages/DeliveryChallanPage.jsx', import.meta.url), 'utf8');
const service = await readFile(new URL('../src/utils/deliveryChallanSalesOrders.js', import.meta.url), 'utf8');
const storeIssuesPage = await readFile(new URL('../src/pages/StoreIssuesPage.jsx', import.meta.url), 'utf8');
assert.match(page, /getEligibleDeliveryChallanSalesOrders\(salesOrderList, dcDetails\.projectId\)/,
  'the page uses the current PostgreSQL-backed eligible Sales Order lookup');
assert.match(page, /list="delivery-challan-customer-invoices"/,
  'invoice search and manual entry share one editable autocomplete field');
assert.match(page, /Item \/ Part No\./);
assert.match(page, /item\.itemPartNo/);
assert.match(service, /salesOrderLineNumber/);
assert.match(page, /No eligible Sales Orders/);
assert.doesNotMatch(page, /localStorage.*salesOrder|salesOrder.*localStorage/i);
assert.match(storeIssuesPage, /mr\.salesOrderCustomerPoNumber/);
assert.doesNotMatch(storeIssuesPage, /getSalesOrders\(/);
assert.match(storeIssuesPage, /onChange=\{\(e\) => setRef\('poNumber', e\.target\.value\)\}/);

console.log('Delivery Challan Sales Order lookup checks passed.');

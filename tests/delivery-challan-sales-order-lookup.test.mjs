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
      items: [{ itemCode: 'MAT-1', itemName: 'Bracket', quantity: 4, unit: 'Nos' }]
    }
  },
  {
    reference: 'SO-PE-2',
    status: 'In Production',
    projectId: 'PE-2627-0004',
    payload: { soDetails: { soNumber: 'SO-PE-2', projectId: 'PE-2627-0004' } }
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

const page = await readFile(new URL('../src/pages/DeliveryChallanPage.jsx', import.meta.url), 'utf8');
assert.match(page, /service\.listSalesOrders\(\)/);
assert.match(page, /No eligible Sales Orders/);
assert.doesNotMatch(page, /localStorage.*salesOrder|salesOrder.*localStorage/i);

console.log('Delivery Challan Sales Order lookup: 14 assertions passed.');

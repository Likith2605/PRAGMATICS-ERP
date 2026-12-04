import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  findEligibleCustomerPurchaseOrders,
  findQuotationLinkedToCustomerPO,
  resolveCustomerPOSelection,
  sameCustomer
} from '../src/utils/salesOrderCustomerPOs.js';

const customer = { customerName: 'Northwind Components', companyName: 'Northwind Components Ltd' };
const po = (reference, projectId, companyName = customer.companyName, status = 'Received') => ({
  reference,
  projectId,
  company: companyName,
  status,
  payload: {
    poDetails: { projectId, customerPoNumber: reference, quotationRef: `QT-${reference}` },
    customerDetails: { customerName: 'Northwind Components', companyName }
  }
});
const salesOrder = (projectId, customerPoNumber, customerDetails = customer) => ({
  projectId,
  payload: {
    soDetails: { projectId, customerPoNumber },
    customerDetails
  }
});
const quotation = (projectId, customerDetails = customer) => ({
  projectId,
  payload: { quotationDetails: { projectId }, customerDetails }
});
const quotationRecord = (reference, projectId, customerDetails = customer, balanceStatus = 'Pending') => ({
  reference,
  projectId,
  company: customerDetails.companyName,
  balanceStatus,
  payload: {
    quotationDetails: { quotationNumber: reference, projectId },
    customerDetails
  }
});

const matches = findEligibleCustomerPurchaseOrders({
  projectId: 'pe-2627-0001',
  currentCustomerDetails: customer,
  quotations: [quotation('PE-2627-0001')],
  salesOrders: [
    salesOrder('PE-2627-0001', 'CPO-USED'),
    salesOrder('PE-OTHER', 'CPO-OTHER')
  ],
  customerPurchaseOrders: [
    po('CPO-1', 'PE-2627-0001'),
    po('CPO-2', 'pe-2627-0001'),
    po('cpo-1', 'PE-2627-0001'),
    po('CPO-USED', 'PE-2627-0001'),
    po('CPO-WRONG-PROJECT', 'PE-OTHER'),
    po('CPO-WRONG-CUSTOMER', 'PE-2627-0001', 'Other Company'),
    {
      ...po('CPO-WRONG-CUSTOMER-NAME', 'PE-2627-0001'),
      payload: {
        ...po('CPO-WRONG-CUSTOMER-NAME', 'PE-2627-0001').payload,
        customerDetails: { customerName: 'Another Contact', companyName: 'Another Company' }
      }
    },
    po('CPO-CONVERTED', 'PE-2627-0001', customer.companyName, 'Converted (SO-1)'),
    po('CPO-CANCELLED', 'PE-2627-0001', customer.companyName, 'Cancelled')
  ]
});

assert.deepEqual(matches.map((record) => record.reference), ['CPO-1', 'CPO-2']);

const derivedCustomerMatch = findEligibleCustomerPurchaseOrders({
  projectId: 'PE-2627-0001',
  salesOrders: [salesOrder('PE-2627-0001', '', customer)],
  customerPurchaseOrders: [po('CPO-3', 'PE-2627-0001')]
});
assert.deepEqual(derivedCustomerMatch.map((record) => record.reference), ['CPO-3']);

const postgresResponseShape = {
  ...po('CPO-POSTGRES-SHAPE', 'PE-2627-0001'),
  projectId: '-',
  customerName: customer.customerName,
  company: customer.companyName,
  payload: {
    ...po('CPO-POSTGRES-SHAPE', 'PE-2627-0001').payload,
    customerDetails: { customerName: customer.customerName }
  }
};
assert.deepEqual(findEligibleCustomerPurchaseOrders({
  projectId: 'PE-2627-0001',
  currentCustomerDetails: customer,
  customerPurchaseOrders: [postgresResponseShape]
}).map((record) => record.reference), ['CPO-POSTGRES-SHAPE']);

assert.deepEqual(findEligibleCustomerPurchaseOrders({
  projectId: 'PE-2627-0001',
  salesOrders: [
    salesOrder('PE-2627-0001', '', customer),
    salesOrder('PE-2627-0001', '', { customerName: 'Another Customer', companyName: 'Another Company' })
  ],
  customerPurchaseOrders: [po('CPO-4', 'PE-2627-0001')]
}), []);
assert.deepEqual(findEligibleCustomerPurchaseOrders({
  projectId: '',
  currentCustomerDetails: customer,
  customerPurchaseOrders: [po('CPO-5', 'PE-2627-0001')]
}), []);
assert.deepEqual(findEligibleCustomerPurchaseOrders({
  projectId: 'PE-2627-0001',
  currentCustomerDetails: customer,
  customerPurchaseOrders: []
}), []);
assert.deepEqual(findEligibleCustomerPurchaseOrders({
  projectId: 'PE-2627-0001',
  quotations: [
    quotation('PE-2627-0001', customer),
    quotation('PE-2627-0001', { customerName: 'Another Customer', companyName: 'Another Company' })
  ],
  customerPurchaseOrders: [po('CPO-6', 'PE-2627-0001')]
}).map((record) => record.reference), ['CPO-6']);

const targetCustomer = {
  customerName: 'Horizon Electrical Products',
  companyName: 'Horizon Electrical Products'
};
const targetPOCustomer = {
  customerName: 'Horizon Sales Contact',
  companyName: 'Horizon Electrical Products'
};
const targetPO = {
  ...po('2356', 'PE-2627-0002', targetCustomer.companyName),
  date: '2026-11-20',
  payload: {
    ...po('2356', 'PE-2627-0002', targetCustomer.companyName).payload,
    poDetails: { ...po('2356', 'PE-2627-0002', targetCustomer.companyName).payload.poDetails, quotationRef: 'QT-PE26270002' },
    customerDetails: targetPOCustomer,
    items: [{ itemName: 'Horizon linked item', unitPrice: 125 }]
  }
};
const targetQuotation = quotationRecord('QT-PE26270002', 'PE-2627-0002', targetPOCustomer);
assert.deepEqual(findEligibleCustomerPurchaseOrders({
  projectId: 'PE-2627-0002',
  currentCustomerDetails: targetCustomer,
  customerPurchaseOrders: [targetPO]
}).map((record) => record.reference), ['2356']);
const targetSelection = resolveCustomerPOSelection({
  customerPO: targetPO,
  projectId: 'PE-2627-0002',
  quotations: [targetQuotation]
});
assert.equal(targetSelection.customerPoNumber, '2356');
assert.equal(targetSelection.customerPoDate, '2026-11-20');
assert.equal(targetSelection.quotationRef, 'QT-PE26270002');
assert.equal(targetSelection.customerPO.payload.items[0].itemName, 'Horizon linked item');
assert.equal(sameCustomer(targetCustomer, targetPOCustomer), true);
assert.equal(sameCustomer(
  { customerName: 'Horizon Contact', companyName: 'Horizon Electrical Products' },
  { customerName: 'Horizon Contact', companyName: 'Other Customer Ltd' }
), false);
assert.equal(findQuotationLinkedToCustomerPO({
  customerPO: targetPO,
  projectId: 'PE-2627-0002',
  quotations: [targetQuotation, quotationRecord('QT-UNRELATED', 'PE-2627-0002')]
})?.reference, 'QT-PE26270002');
assert.equal(findQuotationLinkedToCustomerPO({
  customerPO: targetPO,
  projectId: 'PE-OTHER',
  quotations: [targetQuotation]
}), null);
assert.equal(findQuotationLinkedToCustomerPO({
  customerPO: { ...targetPO, payload: { ...targetPO.payload, poDetails: { ...targetPO.payload.poDetails, quotationRef: '-' } } },
  projectId: 'PE-2627-0002',
  quotations: [targetQuotation]
}), null);
const noQuotationSelection = resolveCustomerPOSelection({
  customerPO: {
    ...targetPO,
    payload: { ...targetPO.payload, poDetails: { ...targetPO.payload.poDetails, quotationRef: '-' } }
  },
  projectId: 'PE-2627-0002',
  quotations: [targetQuotation]
});
assert.equal(noQuotationSelection.customerPoNumber, '2356');
assert.equal(noQuotationSelection.quotationRef, '');
const secondTargetPO = {
  ...po('2357', 'PE-2627-0002'),
  payload: {
    ...po('2357', 'PE-2627-0002').payload,
    poDetails: { ...po('2357', 'PE-2627-0002').payload.poDetails, quotationRef: 'QT-SECOND' }
  }
};
assert.equal(findQuotationLinkedToCustomerPO({
  customerPO: secondTargetPO,
  projectId: 'PE-2627-0002',
  quotations: [targetQuotation, quotationRecord('QT-SECOND', 'PE-2627-0002')]
})?.reference, 'QT-SECOND');

const [page, routes, projectTracker, customerPOHelper] = await Promise.all([
  readFile(new URL('../src/pages/SalesOrderPage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../server/salesOrderRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/utils/projectTracker.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/utils/salesOrderCustomerPOs.js', import.meta.url), 'utf8')
]);
const form = page.slice(page.indexOf('<h3>Sales Order Meta Details</h3>'), page.indexOf('<label>Currency</label>'));
const requestedFieldOrder = [
  'Project ID (Master Auto-link)',
  'Sales Order No.',
  'Customer PO No.',
  'Quotation Ref',
  'Customer PO Date',
  'Order Date',
  'Target Delivery Date',
  'Order Status'
];
const fieldOffsets = requestedFieldOrder.map((label) => form.indexOf(`<label>${label}</label>`));
assert.ok(fieldOffsets.every((offset) => offset >= 0));
assert.deepEqual(fieldOffsets, [...fieldOffsets].sort((a, b) => a - b));
assert.match(page, /listSalesOrders\(\),\s*getCustomerPurchaseOrders\(\),\s*listQuotations\(\)/);
assert.match(page, /findEligibleCustomerPurchaseOrders\(/);
assert.match(page, /resolveCustomerPOSelection\(/);
assert.doesNotMatch(page, /resolveSalesOrderProjectQuotation|displayedPOReference|selectedProject\?\.customerPoNumber|data\?\.customerPoNumber/);
assert.match(customerPOHelper, /customerPoNumber: reference/);
assert.match(customerPOHelper, /quotationRef,\s*projectId: poDetails\.projectId \|\| customerPO\.projectId \|\| projectId/);
assert.match(customerPOHelper, /customerPoDate: poDetails\.customerPoDate \|\| customerPO\.date \|\| ''/);
assert.match(customerPOHelper, /quotationRef = linkedQuotation\?\.reference \|\| ''/);
assert.match(page, /quotationRef: quotationReference \|\| ''/);
assert.match(page, /projectId: nextProjectId,\s*customerPoNumber: '',\s*customerPoDate: '',\s*quotationRef: ''/);
assert.match(page, /onSelectProject=\{\(pid, fullData, project\) => handleProjectLookup\(pid, fullData, project\)\}/);
assert.match(page, /const payload = \{\s*soDetails,/);
assert.match(page, /const isHistoricalProject = Boolean\(data\?\.isLegacy\)/);
assert.ok(page.indexOf('getCustomerPurchaseOrders()') < page.indexOf('Historical projects cannot be linked to an active Customer PO.'));
assert.match(page, /projectCustomerPOs\.map/);
assert.match(page, /No eligible Customer PO found for this Project ID and customer/);
assert.match(page, /Multiple matching Customer POs found/);
assert.match(page, /Customer PO lookup failed:/);
assert.doesNotMatch(page, /localStorage|indexedDB/i);
assert.match(projectTracker, /customerPOs,\s*deliveryChallans/);
assert.match(projectTracker, /rec\.customerPoNumber = cpo\.reference/);
assert.match(projectTracker, /rec\.customerPoDate = cpo\.payload\?\.poDetails\?\.customerPoDate \|\| cpo\.date/);
assert.match(projectTracker, /rec\.quotationRef = q\.reference \|\| q\.payload\?\.quotationDetails\?\.quotationNumber/);
assert.match(routes, /assertLinkedRecordMatches\(/);
assert.match(routes, /sameCustomer\(customer, recordCustomer\)/);
assert.match(routes, /poPayload\.poDetails\?\.quotationRef/);

console.log('Sales Order field order and PostgreSQL-linked Customer PO resolution passed.');

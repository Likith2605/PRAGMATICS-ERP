import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildCustomerInvoiceProjectOptions,
  getCustomerInvoiceCustomerPONumber,
  getCustomerInvoiceProjectData,
  getCustomerInvoiceProjectId
} from '../src/utils/customerInvoiceProject.js';

const page = readFileSync(new URL('../src/pages/CustomerInvoicePage.jsx', import.meta.url), 'utf8');
const autocomplete = readFileSync(new URL('../src/components/ProjectIdAutocomplete.jsx', import.meta.url), 'utf8');
const routes = readFileSync(new URL('../server/customerInvoiceRoutes.js', import.meta.url), 'utf8');

const salesOrders = [
  {
    reference: 'SO-7001',
    projectId: 'PRJ-7001',
    customerPoNumber: 'CPO-7001',
    payload: {
      soDetails: { soNumber: 'SO-7001', projectId: 'PRJ-7001', customerPoNumber: 'CPO-7001', projectName: 'Pump Housing' },
      customerDetails: { customerName: 'A Customer', companyName: 'A Company', state: 'Karnataka' },
      shipTo: { address: 'Ship Street' },
      items: [{ itemName: 'Pump Housing' }]
    }
  },
  {
    reference: 'SO-7002',
    payload: { soDetails: { projectId: 'PRJ-7001', soNumber: 'SO-7002' }, customerDetails: { companyName: 'A Company' }, items: [] }
  },
  { reference: 'SO-NOPROJECT', payload: { soDetails: { projectId: '' } } }
];
const customerPurchaseOrders = [
  { reference: 'CPO-7001', payload: { poDetails: { projectId: 'PRJ-7001' } } },
  { id: 7001, payload: { poDetails: { projectId: 'PRJ-7001' } } }
];

const options = buildCustomerInvoiceProjectOptions(salesOrders);
assert.equal(options.length, 1, 'Project IDs from PostgreSQL Sales Orders are deduplicated and empty IDs are excluded');
assert.equal(options[0].projectName, 'Pump Housing', 'The project name comes from the linked Sales Order data');
assert.equal(options[0].salesOrderNumber, 'SO-7002', 'The latest matching Sales Order remains searchable');
assert.equal(options[0].customerName, 'A Customer', 'Customer names are included in project lookup rows');

const data = getCustomerInvoiceProjectData('PRJ-7001', salesOrders, customerPurchaseOrders);
assert.equal(data.customerPoNumber, 'CPO-7001', 'Project selection resolves the real Customer PO record');
assert.equal(data.salesOrderNumber, 'SO-7001', 'Project selection resolves its Sales Order');
assert.equal(data.customerDetails.state, 'Karnataka', 'Project selection returns customer billing details');
assert.equal(data.shipTo.address, 'Ship Street', 'Project selection returns linked shipping details');
assert.equal(getCustomerInvoiceProjectData('MISSING', salesOrders, customerPurchaseOrders), null, 'Unknown project IDs are not fabricated');

assert.equal(getCustomerInvoiceProjectId({ payload: { invoiceDetails: { salesOrderRef: 'SO-7001' } } }, salesOrders), 'PRJ-7001');
assert.equal(getCustomerInvoiceCustomerPONumber({ payload: { invoiceDetails: { salesOrderRef: 'SO-7001' } } }, salesOrders, customerPurchaseOrders), 'CPO-7001');
assert.equal(getCustomerInvoiceCustomerPONumber({ invoiceDetails: { customerPoNumber: 'MANUAL-CPO-1' } }, [], []), 'MANUAL-CPO-1', 'A manually entered Customer PO Number remains printable');
assert.equal(getCustomerInvoiceCustomerPONumber({ invoiceDetails: { salesOrderRef: 'SO-7001' } }, salesOrders, [{ id: 'CPO-7001' }]), '', 'An internal Customer PO row ID is never displayed as the PO number');

assert.match(page, /listSalesOrders\(\)/, 'The invoice page loads Sales Orders from PostgreSQL');
assert.match(page, /getCustomerPurchaseOrders\(\)/, 'The invoice page loads Customer POs from PostgreSQL');
assert.match(page, /projectOptions=\{projectSummaryList\}/, 'The project autocomplete receives the asynchronously loaded project options');
assert.match(autocomplete, /matchProjectName/);
assert.match(autocomplete, /matchSalesOrder/);
assert.match(autocomplete, /resolveProjectData\(pid, project\)/);
assert.match(routes, /customer_po_number/);
console.log('Customer Invoice project lookup checks passed.');

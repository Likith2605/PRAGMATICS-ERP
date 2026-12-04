import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  getEligibleQuotationsForProject,
  isEligibleCustomerPOQuotation,
  resolveCustomerPOQuotation
} from '../src/utils/customerPOQuotation.js';

const quotation = (reference, projectId, balanceStatus = 'Pending', customerName = 'Customer A') => ({
  reference,
  balanceStatus,
  payload: {
    customerDetails: { customerName },
    quotationDetails: { quotationNumber: reference, projectId },
    items: [{ itemName: 'Gear', quantity: 2, unit: 'Nos', unitPrice: 125.5, gst: '18', amount: 251 }]
  }
});

const eligible = [
  quotation('QT-001', 'PE-001'),
  quotation('QT-002', 'PE-001', 'Pending', 'Customer B'),
  quotation('QT-003', 'PE-001', 'Converted (SO-001)'),
  quotation('QT-004', 'PE-001', 'Invoiced (INV-001)'),
  quotation('QT-005', 'PE-002')
];

assert.deepEqual(
  getEligibleQuotationsForProject(eligible, 'pe-001').map((record) => record.reference),
  ['QT-001', 'QT-002']
);
assert.equal(isEligibleCustomerPOQuotation(eligible[2]), false);
assert.equal(isEligibleCustomerPOQuotation(eligible[3]), false);
assert.equal(resolveCustomerPOQuotation(eligible, 'PE-001').status, 'ambiguous');
assert.equal(resolveCustomerPOQuotation(eligible, 'PE-001', 'QT-002').quotation.reference, 'QT-002');
assert.equal(resolveCustomerPOQuotation(eligible, 'PE-002').quotation.reference, 'QT-005');
assert.equal(resolveCustomerPOQuotation(eligible, 'PE-MISSING').status, 'none');

const [page, quotationRoutes, customerPoRoutes] = await Promise.all([
  readFile(new URL('../src/pages/CustomerPurchaseOrderPage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../server/quotationRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../server/customerPurchaseOrderRoutes.js', import.meta.url), 'utf8')
]);

assert.match(page, /const quotations = await listQuotations\(\)/);
assert.match(page, /resolveCustomerPOQuotation\(quotations, projectId/);
assert.match(page, /setItems\(quotationItems\.map/);
assert.match(page, /quotationDetails\.discount/);
assert.match(page, /quotationDetails\.currency/);
assert.match(page, /quotationDetails\.taxMode/);
assert.match(page, /Multiple eligible Sales Quotations/);
assert.match(page, /No eligible Sales Quotation found/);
assert.doesNotMatch(page, /getFullProjectData|localStorage|indexedDB|directData\.items/);
assert.match(quotationRoutes, /SELECT \* FROM quotations WHERE deleted_at IS NULL ORDER BY/);
assert.match(quotationRoutes, /payload: \{\s*\.\.\.payload/);
assert.match(quotationRoutes, /unit_price,line_amount,payload/);
assert.match(customerPoRoutes, /JSON\.stringify\(itemData\)/);
assert.match(customerPoRoutes, /SELECT item_data FROM customer_purchase_order_items/);

console.log('Customer PO resolves only eligible PostgreSQL quotations and does not choose ambiguously.');

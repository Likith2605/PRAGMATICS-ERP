import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { findInvoiceByNumber, invoiceCustomerForChallan, invoiceLineToChallanItem } from '../src/utils/deliveryChallanInvoice.js';

const invoice = {
  reference: 'INV-2026-004',
  payload: {
    invoiceDetails: { invoiceNumber: 'INV-2026-004' },
    customerDetails: { customerName: 'Asha Rao', companyName: 'Northwind Components', email: 'accounts@example.test' },
    billTo: { address: 'Billing Road', gstNumber: '29BILL' },
    shipTo: { name: 'Northwind Plant', address: 'Factory Road', city: 'Mysuru', state: 'Karnataka', pinCode: '570001', gstin: '29SHIP', phone: '1234567890' },
    items: [{ lineNumber: 1, itemCode: 'P-1', itemName: 'Bracket', drawingNo: 'D-1', hsnSac: '7308', quantity: 5, unit: 'Nos', unitPrice: 100, gst: 18 }],
    totals: { grandTotal: 590 }
  }
};
assert.equal(findInvoiceByNumber([invoice], 'inv-2026-004'), invoice, 'manual exact invoice entry is case-insensitive');
assert.equal(findInvoiceByNumber([invoice], 'INV-2026-999'), null, 'unavailable invoice stays unmatched');
const mapped = invoiceCustomerForChallan(invoice);
assert.equal(mapped.customerDetails.address, 'Factory Road', 'Ship To drives the challan destination');
assert.equal(mapped.customerDetails.billingAddress, 'Billing Road', 'Bill To remains distinct');
assert.equal(mapped.customerDetails.city, 'Mysuru');
assert.equal(mapped.customerDetails.gstNumber, '29SHIP');
const item = invoiceLineToChallanItem(invoice.payload.items[0], 2);
assert.deepEqual([item.itemCode, item.itemName, item.drawingNo, item.hsnSac, item.invoiceQuantity, item.unit, item.unitPrice, item.gst, item.prevDeliveredQty],
  ['P-1', 'Bracket', 'D-1', '7308', 5, 'Nos', 100, 18, 2]);
assert.equal(item.quantity, '', 'dispatch quantity remains user-entered');

const page = await readFile(new URL('../src/pages/DeliveryChallanPage.jsx', import.meta.url), 'utf8');
const api = await readFile(new URL('../server/deliveryChallanRoutes.js', import.meta.url), 'utf8');
const apiClient = await readFile(new URL('../src/services/deliveryChallanApi.js', import.meta.url), 'utf8');
assert.match(page, /list="delivery-challan-customer-invoices"/);
assert.doesNotMatch(page, /Manual Entry/);
assert.match(page, /applyInvoiceNumber\(event\.target\.value\)/);
assert.match(page, /getInvoiceItems\(invoiceNumber\)/);
assert.match(page, /<form noValidate[\s\S]*?onSubmit=\{async \(event\) => \{[\s\S]*?await handleSaveDC\(event\)/, 'Delivery Challan form submit reaches and awaits its save handler');
assert.match(page, /normalized\.ewayBillNumber = source\.ewayBillNumber \?\? source\.eWayBillNumber \?\? ''/, 'legacy E-Way Bill spelling is normalized into the controlled field');
assert.match(page, /type="submit"[\s\S]*?onClick=\{\(\) => traceDeliverySave\('save button click'/, 'save button is a submit button with a click trace');
assert.match(page, /finally \{\s*savingDCRef\.current = false;\s*setSavingDC\(false\);/, 'all validation and request exits release the saving lock');
assert.match(page, /setSelectedDC\(savedRecord\.payload\);\s*setMode\('view'\);/, 'successful save opens the saved challan before background refresh');
assert.match(page, /register refresh completed/);
assert.match(page, /createTokenRef\.current\.fingerprint !== fingerprint/, 'edited retry payload receives a new idempotency token');
assert.match(apiClient, /const rawBody = await response\.text\(\)/, 'API service retains non-JSON response bodies for error messages');
assert.match(apiClient, /API response received/, 'API response status is traced in development');
assert.match(api, /\.\.\.\(row\.payload && typeof row\.payload === 'object' \? row\.payload : \{\}\)/);
console.log('Delivery Challan invoice autocomplete and data mapping tests passed.');

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { deliveryQuantityRow, findInvoiceByNumber, invoiceChallanDetails, invoiceCustomerForChallan, invoiceLineToChallanItem, validateDispatchQuantity } from '../src/utils/deliveryChallanInvoice.js';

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
assert.equal(invoiceLineToChallanItem({ id: '', lineId: '', lineNumber: 4 }).invoiceLineId, 4,
  'blank payload line IDs fall back to the stable persisted invoice line number');

const checkQuantity = (invoiceQuantity, previouslyDeliveredQuantity, dispatchQuantity) => {
  const row = deliveryQuantityRow({ invoiceQuantity, prevDeliveredQty: previouslyDeliveredQuantity, quantity: dispatchQuantity });
  return { row, validation: validateDispatchQuantity(row.dispatchQty, row.remainingQty, true) };
};
assert.equal(checkQuantity(1, 0, 1).validation.valid, true, 'invoice quantity 1 and dispatch quantity 1 are accepted');
assert.equal(checkQuantity(10, 0, 5).validation.valid, true, 'invoice quantity 10 and dispatch quantity 5 are accepted');
const partial = checkQuantity(10, 4, 6);
assert.equal(partial.row.remainingQty, 6, 'remaining quantity is invoice quantity minus prior deliveries');
assert.equal(partial.validation.valid, true, 'dispatch equal to remaining quantity is accepted');
assert.equal(checkQuantity(1, 0, 0).validation.reason, 'positive', 'zero dispatch quantity is rejected');
assert.equal(checkQuantity(1, 0, 2).validation.reason, 'remaining', 'dispatch above remaining quantity is rejected');
assert.equal([{ invoiceQuantity: 1, prevDeliveredQty: 0, quantity: 1 }, { invoiceQuantity: 1, prevDeliveredQty: 0, quantity: 1 }]
  .map(deliveryQuantityRow).every((row) => validateDispatchQuantity(row.dispatchQty, row.remainingQty).valid), true,
  'multiple invoice rows are validated independently against their own remaining quantities');
assert.equal(checkQuantity(1.25, 0.5, 0.75).validation.valid, true, 'decimal dispatch equal to decimal remaining quantity is accepted');
assert.equal(validateDispatchQuantity(0.3, 0.1 + 0.2).valid, true, 'floating-point representation noise does not reject an equal decimal quantity');

const invoiceModeDetails = invoiceChallanDetails({ dispatchRequestId: 'PDR-001', jobCardNumber: 'JC-001', eligibleProductionQty: 1, challanStatus: 'Challan Created', salesOrderRef: 'SO-OLD', projectId: 'PROJECT-OLD' }, {
  reference: 'INV-2026-001', payload: { invoiceDetails: { invoiceNumber: 'INV-2026-001', salesOrderRef: 'SO-INVOICE', projectId: 'PROJECT-INVOICE' } }
});
assert.equal(invoiceModeDetails.dispatchRequestId, 'PDR-001', 'selecting an invoice preserves the exact Production Dispatch Request link');
assert.equal(invoiceModeDetails.jobCardNumber, 'JC-001', 'the linked Job Card remains attached to the challan');
assert.equal(invoiceModeDetails.challanStatus, 'Challan Created', 'invoice autofill preserves the request-linked create-before-dispatch workflow');
assert.equal(invoiceModeDetails.salesOrderRef, 'SO-INVOICE', 'invoice context replaces any stale request Sales Order');

const page = await readFile(new URL('../src/pages/DeliveryChallanPage.jsx', import.meta.url), 'utf8');
const api = await readFile(new URL('../server/deliveryChallanRoutes.js', import.meta.url), 'utf8');
const apiClient = await readFile(new URL('../src/services/deliveryChallanApi.js', import.meta.url), 'utf8');
assert.match(page, /list="delivery-challan-customer-invoices"/);
assert.doesNotMatch(page, /Manual Entry/);
assert.match(page, /applyInvoiceNumber\(event\.target\.value\)/);
assert.match(page, /className="th-part-number">Item \/ Part No\./, 'Delivery Challan preview includes the saved part number column');
assert.match(page, /item\.itemPartNo \|\| item\.itemCode \|\| item\.partNumber/, 'printed part number uses saved part number fields');
assert.match(page, /colSpan=\{5\}/, 'print table totals span all five leading item columns');
assert.match(page, /getInvoiceItems\(invoiceNumber\)/);
assert.match(page, /quantity validation snapshot/, 'per-row quantity diagnostics are logged before validation');
assert.match(page, /invoiceChallanDetails\(prev, invoice\)/, 'selecting an invoice resets request-only state before invoice row validation');
assert.match(api, /validateDispatchQuantity/, 'backend uses the same normalized quantity rules as the frontend');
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

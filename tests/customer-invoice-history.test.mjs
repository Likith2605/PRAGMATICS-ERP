import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  getCustomerInvoiceCustomerPONumber,
  getCustomerInvoiceProjectId
} from '../src/utils/customerInvoiceProject.js';

const source = readFileSync(new URL('../src/pages/CustomerInvoicePage.jsx', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../src/styles/quotation.css', import.meta.url), 'utf8');
const sectionStart = source.indexOf('<h2>Invoice History</h2>');
const tableStart = source.indexOf('<table className="history-table customer-invoice-history-table">', sectionStart);
const tableEnd = source.indexOf('</table>', tableStart);
assert.notEqual(sectionStart, -1, 'Invoice History section exists');
assert.notEqual(tableStart, -1, 'Invoice History table exists');
assert.notEqual(tableEnd, -1, 'Invoice History table closes');
const table = source.slice(tableStart, tableEnd);
const headers = [...table.matchAll(/<th(?:\s+className="[^"]+")?>([^<]+)<\/th>/g)].map((match) => match[1]);
assert.deepEqual(headers, ['Project ID', 'Date', 'Customer Purchase Order Number (PO No.)', 'Customer / Company', 'Total Value', 'Action']);
assert.equal((table.match(/<th(?:\s|>)/g) || []).length, 6, 'table has exactly six columns');
assert.ok(!table.includes('<th>Received</th>'), 'Received header is removed');
assert.ok(!table.includes('<th>Balance Due</th>'), 'Balance Due header is removed');
assert.ok(!headers.includes('Invoice No'), 'Invoice No is removed');
assert.ok(!headers.includes('Job Card (QC)'), 'Job Card (QC) is removed');
assert.ok(table.includes('colSpan="6"'), 'loading and empty-state rows span six columns');
assert.ok(table.includes("projectId || '—'"), 'missing project IDs display an em dash');
assert.ok(source.includes("import { listSalesOrders } from '../services/salesOrderApi.js'"), 'Project IDs can be resolved from PostgreSQL Sales Orders');
assert.match(source, /buildCustomerInvoiceProjectOptions\(salesOrders, customerPurchaseOrders, customerEnquiries\)/, 'Project dropdown options rebuild after PostgreSQL data loads');
assert.ok(source.includes('projectDirectoryTitle="PostgreSQL Project Directory"'), 'Project dropdown identifies its PostgreSQL data source');
assert.ok(source.includes('getCustomerInvoiceProjectId(inv, salesOrders)'), 'table uses invoice/Sales Order project relationship');
for (const removedFeature of ['Sales Report', 'Accounts Receivable', 'Advances Received']) {
  assert.ok(!source.includes(removedFeature), `${removedFeature} is removed from Customer Invoice`);
}
assert.doesNotMatch(source, /reportTab|ReportRegister|AdvanceRegister/, 'feature-only tabs and register components are no longer reachable');
assert.ok(source.includes('Create Invoice'), 'invoice creation remains available');
assert.ok(source.includes('handleSaveInvoice'), 'invoice save functionality remains available');
assert.ok(source.includes('generateQuotationPDF'), 'invoice PDF functionality remains available');
assert.ok(source.includes('invoice-screen-details'), 'normal invoice view keeps its existing details');
assert.ok(source.includes('invoice-print-details'), 'print and PDF use a separate print-only details layout');
assert.ok(source.includes("label: 'Customer PO No.'"), 'PDF details include the linked Customer PO number');
assert.ok(source.includes('invoice-pdf-capture'), 'Download PDF captures the print-only details layout');
assert.ok(styles.includes('.quotation-doc-sheet.invoice-pdf-capture .invoice-screen-details'), 'Download PDF hides the regular details layout');
assert.ok(styles.includes('.quotation-doc-sheet.invoice-pdf-capture .invoice-print-details'), 'Download PDF shows the print-only details layout');
assert.match(styles, /@media print\s*\{\s*\.invoice-screen-details\s*\{\s*display:\s*none/);
assert.match(styles, /@media print\s*\{\s*\.invoice-screen-details[\s\S]*?\.invoice-print-details\s*\{\s*display:\s*block/);
const pdfDetailsStart = source.indexOf('documentDetails: [');
const pdfDetailsEnd = source.indexOf(']', pdfDetailsStart);
assert.notEqual(pdfDetailsStart, -1, 'PDF details list exists');
assert.deepEqual(
  [...source.slice(pdfDetailsStart, pdfDetailsEnd).matchAll(/\{ label: '([^']+)'/g)].map((match) => match[1]),
  ['Invoice No', 'Invoice Date', 'Due Date', 'Customer PO No.', 'Tax', 'Currency']
);
const screenDetailsStart = source.indexOf('className="doc-full-box invoice-document-details invoice-screen-details"');
const screenDetailsEnd = source.indexOf('className="doc-full-box invoice-document-details invoice-print-details"', screenDetailsStart);
assert.notEqual(screenDetailsStart, -1, 'regular invoice details section remains available');
assert.notEqual(screenDetailsEnd, -1, 'regular invoice details section closes before the print layout');
const screenDetails = source.slice(screenDetailsStart, screenDetailsEnd);
assert.ok(screenDetails.includes('<strong>Customer Purchase Order Number (PO No.):</strong>'), 'regular invoice view displays Customer PO Number');
assert.ok(screenDetails.includes('<strong>Project ID:</strong>'), 'regular invoice view retains Project ID');
const printDetailsStart = source.indexOf('className="doc-full-box invoice-document-details invoice-print-details"');
const printDetailsEnd = source.indexOf('</div>\n\n                {/* Items Table */}', printDetailsStart);
assert.notEqual(printDetailsStart, -1, 'print-only details section exists');
assert.notEqual(printDetailsEnd, -1, 'print-only details section closes');
const printDetails = source.slice(printDetailsStart, printDetailsEnd);
assert.deepEqual(
  [...printDetails.matchAll(/<strong>([^<]+)<\/strong>/g)].map((match) => match[1]),
  ['Invoice No:', 'Invoice Date:', 'Due Date:', 'Customer PO No.:', 'Tax:', 'Currency:']
);
assert.ok(!printDetails.includes('Quotation Ref'), 'print-only details omit Quotation Ref');
assert.ok(!printDetails.includes('Project ID'), 'print-only details omit Project ID');
const salesOrders = [
  { reference: 'SO-1001', payload: { soDetails: { projectId: 'PRJ-1001', customerPoNumber: 'CPO-1001' } } },
  { reference: 'SO-1002', payload: { soDetails: { projectId: 'PRJ-1002', customerPoNumber: 'CPO-1002' } } }
];
const customerPurchaseOrders = [
  { id: 'database-id-1001', reference: 'CPO-1001', payload: { poDetails: { customerPoNumber: 'CPO-1001' } } },
  { id: 'database-id-1002', reference: 'CPO-1002', payload: { poDetails: { customerPoNumber: 'CPO-1002' } } }
];
assert.equal(getCustomerInvoiceProjectId({
  payload: { invoiceDetails: { salesOrderRef: ' so-1002 ' } }
}, salesOrders), 'PRJ-1002', 'Project ID resolves only from the matching Sales Order');
assert.equal(getCustomerInvoiceProjectId({
  payload: { invoiceDetails: { projectId: 'PRJ-DIRECT', salesOrderRef: 'SO-1002' } }
}, salesOrders), 'PRJ-DIRECT', 'invoice Project ID takes precedence over Sales Order lookup');
assert.equal(getCustomerInvoiceProjectId({
  payload: { invoiceDetails: { salesOrderRef: 'SO-UNKNOWN' } }
}, salesOrders), '', 'unmatched Sales Order does not invent a Project ID');
assert.equal(getCustomerInvoiceProjectId({ payload: { invoiceDetails: {} } }, salesOrders), '', 'unlinked invoice has no Project ID');
assert.equal(getCustomerInvoiceCustomerPONumber({
  payload: { invoiceDetails: { salesOrderRef: ' so-1002 ' } }
}, salesOrders, customerPurchaseOrders), 'CPO-1002', 'invoice history resolves the saved PO number through its Sales Order');
assert.equal(getCustomerInvoiceCustomerPONumber({
  invoiceDetails: { salesOrderRef: 'SO-1001' }
}, salesOrders, customerPurchaseOrders), 'CPO-1001', 'opened invoice payload resolves the same saved PO number');
assert.equal(getCustomerInvoiceCustomerPONumber({
  invoiceDetails: { customerPoNumber: 'CPO-1001' }
}, salesOrders, customerPurchaseOrders), 'CPO-1001', 'direct invoice PO references resolve against saved Customer PO records');
assert.equal(getCustomerInvoiceCustomerPONumber({
  invoiceDetails: { salesOrderRef: 'SO-1002' }
}, salesOrders, [{ id: 'CPO-1002' }]), '', 'internal PO database IDs are never printed as Customer PO numbers');
assert.equal(getCustomerInvoiceCustomerPONumber({
  invoiceDetails: { salesOrderRef: 'SO-UNKNOWN' }
}, salesOrders, customerPurchaseOrders), '', 'missing linked PO records do not invent a PO number');
console.log('Customer Invoice checks passed: print layout, saved Customer PO resolution, and history actions remain intact.');

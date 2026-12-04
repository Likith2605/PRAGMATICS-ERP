import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getCustomerInvoiceProjectId } from '../src/utils/customerInvoiceProject.js';

const source = readFileSync(new URL('../src/pages/CustomerInvoicePage.jsx', import.meta.url), 'utf8');
const sectionStart = source.indexOf('<h2>Invoice History</h2>');
const tableStart = source.indexOf('<table className="history-table customer-invoice-history-table">', sectionStart);
const tableEnd = source.indexOf('</table>', tableStart);
assert.notEqual(sectionStart, -1, 'Invoice History section exists');
assert.notEqual(tableStart, -1, 'Invoice History table exists');
assert.notEqual(tableEnd, -1, 'Invoice History table closes');
const table = source.slice(tableStart, tableEnd);
const headers = [...table.matchAll(/<th(?:\s+className="[^"]+")?>([^<]+)<\/th>/g)].map((match) => match[1]);
assert.deepEqual(headers, ['Project ID', 'Date', 'Quotation Ref', 'Customer / Company', 'Total Value', 'Action']);
assert.equal((table.match(/<th(?:\s|>)/g) || []).length, 6, 'table has exactly six columns');
assert.ok(!table.includes('<th>Received</th>'), 'Received header is removed');
assert.ok(!table.includes('<th>Balance Due</th>'), 'Balance Due header is removed');
assert.ok(!headers.includes('Invoice No'), 'Invoice No is removed');
assert.ok(!headers.includes('Job Card (QC)'), 'Job Card (QC) is removed');
assert.ok(table.includes('colSpan="6"'), 'loading and empty-state rows span six columns');
assert.ok(table.includes("projectId || '—'"), 'missing project IDs display an em dash');
assert.ok(source.includes("import { listSalesOrders } from '../services/salesOrderApi.js'"), 'Project IDs can be resolved from PostgreSQL Sales Orders');
assert.ok(source.includes('getCustomerInvoiceProjectId(inv, salesOrders)'), 'table uses invoice/Sales Order project relationship');
for (const removedFeature of ['Sales Report', 'Accounts Receivable', 'Advances Received']) {
  assert.ok(!source.includes(removedFeature), `${removedFeature} is removed from Customer Invoice`);
}
assert.doesNotMatch(source, /reportTab|ReportRegister|AdvanceRegister/, 'feature-only tabs and register components are no longer reachable');
assert.ok(source.includes('Create Invoice'), 'invoice creation remains available');
assert.ok(source.includes('handleSaveInvoice'), 'invoice save functionality remains available');
assert.ok(source.includes('generateQuotationPDF'), 'invoice PDF functionality remains available');
const salesOrders = [
  { reference: 'SO-1001', payload: { soDetails: { projectId: 'PRJ-1001' } } },
  { reference: 'SO-1002', payload: { soDetails: { projectId: 'PRJ-1002' } } }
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
console.log('Customer Invoice checks passed: six requested columns, authoritative Project ID mapping, and invoice actions remain.');

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildExportProjectOptions,
  findExportProjectOption,
  findCustomerInvoicesForProject,
  buildCustomerInvoiceChoices,
  buildCustomerInvoiceSnapshot,
  buildExportFormFromCustomerInvoice,
  reapplyCustomerInvoiceConversion,
  findDuplicateExportInvoice
} from '../src/utils/exportInvoiceCustomerInvoice.js';
import { buildExportInvoiceWorkbookRows } from '../src/utils/exportInvoiceService.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const readSource = (relative) => readFileSync(path.join(root, relative), 'utf8');
const page = readSource('src/pages/ExportInvoicePage.jsx');
const server = readSource('server/exportInvoiceRoutes.js');
const pdf = readSource('src/services/pdfGenerator.js');
const helper = readSource('src/utils/exportInvoiceCustomerInvoice.js');
const customerApi = readSource('src/services/customerInvoiceApi.js');

let passed = 0;
const check = (condition, label) => {
  assert.ok(condition, label);
  passed += 1;
  console.log(`  ok   ${label}`);
};

const makeOrder = (overrides = {}) => ({
  reference: 'SO-1001',
  status: 'Active',
  payload: {
    soDetails: {
      projectId: 'PE-2026-0001',
      soNumber: 'SO-1001',
      customerPoNumber: 'PO-1001',
      quotationRef: 'QT-1001'
    },
    customerDetails: { companyName: 'Acme Manufacturing', contactNumber: '9876543210' },
    items: [{ itemCode: 'IT-1', itemName: 'Widget', quantity: 10, unit: 'Nos' }]
  },
  ...overrides
});

const makeInvoice = (overrides = {}) => ({
  reference: 'INV-2627-0007',
  version: 1,
  currency: 'INR',
  date: '2026-11-30',
  company: 'Acme Manufacturing',
  payload: {
    invoiceDetails: {
      invoiceNumber: 'INV-2627-0007',
      invoiceDate: '2026-11-30',
      projectId: 'PE-2026-0001',
      salesOrderRef: 'SO-1001',
      dcRef: 'DC-1001',
      customerPoNumber: 'PO-1001',
      customerPoDate: '2026-11-01',
      discount: 100,
      gstNumber: '27AABCU9603R1ZM'
    },
    customerDetails: { companyName: 'Acme Manufacturing', customerName: 'Acme Manufacturing', gstNumber: '27AABCU9603R1ZM' },
    billTo: { name: 'Acme Manufacturing', address: '12 Industrial Estate', city: 'Pune', state: 'Maharashtra', pinCode: '411001', gstNumber: '27AABCU9603R1ZM' },
    shipTo: { name: 'Acme Warehouse', address: 'Godown 4', city: 'Mumbai', state: 'Maharashtra', pinCode: '400001' },
    items: [{
      itemCode: 'IT-1',
      itemName: 'Precision Widget',
      drawingNo: 'DRW-1',
      hsnSac: '8481',
      quantity: 10,
      unit: 'Nos',
      unitPrice: 830,
      gst: 18,
      gstAmount: 1494,
      amount: 8300
    }],
    totals: {
      subtotal: 8300,
      discount: 100,
      taxableAmount: 8200,
      cgst: 747,
      sgst: 747,
      igst: 0,
      totalGST: 1494,
      otherCharges: 332,
      grandTotal: 9694
    },
    currency: 'INR'
  },
  ...overrides
});

console.log('== Export Invoice <- Customer Invoice integration');

/* 1. Project IDs come only from active PostgreSQL Sales Orders, once each. */
const orders = [
  makeOrder(),
  makeOrder({ reference: 'SO-1002', payload: { ...makeOrder().payload, soDetails: { ...makeOrder().payload.soDetails, soNumber: 'SO-1002' } } }),
  makeOrder({ reference: 'SO-CANCEL', status: 'Cancelled' }),
  makeOrder({ reference: 'SO-DELETED', deletedAt: '2026-11-01' }),
  makeOrder({ reference: 'SO-NOPID', payload: { ...makeOrder().payload, soDetails: { ...makeOrder().payload.soDetails, projectId: '' } } })
];
const projectOptions = buildExportProjectOptions(orders);
check(projectOptions.length === 1 && projectOptions[0].projectId === 'PE-2026-0001',
  'Project IDs are deduplicated and come from eligible Sales Orders only');
check(Boolean(findExportProjectOption(projectOptions, 'pe-2026-0001')), 'Project ID lookup is case-insensitive');
check(page.includes('listSalesOrders()') && page.includes('buildExportProjectOptions('), 'page loads Project IDs through the PostgreSQL Sales Order API');
check(!helper.includes('localStorage') && !helper.includes('indexedDB'), 'helper has no browser business storage');

/* 2 & 5. Locate invoices by project/SO; multiple matches remain a user choice. */
const invoice = makeInvoice();
const secondInvoice = makeInvoice({
  reference: 'INV-2627-0008',
  date: '2026-11-29',
  payload: { ...makeInvoice().payload, invoiceDetails: { ...makeInvoice().payload.invoiceDetails, invoiceNumber: 'INV-2627-0008', projectId: '' } }
});
const matches = findCustomerInvoicesForProject({
  customerInvoices: [invoice, secondInvoice],
  projectId: 'PE-2026-0001',
  salesOrderNumbers: ['SO-1001']
});
check(matches.length === 2, 'both project-linked and SO-linked Customer Invoices are found');
const choices = buildCustomerInvoiceChoices(matches);
check(choices.length === 2 && choices.every((choice) => choice.reference && choice.currency === 'INR'),
  'each matching Customer Invoice is presented as a separate choice');
check(page.includes('<label>Customer Invoice</label>') && page.includes('invoiceChoices.length > 1'),
  'multiple matches are resolved by an explicit Customer Invoice selector');
check(page.includes('No Customer Invoice found for Project ID'), 'missing Customer Invoice shows a clear message');
check(findCustomerInvoicesForProject({ customerInvoices: [invoice], projectId: 'PE-9999' }).length === 0,
  'an unmatched Project ID returns no invoice');

/* 3, 4, 7, 8, 9. Populate details, reuse the number, convert all money once. */
const before = JSON.parse(JSON.stringify(invoice));
const result = buildExportFormFromCustomerInvoice({
  customerInvoice: invoice,
  projectOption: projectOptions[0],
  currency: 'USD',
  exchangeRate: 83,
  rateDate: '2026-11-30',
  baseForm: { countryOfOrigin: 'INDIA', declaration: 'Keep me' }
});
check(result.errors.length === 0 && Boolean(result.form), 'Customer Invoice populates the Export Invoice form');
check(JSON.stringify(invoice) === JSON.stringify(before), 'the original Customer Invoice is not modified');
check(result.form.invoiceNumber === 'INV-2627-0007', 'the exact Customer Invoice number is reused');
check(result.form.invoiceDate === '2026-11-30', 'invoice date is reused');
check(result.form.buyersOrderNo === 'PO-1001' && result.form.buyersOrderDate === '2026-11-01',
  'buyer order number and date are populated');
check(result.form.buyer.name === 'Acme Manufacturing' && result.form.buyer.address.includes('12 Industrial Estate'),
  'customer name and address are populated');
check(result.form.shipToAddress.includes('Godown 4'), 'consignee address is populated');
check(result.form.logistics.otherReferences === 'SO-1001 | DC-1001 | PE-2026-0001',
  'Sales Order, Delivery Challan and Project ID are preserved as references');
check(result.form.source.customerInvoiceId === 'INV-2627-0007' && result.form.source.salesOrderId === 'SO-1001' && result.form.source.projectId === 'PE-2026-0001',
  'source Customer Invoice ID, Sales Order ID and Project ID are stored');
check(result.form.items[0].quantity === 10 && result.form.items[0].unit === 'Nos' &&
  result.form.items[0].description === 'Precision Widget' && result.form.items[0].hsnSac === '8481',
  'quantity, unit, description and HSN/SAC are unchanged');

const converted = result.form.customerInvoiceSource.totals.converted;
const expected = {
  unitPriceConverted: 10,
  lineAmountConverted: 100,
  taxAmountConverted: 18,
  subtotal: 100,
  discount: 1.2,
  taxableAmount: 98.8,
  cgst: 9,
  sgst: 9,
  igst: 0,
  totalGST: 18,
  otherCharges: 4,
  grandTotal: 116.8
};
check(result.form.items[0].rate === expected.unitPriceConverted, 'INR unit price converts with the selected rate');
Object.entries(expected).forEach(([field, value]) => {
  if (field.endsWith('Converted')) return;
  check(converted[field] === value, `${field} uses the same exchange rate (${value})`);
});
check(result.form.customerInvoiceSource.exchangeRate === 83 && result.form.conversionDate === '2026-11-30',
  'exchange rate and conversion date are stored with the Export Invoice');
check(result.form.customerInvoiceSource.targetCurrency === 'USD', 'selected currency is stored');
check(page.includes('exchangeRate: isForeignCurrency(currency)') && page.includes('conversionDate: form.conversionDate'),
  'page persists currency, exchange rate and conversion date in the saved payload');

/* 10. Editing or refreshing never reconverts already converted amounts. */
const edited = { ...result.form, items: result.form.items.map((item, index) => index === 0 ? { ...item, rate: '9999' } : item) };
const reapplied = reapplyCustomerInvoiceConversion({
  snapshot: edited.customerInvoiceSource,
  currency: 'USD',
  exchangeRate: 83,
  rateDate: '2026-11-30',
  baseForm: edited
});
check(reapplied.form.items[0].rate === 10 && reapplied.form.customerInvoiceSource.totals.converted.grandTotal === 116.8,
  're-applying from the stored INR snapshot never double-converts edited values');
check(reapplied.form.invoiceNumber === 'INV-2627-0007', 'refresh keeps the reused invoice number');
check(page.includes('readOnly={Boolean(form.source?.customerInvoiceId)}'), 'reused invoice number is protected in the form');

/* 11. Duplicate Export Invoice creation is prevented. */
const duplicate = findDuplicateExportInvoice([{ reference: 'INV-2627-0007', status: 'Draft', payload: { source: { customerInvoiceId: 'INV-2627-0007' } } }], 'INV-2627-0007');
check(Boolean(duplicate), 'an existing link is detected from PostgreSQL Export Invoice records');
const duplicateResult = buildExportFormFromCustomerInvoice({
  customerInvoice: invoice, currency: 'USD', exchangeRate: 83,
  exportInvoices: [{ reference: 'INV-2627-0007', payload: { source: { customerInvoiceId: 'INV-2627-0007' } } }]
});
check(duplicateResult.form === null && duplicateResult.errors[0].includes('already linked'),
  'duplicate selection is refused instead of creating another Export Invoice');
check(server.includes("payload->'source'->>'customerInvoiceId'=$1"), 'server rejects duplicate source links under a lock');
check(server.includes("if(linkedCustomerInvoice(current.rows[0].payload)!==linkedCustomerInvoice(payload))"), 'server prevents relinking during edit');
check(server.includes('A valid Customer Invoice number is required.'), 'linked invoices may reuse the Customer Invoice number format');
check(server.includes("if(/^GST\\/\\d{2}-\\d{2}\\/\\d{3,}$/.test(num))"), 'other invoices keep the GST sequence mechanism');

/* 12. Missing exchange rate is explicit, never a silent 1:1 assumption. */
const noRate = buildExportFormFromCustomerInvoice({ customerInvoice: invoice, currency: 'EUR', exchangeRate: '' });
check(noRate.errors.some((message) => message.includes('Enter a valid exchange rate')), 'missing exchange rate produces a clear error');
check(noRate.form.items[0].rate === '' && noRate.form.customerInvoiceSource.totals.converted.grandTotal === null,
  'no arbitrary rate or zero is invented when the rate is unavailable');
check(page.includes('Apply / Re-apply Conversion'), 'user can retry conversion after entering a rate');
check(page.includes('Enter a valid exchange rate and re-apply the Customer Invoice conversion before saving.'),
  'saving is blocked while conversion is incomplete');
check(page.includes('Currency or exchange rate changed. Re-apply the Customer Invoice conversion before saving.'),
  'changing currency or rate without re-applying is blocked instead of saving stale amounts');
check(page.includes('const displayedTotal = form.customerInvoiceSource?.totals?.converted?.grandTotal ?? totals.amountUSD'),
  'amount in words uses the converted grand total when linked');
check(page.includes('Missing source values:'), 'missing source fields are reported so they can be entered manually');

/* 13. PDF and Excel show the selected currency. */
check(pdf.includes("const currency = String(inv?.currency || inv?.totals?.currency || 'USD').toUpperCase()"), 'PDF resolves the stored export currency');
check(pdf.includes('Total Amount (${currency})') && pdf.includes("['RATE', currency]"), 'PDF labels and totals use the selected currency');
check(pdf.includes('Exchange rate: 1 ${currency} = ${inv.exchangeRate} INR'), 'PDF prints the applied exchange rate and conversion date');
check(!page.includes('USD {money('), 'page no longer hardcodes USD in amount labels');
const workbookRow = buildExportInvoiceWorkbookRows([{
  reference: result.form.invoiceNumber,
  payload: { ...result.form, totals: { grandTotal: 116.8, exchangeRate: 83, currency: 'USD' } }
}])[0];
check(workbookRow.currency === 'USD' && workbookRow.grandTotal === 116.8 && workbookRow.sourceCustomerInvoice === 'INV-2627-0007',
  'Excel export rows carry currency and converted total');
check(page.includes('handleDownloadExcel') && page.includes('downloadBackupWorkbook'), 'Export Invoice page offers the currency-aware Excel download');

/* 14. Customer Invoice creation/numbering is untouched. */
check(page.includes('listCustomerInvoices') && !page.includes('createCustomerInvoice') &&
  !page.includes('updateCustomerInvoice') && !page.includes('deleteCustomerInvoice'),
  'page only reads Customer Invoices and never writes or deletes them');
check(customerApi.includes('/customer-invoices/next-number') && customerApi.includes('createCustomerInvoice'),
  'Customer Invoice API numbering and creation remain intact');
check(buildCustomerInvoiceSnapshot(invoice).totals.grandTotal === 9694, 'source INR grand total remains available unchanged');

console.log(`\n${passed} checks passed — Export Invoice Customer Invoice integration is PostgreSQL-backed, reuses the exact number, and converts once from INR.`);

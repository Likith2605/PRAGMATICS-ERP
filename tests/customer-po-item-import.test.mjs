import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as XLSX from 'xlsx';
import {
  CUSTOMER_PO_ITEM_EXCEL_COLUMNS,
  CUSTOMER_PO_ITEM_IMPORT_TEMPLATE_FILENAME,
  appendImportedCustomerPOItems,
  buildCustomerPOItemImportTemplateWorkbook,
  findCustomerPOItemHeaderRow,
  parseCustomerPOItemExcelRows,
  parseCustomerPOItemExcelDate,
  readCustomerPOItemExcelWorkbook
} from '../src/utils/customerPOItemExcelImport.js';

const columns = ['SL.No', 'Item / Part No.', 'Item Description', 'HSN/SAC', 'Qty', 'Unit', 'Price', 'GST%', 'Due Date', 'Amount'];
const row = (values = {}) => columns.map((column) => values[column] ?? '');

assert.deepEqual(CUSTOMER_PO_ITEM_EXCEL_COLUMNS, columns, 'Customer PO item template uses the exact required columns');
assert.equal(CUSTOMER_PO_ITEM_IMPORT_TEMPLATE_FILENAME, 'customer-po-items-import-template.xlsx');

const template = buildCustomerPOItemImportTemplateWorkbook();
assert.equal(template.SheetNames[0], 'PO Items');
const templateRows = XLSX.utils.sheet_to_json(template.Sheets['PO Items'], { header: 1, raw: true });
assert.deepEqual(templateRows[0], columns, 'downloadable template header row has the exact required columns');
assert.equal(templateRows.length, 1, 'template contains no fake sample item rows');
assert(template.SheetNames.includes('Instructions'));

const validRows = [
  row({
    'SL.No': 1, 'Item / Part No.': 'PART-100', 'Item Description': 'Gear housing', 'HSN/SAC': '8483',
    Qty: 2.5, Unit: 'nos', Price: 120.75, 'GST%': '18', 'Due Date': '2026-07-15', Amount: 999999
  }),
  ['', '', '', '', '', '', '', '', '', ''],
  row({
    'SL.No': 2, 'Item / Part No.': 'PART-200', 'Item Description': 'Steel plate', 'HSN/SAC': '7208',
    Qty: '3', Unit: 'Kg', Price: '45.5', 'GST%': 12, 'Due Date': '15-07-2026', Amount: ''
  }),
  row({
    'SL.No': 3, 'Item / Part No.': 'PART-300', 'Item Description': 'Service charge', 'HSN/SAC': '9988',
    Qty: 1, Unit: 'Set', Price: 0, 'GST%': '0%', 'Due Date': new Date(2026, 6, 20), Amount: 0
  })
];
const parsed = parseCustomerPOItemExcelRows([columns, ...validRows], { sheetName: 'PO Items' });
assert.equal(parsed.headerFound, true);
assert.equal(parsed.headerRowNumber, 1);
assert.equal(parsed.entries.length, 3, 'completely blank rows are ignored');
assert.deepEqual(parsed.errors, []);
assert.deepEqual(parsed.items.map((item) => item.partNumber), ['PART-100', 'PART-200', 'PART-300']);
assert.equal(parsed.items[0].itemName, 'Gear housing');
assert.equal(parsed.items[0].hsnSac, '8483');
assert.equal(parsed.items[0].quantity, 2.5);
assert.equal(parsed.items[0].unit, 'Nos', 'unit casing is normalised to the canonical unit');
assert.equal(parsed.items[0].unitPrice, 120.75);
assert.equal(parsed.items[0].gst, '18');
assert.equal(parsed.items[0].dueDate, '2026-07-15');
assert.equal(parsed.items[0].amount, 301.88, 'Amount is recalculated from Qty x Price and ignores supplied Amount');
assert.equal(parsed.items[0].amountManual, false);
assert.equal(parsed.items[1].amount, 136.5);
assert.equal(parsed.items[1].dueDate, '2026-07-15');
assert.equal(parsed.items[1].gst, '12');
assert.equal(parsed.items[2].dueDate, '2026-07-20');
assert.equal(parsed.items[2].gst, '0');
assert.equal(parsed.items[2].amount, 0);
assert.equal(parsed.items[0].serialNumber, undefined, 'SL.No is preview-only and not added to the saved item');

assert.equal(parseCustomerPOItemExcelDate('2026-02-30').error.length > 0, true);
assert.equal(parseCustomerPOItemExcelDate('not-a-date').error.length > 0, true);
assert.equal(parseCustomerPOItemExcelDate('').date, '');
assert.equal(parseCustomerPOItemExcelDate(46000).date, '2025-12-09');

const invalidRows = [
  row({ 'SL.No': 1, 'Item / Part No.': '', 'Item Description': '', 'HSN/SAC': '1', Qty: '', Unit: '', Price: '', 'GST%': '', 'Due Date': 'bad' }),
  row({ 'SL.No': 2, 'Item / Part No.': 'P-2', 'Item Description': 'Bad numbers', Qty: 'abc', Unit: '!!!', Price: '-5', 'GST%': '101', 'Due Date': '2026-02-30', Amount: 'oops' })
];
const invalid = parseCustomerPOItemExcelRows([columns, ...invalidRows], { sheetName: 'PO Items' });
assert.equal(invalid.errors.length, 2, 'row-specific errors are reported for every invalid row');
assert.equal(invalid.errors[0].rowNumber, 2);
assert(invalid.errors[0].messages.includes('Item / Part No. is required.'));
assert(invalid.errors[0].messages.includes('Item Description is required.'));
assert(invalid.errors[0].messages.includes('Qty is required.'));
assert(invalid.errors[0].messages.includes('Unit is required.'));
assert(invalid.errors[0].messages.includes('Price is required.'));
assert(invalid.errors[0].messages.includes('GST% is required.'));
assert(invalid.errors[0].messages.some((message) => message.includes('Due Date')));
assert.equal(invalid.errors[1].rowNumber, 3);
assert(invalid.errors[1].messages.includes('Qty must be a number.'));
assert(invalid.errors[1].messages.some((message) => message.includes('Unit')));
assert(invalid.errors[1].messages.includes('Price must be a non-negative number.'));
assert(invalid.errors[1].messages.includes('GST% must be between 0 and 100.'));
assert(invalid.errors[1].messages.some((message) => message.includes('Due Date')));
assert(invalid.errors[1].messages.includes('Amount must be a number when provided.'));

const headersOnly = parseCustomerPOItemExcelRows([columns, row({ 'SL.No': '' })], { sheetName: 'PO Items' });
assert.equal(headersOnly.entries.length, 0);
assert.equal(headersOnly.message, 'The worksheet has no PO item rows.');

const missingHeader = parseCustomerPOItemExcelRows([['Item / Part No.', 'Qty'], ['P-1', 1]], { sheetName: 'Sheet1' });
assert.equal(missingHeader.headerFound, false);
assert.equal(missingHeader.missingColumns.length, 8);
assert.match(missingHeader.message, /Could not find all 10 required PO item headings/);
assert.equal(findCustomerPOItemHeaderRow([['Title'], columns]).rowIndex, 1, 'header detection skips leading title rows');

const workbook = XLSX.utils.book_new();
const coverSheet = XLSX.utils.aoa_to_sheet([['Customer PO item upload'], []]);
XLSX.utils.book_append_sheet(workbook, coverSheet, 'Cover');
const itemSheet = XLSX.utils.aoa_to_sheet([['Title row'], columns, ...validRows]);
XLSX.utils.book_append_sheet(workbook, itemSheet, 'PO Items');
for (const [format, bookType] of [['xlsx', 'xlsx'], ['xls', 'biff8']]) {
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType });
  const readWorkbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const result = readCustomerPOItemExcelWorkbook(readWorkbook);
  assert.equal(result.headerFound, true, `${format} workbook header detected`);
  assert.equal(result.sheetName, 'PO Items', `${format} workbook skips cover sheet`);
  assert.equal(result.headerRowNumber, 2, `${format} workbook accounts for title row`);
  assert.equal(result.entries.length, 3, `${format} workbook reads all populated rows`);
  assert.equal(result.entries[0].rowNumber, 3, `${format} row numbers match the Excel source rows before the ignored blank row`);
  assert.equal(result.items[0].dueDate, '2026-07-15', `${format} date cells map to ISO due dates`);
  assert.deepEqual(result.errors, []);
}
const coverWithTitle = readCustomerPOItemExcelWorkbook(workbook);
assert.equal(coverWithTitle.sheetName, 'PO Items');

const emptyWorkbook = { SheetNames: ['Blank'], Sheets: { Blank: {} } };
assert.match(readCustomerPOItemExcelWorkbook(emptyWorkbook).message, /Could not find all 10 required PO item headings/);

const blankPlaceholder = { itemCode: '', itemName: '', partNumber: '', hsnSac: '', dueDate: '', quantity: '', unit: 'Nos', unitPrice: '', gst: '18' };
const manualItem = { itemCode: '', itemName: 'Manual row', partNumber: 'MAN-1', hsnSac: '', dueDate: '', quantity: '1', unit: 'Nos', unitPrice: '10', gst: '18' };
assert.equal(appendImportedCustomerPOItems([blankPlaceholder], parsed.items).length, 3, 'untouched default blank row is replaced by imported rows');
assert.deepEqual(appendImportedCustomerPOItems([blankPlaceholder], parsed.items).map((item) => item.partNumber), ['PART-100', 'PART-200', 'PART-300']);
const appended = appendImportedCustomerPOItems([manualItem], parsed.items);
assert.equal(appended.length, 4, 'imported rows append after existing manual rows');
assert.equal(appended[0].partNumber, 'MAN-1');
assert.deepEqual(appended.slice(1).map((item) => item.partNumber), ['PART-100', 'PART-200', 'PART-300']);

const { resolveCustomerPOItemAmount, updateCustomerPOItemField, validateCustomerPOItemForSave } = await import('../src/utils/customerPOItems.js');
const { calculateLineAmount, calculateGSTAmount, calculateTotals } = await import('../src/utils/calculations.js');
const importedWithAmounts = parsed.items.map((item) => {
  const { amount, amountError } = resolveCustomerPOItemAmount(item, calculateLineAmount(item.quantity, item.unitPrice));
  return { ...item, amount, amountError, gstAmount: calculateGSTAmount(amount, item.gst) };
});
assert.deepEqual(
  importedWithAmounts.map((item) => validateCustomerPOItemForSave(item, 'intra')),
  ['', '', ''],
  'imported rows pass the existing Customer PO save validation'
);
assert.equal(importedWithAmounts[0].amount, 301.88);
assert.equal(importedWithAmounts[0].gstAmount, 54.34);
const totals = calculateTotals(importedWithAmounts, 0, 'intra');
assert.equal(totals.subtotal, 438.38);
assert.equal(totals.grandTotal, 509.1, 'existing totals logic applies GST to imported rows');
const edited = updateCustomerPOItemField(importedWithAmounts[0], 'quantity', '4');
assert.equal(edited.amountManual, false);
assert.equal(resolveCustomerPOItemAmount(edited, calculateLineAmount(edited.quantity, edited.unitPrice)).amount, 483);
assert.equal(validateCustomerPOItemForSave({ ...edited, amount: 483 }, 'intra'), '');

const [page, dialog, requestPage] = await Promise.all([
  readFile(new URL('../src/pages/CustomerPurchaseOrderPage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/components/CustomerPOItemImportDialog.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/pages/ProjectRequestPage.jsx', import.meta.url), 'utf8')
]);
const itemSection = page.slice(page.indexOf('<h3>PO Items & Agreed Rates</h3>'), page.indexOf('+ Add Item'));
assert.match(itemSection, /setShowItemImport\(true\)[\s\S]*?Import Excel/, 'Import Excel button sits in the PO Items & Agreed Rates section');
assert.match(page, /CustomerPOItemImportDialog[\s\S]*?onImport=\{handleImportPOItems\}/);
assert.match(page, /appendImportedCustomerPOItems\(current, importedItems\)/);
assert.match(dialog, /accept="\.xlsx,\.xls"/);
assert.match(dialog, /downloadCustomerPOItemImportTemplate/);
assert.match(dialog, /result\.errors\.length === 0/, 'import is blocked while row errors exist');
assert.match(dialog, /rowNumber[\s\S]*?messages\.join/, 'dialog shows row-specific error messages');
assert.doesNotMatch(page, /Create your first customer enquiry with drawing numbers and material specifications\./);
assert.match(requestPage, /<h3>No enquiries yet<\/h3>\s*<button className="button-primary" onClick=\{\(\) => navigate\('\/project-request\/new'\)\}>/);

console.log('PASS: Customer PO line-item Excel template, parsing, validation, append behavior, and UI wiring.');

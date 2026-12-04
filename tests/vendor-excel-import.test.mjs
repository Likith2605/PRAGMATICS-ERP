import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  isVendorExcelFile,
  parseVendorImportWorkbook,
  submitVendorImport,
  VENDOR_EXCEL_COLUMNS,
  VENDOR_SAMPLE_CODE
} from '../src/utils/vendorExcelImport.js';
import { buildVendorImportTemplateWorkbook } from '../src/utils/vendorExcelTemplate.js';

const template = buildVendorImportTemplateWorkbook();
assert.deepEqual(template.worksheets.map((sheet) => sheet.name), ['Vendor Data', 'Instructions']);
const vendorSheet = template.getWorksheet('Vendor Data');
assert.deepEqual(vendorSheet.getRow(1).values.slice(1), VENDOR_EXCEL_COLUMNS);
assert.equal(vendorSheet.getRow(2).getCell(3).value, VENDOR_SAMPLE_CODE);
assert.match(vendorSheet.getRow(2).getCell(2).value, /SAMPLE ROW/);
assert.ok(vendorSheet.columns.every((column) => column.width > 0));
assert.ok(JSON.stringify(vendorSheet.dataValidations.model).includes('Active,Inactive'));
assert.ok(template.getWorksheet('Instructions').rowCount >= 2);
const workbook = XLSX.read(await template.xlsx.writeBuffer(), { type: 'array' });
assert.equal(isVendorExcelFile('vendors.xlsx'), true);
assert.equal(isVendorExcelFile('vendors.xls'), false);

const row = (name, code, email = '', status = 'Active') => [
  'Custom service',
  name,
  code,
  '',
  '',
  '9876543210',
  email,
  '',
  '',
  status
];
const makeWorkbook = (rows, headers = VENDOR_EXCEL_COLUMNS) => {
  const result = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(result, XLSX.utils.aoa_to_sheet([headers, ...rows]), 'Vendor Data');
  return result;
};

const valid = parseVendorImportWorkbook(makeWorkbook([row('Valid Vendor', 'V-100', 'valid@example.com')]));
assert.equal(valid.total, 1);
assert.equal(valid.valid, 1);
assert.equal(valid.rows[0].data.product, 'Custom service', 'custom product/service text stays valid');

const duplicateFile = parseVendorImportWorkbook(makeWorkbook([
  row('Duplicate Vendor', 'V-200'),
  row('duplicate vendor', 'V-200')
]));
assert.equal(duplicateFile.valid, 0);
assert.equal(duplicateFile.duplicates, 2, 'every row in each duplicate group is identified');

const fieldErrors = parseVendorImportWorkbook(makeWorkbook([
  row('', 'V-300', 'bad-email'),
  ['Custom service', 'Invalid PAN', 'V-301', '', '', '123', '', 'bad-gstin', 'not-a-pan', 'Active']
]));
assert.ok(fieldErrors.rows[0].errors.some((error) => /Vendor Name is required/.test(error)));
assert.ok(fieldErrors.rows[0].errors.some((error) => /valid email/.test(error)));
assert.ok(fieldErrors.rows[1].errors.some((error) => /exactly 10 digits/.test(error)));
assert.ok(fieldErrors.rows[1].errors.some((error) => /15 alphanumeric/.test(error)));
assert.ok(fieldErrors.rows[1].errors.some((error) => /PAN must contain/.test(error)));
assert.equal(parseVendorImportWorkbook(makeWorkbook([row('Bad Status', 'V-302', '', 'Paused')])).valid, 0);

const existingDuplicate = parseVendorImportWorkbook(makeWorkbook([
  row('Existing Vendor', 'V-400')
]), { existingVendors: [{ vendorCode: 'v-400', name: 'Existing Vendor' }] });
assert.equal(existingDuplicate.valid, 0);
assert.equal(existingDuplicate.duplicates, 1);

const sample = parseVendorImportWorkbook(workbook);
assert.equal(sample.total, 1);
assert.equal(sample.valid, 0);
assert.ok(sample.rows[0].errors.some((error) => /sample row is excluded/i.test(error)));

assert.match(parseVendorImportWorkbook(makeWorkbook([row('Bad Headings', 'V-500')], ['Name', 'Code'])).fileError, /columns/);
const empty = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(empty, XLSX.utils.aoa_to_sheet([VENDOR_EXCEL_COLUMNS]), 'Vendor Data');
assert.match(parseVendorImportWorkbook(empty).fileError, /No vendor data rows/);

let submitted;
const summary = await submitVendorImport([
  { rowNumber: 2, data: { name: 'Accepted Vendor' }, errors: [] },
  { rowNumber: 3, data: { name: '' }, errors: ['Vendor Name is required.'] }
], async (records) => { submitted = records; });
assert.equal(summary.total, 2);
assert.equal(summary.imported, 1);
assert.equal(summary.rejected, 1);
assert.equal(submitted.length, 1);
assert.equal(submitted[0].rowNumber, 2);

const rollback = await submitVendorImport([
  { rowNumber: 4, data: { name: 'One' }, errors: [] },
  { rowNumber: 5, data: { name: 'Two' }, errors: [] }
], async () => { throw new Error('transaction rejected'); });
assert.equal(rollback.imported, 0);
assert.equal(rollback.failed, 2);
assert.equal(rollback.rejected, 2);
assert.equal(rollback.issues.length, 2);

console.log('Vendor Excel import checks passed: template, parsing, validation, duplicate detection, sample exclusion, and summaries.');

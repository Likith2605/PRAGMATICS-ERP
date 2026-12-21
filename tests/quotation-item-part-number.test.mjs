import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_QUOTATION_TEMPLATES, COMMON_COLUMNS, ITEM_COLUMNS, getTemplateColumns } from '../src/utils/quotationTemplates.js';
import { normalizeQuotationItem } from '../src/utils/quotationItems.js';
import { mapQuotationExcelRows, QUOTATION_EXCEL_COLUMNS } from '../src/utils/quotationExcelImport.js';
import { calculateGSTAmount, calculateLineAmount, calculateTotals } from '../src/utils/calculations.js';

globalThis.localStorage = { getItem: () => '[]' };

assert.deepEqual(
  getTemplateColumns('standard_part').map(({ id }) => id),
  ['partNumber', 'itemName', ...COMMON_COLUMNS.map(({ id }) => id)]
);
assert.deepEqual(ITEM_COLUMNS.map(({ label }) => label), ['Item / Part No.', 'Item Description']);
assert.deepEqual(
  getTemplateColumns('machine_equipment').slice(0, 2).map(({ id }) => id),
  ['partNumber', 'itemName']
);
assert.equal(
  getTemplateColumns('machine_equipment').findIndex(({ id }) => id === 'techSpecs') >
    getTemplateColumns('machine_equipment').findIndex(({ id }) => id === 'amount'),
  true
);
assert.equal(DEFAULT_QUOTATION_TEMPLATES[0].columns.some(({ id }) => id === 'drawingNo'), false);

const standardLegacy = normalizeQuotationItem({
  drawingNo: 'DWG-001',
  itemName: 'Bearing Housing',
  quantity: 2,
  unitPrice: 100,
  amount: 200
}, 'standard_part');
assert.equal(standardLegacy.partNumber, 'DWG-001');
assert.equal(standardLegacy.itemName, 'Bearing Housing');
assert.equal(standardLegacy.amount, 200);

const machineLegacy = normalizeQuotationItem({
  itemName: 'MACHINE-DWG-1',
  description: 'Machine assembly'
}, 'machine_equipment');
assert.equal(machineLegacy.partNumber, 'MACHINE-DWG-1');
assert.equal(machineLegacy.itemName, 'Machine assembly');

const currentMachine = normalizeQuotationItem({
  partNumber: '',
  itemName: 'New machine description'
}, 'machine_equipment');
assert.equal(currentMachine.partNumber, '');
assert.equal(currentMachine.itemName, 'New machine description');

const imported = mapQuotationExcelRows([
  ['Existing Quotation Workbook'],
  [],
  ['Drawing No.', 'Item Description', 'HSN/SAC', 'Qty', 'Unit', 'Price', 'GST%'],
  ['LEGACY-001', 'Legacy template item', '8479', 2, 'Nos', 125, 18],
  ['NEW-002', 'Current template item', '8483', 1, 'Each', 250, 12]
]);
assert.equal(imported.message, '');
assert.equal(imported.errors.length, 0);
assert.equal(imported.items[0].partNumber, 'LEGACY-001');
assert.equal(imported.items[1].itemName, 'Current template item');
assert.equal(imported.items[0].unitPrice, '125');

const legacyMachineImport = mapQuotationExcelRows([
  ['Drawing Number', 'Description', 'Qty', 'Price'],
  ['MACHINE-002', 'Legacy machine description', 1, 500]
]);
assert.equal(legacyMachineImport.errors.length, 0);
assert.equal(legacyMachineImport.items[0].partNumber, 'MACHINE-002');
assert.equal(legacyMachineImport.items[0].itemName, 'Legacy machine description');

const invalidImport = mapQuotationExcelRows([
  QUOTATION_EXCEL_COLUMNS,
  ['PART-1', '', '', 0, 'Nos', 0, 'invalid']
]);
assert.equal(invalidImport.errors.length, 1);
assert.deepEqual(invalidImport.errors[0].messages, ['GST% must be numeric.']);
const blankOptionalImport = mapQuotationExcelRows([
  ['Item Description', 'Qty', 'Price', 'GST%'],
  ['', '', '', '18']
]);
assert.equal(blankOptionalImport.message, '');
assert.equal(blankOptionalImport.errors.length, 0);
assert.deepEqual(
  [blankOptionalImport.items[0].itemName, blankOptionalImport.items[0].quantity, blankOptionalImport.items[0].unitPrice],
  ['', '', '']
);
assert.equal(calculateLineAmount(Number(''), Number('')), 0);
assert.equal(calculateLineAmount(2, 10), 20);
assert.equal(calculateGSTAmount(20, 18), 3.6);
assert.deepEqual(calculateTotals([{ amount: 20, gstAmount: 3.6 }], 0, 'intra'), {
  subtotal: 20, discount: 0, taxableAmount: 20, totalGST: 3.6, cgst: 1.8, sgst: 1.8, igst: 0, taxMode: 'intra', grandTotal: 23.6
});

const quotationForm = readFileSync(new URL('../src/components/QuotationForm.jsx', import.meta.url), 'utf8');
const quantityPartTable = readFileSync(new URL('../src/components/QuantityPricingEntryTable.jsx', import.meta.url), 'utf8');
assert.match(quotationForm, /OPTIONAL_QUOTATION_ITEM_FIELDS = new Set\(\['itemName', 'quantity', 'unitPrice'\]\)/);
assert.match(quotationForm, /col\.id === 'partNumber'/);
assert.match(quotationForm, /allowFreeText=\{true\}/);
assert.match(quantityPartTable, /<SearchableSelect/);
assert.doesNotMatch(quantityPartTable, /<input aria-label=\{`\$\{partColumn\?\.label/);
assert.match(quotationForm, /col\.required && !OPTIONAL_QUOTATION_ITEM_FIELDS\.has\(col\.id\)/);
assert.match(quotationForm, /required=\{Boolean\(col\.required && !OPTIONAL_QUOTATION_ITEM_FIELDS\.has\(col\.id\)\)\}/);
assert.match(quotationForm, /onSubmit=\{handleSubmit\}/);
assert.match(quotationForm, /type="submit" className="button-primary" disabled=\{isSaving\}/);
assert.doesNotMatch(quotationForm, /Item Description is required|Quantity must be greater than zero|Unit Price must be greater than zero/);
assert.match(quotationForm, /name="validUntil"\s+type="date"/);
assert.match(quotationForm, /min=\{quotationDetails\.quotationDate/);
assert.match(quotationForm, /validUntil cannot be earlier|validUntil: ''/i);
const quotationPreview = readFileSync(new URL('../src/components/QuotationPreview.jsx', import.meta.url), 'utf8');
assert.match(quotationPreview, /Kind Attn: \{customerDetails\.customerName\}/);
assert.match(quotationPreview, /customerDetails\.companyName \|\| '-'/);
assert.match(quotationPreview, /GSTIN: \{customerDetails\.gstNumber \|\| customerDetails\.gstin \|\| '-'/);
assert.match(quotationPreview, /quotationDetails\.validUntil && <div>Valid Until:/);
assert.match(quotationPreview, /String\(customerDetails\.customerName \|\| ''\)\.trim\(\) &&/);
assert.doesNotMatch(quotationPreview, /Kind Attn:[\s\S]{0,80}companyName \|\| customerDetails\.customerName/);
assert.ok(quotationPreview.indexOf('Kind Attn:') < quotationPreview.indexOf('className="doc-customer-name"'));
const validUntilMigration = readFileSync(new URL('../migrations/101_quotation_valid_until.sql', import.meta.url), 'utf8');
assert.match(validUntilMigration, /ADD COLUMN IF NOT EXISTS valid_until date/i);

console.log('Quotation item/part-number tests passed.');

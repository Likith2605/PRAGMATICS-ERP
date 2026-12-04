import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import {
  MACHINE_EXCEL_COLUMNS,
  buildMachineImportTemplateWorkbook,
  isMachineExcelFile,
  parseMachineImportWorkbook,
  submitMachineImport
} from '../src/utils/machineExcelImport.js';

const workbookFromRows = (rows, sheetName = 'Machines', headings = MACHINE_EXCEL_COLUMNS) => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headings, ...rows]), sheetName);
  return workbook;
};

assert.deepEqual(MACHINE_EXCEL_COLUMNS, [
  'Machine ID', 'Machine Name', 'Machine Type', 'Work Center', 'Department',
  'Location', 'Capacity', 'Status', 'Remarks'
], 'machine template headings and order are exact');
assert.equal(isMachineExcelFile('machines.xlsx'), true);
assert.equal(isMachineExcelFile('machines.XLS'), true);
assert.equal(isMachineExcelFile('machines.csv'), false, 'incorrect file extensions are rejected');

const template = buildMachineImportTemplateWorkbook();
assert.deepEqual(template.SheetNames, ['Machines', 'Instructions'], 'template has a dedicated instruction worksheet');
assert.equal(template.Sheets.Machines['!cols'].length, 9, 'template widths cover only the requested columns');
assert.ok(template.Sheets.Machines['!cols'].every((column) => column.wch > 0), 'each template column has a readable width');
const templateBytes = XLSX.write(template, { type: 'buffer', bookType: 'xlsx' });
assert.equal(templateBytes.subarray(0, 2).toString(), 'PK', 'template download is a genuine XLSX workbook');
const reopenedTemplate = XLSX.read(templateBytes, { type: 'buffer' });
const templateRows = XLSX.utils.sheet_to_json(reopenedTemplate.Sheets.Machines, { header: 1 });
assert.deepEqual(templateRows[0], MACHINE_EXCEL_COLUMNS);
assert.equal(templateRows[1].length, 9, 'example row has only the nine requested cells');
assert.ok(reopenedTemplate.Sheets.Instructions, 'instructions worksheet exists');

const workbook = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['Notes'], ['Not the data sheet']]), 'Notes');
XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([MACHINE_EXCEL_COLUMNS,
  ['MC-100', 'Laser A', 'Laser', 'Cutting', 'production department', 'Bay 1', '12.5', 'Active', 'Primary'],
  ['MC-101', '', 'CNC', '', '', '', '', '', ''],
  ['DUP-1', 'First duplicate', 'CNC', '', 'Production Department', '', 3, 'Active', ''],
  ['DUP-1', 'Second duplicate', 'CNC', '', 'Production Department', '', 3, 'Active', ''],
  ['EXIST-1', 'Existing machine', 'CNC', '', 'Production Department', '', 3, 'Active', ''],
  ['BAD-DEPT', 'Bad department', 'CNC', '', 'No Such Department', '', 3, 'Active', ''],
  ['BAD-CAPACITY', 'Text capacity', 'CNC', '', 'Production Department', '', 'high', 'Active', ''],
  ['NEG-CAPACITY', 'Negative capacity', 'CNC', '', 'Production Department', '', -1, 'Active', ''],
  ['BAD-STATUS', 'Bad status', 'CNC', '', 'Production Department', '', 3, 'Pending', ''],
  ['', 'Generated ID machine', 'CNC', '', 'Custom Department', '', '', '', '']
]), 'Machines');

let generatedIdCount = 0;
const parsed = parseMachineImportWorkbook(workbook, {
  existingMachines: [{ machineId: 'EXIST-1' }],
  departments: ['Custom Department'],
  generateMachineId: () => `MC-AUTO-${++generatedIdCount}`
});
assert.equal(parsed.total, 10, 'all non-empty data rows are counted');
assert.equal(parsed.valid, 2, 'both rows with an in-file duplicate ID are invalidated');
assert.equal(parsed.duplicates, 3, 'both in-file duplicates and the existing-ID conflict are counted');
assert.deepEqual(parsed.rows[0].errors, []);
assert.equal(parsed.rows[0].data.department, 'Production Department', 'department name matching is case-insensitive and canonicalized');
assert.equal(parsed.rows[0].data.capacity, '12.5', 'valid capacity is normalized for persistence');
assert.ok(parsed.rows[1].errors.includes('Machine Name is required.'));
assert.ok(parsed.rows[2].errors.some((error) => error.includes('duplicated in this Excel file')));
assert.ok(parsed.rows[3].errors.some((error) => error.includes('duplicated in this Excel file')));
assert.ok(parsed.rows[4].errors.some((error) => error.includes('already exists in PostgreSQL')));
assert.ok(parsed.rows[5].errors.some((error) => error.includes('not an active ERP department')));
assert.ok(parsed.rows[6].errors.some((error) => error.includes('Capacity must be a non-negative number')));
assert.ok(parsed.rows[7].errors.some((error) => error.includes('Capacity must be a non-negative number')));
assert.ok(parsed.rows[8].errors.some((error) => error.includes('Status must be Active or Inactive')));
assert.equal(parsed.rows[9].data.machineId, 'MC-AUTO-1', 'blank IDs use the supplied existing-workflow ID generator');

let submittedBatch;
const result = await submitMachineImport(parsed.rows, async (records) => {
  submittedBatch = records;
});
assert.deepEqual(
  submittedBatch.map((record) => record.data.machineId),
  ['MC-100', 'MC-AUTO-1'],
  'only valid records are sent in one atomic batch request'
);
assert.equal(result.total, 10);
assert.equal(result.imported, 2);
assert.equal(result.skipped, 8);
assert.equal(result.failed, 0);
assert.equal(result.duplicates, 3);
assert.equal(result.issues.length, 8, 'skipped rows include row-specific reasons');
assert.ok(result.issues.some((issue) => issue.rowNumber === 6 && issue.reason.includes('already exists in PostgreSQL')));

const failedBatch = await submitMachineImport(parsed.rows, async () => {
  throw new Error('Excel row 10: Machine ID conflicted during the transaction.');
});
assert.equal(failedBatch.imported, 0, 'a failed batch reports no partial successes');
assert.equal(failedBatch.failed, 2, 'every valid row is marked failed when the transaction rolls back');
assert.ok(failedBatch.issues.some((issue) => issue.rowNumber === 11 && issue.reason.includes('transaction')));

const noRows = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(noRows, XLSX.utils.aoa_to_sheet([]), 'Machines');
assert.match(parseMachineImportWorkbook(noRows).fileError, /empty/i, 'empty worksheet is rejected');
const instructionsOnly = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(instructionsOnly, XLSX.utils.aoa_to_sheet([['Instructions']]), 'Instructions');
assert.match(parseMachineImportWorkbook(instructionsOnly).fileError, /Machines worksheet/i, 'instructions-only workbook is rejected');
assert.match(parseMachineImportWorkbook(workbookFromRows([], 'Machines', ['ID', 'Name'])).fileError, /exactly these columns/i, 'incorrect headings are rejected');
assert.equal(parseMachineImportWorkbook(workbookFromRows([['MC-SPACE 1', 'Invalid ID']])).valid, 0, 'backend-invalid ID characters are rejected before submission');

console.log('Machine Excel import checks passed: template, worksheet parsing, row validation, duplicates, partial failures, and import summary.');

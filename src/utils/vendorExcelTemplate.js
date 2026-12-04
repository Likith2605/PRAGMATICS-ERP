import ExcelJS from 'exceljs';
import { VENDOR_EXCEL_COLUMNS, VENDOR_SAMPLE_CODE } from './vendorExcelImport.js';

export const buildVendorImportTemplateWorkbook = () => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PRAGMATICS ERP';
  workbook.subject = 'Vendor Master import template';

  const vendorSheet = workbook.addWorksheet('Vendor Data', {
    views: [{ state: 'frozen', ySplit: 1 }]
  });
  const widths = [24, 38, 28, 26, 40, 22, 32, 24, 18, 18];
  vendorSheet.columns = VENDOR_EXCEL_COLUMNS.map((header, index) => ({
    header,
    key: `field${index + 1}`,
    width: widths[index],
    style: { numFmt: '@' }
  }));
  vendorSheet.addRow([
    'Machining / Turning',
    'SAMPLE ROW - REMOVE BEFORE IMPORT',
    VENDOR_SAMPLE_CODE,
    'Example Contact',
    '123 Example Street',
    '9876543210',
    'sample@example.com',
    '29ABCDE1234F1Z5',
    'ABCDE1234F',
    'Active'
  ]);
  vendorSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  vendorSheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF17365D' } };
  vendorSheet.getRow(2).font = { italic: true, color: { argb: 'FF666666' } };
  vendorSheet.autoFilter = { from: 'A1', to: `J${vendorSheet.rowCount}` };
  vendorSheet.dataValidations.add('J2:J1000', {
    type: 'list',
    allowBlank: true,
    formulae: ['"Active,Inactive"'],
    showErrorMessage: true,
    errorTitle: 'Invalid status',
    error: 'Choose Active or Inactive.'
  });

  const instructions = workbook.addWorksheet('Instructions');
  instructions.getColumn(1).width = 118;
  const instructionRows = [
    'Vendor Master Excel Import - Instructions',
    'Vendor Name is mandatory. All other Vendor Data fields are optional.',
    'Accepted date formats: not applicable; Vendor Master has no date fields.',
    'Accepted number formats: not applicable; numeric-looking values such as phone numbers and codes must be entered as text.',
    'Product / Service is free text. The Vendor Master form suggests categories but permits custom values; there are no fixed dropdown values.',
    'Phone is optional. The ERP keeps the final 10 digits after removing punctuation and country-code digits.',
    'Email must use a valid email address. GSTIN, when supplied, must contain 15 alphanumeric characters.',
    'PAN, when supplied, must contain five letters, four digits, and a final letter. Enter GSTIN and PAN as text; lower-case letters are normalized to uppercase.',
    'Status must be Active or Inactive. Blank status defaults to Active. Use the Status dropdown where available.',
    `Remove the illustrative row with Vendor Code ${VENDOR_SAMPLE_CODE}. The importer will always exclude it and show a row-specific reason if it remains.`,
    'Existing Vendor Code and Vendor Name conflicts are rejected; duplicate rows within this file are also rejected. Existing vendors are never overwritten.'
  ];
  instructionRows.forEach((text, index) => {
    const cell = instructions.getCell(index + 1, 1);
    cell.value = text;
    cell.alignment = { vertical: 'top', wrapText: true };
    if (index === 0) cell.font = { bold: true, size: 14, color: { argb: 'FF17365D' } };
  });
  return workbook;
};

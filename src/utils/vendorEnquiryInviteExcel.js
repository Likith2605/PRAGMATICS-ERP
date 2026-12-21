import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import { validateContactField } from '../../shared/fieldValidation.js';

const BASE_COLUMNS = ['Vendor Name *', 'Contact Person', 'Email', 'Phone'];

const cellText = (value) => String(value ?? '').trim();
const isEmptyRow = (row) => row.every((cell) => cell == null || String(cell).trim() === '');
const normalizeHeading = (value) => String(value ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();

export const inviteQuantityColumn = (item, index = 0) => {
  const line = Number(item?.sourceLineNumber || index + 1);
  const material = cellText(item?.materialName || item?.materialCode || `Material ${line}`).replace(/[[\]]/g, ' ');
  const unit = cellText(item?.unit) || 'Nos';
  return `Enquiry Quantity [Line ${line}]: ${material} (${unit})`;
};

export const vendorInviteColumns = (items = []) => [
  ...BASE_COLUMNS,
  ...(items || []).map(inviteQuantityColumn)
];

export const buildVendorEnquiryInviteTemplateWorkbook = (items = []) => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PRAGMATICS ERP';
  workbook.subject = 'Vendor Enquiry - Vendors to Invite template';

  const columns = vendorInviteColumns(items);
  const sheet = workbook.addWorksheet('Vendor Data', {
    views: [{ state: 'frozen', ySplit: 1 }]
  });
  sheet.columns = columns.map((header, index) => ({
    header,
    key: `field${index + 1}`,
    width: index < BASE_COLUMNS.length
      ? [34, 24, 30, 18][index]
      : 30,
    style: { numFmt: '@' }
  }));
  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF17365D' } };
  headerRow.alignment = { vertical: 'middle', wrapText: true };

  const instructions = workbook.addWorksheet('Instructions');
  instructions.getColumn(1).width = 110;
  const lines = [
    'Vendor Enquiry - Vendors to Invite Excel Template',
    'Enter one vendor per row below the headings on the Vendor Data sheet.',
    'Vendor Name is mandatory. Contact Person, Email and Phone are optional.',
    `Keep every heading exactly as supplied: ${columns.join(' | ')}`,
    'Enter a positive Enquiry Quantity for each material the vendor should quote.',
    'Leave an Enquiry Quantity blank when that vendor should not be invited for that material.',
    'Existing rows in the Vendor Enquiry form are kept; imported rows are added to the table.',
    'Rows with missing required values, invalid contact details or invalid quantities are skipped and reported.'
  ];
  lines.forEach((text, index) => {
    const cell = instructions.getCell(index + 1, 1);
    cell.value = text;
    cell.alignment = { vertical: 'top', wrapText: true };
    if (index === 0) cell.font = { bold: true, size: 13, color: { argb: 'FF17365D' } };
  });
  return workbook;
};

export const parseVendorEnquiryInviteWorkbook = (workbook, items = []) => {
  const sheets = workbook?.SheetNames || [];
  const sheetName = sheets.find((name) => normalizeHeading(name) === 'vendordata')
    || sheets.find((name) => normalizeHeading(name) !== 'instructions');
  const sheet = sheetName ? workbook.Sheets?.[sheetName] : null;
  if (!sheet) return { fileError: 'The workbook must contain a Vendor Data worksheet.' };

  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false, blankrows: true });
  const headerIndex = matrix.findIndex((row) => !isEmptyRow(row));
  if (headerIndex < 0) return { fileError: 'The selected worksheet is empty.' };

  const rawHeaders = matrix[headerIndex].map(cellText);
  const normalizedHeaders = rawHeaders.map(normalizeHeading);
  const positions = {};
  for (const column of BASE_COLUMNS) {
    const key = normalizeHeading(column);
    const matches = normalizedHeaders
      .map((header, index) => (header === key ? index : -1))
      .filter((index) => index >= 0);
    if (matches.length !== 1) {
      return { fileError: `The first non-empty row must include exactly one "${column}" column.` };
    }
    positions[column] = matches[0];
  }

  const lineColumns = new Map();
  rawHeaders.forEach((header, index) => {
    const match = header.match(/Enquiry Quantity\s*\[Line\s*(\d+)\]/i);
    if (match) lineColumns.set(Number(match[1]), index);
  });
  const itemLines = (items || []).map((item, index) => Number(item?.sourceLineNumber || index + 1));

  const rows = [];
  for (let index = headerIndex + 1; index < matrix.length; index += 1) {
    const source = matrix[index] || [];
    if (isEmptyRow(source)) continue;
    const value = (column) => source[positions[column]] ?? '';
    const name = cellText(value('Vendor Name *'));
    const contact = cellText(value('Contact Person'));
    const email = cellText(value('Email'));
    const phone = cellText(value('Phone'));
    const errors = [];
    if (!name) errors.push('Vendor Name is required.');
    if (email) {
      const emailError = validateContactField('email', email);
      if (emailError) errors.push(emailError);
    }
    if (phone) {
      const phoneError = validateContactField('phone', phone);
      if (phoneError) errors.push(phoneError);
    }

    const enquiryQuantities = {};
    if (lineColumns.size > 0) {
      for (const line of itemLines) {
        const columnIndex = lineColumns.get(line);
        if (columnIndex === undefined) {
          enquiryQuantities[line] = '';
          continue;
        }
        const rawQuantity = cellText(source[columnIndex]);
        if (rawQuantity === '') {
          enquiryQuantities[line] = '';
          continue;
        }
        const quantity = Number(rawQuantity);
        if (!Number.isFinite(quantity) || quantity <= 0) {
          errors.push(`Enquiry Quantity for material line ${line} must be a positive number.`);
        } else {
          enquiryQuantities[line] = String(quantity);
        }
      }
    }

    rows.push({
      rowNumber: index + 1,
      errors,
      data: {
        clientId: crypto.randomUUID(),
        vendorId: '',
        name,
        contact,
        email,
        phone,
        termsOverride: '',
        remarks: '',
        enquiryQuantities
      }
    });
  }

  if (!rows.length) return { fileError: 'No vendor rows were found below the column headings.' };
  return {
    rows,
    total: rows.length,
    valid: rows.filter((row) => row.errors.length === 0).length
  };
};

import * as XLSX from 'xlsx';
import { validateContactField, validatePAN } from '../../shared/fieldValidation.js';

export const VENDOR_EXCEL_COLUMNS = [
  'Product / Service',
  'Vendor Name *',
  'Vendor Code',
  'Contact Person',
  'Address',
  'Phone (WhatsApp)',
  'Email',
  'GSTIN',
  'PAN',
  'Status'
];

export const VENDOR_SAMPLE_CODE = 'SAMPLE-DO-NOT-IMPORT';

const normalizeHeading = (value) => String(value ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
const normalizeKey = (value) => String(value ?? '').trim().toLowerCase();
const cellText = (value) => String(value ?? '').trim();
const isEmptyRow = (row) => row.every((cell) => cell == null || String(cell).trim() === '');
const normalizePhone = (value) => String(value ?? '').replace(/\D/g, '').slice(-10);

export const isVendorExcelFile = (fileName) => /\.xlsx$/i.test(String(fileName || ''));

const addDuplicateErrors = (rows, field, keyOf) => {
  const grouped = new Map();
  rows.forEach((row) => {
    if (row.isSample) return;
    const key = keyOf(row.data);
    if (!key) return;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  });
  grouped.forEach((matches, key) => {
    if (matches.length < 2) return;
    matches.forEach((row) => row.errors.push(`${field} "${key}" is duplicated in this Excel file.`));
  });
};

export const parseVendorImportWorkbook = (workbook, { existingVendors = [] } = {}) => {
  const sheetName = (workbook?.SheetNames || []).find((name) => normalizeHeading(name) === 'vendordata')
    || (workbook?.SheetNames || []).find((name) => normalizeHeading(name) !== 'instructions');
  const sheet = sheetName ? workbook.Sheets?.[sheetName] : null;
  if (!sheet) return { fileError: 'The workbook must contain a Vendor Data worksheet with the Vendor Master columns.' };

  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false, blankrows: true });
  const headerIndex = matrix.findIndex((row) => !isEmptyRow(row));
  if (headerIndex < 0) return { fileError: 'The selected worksheet is empty.' };

  const header = matrix[headerIndex].map(normalizeHeading);
  const expected = VENDOR_EXCEL_COLUMNS.map(normalizeHeading);
  if (
    header.length !== expected.length ||
    expected.some((column) => header.filter((value) => value === column).length !== 1)
  ) {
    return { fileError: `The first non-empty row must contain exactly these columns: ${VENDOR_EXCEL_COLUMNS.join(', ')}.` };
  }
  const positions = Object.fromEntries(expected.map((heading, index) => [heading, header.indexOf(heading)]));
  const existingCodes = new Set(existingVendors.map((vendor) => normalizeKey(vendor.vendorCode || vendor.vendor_code || vendor.code)).filter(Boolean));
  const existingNames = new Set(existingVendors.map((vendor) => normalizeKey(vendor.name || vendor.vendorName)).filter(Boolean));
  const rows = [];

  for (let index = headerIndex + 1; index < matrix.length; index += 1) {
    const source = matrix[index] || [];
    if (isEmptyRow(source)) continue;
    const errors = [];
    if (source.slice(VENDOR_EXCEL_COLUMNS.length).some((cell) => cell != null && String(cell).trim() !== '')) {
      errors.push('Data found outside the Vendor Master template columns.');
    }
    const value = (column) => source[positions[normalizeHeading(column)]] ?? '';
    const vendorCode = cellText(value('Vendor Code'));
    const name = cellText(value('Vendor Name *'));
    const isSample = normalizeKey(vendorCode) === normalizeKey(VENDOR_SAMPLE_CODE);
    if (isSample) errors.push('Illustrative sample row is excluded; remove it from the workbook.');
    if (!name && !isSample) errors.push('Vendor Name is required.');

    const rawPhone = cellText(value('Phone (WhatsApp)'));
    const phone = normalizePhone(rawPhone);
    if (rawPhone) {
      const phoneError = validateContactField('phone', phone, { required: true });
      if (phoneError) errors.push(phoneError);
    }
    const email = cellText(value('Email'));
    const emailError = validateContactField('email', email);
    if (emailError) errors.push(emailError);
    const gstin = cellText(value('GSTIN')).toUpperCase();
    const gstinError = validateContactField('gstin', gstin);
    if (gstinError) errors.push(gstinError);
    const pan = cellText(value('PAN')).toUpperCase();
    const panError = validatePAN(pan);
    if (panError) errors.push(panError);
    const rawStatus = cellText(value('Status'));
    const status = rawStatus
      ? (rawStatus.toLowerCase() === 'active' ? 'Active' : rawStatus.toLowerCase() === 'inactive' ? 'Inactive' : '')
      : 'Active';
    if (!status) errors.push('Status must be Active or Inactive.');

    rows.push({
      rowNumber: index + 1,
      errors,
      isSample,
      data: {
        product: cellText(value('Product / Service')) || 'Other',
        name,
        vendorCode,
        contactPerson: cellText(value('Contact Person')),
        address: cellText(value('Address')),
        phone,
        email,
        gstin,
        pan,
        status
      }
    });
  }

  if (!rows.length) return { fileError: 'No vendor data rows were found below the column headings.' };
  rows.forEach((row) => {
    if (row.isSample) return;
    const code = normalizeKey(row.data.vendorCode);
    const name = normalizeKey(row.data.name);
    if (code && existingCodes.has(code)) row.errors.push(`Vendor Code "${row.data.vendorCode}" already exists in PostgreSQL.`);
    if (name && existingNames.has(name)) row.errors.push(`Vendor Name "${row.data.name}" already exists in PostgreSQL.`);
  });
  addDuplicateErrors(rows, 'Vendor Code', (data) => normalizeKey(data.vendorCode));
  addDuplicateErrors(rows, 'Vendor Name', (data) => normalizeKey(data.name));

  return {
    rows,
    total: rows.length,
    valid: rows.filter((row) => row.errors.length === 0).length,
    duplicates: rows.filter((row) => row.errors.some((error) => /duplicate|already exists/i.test(error))).length
  };
};

export const submitVendorImport = async (rows, createVendorBatch) => {
  const validRows = rows.filter((row) => row.errors.length === 0);
  const invalidRows = rows.filter((row) => row.errors.length > 0);
  const summary = {
    total: rows.length,
    imported: 0,
    rejected: invalidRows.length,
    failed: 0,
    duplicates: rows.filter((row) => row.errors.some((error) => /duplicate|already exists/i.test(error))).length,
    issues: invalidRows.map((row) => ({
      rowNumber: row.rowNumber,
      status: 'Rejected',
      reason: row.errors.join(' ')
    }))
  };
  if (!validRows.length) return summary;

  try {
    await createVendorBatch(validRows.map((row) => ({ rowNumber: row.rowNumber, data: row.data })));
    summary.imported = validRows.length;
  } catch (error) {
    summary.failed = validRows.length;
    summary.rejected += validRows.length;
    const cause = error.message || 'The vendor import transaction was rolled back.';
    const causeRow = Number(cause.match(/Excel row (\d+):/i)?.[1]) || null;
    if (causeRow && /duplicate|already exists|already used|belongs to a deleted/i.test(cause)) {
      summary.duplicates += 1;
    }
    validRows.forEach((row) => {
      const isCause = !causeRow || row.rowNumber === causeRow;
      summary.issues.push({
        rowNumber: row.rowNumber,
        status: isCause ? 'Failed (transaction rolled back)' : 'Not imported (transaction rolled back)',
        reason: isCause
          ? cause
          : `The batch was rolled back because Excel row ${causeRow} failed: ${cause}`
      });
    });
  }
  return summary;
};

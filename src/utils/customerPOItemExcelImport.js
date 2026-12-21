import * as XLSX from 'xlsx';
import { calculateLineAmount } from './calculations.js';
import { isValidISODate } from '../../shared/fieldValidation.js';

export const CUSTOMER_PO_ITEM_EXCEL_COLUMNS = [
  'SL.No',
  'Item / Part No.',
  'Item Description',
  'HSN/SAC',
  'Qty',
  'Unit',
  'Price',
  'GST%',
  'Due Date',
  'Amount'
];

export const CUSTOMER_PO_ITEM_IMPORT_TEMPLATE_FILENAME = 'customer-po-items-import-template.xlsx';

const FIELD_COLUMNS = {
  serialNumber: 'SL.No',
  partNumber: 'Item / Part No.',
  itemName: 'Item Description',
  hsnSac: 'HSN/SAC',
  quantity: 'Qty',
  unit: 'Unit',
  unitPrice: 'Price',
  gst: 'GST%',
  dueDate: 'Due Date',
  amount: 'Amount'
};

const HEADER_ALIASES = {
  serialNumber: ['slno', 'sno', 'serialno', 'serialnumber', 'srno', 'slnumber'],
  partNumber: ['itempartno', 'itempartnumber', 'itemcode', 'itempartcode', 'partno', 'partnumber', 'partcode'],
  itemName: ['itemdescription', 'description', 'descriptionofgoods', 'itemname', 'materialdescription', 'goodsdescription'],
  hsnSac: ['hsnsac', 'hsn', 'sac', 'hsncode', 'hsnsaccode'],
  quantity: ['qty', 'quantity', 'qnty'],
  unit: ['unit', 'uom', 'unitofmeasure', 'unitofmeasurement'],
  unitPrice: ['price', 'unitprice', 'rate', 'unitrate'],
  gst: ['gst', 'gstpercent', 'gstpercentage', 'gstrate', 'tax', 'taxpercent', 'taxpercentage'],
  dueDate: ['duedate', 'deliverydate', 'expecteddeliverydate', 'requireddate'],
  amount: ['amount', 'lineamount', 'totalamount']
};

const FIELD_BY_ALIAS = new Map(
  Object.entries(HEADER_ALIASES).flatMap(([field, aliases]) => aliases.map((alias) => [alias, field]))
);

export const normalizeCustomerPOItemHeader = (value) =>
  String(value ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();

const isBlankValue = (value) => value == null || (typeof value === 'string' && value.trim() === '');

const text = (value) => {
  if (value == null) return '';
  if (value instanceof Date) return formatDate(value);
  return String(value).trim();
};

const pad = (value) => String(value).padStart(2, '0');
const formatDate = (date) => {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const validISODate = (year, month, day) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) return '';
  return `${year}-${pad(month)}-${pad(day)}`;
};

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

export const parseCustomerPOItemNumber = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (value instanceof Date || value == null) return NaN;
  const raw = String(value)
    .trim()
    .replace(/[,\s₹$]/g, '')
    .replace(/^rs\.?/i, '');
  if (!raw || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return NaN;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : NaN;
};

export const parseCustomerPOItemGST = (value) => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.endsWith('%')) return parseCustomerPOItemNumber(trimmed.slice(0, -1));
    return parseCustomerPOItemNumber(trimmed);
  }
  return parseCustomerPOItemNumber(value);
};

export const parseCustomerPOItemExcelDate = (value) => {
  if (isBlankValue(value)) return { date: '', error: '' };
  if (value instanceof Date) {
    const date = formatDate(value);
    return date ? { date, error: '' } : { date: '', error: 'Due Date must be a valid date.' };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 1 || value > 2958465) {
      return { date: '', error: 'Due Date must be a valid date.' };
    }
    const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000);
    const iso = date.toISOString().slice(0, 10);
    return isValidISODate(iso)
      ? { date: iso, error: '' }
      : { date: '', error: 'Due Date must be a valid date.' };
  }
  const raw = String(value).trim();
  if (!raw) return { date: '', error: '' };
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return isValidISODate(raw)
      ? { date: raw, error: '' }
      : { date: '', error: 'Due Date must be a valid date.' };
  }
  const ymd = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (ymd) {
    const iso = validISODate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
    return iso ? { date: iso, error: '' } : { date: '', error: 'Due Date must be a valid date.' };
  }
  const dmy = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (dmy) {
    let [, first, second, year] = dmy;
    let day;
    let month;
    if (Number(first) > 12) {
      day = Number(first);
      month = Number(second);
    } else if (Number(second) > 12) {
      month = Number(first);
      day = Number(second);
    } else {
      day = Number(first);
      month = Number(second);
    }
    const iso = validISODate(Number(year), month, day);
    return iso ? { date: iso, error: '' } : { date: '', error: 'Due Date must be a valid date.' };
  }
  const named = raw.match(/^(\d{1,2})[\s-]([A-Za-z]{3,})[\s,-]+(\d{4})$/);
  if (named && MONTHS[named[2].toLowerCase()]) {
    const iso = validISODate(Number(named[3]), MONTHS[named[2].toLowerCase()], Number(named[1]));
    return iso ? { date: iso, error: '' } : { date: '', error: 'Due Date must be a valid date.' };
  }
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const serial = Number(raw);
    if (serial > 20000 && serial < 80000) {
      const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000);
      const iso = date.toISOString().slice(0, 10);
      if (isValidISODate(iso)) return { date: iso, error: '' };
    }
  }
  return { date: '', error: 'Due Date must be a valid date.' };
};

export const findCustomerPOItemHeaderRow = (matrix = []) => {
  const scanEnd = Math.min(Array.isArray(matrix) ? matrix.length : 0, 20);
  let best = {
    rowIndex: -1,
    columnIndexes: {},
    missingColumns: CUSTOMER_PO_ITEM_EXCEL_COLUMNS,
    matchedCount: 0
  };
  for (let rowIndex = 0; rowIndex < scanEnd; rowIndex += 1) {
    const row = Array.isArray(matrix[rowIndex]) ? matrix[rowIndex] : [];
    const columnIndexes = {};
    row.forEach((cell, columnIndex) => {
      const field = FIELD_BY_ALIAS.get(normalizeCustomerPOItemHeader(cell));
      if (field && columnIndexes[field] === undefined) columnIndexes[field] = columnIndex;
    });
    const matchedCount = Object.keys(FIELD_COLUMNS).filter((field) => columnIndexes[field] !== undefined).length;
    const missingColumns = Object.entries(FIELD_COLUMNS)
      .filter(([field]) => columnIndexes[field] === undefined)
      .map(([, column]) => column);
    if (matchedCount > best.matchedCount) {
      best = { rowIndex, columnIndexes, missingColumns, matchedCount };
    }
    if (matchedCount === CUSTOMER_PO_ITEM_EXCEL_COLUMNS.length) return best;
  }
  return best;
};

const CANONICAL_UNITS = {
  nos: 'Nos', no: 'Nos', set: 'Set', pair: 'Pair', kit: 'Kit', assembly: 'Assembly',
  kg: 'Kg', g: 'g', m: 'm', mm: 'mm', l: 'L', box: 'Box', pack: 'Pack', roll: 'Roll', bundle: 'Bundle'
};

const canonicalUnit = (unit) => CANONICAL_UNITS[unit.toLowerCase()] || unit;

const validateRow = (raw) => {
  const errors = [];
  const warnings = [];
  const partNumber = text(raw.partNumber);
  const itemName = text(raw.itemName);
  const hsnSac = text(raw.hsnSac);
  const unit = text(raw.unit);

  if (!partNumber) errors.push('Item / Part No. is required.');
  if (!itemName) errors.push('Item Description is required.');

  let quantity = NaN;
  if (isBlankValue(raw.quantity)) errors.push('Qty is required.');
  else {
    quantity = parseCustomerPOItemNumber(raw.quantity);
    if (!Number.isFinite(quantity)) errors.push('Qty must be a number.');
    else if (quantity <= 0) errors.push('Qty must be greater than zero.');
  }

  if (!unit) errors.push('Unit is required.');
  else if (/[\r\n\t]/.test(unit) || unit.length > 40) errors.push('Unit must be a valid unit of measurement.');

  let unitPrice = NaN;
  if (isBlankValue(raw.unitPrice)) errors.push('Price is required.');
  else {
    unitPrice = parseCustomerPOItemNumber(raw.unitPrice);
    if (!Number.isFinite(unitPrice)) errors.push('Price must be a number.');
    else if (unitPrice < 0) errors.push('Price must be a non-negative number.');
  }

  let gst = NaN;
  if (isBlankValue(raw.gst)) errors.push('GST% is required.');
  else {
    gst = parseCustomerPOItemGST(raw.gst);
    if (!Number.isFinite(gst)) errors.push('GST% must be a number.');
    else if (gst < 0 || gst > 100) errors.push('GST% must be between 0 and 100.');
  }

  const dateResult = parseCustomerPOItemExcelDate(raw.dueDate);
  if (dateResult.error) errors.push('Due Date must be a valid date (YYYY-MM-DD or DD-MM-YYYY).');

  if (unit && !/^[\p{L}\p{N}][\p{L}\p{N} .\-\/]*$/u.test(unit)) errors.push('Unit must be a valid unit of measurement.');

  if (!isBlankValue(raw.amount)) {
    const suppliedAmount = parseCustomerPOItemNumber(raw.amount);
    if (!Number.isFinite(suppliedAmount)) errors.push('Amount must be a number when provided.');
    else if (suppliedAmount < 0) errors.push('Amount must be a non-negative number when provided.');
  }

  const validQuantity = Number.isFinite(quantity) && quantity > 0 ? quantity : '';
  const validPrice = Number.isFinite(unitPrice) && unitPrice >= 0 ? unitPrice : '';
  const amount = validQuantity !== '' && validPrice !== '' ? calculateLineAmount(validQuantity, validPrice) : 0;
  const item = {
    itemCode: '',
    partNumber,
    itemName,
    hsnSac,
    quantity: validQuantity,
    unit: canonicalUnit(unit),
    unitPrice: validPrice,
    gst: Number.isFinite(gst) ? String(gst) : '',
    dueDate: dateResult.date,
    amount,
    amountManual: false
  };
  return { item, errors, warnings };
};

const rowToValues = (row, indexes) => {
  const get = (field) => row[indexes[field]];
  const dateResult = parseCustomerPOItemExcelDate(get('dueDate'));
  const rawQuantity = get('quantity');
  const rawPrice = get('unitPrice');
  const rawGst = get('gst');
  const quantity = parseCustomerPOItemNumber(rawQuantity);
  const price = parseCustomerPOItemNumber(rawPrice);
  return {
    serialNumber: text(get('serialNumber')),
    partNumber: text(get('partNumber')),
    itemName: text(get('itemName')),
    hsnSac: text(get('hsnSac')),
    quantity: typeof rawQuantity === 'number' ? rawQuantity : text(rawQuantity),
    unit: text(get('unit')),
    unitPrice: typeof rawPrice === 'number' ? rawPrice : text(rawPrice),
    gst: typeof rawGst === 'number' ? rawGst : text(rawGst),
    dueDate: dateResult.date || text(get('dueDate')),
    amount: Number.isFinite(quantity) && Number.isFinite(price) ? calculateLineAmount(quantity, price) : text(get('amount'))
  };
};

export const parseCustomerPOItemExcelRows = (matrix = [], { sheetName = '' } = {}) => {
  if (!Array.isArray(matrix) || !matrix.length) {
    return {
      headerFound: false,
      sheetName,
      headerRowNumber: 0,
      entries: [],
      items: [],
      errors: [],
      message: 'The worksheet is empty.'
    };
  }
  const header = findCustomerPOItemHeaderRow(matrix);
  if (header.rowIndex < 0 || header.matchedCount !== CUSTOMER_PO_ITEM_EXCEL_COLUMNS.length) {
    return {
      headerFound: false,
      sheetName,
      headerRowNumber: header.rowIndex >= 0 ? header.rowIndex + 1 : 0,
      columnIndexes: header.columnIndexes,
      missingColumns: header.missingColumns,
      entries: [],
      items: [],
      errors: [],
      message: `Could not find all 10 required PO item headings in worksheet ${sheetName ? `"${sheetName}"` : ''}. Missing: ${header.missingColumns.join(', ')}.`
    };
  }

  const indexes = header.columnIndexes;
  const entries = [];
  for (let rowIndex = header.rowIndex + 1; rowIndex < matrix.length; rowIndex += 1) {
    const row = Array.isArray(matrix[rowIndex]) ? matrix[rowIndex] : [];
    if (!row.some((value) => !isBlankValue(value))) continue;
    const sourceRow = rowIndex + 1;
    const raw = Object.fromEntries(Object.entries(FIELD_COLUMNS).map(([field]) => [
      field,
      indexes[field] === undefined ? '' : row[indexes[field]]
    ]));
    const { item, errors, warnings } = validateRow(raw);
    entries.push({
      rowNumber: sourceRow,
      values: rowToValues(row, indexes),
      item,
      errors,
      warnings
    });
  }

  const errors = entries
    .filter((entry) => entry.errors.length)
    .map((entry) => ({ rowNumber: entry.rowNumber, messages: entry.errors }));
  return {
    headerFound: true,
    sheetName,
    headerRowNumber: header.rowIndex + 1,
    columnIndexes: indexes,
    missingColumns: [],
    entries,
    items: entries.map((entry) => entry.item),
    errors,
    message: entries.length ? '' : 'The worksheet has no PO item rows.'
  };
};

const sheetMatrix = (sheet) => {
  if (!sheet?.['!ref']) return [];
  const range = XLSX.utils.decode_range(sheet['!ref']);
  return XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    range: { s: { r: 0, c: 0 }, e: { r: range.e.r, c: range.e.c } },
    defval: '',
    raw: true,
    blankrows: true
  });
};

export const readCustomerPOItemExcelWorkbook = (workbook) => {
  let noRowsResult = null;
  let missingHeaderResult = null;
  for (const sheetName of workbook?.SheetNames || []) {
    const sheet = workbook.Sheets?.[sheetName];
    if (!sheet?.['!ref']) continue;
    const result = parseCustomerPOItemExcelRows(sheetMatrix(sheet), { sheetName });
    if (!result.headerFound) {
      if (!missingHeaderResult || (result.missingColumns?.length ?? 99) < (missingHeaderResult.missingColumns?.length ?? 99)) {
        missingHeaderResult = result;
      }
      continue;
    }
    if (result.entries.length) return result;
    if (!noRowsResult) noRowsResult = result;
  }
  return noRowsResult || missingHeaderResult || {
    headerFound: false,
    sheetName: '',
    headerRowNumber: 0,
    columnIndexes: {},
    missingColumns: CUSTOMER_PO_ITEM_EXCEL_COLUMNS,
    entries: [],
    items: [],
    errors: [],
    message: `Could not find all 10 required PO item headings. Missing: ${CUSTOMER_PO_ITEM_EXCEL_COLUMNS.join(', ')}.`
  };
};

export const buildCustomerPOItemImportTemplateWorkbook = () => {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([CUSTOMER_PO_ITEM_EXCEL_COLUMNS]);
  sheet['!cols'] = [8, 22, 36, 14, 10, 10, 14, 10, 14, 14].map((wch) => ({ wch }));
  XLSX.utils.book_append_sheet(workbook, sheet, 'PO Items');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['Customer Purchase Order item import'],
    ['Add one item per row below the header row in the "PO Items" worksheet.'],
    ['Required columns: Item / Part No., Item Description, Qty, Unit, Price and GST%.'],
    ['Due Date is optional; enter a valid date such as YYYY-MM-DD or DD-MM-YYYY.'],
    ['Amount is recalculated from Qty x Price when imported.'],
    ['Blank rows are ignored. Imported rows are appended to the existing PO items.']
  ]), 'Instructions');
  return workbook;
};

export const downloadCustomerPOItemImportTemplate = () => {
  XLSX.writeFile(buildCustomerPOItemImportTemplateWorkbook(), CUSTOMER_PO_ITEM_IMPORT_TEMPLATE_FILENAME);
};

export const isBlankCustomerPOItemRow = (row) => !row || !Object.entries(row).some(([field, value]) => {
  if (field === 'unit' && (value == null || value === '' || value === 'Nos')) return false;
  if (field === 'gst' && (value == null || value === '' || String(value) === '18')) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return String(value ?? '').trim() !== '';
});

export const appendImportedCustomerPOItems = (currentItems = [], importedItems = []) => {
  const existing = Array.isArray(currentItems) ? currentItems : [];
  const imported = Array.isArray(importedItems) ? importedItems : [];
  const dropBlankPlaceholder = existing.length === 1 && isBlankCustomerPOItemRow(existing[0]);
  return [...(dropBlankPlaceholder ? [] : existing), ...imported];
};

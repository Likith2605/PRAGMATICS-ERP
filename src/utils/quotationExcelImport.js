export const QUOTATION_EXCEL_COLUMNS = [
  'Item / Part No.',
  'Item Description',
  'HSN/SAC',
  'Qty',
  'Unit',
  'Price',
  'GST%',
  'Amount'
];

const normalizeHeader = (value) => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const headerAliases = {
  partNumber: ['itempartno', 'itempartnumber', 'partno', 'partnumber', 'partcode', 'drawingno', 'drawingnumber'],
  itemName: ['itemdescription', 'partdescription', 'descriptionofgoods', 'materialdescription', 'description', 'itemname'],
  hsnSac: ['hsnsac', 'hsn', 'sac'],
  quantity: ['qty', 'quantity'],
  unit: ['unit', 'uom'],
  unitPrice: ['price', 'unitprice', 'rate'],
  gst: ['gst', 'gstrate', 'gstpercentage', 'taxpercentage']
};

const columnIndexes = (headers) => {
  const normalized = headers.map(normalizeHeader);
  return Object.fromEntries(Object.entries(headerAliases).map(([field, aliases]) => [
    field,
    aliases.map((alias) => normalized.indexOf(alias)).find((index) => index >= 0) ?? -1
  ]));
};

const cell = (row, index) => index < 0 ? '' : String(row[index] ?? '').trim();
const isEmptyRow = (row) => row.every((value) => String(value ?? '').trim() === '');

export const mapQuotationExcelRows = (rows) => {
  if (!Array.isArray(rows) || rows.length < 2) {
    return { items: [], errors: [], message: 'The worksheet must include a header row and at least one item row.' };
  }

  const headerRowIndex = rows.slice(0, 20).findIndex((row) => {
    const indexes = columnIndexes(Array.isArray(row) ? row : []);
    return Object.values(indexes).some((index) => index >= 0);
  });
  if (headerRowIndex < 0) {
    return { items: [], errors: [], message: 'Could not find a quotation item header row.' };
  }

  const indexes = columnIndexes(rows[headerRowIndex]);
  const items = [];
  const errors = [];
  rows.slice(headerRowIndex + 1).forEach((row, rowIndex) => {
    if (!Array.isArray(row) || isEmptyRow(row)) return;
    const item = {
      partNumber: cell(row, indexes.partNumber),
      itemName: cell(row, indexes.itemName),
      hsnSac: cell(row, indexes.hsnSac),
      quantity: cell(row, indexes.quantity),
      unit: cell(row, indexes.unit) || 'Nos',
      unitPrice: cell(row, indexes.unitPrice),
      gst: cell(row, indexes.gst) || '18'
    };
    const rowErrors = [];
    if (item.gst && !Number.isFinite(Number(item.gst))) rowErrors.push('GST% must be numeric.');
    if (rowErrors.length) errors.push({ rowNumber: headerRowIndex + rowIndex + 2, messages: rowErrors });
    items.push(item);
  });

  if (!items.length) return { items, errors, message: 'The worksheet has no item rows.' };
  return { items, errors, message: '' };
};

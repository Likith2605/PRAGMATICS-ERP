export const normalizeQuotationItem = (item = {}, template = '') => {
  const source = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
  const legacyPartNumber = template === 'machine_equipment' &&
    !Object.prototype.hasOwnProperty.call(source, 'partNumber') &&
    !source.partNo && !source.itemPartNumber &&
    !source.drawingNo && !source.drawingNumber && !source.drawing_no;
  const partNumber = source.partNumber || source.partNo || source.itemPartNumber ||
    source.drawingNo || source.drawingNumber || source.drawing_no ||
    (legacyPartNumber ? source.itemName : '');

  return {
    ...source,
    partNumber: String(partNumber || ''),
    itemName: String(legacyPartNumber
      ? source.description || ''
      : source.itemName || source.itemDescription || source.description || '')
  };
};

export const normalizeQuotationItems = (items, template = '') =>
  Array.isArray(items) ? items.map((item) => normalizeQuotationItem(item, template)) : [];

export const buildSalesOrderRequirementItems = (lines, salesOrderRef, deliveryDate = '') =>
  (Array.isArray(lines) ? lines : []).map((line, index) => {
    const itemPartNo = String(line?.itemPartNo || '').trim();
    const sourceSalesOrderLineId = String(line?.lineId || line?.lineNumber || index + 1).trim();
    const sourceSalesOrderLineNumber = String(line?.lineNumber || index + 1).trim();
    const materialDescription = String(line?.description || line?.itemName || '').trim();

    return {
      lineId: `SO:${salesOrderRef}:LINE:${sourceSalesOrderLineNumber}`,
      itemPartNo,
      itemCode: itemPartNo ? String(line?.itemCode || itemPartNo).trim() : '',
      itemId: '',
      inventoryItemId: '',
      materialDescription,
      itemName: materialDescription,
      description: materialDescription,
      specification: String(line?.specification || line?.materialSpec || '').trim(),
      size: String(line?.size || line?.sizeDimensions || '').trim(),
      purpose: String(line?.purpose || '').trim(),
      quantity: String(Number(line?.quantity) || ''),
      unit: String(line?.unit || 'Nos').trim() || 'Nos',
      requiredDate: String(deliveryDate || '').trim(),
      remarks: '',
      sourceSalesOrderRef: salesOrderRef,
      sourceSalesOrderLineId
    };
  });

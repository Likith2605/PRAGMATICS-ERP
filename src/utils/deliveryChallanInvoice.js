const text = (value) => String(value ?? '').trim();

export const invoiceNumberOf = (invoice) => text(
  invoice?.payload?.invoiceDetails?.invoiceNumber || invoice?.invoiceNumber || invoice?.reference
);

export const findInvoiceByNumber = (invoices, value) => {
  const wanted = text(value).toLowerCase();
  return wanted && Array.isArray(invoices)
    ? invoices.find((invoice) => invoiceNumberOf(invoice).toLowerCase() === wanted) || null
    : null;
};

export const normalizeDeliveryQuantity = (value) => {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return 0;
  const numeric = typeof value === 'string' ? Number(value.trim()) : Number(value);
  return Number.isFinite(numeric) ? numeric : Number.NaN;
};

export const deliveryQuantityRow = (item = {}) => {
  const invoiceQty = normalizeDeliveryQuantity(item.invoiceQuantity ?? item.invoiceQty ?? 0);
  const previouslyDeliveredQty = normalizeDeliveryQuantity(item.prevDeliveredQty ?? item.previouslyDeliveredQty ?? 0);
  // `quantity` is the form/API field. `dispatchQty` is a computed diagnostic
  // alias and must never override the latest controlled input value.
  const dispatchQty = normalizeDeliveryQuantity(item.quantity ?? item.dispatchQty ?? 0);
  return {
    invoiceQty,
    previouslyDeliveredQty,
    remainingQty: normalizeDeliveryQuantity(invoiceQty - previouslyDeliveredQty),
    dispatchQty
  };
};

export const validateDispatchQuantity = (dispatchValue, remainingValue = Number.POSITIVE_INFINITY, enforceRemaining = true) => {
  const dispatchQty = normalizeDeliveryQuantity(dispatchValue);
  const remainingQty = normalizeDeliveryQuantity(remainingValue);
  if (!Number.isFinite(dispatchQty) || dispatchQty <= 0) {
    return { valid: false, reason: 'positive', dispatchQty, remainingQty };
  }
  if (enforceRemaining && Number.isFinite(remainingQty) && dispatchQty > remainingQty + 1e-9) {
    return { valid: false, reason: 'remaining', dispatchQty, remainingQty };
  }
  return { valid: true, reason: '', dispatchQty, remainingQty };
};

export const invoiceChallanDetails = (current = {}, invoice) => {
  const payload = invoice?.payload || invoice || {};
  const details = payload.invoiceDetails || {};
  return {
    ...current,
    invoiceRef: invoice?.reference || current.invoiceRef || '',
    invoiceNumberManual: invoiceNumberOf(invoice),
    ...(current.dispatchRequestId ? {
      challanStatus: current.challanStatus || 'Dispatched',
      salesOrderRef: String(details.salesOrderRef || current.salesOrderRef || ''),
      projectId: String(details.projectId || current.projectId || '')
    } : {}),
    ...(details.salesOrderRef ? { salesOrderRef: String(details.salesOrderRef) } : {}),
    ...(details.projectId ? { projectId: String(details.projectId) } : {})
  };
};

export const invoiceCustomerForChallan = (invoice) => {
  const payload = invoice?.payload || invoice || {};
  const customer = payload.customerDetails || {};
  const bill = payload.billTo || payload.billingAddress || customer;
  const ship = payload.shipTo || payload.shippingAddress || payload.deliveryAddress || null;
  const invoiceNumber = invoiceNumberOf(invoice);
  const billAddress = text(bill?.address);
  const shipAddress = text(ship?.address);
  return {
    invoiceNumber,
    hasShippingAddress: Boolean(shipAddress),
    customerDetails: {
      customerName: text(customer.customerName || bill?.customerName || bill?.name || customer.companyName),
      companyName: text(ship?.name || ship?.companyName || customer.companyName || bill?.companyName || bill?.name),
      address: shipAddress,
      billingAddress: billAddress,
      city: text(ship?.city),
      state: text(ship?.state),
      pinCode: text(ship?.pinCode || ship?.pincode || ship?.postalCode),
      contactNumber: text(ship?.contactNumber || ship?.phone || customer.contactNumber || bill?.contactNumber),
      email: text(ship?.email || customer.email || bill?.email),
      gstNumber: text(ship?.gstNumber || ship?.gstin || customer.gstNumber || bill?.gstNumber),
    },
    deliveryLocation: shipAddress,
    invoiceItems: Array.isArray(payload.items) ? payload.items : [],
    totals: payload.totals || {},
  };
};

export const invoiceLineToChallanItem = (line, previousQty = 0) => {
  const source = line && typeof line === 'object' ? line : {};
  const quantity = Number(source.quantity ?? source.qty ?? 0) || 0;
  return {
    ...source,
    invoiceLineId: source.lineNumber ?? source.line_number ?? source.id ?? source.lineId ?? source.line_id ?? null,
    itemCode: text(source.itemCode || source.item_code || source.code || source.partNumber || source.part_number || source.itemPartNo || source.partNo),
    itemPartNo: text(source.itemPartNo || source.item_part_no || source.partNumber || source.part_number || source.partNo || source.part_no || source.itemCode || source.item_code),
    itemName: text(source.itemName || source.item_name || source.description || source.itemDescription),
    itemDescription: text(source.itemDescription || source.description || source.itemName || source.item_name),
    drawingNo: text(source.drawingNo || source.drawingNumber || source.drawing_no),
    lotNumber: text(source.lotNumber || source.lotNo || source.lot_number || source.batchNumber || source.batch_number),
    hsnSac: text(source.hsnSac || source.hsnSacNo || source.hsn_sac || source.hsnCode || source.hsn || source.sac),
    invoiceQuantity: quantity,
    quantity: '',
    unit: text(source.unit || source.uom) || 'Nos',
    unitPrice: source.unitPrice ?? source.unit_price ?? source.rate ?? '',
    gst: source.gst ?? source.gstPercent ?? source.gst_percentage ?? source.taxPercent ?? '0',
    prevDeliveredQty: Number(previousQty) || 0,
  };
};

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
    invoiceLineId: source.id ?? source.lineId ?? source.line_id ?? source.lineNumber ?? source.line_number ?? null,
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

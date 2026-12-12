const normalizeReference = (value) => String(value || '').trim().toUpperCase();

export const getCustomerInvoiceProjectId = (invoice, salesOrders) => {
  const invoiceDetails = invoice?.payload?.invoiceDetails || {};
  const invoiceProjectId = String(invoiceDetails.projectId || '').trim();
  if (invoiceProjectId) return invoiceProjectId;

  const salesOrderRef = normalizeReference(invoiceDetails.salesOrderRef);
  if (!salesOrderRef) return '';

  const salesOrder = salesOrders.find((row) =>
    normalizeReference(row.reference) === salesOrderRef ||
    normalizeReference(row.payload?.soDetails?.soNumber) === salesOrderRef
  );
  return String(salesOrder?.payload?.soDetails?.projectId || '').trim();
};

export const getCustomerInvoiceCustomerPONumber = (invoice, salesOrders, customerPurchaseOrders) => {
  const invoicePayload = invoice?.payload || invoice || {};
  const invoiceDetails = invoicePayload.invoiceDetails || {};
  const salesOrderRef = normalizeReference(invoiceDetails.salesOrderRef || invoiceDetails.soNumber);
  const salesOrder = salesOrderRef
    ? salesOrders.find((row) =>
      normalizeReference(row.reference) === salesOrderRef ||
      normalizeReference(row.payload?.soDetails?.soNumber) === salesOrderRef
    )
    : null;
  const linkedPONumber = String(
    salesOrder?.payload?.soDetails?.customerPoNumber ||
    invoiceDetails.customerPoNumber ||
    ''
  ).trim();
  if (!linkedPONumber) return '';

  const customerPO = customerPurchaseOrders.find((record) => (
    normalizeReference(record.reference || record.poNumber || record.payload?.poDetails?.customerPoNumber) ===
    normalizeReference(linkedPONumber)
  ));
  return String(
    customerPO?.reference ||
    customerPO?.poNumber ||
    customerPO?.payload?.poDetails?.customerPoNumber ||
    ''
  ).trim();
};

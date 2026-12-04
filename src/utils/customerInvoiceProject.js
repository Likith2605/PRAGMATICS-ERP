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

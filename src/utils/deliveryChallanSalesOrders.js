import { normalizeCustomerDetails } from './customerDetails.js';

export const getDeliveryChallanSalesOrderReference = (order) =>
  String(order?.reference || order?.soNumber || order?.payload?.soDetails?.soNumber || '').trim();

export const getEligibleDeliveryChallanSalesOrders = (orders, projectId = '') => {
  const selectedProjectId = String(projectId || '').trim().toUpperCase();
  return (Array.isArray(orders) ? orders : []).filter((order) => {
    const payload = order?.payload || {};
    const status = String(order?.status || payload.soDetails?.orderStatus || '').trim().toLowerCase();
    const deleted = Boolean(order?.deleted_at || order?.deletedAt || order?.isDeleted || order?.deleted);
    const orderProjectId = String(payload.soDetails?.projectId || order?.projectId || '').trim().toUpperCase();
    const eligibleItems = Array.isArray(payload.items)
      ? payload.items.some((item) => Number(item.eligibleQuantity ?? item.quantity) > 0)
      : false;
    return getDeliveryChallanSalesOrderReference(order) &&
      !deleted &&
      status !== 'cancelled' &&
      status !== 'canceled' &&
      status !== 'closed' && eligibleItems &&
      (!selectedProjectId || orderProjectId === selectedProjectId);
  });
};

export const getDeliveryChallanSalesOrderFormData = (order) => {
  const payload = order?.payload || {};
  const details = payload.soDetails || {};
  const customer = payload.customerDetails || {};
  return {
    dcDetails: {
      salesOrderRef: getDeliveryChallanSalesOrderReference(order),
      customerPoRef: details.quotationRef || '',
      customerPoNumber: details.customerPoNumber || '',
      customerPoDate: details.customerPoDate || '',
      projectId: String(details.projectId || order?.projectId || '').trim(),
      deliveryLocation: customer.address || '',
      discount: details.discount ?? '',
      currency: details.currency || order?.currency || 'INR',
      exchangeRate: details.exchangeRate ?? '',
      taxMode: details.taxMode || 'intra',
      notes: details.notes || ''
    },
    customerDetails: Object.keys(customer).length ? normalizeCustomerDetails(customer) : null,
    companyDetails: payload.companyDetails || null,
    items: (Array.isArray(payload.items) ? payload.items : []).map((item, index) => {
      const eligibleQuantity = Number(item.eligibleQuantity ?? item.quantity) || 0;
      return {
        ...item,
        lineNumber: Number(item.lineNumber ?? item.salesOrderLineNumber) || index + 1,
        salesOrderLineNumber: Number(item.salesOrderLineNumber ?? item.lineNumber) || index + 1,
        itemPartNo: String(item.itemPartNo || item.item_part_no || item.partNumber || item.partNo || item.itemCode || item.materialCode || '').trim(),
        description: String(item.description || item.itemDescription || item.itemName || '').trim(),
        drawingNo: String(item.drawingNo || item.drawingNumber || '').trim(),
        hsnSac: String(item.hsnSac || item.hsnCode || item.hsn || '').trim(),
        orderQuantity: Number(item.orderQuantity ?? item.quantity) || 0,
        eligibleQuantity,
        quantity: eligibleQuantity
      };
    })
  };
};

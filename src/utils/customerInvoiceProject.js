const normalizeReference = (value) => String(value || '').trim().toUpperCase();

const salesOrderProject = (record) => {
  const payload = record?.payload || {};
  const details = payload.soDetails || {};
  return {
    projectId: String(details.projectId || record?.projectId || '').trim(),
    projectName: String(details.projectName || payload.projectName || payload.items?.[0]?.itemName || '').trim(),
    salesOrderNumber: String(details.soNumber || record?.reference || '').trim(),
    quotationRef: String(details.quotationRef || record?.quotationRef || '').trim(),
    customerPoNumber: String(details.customerPoNumber || record?.customerPoNumber || '').trim(),
    customerDetails: payload.customerDetails || {},
    shipTo: payload.shipTo || payload.shippingAddress || payload.deliveryAddress || null,
    items: Array.isArray(payload.items) ? payload.items : []
  };
};

const mergeProjectOption = (current = {}, project = {}) => ({
  ...current,
  ...project,
  projectName: project.projectName || current.projectName || '',
  salesOrderNumber: project.salesOrderNumber || current.salesOrderNumber || '',
  customerPoNumber: project.customerPoNumber || current.customerPoNumber || '',
  customerName: String(project.customerDetails?.customerName || project.customerName || current.customerName || '').trim(),
  companyName: String(project.customerDetails?.companyName || project.companyName || current.companyName || '').trim(),
  customerDetails: { ...(current.customerDetails || {}), ...(project.customerDetails || {}) },
  shipTo: project.shipTo || current.shipTo || null,
  items: project.items?.length ? project.items : current.items || [],
  status: project.status || current.status || 'Active'
});

const customerPOProject = (record) => {
  const payload = record?.payload || {};
  const details = payload.poDetails || {};
  const reportedProjectId = String(record?.projectId || '').trim();
  return {
    projectId: String(details.projectId || (reportedProjectId === '-' || reportedProjectId === '—' ? '' : reportedProjectId) || '').trim(),
    projectName: String(details.projectName || payload.items?.[0]?.itemName || payload.items?.[0]?.description || '').trim(),
    customerPoNumber: String(record?.reference || record?.poNumber || '').trim(),
    customerDetails: payload.customerDetails || { customerName: record?.customerName || '', companyName: record?.company || record?.customerName || '' },
    shipTo: payload.shipTo || payload.shippingAddress || null,
    items: Array.isArray(payload.items) ? payload.items : [],
    status: record?.status || 'Customer PO'
  };
};

const enquiryProject = (record) => ({
  projectId: String(record?.projectId || '').trim(),
  projectName: String(record?.projectName || record?.items?.[0]?.itemName || record?.items?.[0]?.description || '').trim(),
  customerName: String(record?.customerName || '').trim(),
  companyName: String(record?.companyName || '').trim(),
  customerDetails: record?.customerDetails || {
    customerName: record?.customerName || '', companyName: record?.companyName || '', address: record?.address || ''
  },
  items: Array.isArray(record?.items) ? record.items : [],
  status: record?.status || 'Customer Enquiry'
});

export const buildCustomerInvoiceProjectOptions = (salesOrders = [], customerPurchaseOrders = [], enquiries = []) => {
  const byProject = new Map();
  const records = [
    ...(Array.isArray(enquiries) ? enquiries.map(enquiryProject) : []),
    ...(Array.isArray(customerPurchaseOrders) ? customerPurchaseOrders.map(customerPOProject) : []),
    ...(Array.isArray(salesOrders) ? salesOrders.map((order) => ({ ...salesOrderProject(order), status: order?.status || 'Active' })) : [])
  ];
  for (const project of records) {
    if (!project.projectId) continue;
    const key = normalizeReference(project.projectId);
    byProject.set(key, mergeProjectOption(byProject.get(key), project));
  }
  return [...byProject.values()];
};

export const getCustomerInvoiceProjectData = (projectId, salesOrders = [], customerPurchaseOrders = [], enquiries = []) => {
  const key = normalizeReference(projectId);
  const orderRecord = (Array.isArray(salesOrders) ? salesOrders : []).find((record) =>
    normalizeReference(record?.payload?.soDetails?.projectId || record?.projectId) === key
  );
  const enquiry = enquiries.find((record) => normalizeReference(record?.projectId) === key);
  const projectPO = customerPurchaseOrders.find((record) =>
    normalizeReference(record?.payload?.poDetails?.projectId || (['-', '—'].includes(String(record?.projectId || '').trim()) ? '' : record?.projectId)) === key
  );
  if (!orderRecord && !enquiry && !projectPO) return null;
  const order = orderRecord ? salesOrderProject(orderRecord) : {};
  const customerPO = (Array.isArray(customerPurchaseOrders) ? customerPurchaseOrders : []).find((record) =>
    normalizeReference(record?.reference || record?.poNumber) === normalizeReference(order.customerPoNumber)
  ) || projectPO;
  const enquiryData = enquiry ? enquiryProject(enquiry) : {};
  const poData = customerPO ? customerPOProject(customerPO) : {};
  const poPayload = customerPO?.payload || {};
  return {
    ...mergeProjectOption(mergeProjectOption(enquiryData, poData), order),
    customerPoNumber: String(customerPO?.reference || customerPO?.poNumber || '').trim(),
    customerDetails: Object.keys(order.customerDetails || {}).length
      ? order.customerDetails
      : poPayload.customerDetails || enquiryData.customerDetails || {},
    shipTo: order.shipTo || poPayload.shipTo || poPayload.shippingAddress || enquiryData.shipTo || null
  };
};

export const getCustomerInvoiceProjectId = (invoice, salesOrders = []) => {
  const invoiceDetails = invoice?.payload?.invoiceDetails || invoice?.invoiceDetails || {};
  const invoiceProjectId = String(invoiceDetails.projectId || '').trim();
  if (invoiceProjectId) return invoiceProjectId;

  const salesOrderRef = normalizeReference(invoiceDetails.salesOrderRef || invoiceDetails.soNumber);
  if (!salesOrderRef) return '';

  const salesOrder = salesOrders.find((row) =>
    normalizeReference(row.reference) === salesOrderRef ||
    normalizeReference(row.payload?.soDetails?.soNumber) === salesOrderRef
  );
  return String(salesOrder?.payload?.soDetails?.projectId || salesOrder?.projectId || '').trim();
};

export const getCustomerInvoiceCustomerPONumber = (invoice, salesOrders = [], customerPurchaseOrders = []) => {
  const invoicePayload = invoice?.payload || invoice || {};
  const invoiceDetails = invoicePayload.invoiceDetails || {};
  const salesOrderRef = normalizeReference(invoiceDetails.salesOrderRef || invoiceDetails.soNumber);
  const salesOrder = salesOrderRef
    ? salesOrders.find((row) =>
      normalizeReference(row.reference) === salesOrderRef ||
      normalizeReference(row.payload?.soDetails?.soNumber) === salesOrderRef
    )
    : null;
  const manuallySavedPONumber = String(invoiceDetails.customerPoNumber || '').trim();
  if (manuallySavedPONumber) return manuallySavedPONumber;
  const linkedPONumber = String(
    salesOrder?.payload?.soDetails?.customerPoNumber ||
    salesOrder?.customerPoNumber ||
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

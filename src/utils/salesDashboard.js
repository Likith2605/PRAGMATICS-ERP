const value = (...values) => values.find((candidate) => candidate !== null && candidate !== undefined && String(candidate).trim() !== '');
const text = (input) => String(input ?? '').trim();
const payloadOf = (record) => record?.payload && typeof record.payload === 'object' ? record.payload : {};
const customerOf = (record, payload) => value(
  record?.company,
  record?.companyName,
  record?.customerName,
  payload.customerDetails?.companyName,
  payload.customerDetails?.customerName
) || '';

const createRecord = (record, kind, details, options = {}) => {
  const payload = payloadOf(record);
  return {
    kind,
    reference: text(value(record?.reference, options.reference, record?.projectId)),
    projectId: text(value(record?.projectId, options.projectId, payload.projectId)),
    customer: text(customerOf(record, payload)),
    date: text(value(record?.date, options.date, record?.requestedDate)),
    status: text(value(record?.status, record?.balanceStatus, options.status, details.status)),
    amount: text(value(record?.total, options.amount)),
    payload,
    path: options.path,
    state: options.state
  };
};

export const buildSalesDashboardRecords = ({
  enquiries = [],
  quotations = [],
  customerPOs = [],
  salesOrders = [],
  deliveryChallans = [],
  customerInvoices = []
} = {}) => ({
  enquiries: enquiries.map((record) => {
    const payload = record || {};
    return createRecord(record, 'Customer Enquiry', payload, {
      reference: record?.enquiryNumber || record?.projectId,
      projectId: record?.projectId,
      date: record?.requestedDate,
      path: record?.projectId ? `/project-request/${encodeURIComponent(record.projectId)}` : '/project-request',
      state: {}
    });
  }),
  quotations: quotations.map((record) => {
    const payload = payloadOf(record);
    const details = payload.quotationDetails || {};
    return createRecord(record, 'Sales Quotation', details, {
      reference: record?.reference || details.quotationNumber,
      projectId: record?.projectId || details.projectId,
      date: record?.date || details.quotationDate,
      status: record?.balanceStatus || payload.balanceStatus,
      path: '/quotation/preview',
      state: { quotation: payload }
    });
  }),
  customerPOs: customerPOs.map((record) => {
    const payload = payloadOf(record);
    const details = payload.poDetails || {};
    return createRecord(record, 'Customer Purchase Order', details, {
      reference: record?.reference || details.customerPoNumber,
      projectId: record?.projectId || details.projectId,
      date: record?.date || details.customerPoDate,
      status: record?.status || details.poStatus,
      path: '/customer-purchase-order',
      state: { viewPO: payload }
    });
  }),
  salesOrders: salesOrders.map((record) => {
    const payload = payloadOf(record);
    const details = payload.soDetails || {};
    return createRecord(record, 'Sales Order', details, {
      reference: record?.reference || details.soNumber,
      projectId: record?.projectId || details.projectId,
      date: record?.date || details.soDate,
      status: record?.status || details.orderStatus,
      path: '/sales-order',
      state: { viewOrder: payload }
    });
  }),
  deliveryChallans: deliveryChallans.map((record) => {
    const payload = payloadOf(record);
    const details = payload.dcDetails || payload.challanDetails || {};
    return createRecord(record, 'Delivery Challan', details, {
      reference: record?.reference || details.dcNumber || details.challanNumber,
      projectId: record?.projectId || details.projectId,
      date: details.dispatchDate || record?.date || details.dcDate || details.challanDate,
      status: record?.status || details.challanStatus,
      path: null,
      state: null
    });
  }),
  customerInvoices: customerInvoices.map((record) => {
    const payload = payloadOf(record);
    const details = payload.invoiceDetails || {};
    return createRecord(record, 'Customer Invoice', details, {
      reference: record?.reference || details.invoiceNumber,
      projectId: record?.projectId || details.projectId,
      date: record?.date || details.invoiceDate,
      status: record?.status || details.paymentStatus,
      path: '/customer-invoice',
      state: { viewInvoice: payload }
    });
  })
});

const asDay = (date) => {
  const parsed = text(date);
  return parsed.length >= 10 ? parsed.slice(0, 10) : '';
};

export const filterSalesDashboardRecords = (records, filters = {}) => {
  const search = text(filters.search).toLocaleLowerCase();
  const status = text(filters.status).toLocaleLowerCase();
  const from = asDay(filters.from);
  const to = asDay(filters.to);

  return records.filter((record) => {
    if (search && ![record.projectId, record.customer, record.reference].some((field) => text(field).toLocaleLowerCase().includes(search))) return false;
    if (status && text(record.status).toLocaleLowerCase() !== status) return false;
    const day = asDay(record.date);
    if (from && (!day || day < from)) return false;
    if (to && (!day || day > to)) return false;
    return true;
  });
};

const normalizeReference = (reference) => text(reference).toLocaleUpperCase();
const isUnbilledChallan = (challan, invoices) => {
  const challanNumber = normalizeReference(challan.reference);
  if (!challanNumber || text(challan.status).toLocaleLowerCase() !== 'dispatched') return false;
  return !invoices.some((invoice) =>
    normalizeReference(invoice.payload?.invoiceDetails?.dcRef) === challanNumber
  );
};

export const getSalesDashboardSummary = (records) => ({
  enquiries: records.enquiries.length,
  pendingQuotations: records.quotations.filter((record) => record.status === 'Pending').length,
  customerPOs: records.customerPOs.filter((record) => record.status === 'Received').length,
  salesOrders: records.salesOrders.length,
  pendingDispatch: records.salesOrders.filter((record) => record.status === 'Ready for Dispatch').length,
  pendingInvoices: records.deliveryChallans.filter((challan) => isUnbilledChallan(challan, records.customerInvoices)).length
});

export const getSalesDashboardPendingActions = (records) => [
  ...records.quotations.filter((record) => record.status === 'Pending').map((record) => ({ ...record, actionLabel: 'Follow up' })),
  ...records.customerPOs.filter((record) => record.status === 'Received').map((record) => ({ ...record, actionLabel: 'Process' })),
  ...records.salesOrders.filter((record) => record.status === 'Ready for Dispatch').map((record) => ({ ...record, actionLabel: 'Dispatch' })),
  ...records.deliveryChallans.filter((challan) => Array.isArray(challan.payload?.items) && isUnbilledChallan(challan, records.customerInvoices)).map((record) => ({
    ...record,
    path: '/customer-invoice',
    state: { fromDeliveryChallan: true, deliveryChallan: record.payload },
    actionLabel: 'Create invoice'
  }))
].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));

export const getSalesDashboardActivities = (records) => Object.values(records)
  .flat()
  .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));

export const getSalesDashboardStatuses = (records) => [...new Set(
  Object.values(records).flat().map((record) => text(record.status)).filter(Boolean)
)].sort((a, b) => a.localeCompare(b));

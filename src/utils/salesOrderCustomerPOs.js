const normalize = (value) => String(value || '').trim().toLowerCase();

const projectIdOf = (record, detailKey) => {
  const candidates = [record?.projectId, record?.payload?.[detailKey]?.projectId];
  return candidates.find((value) => {
    const normalized = normalize(value);
    return normalized && normalized !== '-';
  }) || '';
};

const customerDetailsOf = (record) => {
  const details = record?.payload?.customerDetails || record?.customerDetails || {};
  return {
    customerName: details.customerName || record?.customerName || '',
    companyName: details.companyName || record?.company || '',
    gstNumber: details.gstNumber || details.gstin || record?.gstNumber || record?.gstin || '',
    customerCode: details.customerCode || details.customerId || record?.customerCode || ''
  };
};

const customerKey = (details) => normalize(details?.customerName || details?.companyName);

const normalizedIdentifier = (value) => normalize(value).replace(/[^a-z0-9]/g, '');

export const sameCustomer = (left = {}, right = {}) => {
  const leftGST = normalizedIdentifier(left.gstNumber || left.gstin);
  const rightGST = normalizedIdentifier(right.gstNumber || right.gstin);
  if (leftGST && rightGST) return leftGST === rightGST;

  const leftCode = normalize(left.customerCode || left.customerId);
  const rightCode = normalize(right.customerCode || right.customerId);
  if (leftCode && rightCode) return leftCode === rightCode;

  const leftCompany = normalize(left.companyName);
  const rightCompany = normalize(right.companyName);
  if (leftCompany && rightCompany) return leftCompany === rightCompany;

  const leftName = normalize(left.customerName);
  const rightName = normalize(right.customerName);
  if (leftName && rightName) return leftName === rightName;

  return customerKey(left) !== '' && customerKey(left) === customerKey(right);
};

const isUnavailable = (record) => {
  const status = record?.status || record?.payload?.poDetails?.poStatus || '';
  return /^(converted|cancelled|canceled)\b/i.test(String(status).trim());
};

const isUnavailableQuotation = (record) => {
  const status = record?.balanceStatus || record?.payload?.balanceStatus || '';
  return /^(converted|invoiced)\b/i.test(String(status).trim());
};

export const findEligibleCustomerPurchaseOrders = ({
  projectId,
  currentCustomerDetails,
  salesOrders = [],
  customerPurchaseOrders = []
}) => {
  const selectedProjectId = normalize(projectId);
  if (!selectedProjectId) return [];

  const projectSalesOrders = salesOrders.filter((order) => (
    normalize(projectIdOf(order, 'soDetails')) === selectedProjectId
  ));
  const projectPurchaseOrders = customerPurchaseOrders.filter((record) => (
    normalize(projectIdOf(record, 'poDetails')) === selectedProjectId && !isUnavailable(record)
  ));
  const projectCustomers = [];
  [...projectSalesOrders, ...projectPurchaseOrders].forEach((record) => {
    const details = customerDetailsOf(record);
    if (customerKey(details) && !projectCustomers.some((candidate) => sameCustomer(candidate, details))) {
      projectCustomers.push(details);
    }
  });
  const selectedCustomer = customerKey(currentCustomerDetails)
    ? projectCustomers.find((candidate) => sameCustomer(candidate, currentCustomerDetails))
    : projectCustomers.length === 1 ? projectCustomers[0] : null;
  if (!selectedCustomer) return [];

  const alreadyLinkedPOs = new Set(projectSalesOrders
    .map((order) => normalize(order?.payload?.soDetails?.customerPoNumber))
    .filter(Boolean));
  const seen = new Set();

  return projectPurchaseOrders.filter((record) => {
    const reference = String(record?.reference || record?.poNumber || '').trim();
    const key = normalize(reference);
    if (!key || seen.has(key)) return false;
    if (alreadyLinkedPOs.has(key)) return false;
    if (!sameCustomer(selectedCustomer, customerDetailsOf(record))) return false;
    seen.add(key);
    return true;
  });
};

export const findQuotationLinkedToCustomerPO = ({ customerPO, projectId, quotations = [] }) => {
  const poPayload = customerPO?.payload || {};
  const poDetails = poPayload.poDetails || {};
  const poProjectId = normalize(poDetails.projectId || customerPO?.projectId);
  const selectedProjectId = normalize(projectId || poProjectId);
  const poReference = normalize(poDetails.quotationRef || customerPO?.quotationRef);
  if (!poProjectId || poProjectId !== selectedProjectId || !poReference || poReference === '-') return null;

  const poCustomer = customerDetailsOf(customerPO);
  return quotations.find((quotation) => {
    const quotationReference = normalize(
      quotation?.reference || quotation?.payload?.quotationDetails?.quotationNumber
    );
    return quotationReference === poReference
      && normalize(projectIdOf(quotation, 'quotationDetails')) === poProjectId
      && !isUnavailableQuotation(quotation)
      && sameCustomer(poCustomer, customerDetailsOf(quotation));
  }) || null;
};

export const resolveCustomerPOSelection = ({ customerPO, projectId, quotations = [] }) => {
  if (!customerPO) return null;
  const payload = customerPO.payload || {};
  const poDetails = payload.poDetails || {};
  const reference = String(customerPO.reference || customerPO.poNumber || poDetails.customerPoNumber || '').trim();
  if (!reference) return null;

  const linkedQuotation = findQuotationLinkedToCustomerPO({ customerPO, projectId, quotations });
  const quotationRef = linkedQuotation?.reference || '';
  const selectedRecord = {
    ...payload,
    ...customerPO,
    poDetails: {
      ...poDetails,
      customerPoNumber: reference,
      customerPoDate: poDetails.customerPoDate || customerPO.date || '',
      quotationRef,
      projectId: poDetails.projectId || customerPO.projectId || projectId
    }
  };
  return {
    customerPO: selectedRecord,
    customerPoNumber: reference,
    customerPoDate: selectedRecord.poDetails.customerPoDate,
    quotationRef,
    linkedQuotation
  };
};

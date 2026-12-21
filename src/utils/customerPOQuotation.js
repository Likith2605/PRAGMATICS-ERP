const normalize = (value) => String(value ?? '').trim().toLowerCase();
const text = (value) => String(value ?? '').trim();
const customerIdentity = (details = {}) => ({
  id: normalize(details.customerId || details.customer_id),
  code: normalize(details.customerCode || details.customer_code),
  customerName: normalize(details.customerName || details.contactPerson || details.contact_person),
  companyName: normalize(details.companyName || details.company_name)
});

export const isEligibleCustomerPOQuotation = (quotation) => {
  const status = String(quotation?.balanceStatus || quotation?.payload?.balanceStatus || '').trim();
  return !/^(converted|invoiced)\b/i.test(status);
};

export const isCustomerPOQuotationForProject = (quotation, projectId, projectCustomer = {}) => {
  const targetProjectId = normalize(projectId);
  const linkedProjectId = quotation?.payload?.quotationDetails?.projectId || quotation?.projectId;
  if (!targetProjectId || normalize(linkedProjectId) !== targetProjectId) return false;

  const quoteCustomer = customerIdentity(quotation?.payload?.customerDetails);
  const projectIdentity = customerIdentity(projectCustomer);
  if (quoteCustomer.id && projectIdentity.id) return quoteCustomer.id === projectIdentity.id;
  if (quoteCustomer.code && projectIdentity.code) return quoteCustomer.code === projectIdentity.code;

  if (quoteCustomer.companyName && projectIdentity.companyName &&
    quoteCustomer.companyName !== projectIdentity.companyName) return false;
  if (quoteCustomer.customerName && projectIdentity.customerName &&
    quoteCustomer.customerName !== projectIdentity.customerName) return false;
  return true;
};

export const getEligibleQuotationsForProject = (quotations, projectId, projectCustomer = {}) => {
  const targetProjectId = normalize(projectId);
  if (!targetProjectId || !Array.isArray(quotations)) return [];

  return quotations.filter((quotation) => {
    return isCustomerPOQuotationForProject(quotation, targetProjectId, projectCustomer) &&
      isEligibleCustomerPOQuotation(quotation);
  });
};

export const resolveCustomerPOQuotation = (quotations, projectId, preferredReference = '', projectCustomer = {}) => {
  const projectQuotations = Array.isArray(quotations)
    ? quotations.filter((quotation) => {
      const linkedProjectId = quotation?.payload?.quotationDetails?.projectId || quotation?.projectId;
      return normalize(linkedProjectId) === normalize(projectId);
    })
    : [];
  const eligible = getEligibleQuotationsForProject(quotations, projectId, projectCustomer);
  const preferred = normalize(preferredReference);
  if (preferred) {
    const match = eligible.find((quotation) => normalize(
      quotation?.reference || quotation?.payload?.quotationDetails?.quotationNumber
    ) === preferred);
    if (match) return { status: 'selected', quotation: match };
  }
  if (eligible.length === 1) return { status: 'selected', quotation: eligible[0] };
  if (eligible.length > 1) return { status: 'ambiguous', quotations: eligible };
  if (projectQuotations.some(isEligibleCustomerPOQuotation)) {
    return { status: 'customer-mismatch', quotations: projectQuotations };
  }
  return { status: 'none', quotations: [] };
};

export const getCustomerPOQuotationCustomerDetails = (quotation, linkedCustomer = {}) => {
  const payload = quotation?.payload || quotation || {};
  const saved = payload.customerDetails && typeof payload.customerDetails === 'object'
    ? payload.customerDetails
    : {};
  const linked = linkedCustomer && typeof linkedCustomer === 'object'
    ? linkedCustomer
    : {};
  const savedPhone = saved.contactNumber || saved.phone || '';
  const linkedPhone = linked.contactNumber || linked.phone || '';
  const savedBilling = saved.billingAddress || saved.billing_address || '';
  const linkedBilling = linked.billingAddress || linked.billing_address || '';
  const savedShipping = saved.shippingAddress || saved.shipping_address || saved.address || '';
  const linkedShipping = linked.shippingAddress || linked.shipping_address || linked.address || '';

  return {
    ...linked,
    ...saved,
    customerId: text(saved.customerId || saved.customer_id || linked.customerId || linked.id),
    customerCode: text(saved.customerCode || saved.customer_code || linked.customerCode || linked.customer_code),
    customerName: text(saved.customerName || saved.contactPerson || linked.customerName || linked.contactPerson),
    companyName: text(saved.companyName || linked.companyName),
    billingAddress: text(savedBilling || linkedBilling),
    shippingAddress: text(savedShipping || linkedShipping),
    address: text(savedShipping || linkedShipping),
    contactNumber: text(savedPhone || linkedPhone),
    phone: text(savedPhone || linkedPhone),
    email: text(saved.email || linked.email),
    gstNumber: text(saved.gstNumber || saved.gstin || linked.gstNumber || linked.gstin),
    country: text(saved.country || linked.country),
    countryCode: text(saved.countryCode || saved.country_code || linked.countryCode || linked.country_code),
    nationalNumber: text(saved.nationalNumber || saved.national_number || linked.nationalNumber || linked.national_number),
    countryIso: text(saved.countryIso || saved.country_iso || linked.countryIso || linked.country_iso),
    state: text(saved.state || linked.state)
  };
};

export const hasCustomerPOCustomerData = (details = {}) =>
  [
    details.customerName,
    details.companyName,
    details.customerId,
    details.billingAddress,
    details.shippingAddress,
    details.address,
    details.country,
    details.state,
    details.contactNumber,
    details.phone,
    details.email,
    details.gstNumber
  ].some((value) => text(value));

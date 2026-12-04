import { getStateFromGstin } from '../constants/gstStateCodes.js';

export const EMPTY_CUSTOMER_DETAILS = Object.freeze({
  customerName: '',
  companyName: '',
  address: '',
  contactNumber: '',
  email: '',
  gstNumber: '',
  state: ''
});

export const normalizeCustomerDetails = (details = {}, defaults = EMPTY_CUSTOMER_DETAILS) => {
  const source = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
  const fallback = defaults && typeof defaults === 'object' ? defaults : EMPTY_CUSTOMER_DETAILS;
  const gstNumber = source.gstNumber || source.gstin || fallback.gstNumber || fallback.gstin || '';

  return {
    ...fallback,
    ...source,
    customerName: source.customerName || fallback.customerName || '',
    companyName: source.companyName || fallback.companyName || '',
    address: source.address || fallback.address || '',
    contactNumber: source.contactNumber || source.phone || fallback.contactNumber || fallback.phone || '',
    email: source.email || fallback.email || '',
    gstNumber,
    state: source.state || fallback.state || getStateFromGstin(gstNumber)
  };
};

export const getQuotationCustomerDetailsFromEnquiry = (enquiry = {}) => {
  const source = enquiry.customerDetails || {};
  return normalizeCustomerDetails({
    ...source,
    customerName: source.customerName || enquiry.customerName || '',
    companyName: source.companyName || enquiry.companyName || '',
    address: source.address || enquiry.address || '',
    contactNumber: source.contactNumber || source.phone || enquiry.contactNumber || enquiry.phone || '',
    email: source.email || enquiry.email || '',
    gstNumber: source.gstNumber || source.gstin || enquiry.gstNumber || enquiry.gstin || '',
    state: source.state || enquiry.state || ''
  });
};

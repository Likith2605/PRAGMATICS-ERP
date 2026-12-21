import { getStateFromGstin } from '../constants/gstStateCodes.js';
import { formatCustomerPhone, normalizeCustomerPhone } from '../../shared/customerPhone.js';

export const EMPTY_CUSTOMER_DETAILS = Object.freeze({
  customerName: '',
  companyName: '',
  address: '',
  contactNumber: '',
  countryCode: '',
  nationalNumber: '',
  countryIso: '',
  email: '',
  gstNumber: '',
  state: ''
});

export const normalizeCustomerDetails = (details = {}, defaults = EMPTY_CUSTOMER_DETAILS) => {
  const source = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
  const fallback = defaults && typeof defaults === 'object' ? defaults : EMPTY_CUSTOMER_DETAILS;
  const gstNumber = source.gstNumber || source.gstin || fallback.gstNumber || fallback.gstin || '';
  const phone = normalizeCustomerPhone({
    ...source,
    countryCode: source.countryCode || source.country_code || fallback.countryCode,
    nationalNumber: source.nationalNumber || source.national_number || fallback.nationalNumber,
    countryIso: source.countryIso || source.country_iso || fallback.countryIso,
    phone: source.contactNumber || source.phone || fallback.contactNumber || fallback.phone
  });

  return {
    ...fallback,
    ...source,
    customerName: source.customerName || fallback.customerName || '',
    companyName: source.companyName || fallback.companyName || '',
    address: source.address || fallback.address || '',
    contactNumber: formatCustomerPhone(phone),
    countryCode: phone.countryCode,
    nationalNumber: phone.nationalNumber,
    countryIso: phone.countryIso,
    phone: phone.phone,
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
    countryCode: source.countryCode || source.country_code || enquiry.countryCode || enquiry.country_code || '',
    nationalNumber: source.nationalNumber || source.national_number || enquiry.nationalNumber || enquiry.national_number || '',
    countryIso: source.countryIso || source.country_iso || enquiry.countryIso || enquiry.country_iso || '',
    email: source.email || enquiry.email || '',
    gstNumber: source.gstNumber || source.gstin || enquiry.gstNumber || enquiry.gstin || '',
    state: source.state || enquiry.state || ''
  });
};

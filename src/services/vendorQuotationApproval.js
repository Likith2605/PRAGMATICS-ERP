import { updateProcurementRecord } from './procurementIntakeApi.js';

const quotationIdentity = (quotation) => {
  const quotationNumber = String(quotation?.quotationNumber || '').trim();
  const version = Number(quotation?.version);
  if (!quotationNumber || !Number.isInteger(version) || version < 1) {
    throw new Error('A saved Vendor Quotation and its current version are required.');
  }
  return { quotationNumber, version };
};

export const approveVendorQuotation = (quotation) => {
  const { quotationNumber, version } = quotationIdentity(quotation);
  return updateProcurementRecord('vendorQuotation', quotationNumber, { status: 'Approved' }, version);
};

export const rejectVendorQuotation = (quotation, rejectionReason) => {
  const { quotationNumber, version } = quotationIdentity(quotation);
  const reason = String(rejectionReason || '').trim();
  if (!reason) throw new Error('A rejection reason is required.');
  return updateProcurementRecord('vendorQuotation', quotationNumber, {
    status: 'Rejected',
    rejectionReason: reason
  }, version);
};

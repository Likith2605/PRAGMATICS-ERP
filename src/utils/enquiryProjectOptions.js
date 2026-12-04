import { getQuotationCustomerDetailsFromEnquiry } from './customerDetails.js';

const text = (value) => String(value ?? '').trim();
const projectKey = (value) => text(value).toUpperCase();

const isDeleted = (enquiry) => Boolean(
  enquiry?.deletedAt || enquiry?.deleted_at || enquiry?.isDeleted === true
);

const isCancelled = (enquiry) => [
  enquiry?.status,
  enquiry?.enquiryStatus
].some((status) => /^(cancelled|canceled)\b/i.test(text(status)));

export const buildEnquiryProjectOptions = (enquiries) => {
  const options = new Map();
  for (const enquiry of Array.isArray(enquiries) ? enquiries : []) {
    if (!enquiry || isDeleted(enquiry) || isCancelled(enquiry)) continue;

    const projectId = text(enquiry.projectId);
    if (!projectId) continue;

    const key = projectKey(projectId);
    if (options.has(key)) continue;

    options.set(key, {
      projectId,
      customerDetails: getQuotationCustomerDetailsFromEnquiry(enquiry),
      items: Array.isArray(enquiry.items) ? enquiry.items : [],
      status: text(enquiry.status) || 'Customer Enquiry'
    });
  }
  return Array.from(options.values());
};

export const searchEnquiryProjectOptions = (options, query) => {
  const projectOptions = Array.isArray(options) ? options : [];
  const searchTerm = projectKey(query);
  return projectOptions
    .filter((option) => !searchTerm || projectKey(option?.projectId).includes(searchTerm))
    .slice(0, 50);
};

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { getQuotationCustomerDetailsFromEnquiry } from '../src/utils/customerDetails.js';
import { GST_STATE_CODES } from '../src/constants/gstStateCodes.js';

const projectRequestPage = await readFile(new URL('../src/pages/ProjectRequestPage.jsx', import.meta.url), 'utf8');
const quotationPage = await readFile(new URL('../src/pages/QuotationPage.jsx', import.meta.url), 'utf8');
const quotationForm = await readFile(new URL('../src/components/QuotationForm.jsx', import.meta.url), 'utf8');
const projectTracker = await readFile(new URL('../src/utils/projectTracker.js', import.meta.url), 'utf8');

const customerDetails = getQuotationCustomerDetailsFromEnquiry({
  projectId: 'PE-2627-0001',
  customerName: 'Example Customer',
  phone: '9876543210',
  gstin: '29ABCDE1234F1Z5'
});

assert.equal(customerDetails.contactNumber, '9876543210');
assert.equal(customerDetails.gstNumber, '29ABCDE1234F1Z5');
assert.equal(customerDetails.state, 'Karnataka (29)');
assert.equal(Object.keys(GST_STATE_CODES).length, 37);
assert.equal(getQuotationCustomerDetailsFromEnquiry({ phone: '123', gstin: '27ABCDE1234F1Z5' }).state, 'Maharashtra (27)');
assert.equal(getQuotationCustomerDetailsFromEnquiry({ state: 'Tamil Nadu', gstin: '29ABCDE1234F1Z5' }).state, 'Tamil Nadu');
assert.equal(getQuotationCustomerDetailsFromEnquiry({ phone: '123' }).state, '');

assert.match(projectRequestPage, /projectDetails:\s*\{\s*\.\.\.project\s*\}/);
assert.match(quotationPage, /enquiryDetails: prj/);
assert.match(quotationPage, /getQuotationCustomerDetailsFromEnquiry\(prj\)/);
assert.match(quotationForm, /normalizeCustomerDetails\(initialData\.customerDetails,\s*previous\)/);
assert.match(quotationForm, /handleProjectLookup\(initialData\.quotationDetails\.projectId,\s*\{/);
assert.match(quotationForm, /items: initialData\.enquiryDetails\?\.items \|\| initialData\.items \|\| \[\]/);
assert.match(projectTracker, /getStateFromGstin\(enriched\.gstNumber/);

console.log('PASS Enquiry phone/GSTIN are normalized into quotation contact, GST, and state fields');

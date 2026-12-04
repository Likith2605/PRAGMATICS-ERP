import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { listEnquiries } from '../src/services/enquiryApi.js';
import {
  buildEnquiryProjectOptions,
  searchEnquiryProjectOptions
} from '../src/utils/enquiryProjectOptions.js';

const drawingItem = {
  itemName: 'Housing',
  materialSpec: 'Aluminium',
  quantity: 2,
  unit: 'Nos',
  drawingNo: 'DWG-001',
  drawingFileId: 'file-001',
  drawingFileName: 'housing.pdf'
};
const enquiries = [
  {
    projectId: 'PE-2601-0001',
    status: 'Open',
    customerName: 'A. Customer',
    companyName: 'Example Industries',
    customerDetails: {
      customerName: 'A. Customer',
      companyName: 'Example Industries',
      address: '1 Example Road',
      contactNumber: '9876543210',
      email: 'customer@example.test',
      gstin: '29ABCDE1234F1Z5'
    },
    items: [drawingItem]
  },
  {
    projectId: 'pe-2601-0001',
    status: 'Open',
    customerDetails: { companyName: 'Duplicate should not replace first' }
  },
  { projectId: 'PE-CANCELLED', status: 'Cancelled' },
  { projectId: 'PE-CANCELED', enquiryStatus: 'Canceled by user' },
  { projectId: 'PE-DELETED', deletedAt: '2026-01-01T00:00:00.000Z' },
  { projectId: 'PE-IS-DELETED', isDeleted: true },
  { projectId: '   ', status: 'Open' }
];

const options = buildEnquiryProjectOptions(enquiries);
assert.deepEqual(options.map((option) => option.projectId), ['PE-2601-0001']);
assert.equal(options[0].customerDetails.customerName, 'A. Customer');
assert.equal(options[0].customerDetails.companyName, 'Example Industries');
assert.equal(options[0].customerDetails.address, '1 Example Road');
assert.equal(options[0].customerDetails.contactNumber, '9876543210');
assert.equal(options[0].customerDetails.email, 'customer@example.test');
assert.equal(options[0].customerDetails.gstNumber, '29ABCDE1234F1Z5');
assert.equal(options[0].customerDetails.state, 'Karnataka (29)');
assert.deepEqual(options[0].items, [drawingItem]);
assert.deepEqual(searchEnquiryProjectOptions(options, 'pe-2601'), options);
assert.deepEqual(searchEnquiryProjectOptions(options, 'missing'), []);

const originalFetch = globalThis.fetch;
const originalLocalStorage = globalThis.localStorage;
try {
  globalThis.localStorage = { getItem: () => null };
  let requestedUrl = '';
  globalThis.fetch = async (url) => {
    requestedUrl = url;
    return { ok: true, json: async () => ({ records: enquiries }) };
  };
  const apiRecords = await listEnquiries();
  assert.match(requestedUrl, /\/api\/enquiries$/);
  assert.deepEqual(buildEnquiryProjectOptions(apiRecords).map((option) => option.projectId), ['PE-2601-0001']);

  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    json: async () => ({ error: 'Customer Enquiry service unavailable' })
  });
  await assert.rejects(listEnquiries(), /Customer Enquiry service unavailable/);
} finally {
  globalThis.fetch = originalFetch;
  if (originalLocalStorage === undefined) delete globalThis.localStorage;
  else globalThis.localStorage = originalLocalStorage;
}

const [autocomplete, quotationForm, enquiryApi, enquiryRoutes, projectOptionsHelper] = await Promise.all([
  readFile(new URL('../src/components/ProjectIdAutocomplete.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/components/QuotationForm.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/services/enquiryApi.js', import.meta.url), 'utf8'),
  readFile(new URL('../server/enquiryRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/utils/enquiryProjectOptions.js', import.meta.url), 'utf8')
]);

assert.match(quotationForm, /source="customerEnquiries"/);
assert.doesNotMatch(quotationForm, /getFullProjectData|salesOrderApi/);
assert.match(quotationForm, /onChange={handleProjectIdChange}/);
assert.match(autocomplete, /listEnquiries\(\)/);
assert.match(autocomplete, /buildEnquiryProjectOptions\(records\)/);
assert.match(autocomplete, /searchEnquiryProjectOptions\(allProjects, value\)/);
assert.match(autocomplete, /customerDetails: project\.customerDetails, items: project\.items/);
assert.match(autocomplete, /setProjectLoadError\(error\?\.message/);
assert.match(autocomplete, /role="alert"/);
assert.match(autocomplete, /No Customer Enquiry Project IDs available/);
assert.match(autocomplete, /type="text"/);
assert.match(enquiryApi, /request\('\/enquiries'\)/);
assert.match(enquiryRoutes, /const KEY = 'projectRequests'/);
assert.match(enquiryRoutes, /FROM module_records WHERE storage_key=\$1 ORDER BY updated_at DESC, record_id/);
assert.match(enquiryRoutes, /projectId: row\.record_id/);
assert.doesNotMatch(autocomplete, /listSalesOrders|indexedDB/);
assert.doesNotMatch(projectOptionsHelper, /localStorage|indexedDB|salesOrder/);

console.log('Quotation Project ID lookup uses PostgreSQL Customer Enquiries and preserves enquiry details.');

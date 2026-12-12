import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [page, service, routes, migration, app] = await Promise.all([
  readFile('src/pages/VyavasthaComplaintsPage.jsx', 'utf8'),
  readFile('src/services/vyavasthaComplaintApi.js', 'utf8'),
  readFile('server/vyavasthaRoutes.js', 'utf8'),
  readFile('migrations/081_vyavastha_complaints.sql', 'utf8'),
  readFile('src/App.jsx', 'utf8')
]);

assert.match(page, /Complaint List/);
assert.match(page, /Add New Complaint/);
assert.match(page, /Root Cause Analysis/);
assert.match(page, /Additional Complaint Fields/);
assert.match(page, /Customer Complaint Attachment/);
assert.match(page, /Drawing Attachment/);
assert.match(service, /listComplaints/);
assert.match(service, /createComplaint/);
assert.match(service, /getComplaintAttachment/);
assert.match(routes, /router\.post\('\/complaints'/);
assert.match(routes, /router\.put\('\/complaints\/:id'/);
assert.match(routes, /Rejected quantity cannot exceed lot quantity/);
assert.match(routes, /vyavastha_complaint_attachments/);
assert.match(migration, /vyavastha_complaint_custom_fields/);
assert.match(migration, /vyavastha_complaint_attachments/);
assert.match(app, /VyavasthaComplaintsPage/);

console.log('Vyavastha complaints implementation checks passed.');

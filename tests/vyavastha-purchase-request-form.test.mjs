import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const page = readFileSync(join(root, 'src/pages/VyavasthaPurchaseRequestsPage.jsx'), 'utf8');
const route = readFileSync(join(root, 'server/vyavasthaRoutes.js'), 'utf8');
const masterRoute = readFileSync(join(root, 'server/masterRoutes.js'), 'utf8');
const departmentRoute = readFileSync(join(root, 'server/departmentRoleCatalogRoutes.js'), 'utf8');
const api = readFileSync(join(root, 'src/services/vyavasthaPurchaseRequestApi.js'), 'utf8');
const pdfGenerator = readFileSync(join(root, 'src/services/pdfGenerator.js'), 'utf8');
const migration = readFileSync(join(root, 'migrations/079_vyavastha_purchase_requests.sql'), 'utf8');
const departmentMigration = readFileSync(join(root, 'migrations/080_vyavastha_purchase_request_department_id.sql'), 'utf8');

for (const text of [
  'Vendor',
  'Department',
  'Part Number',
  'Material',
  'Description',
  'Quantity',
  'Unit Price',
  'Requested By',
  'File Attachments',
  'Additional Purchase Request Fields',
  'Submit Request'
]) assert.match(page, new RegExp(text));

assert.match(route, /router\.post\('\/purchase-requests', purchaseRequestUpload\.array/);
assert.match(route, /router\.get\('\/purchase-requests\/master-data'/);
assert.match(route, /vyavastha_purchase_request_items/);
assert.match(route, /vyavastha_purchase_request_custom_fields/);
assert.match(route, /vyavastha_purchase_request_attachments/);
assert.match(route, /updated_by,request_category,request_source\)/);
assert.match(route, /createToken,String\(req\.user\?\.email\|\|userId\(req\)\),String\(req\.user\?\.email\|\|userId\(req\)\),requestCategory,requestSource\]/);
assert.match(route, /items\.map\(\(item,index\)=>\{[\s\S]*const unit=text\(item\.unit,40\)\|\|'Nos'/);
assert.match(route, /part_number,material_name,description,quantity,unit,unit_price,total_price,remarks,payload\)/);
assert.match(route, /requestCategory === 'CONSUMABLES_STORE' \? 'CONSUMABLES_STORE'/);
assert.match(route, /department_id/);
assert.match(masterRoute, /departmentRecords/);
assert.match(masterRoute, /stableDepartmentId/);
assert.match(departmentRoute, /router\.get\('\/departments', route\(/);
assert.match(api, /request\('\/masters\/references'\)/);
assert.match(page, /value=\{draft\.departmentId\}/);
assert.match(page, /value=\{department\.id\}/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS vyavastha_purchase_request_items/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS vyavastha_purchase_request_custom_fields/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS vyavastha_purchase_request_attachments/);
assert.match(departmentMigration, /ADD COLUMN IF NOT EXISTS department_id text/);

// Purchase Request print document uses the shared PDF generator with the RFQ-style layout.
assert.match(page, /generatePurchaseRequestPDF/);
assert.doesNotMatch(page, /buildPrintDocument|window\.print\(\)/);
assert.match(pdfGenerator, /export const generatePurchaseRequestPDF/);
for (const header of [
  'SL No.',
  'Part Number',
  'Description',
  'Quantity',
  'Material',
  'Unit',
  'Unit Price',
  'Total Price',
  'Remarks',
  'Status',
  'Approved Quantity',
  'Rejected Quantity',
  'Request Date',
  'Overall Status'
]) assert.match(pdfGenerator, new RegExp(header));
assert.match(pdfGenerator, /ERP_REPORT_FOOTER/);
assert.match(pdfGenerator, /Page \$\{localPage\} of \$\{pageCount\}/);
assert.match(pdfGenerator, /showHead: 'everyPage'/);
assert.doesNotMatch(pdfGenerator, /Total Items:/);

console.log('Vyavastha Purchase Request form and route source checks passed.');

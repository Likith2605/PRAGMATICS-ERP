import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const page = readFileSync(join(root, 'src/pages/VyavasthaPurchaseRequestsPage.jsx'), 'utf8');
const route = readFileSync(join(root, 'server/vyavasthaRoutes.js'), 'utf8');
const masterRoute = readFileSync(join(root, 'server/masterRoutes.js'), 'utf8');
const departmentRoute = readFileSync(join(root, 'server/departmentRoleCatalogRoutes.js'), 'utf8');
const api = readFileSync(join(root, 'src/services/vyavasthaPurchaseRequestApi.js'), 'utf8');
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

console.log('Vyavastha Purchase Request form and route source checks passed.');

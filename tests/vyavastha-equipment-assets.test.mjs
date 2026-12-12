import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [page, service, routes, migration, app, sidebar] = await Promise.all([
  readFile('src/pages/VyavasthaEquipmentAssetsPage.jsx', 'utf8'),
  readFile('src/services/vyavasthaEquipmentAssetApi.js', 'utf8'),
  readFile('server/vyavasthaRoutes.js', 'utf8'),
  readFile('migrations/083_vyavastha_equipment_assets.sql', 'utf8'),
  readFile('src/App.jsx', 'utf8'),
  readFile('src/components/Sidebar.jsx', 'utf8')
]);

for (const label of [
  'Equipment Assets', 'Add Equipment Asset', 'Search assets...', 'All Categories',
  'No equipment assets found.', 'Equipment Calibration Details', 'Calibration Range',
  'Last Calibrated On', 'Calibration Due Date', 'Certificate Number',
  'Attachment (Optional)', 'Additional Equipment Asset Fields', 'Add Field'
]) assert.ok(page.includes(label), `Expected Equipment Assets UI to include "${label}".`);

assert.match(service, /\/vyavastha\/assets\?/);
assert.match(service, /\/equipment-assets\/\$\{encodeURIComponent\(id\)\}/);
assert.match(service, /\/masters\/references/);
assert.match(routes, /const validateEquipmentAssetForm = async/);
assert.match(routes, /const requireEquipmentAssetView =/);
assert.match(routes, /const requireEquipmentAssetManage =/);
assert.match(routes, /Managers may not transfer equipment assets to another department/);
assert.match(routes, /router\.get\('\/equipment-assets\/master-data'/);
assert.match(routes, /router\.post\('\/equipment-assets\/types'/);
assert.match(routes, /router\.post\('\/equipment-assets\/categories'/);
assert.match(routes, /router\.get\('\/equipment-assets\/:id\/attachments'/);
assert.match(routes, /router\.post\('\/equipment-assets\/:id\/attachments'/);
assert.match(routes, /router\.get\('\/equipment-assets\/:id\/attachments\/:attachmentId\/content'/);
assert.match(routes, /router\.delete\('\/equipment-assets\/:id\/attachments\/:attachmentId'/);
assert.match(routes, /asset_type === 'equipment'/);
assert.match(migration, /vyavastha_equipment_types/);
assert.match(migration, /vyavastha_equipment_categories/);
assert.match(migration, /calibration_due_date/);
assert.doesNotMatch(migration, /\bDROP\s+(TABLE|COLUMN)\b/i);
assert.match(app, /path="\/vyavastha\/equipment-assets" element={<Guard perm="inventory\.view"><VyavasthaEquipmentAssetsPage \/>/);
assert.match(sidebar, /label: 'Equipment Assets', path: '\/vyavastha\/equipment-assets'/);

console.log('Vyavastha Equipment Assets implementation checks passed.');

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [page, service, routes, migration, app, sidebar] = await Promise.all([
  readFile('src/pages/VyavasthaITAssetsPage.jsx', 'utf8'),
  readFile('src/services/vyavasthaITAssetApi.js', 'utf8'),
  readFile('server/vyavasthaRoutes.js', 'utf8'),
  readFile('migrations/082_vyavastha_it_asset_indexes.sql', 'utf8'),
  readFile('src/App.jsx', 'utf8'),
  readFile('src/components/Sidebar.jsx', 'utf8')
]);

for (const label of [
  'IT Assets', 'Add IT Asset', 'Search IT assets...', 'All Status',
  'All Departments', 'No IT assets found.', 'Serial Number *',
  'Assigned Employee', 'Attachment (Optional)', 'Additional IT Asset Fields'
]) assert.ok(page.includes(label), `Expected IT Assets UI to include "${label}".`);

assert.match(service, /\/vyavastha\/assets\?/);
assert.match(service, /\/it-assets\/\$\{encodeURIComponent\(id\)\}/);
assert.match(service, /\/masters\/references/);
assert.match(routes, /const validateITAssetForm = async/);
assert.match(routes, /IT asset department may edit IT assets/);
assert.match(routes, /router\.get\('\/it-assets\/:id\/attachments'/);
assert.match(routes, /router\.post\('\/it-assets\/:id\/attachments'/);
assert.match(routes, /router\.get\('\/it-assets\/:id\/attachments\/:attachmentId\/content'/);
assert.match(routes, /router\.delete\('\/it-assets\/:id\/attachments\/:attachmentId'/);
assert.match(migration, /asset_type = 'it'/);
assert.match(migration, /lower\(serial_number\)/);
assert.match(app, /path="\/vyavastha\/it-assets" element={<Guard perm="inventory\.view"><VyavasthaITAssetsPage \/>/);
assert.match(sidebar, /label: 'IT Assets', path: '\/vyavastha\/it-assets'/);

console.log('Vyavastha IT Assets implementation checks passed.');

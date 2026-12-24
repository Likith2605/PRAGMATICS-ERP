import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inventoryImportHeaders, normalizeInventoryImport } from '../server/consumablesRoutes.js';

const [consumablesRoutes, procurementRoutes, sharedRoutes, storePage, dashboard, api, app, dashboardCss] = await Promise.all([
  readFile(new URL('../server/consumablesRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../server/procurementIntakeRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../server/vyavasthaRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/pages/ConsumablesStorePage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/pages/ConsumablesStoreDashboardPage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/services/consumablesApi.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/App.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/pages/consumables-store-dashboard.css', import.meta.url), 'utf8')
]);

for (const source of [consumablesRoutes, procurementRoutes, sharedRoutes, api]) {
  assert.doesNotMatch(source, /consumables_purchase_requests|consumables_purchase_request_items/i);
}
assert.match(consumablesRoutes, /FROM vyavastha_purchase_requests/);
assert.match(consumablesRoutes, /FROM inventory_items i LEFT JOIN consumables_stock/);
assert.match(consumablesRoutes, /lower\(COALESCE\(i\.category,''\)\)='consumables'/);
assert.match(procurementRoutes, /FROM vyavastha_purchase_request_items/);
assert.match(sharedRoutes, /forConsumablesInward==='true'/);
assert.match(consumablesRoutes, /ensureConsumablesInventoryItem/);
assert.match(consumablesRoutes, /requestItemId\?items\.find/);
assert.match(storePage, /Promise\.allSettled/);
assert.match(dashboard, /listConsumablesInwardPurchaseRequests/);
for(const metric of ['Consumable Items','Available Stock Units','Low Stock Items','Out of Stock Items','Pending Purchase Requests','Approved Requests Awaiting Inward','Pending Outward Acknowledgements','Stock Movements Today']) assert.ok(dashboard.includes(`label: '${metric}'`),`dashboard card remains: ${metric}`);
assert.ok(!dashboard.includes('Recent Stock Movements')&&!dashboard.includes('Low Stock Items detailed list')&&!dashboard.includes('Pending Purchase Requests detailed table'),'dashboard has no detailed transaction tables');
assert.match(dashboard,/listConsumablesRequests/,'pending Purchase Request card uses shared requests');
assert.match(dashboard,/hasOutstandingInward/,'approved inward card excludes fully received requests');
assert.match(api,/countConsumablesMovementsToday/,'dashboard uses the server-day movement count API');
assert.match(consumablesRoutes,/req\.query\.period==='today'[\s\S]*created_at::date=CURRENT_DATE/,'today movement counts use PostgreSQL server date');
const cardBackgrounds=[...dashboardCss.matchAll(/consumables-dashboard-metric:nth-child\(\d+\) \{ background: (#[0-9a-f]{6});/gi)].map((match)=>match[1].toLowerCase());
assert.equal(cardBackgrounds.length,8,'each dashboard card has a pastel background');
assert.equal(new Set(cardBackgrounds).size,8,'dashboard card backgrounds are distinct');
assert.match(api, /api\/vyavastha\/purchase-requests/);
assert.match(app, /store\/consumables\/requests.*Navigate to="\/vyavastha\/purchase-requests"/s);
assert.deepEqual(inventoryImportHeaders, ['SL No.','Part Number','Material','Category','Quantity','Unit','Min. Level','Reorder Level Alert']);
const excelPreview=normalizeInventoryImport([{'Part Number':'PN-1',Material:'Steel',Category:'Raw Material',Quantity:6,Unit:'kg','Min. Level':2,'Reorder Level Alert':4}],[]);
assert.equal(excelPreview.errors.length,0);
assert.equal(excelPreview.records[0].Material,'Steel');
assert.equal(excelPreview.records[0].Category,'Raw Material');
const duplicatePreview=normalizeInventoryImport([{'Part Number':'PN-1',Material:'Steel',Category:'Raw Material',Quantity:6},{'Part Number':'PN-1',Material:'Steel',Category:'Raw Material',Quantity:8}],[]);
assert.ok(duplicatePreview.errors.some((issue)=>issue.reason.includes('Duplicate item')));
assert.match(storePage, /<th>SL No\.<\/th><th>Part Number<\/th><th>Material<\/th><th>Category<\/th><th>Quantity<\/th><th>Unit<\/th><th>Min\. Level<\/th><th>Reorder Level Alert<\/th>/);
assert.match(storePage,/Import Excel/);
assert.match(storePage,/Export Excel/);
assert.match(storePage,/Stock Adjustment/);

console.log('Consumables inventory, dashboard and shared request integration checks passed.');

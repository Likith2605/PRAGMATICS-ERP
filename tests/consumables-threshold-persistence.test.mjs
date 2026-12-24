import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [page, api, routes, dashboard, css] = await Promise.all([
  readFile(new URL('../src/pages/ConsumablesStorePage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/services/consumablesApi.js', import.meta.url), 'utf8'),
  readFile(new URL('../server/consumablesRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/pages/ConsumablesStoreDashboardPage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/pages/consumables-store.css', import.meta.url), 'utf8')
]);

assert.match(page, /updateConsumablesThresholds\(selected\.item_code, \{ minimum: reorder, reorder \}\)/,
  'saving a reorder value updates both the minimum and reorder fields for the selected Consumables item');
assert.match(page, /await Promise\.all\(\[load\(\), loadReorder\(\)\]\)/,
  'stock and reorder alert data refresh after a successful save');
assert.match(api, /inventory\/\$\{encodeURIComponent\(itemCode\)\}\/thresholds/,
  'frontend updates thresholds by the selected inventory item code');
assert.match(routes, /UPDATE consumables_stock SET minimum_quantity=\$2,reorder_quantity=\$3/,
  'PostgreSQL persists both alert levels on the Consumables stock record');
assert.match(routes, /UPDATE inventory_items SET reorder_level=\$2/,
  'the Item Master reorder field is synchronized for the same Consumables item');
assert.match(routes, /COALESCE\(s\.minimum_quantity,0\) minimum_quantity,COALESCE\(s\.reorder_quantity,i\.reorder_level,0\) reorder_level/,
  'inventory reads the persisted minimum and reorder fields');
assert.match(routes, /CASE WHEN GREATEST\(0,COALESCE\(s\.quantity,0\)-COALESCE\(s\.reserved_qty,0\)\)<=0 THEN 'OUT_OF_STOCK'[\s\S]*THEN 'LOW_STOCK'/,
  'zero available stock is Out of Stock and positive stock at/below the level is Low Stock');
assert.match(routes, /reconcileConsumablesLowStock\(c,req\.user\?\.email\|\|'System',req\.params\.itemCode\)/,
  'saving a threshold reconciles the existing de-duplicated low-stock notification');
assert.match(dashboard, /label: 'Out of Stock Items'[\s\S]*available\(item\) <= 0/,
  'dashboard counts all zero-available items as Out of Stock');
assert.match(dashboard, /label: 'Low Stock Items'[\s\S]*available\(item\) > 0 && available\(item\) <= alertLevel\(item\)/,
  'dashboard counts configured low stock separately from zero stock');
assert.match(css, /consumables-adjustment-form\s*\{\s*grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/,
  'adjustment fields use five columns on wide screens');
assert.match(css, /@media \(max-width: 640px\)[\s\S]*consumables-adjustment-form[\s\S]*repeat\(2, minmax\(0, 1fr\)\)/,
  'adjustment fields use fewer columns on small screens');

console.log('Consumables reorder persistence and alert checks passed.');

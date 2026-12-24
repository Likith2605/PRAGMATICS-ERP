import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';

const dashboard = await readFile(new URL('../src/pages/StoreDashboardPage.jsx', import.meta.url), 'utf8');
const css = await readFile(new URL('../src/pages/regular-store-dashboard.css', import.meta.url), 'utf8');
const auth = JSON.stringify({
  isLoggedIn: true,
  roleKey: 'store_manager',
  role: 'Store Manager',
  department: 'Store Department',
  activeDepartment: 'Store Department'
});
globalThis.localStorage = {
  getItem: (key) => key === 'erp_auth' ? auth : null,
  setItem: () => {},
  removeItem: () => {}
};

for (const source of [
  'listInventoryItems', 'listAllStockLedger', 'listPurchaseOrders',
  'listMaterialReceiptsApi', 'listMaterialReceiptQualityChecksApi', 'getMaterialRequests', 'getStoreIssues'
]) assert.ok(dashboard.includes(source), `dashboard reuses ${source}`);

for (const metric of [
  'Inventory Items', 'Current Stock Units', 'Low Stock Items', 'Out of Stock Items',
  'Purchase Orders Awaiting Receipt', 'Partially Received Purchase Orders',
  'Fully Received Purchase Orders', 'Receipts Awaiting Quality Check',
  'Accepted Material Awaiting Inventory Posting', 'Rejected Materials',
  'Pending Store Issues', 'Total Store Issues'
]) assert.ok(dashboard.includes(`label: '${metric}'`), `dashboard includes ${metric}`);

assert.match(dashboard, /latestBalanceByItem\.has\(code\)/, 'stock uses only the latest ledger balance per item');
assert.match(dashboard, /new Set\(\['Submitted', 'Approved', 'Pending Store', 'Partially Issued'\]\)/,
  'pending store issues use the existing issuable Material Request statuses');
assert.ok(dashboard.includes('/store/regular/stock-reports'), 'Stock Reports link remains available');
assert.ok(!dashboard.includes('Recent Stock Transactions') && !dashboard.includes('Recent Store Issues'),
  'long transaction and issue sections are removed from the dashboard');

const backgrounds = [...css.matchAll(/regular-store-metric:nth-child\(\d+\) \{ background: (#[0-9a-f]{6});/gi)]
  .map((match) => match[1].toLowerCase());
assert.equal(backgrounds.length, 12, 'each card has a pastel background');
assert.equal(new Set(backgrounds).size, 12, 'all 12 card backgrounds are distinct');
assert.match(css, /@media \(max-width: 1000px\)[\s\S]*repeat\(2, minmax\(0, 1fr\)\)/,
  'tablet layout has two columns');
assert.match(css, /@media \(max-width: 560px\)[\s\S]*regular-store-metric-grid \{ grid-template-columns: 1fr;/,
  'mobile layout has one column');

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
try {
  const { default: StoreDashboardPage } = await vite.ssrLoadModule('/src/pages/StoreDashboardPage.jsx');
  const html = renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(StoreDashboardPage)));
  assert.match(html, /Regular Store Dashboard/, 'Regular Store heading renders');
  assert.match(html, /Stock Reports/, 'Stock Reports link renders');
  assert.equal((html.match(/class="regular-store-metric"/g) || []).length, 12, 'all 12 dashboard cards render');
  assert.doesNotMatch(html, /Recent Stock Transactions|Recent Store Issues/, 'no long recent-record sections render');
} finally {
  await vite.close();
}

console.log('Regular Store Dashboard UI checks passed.');

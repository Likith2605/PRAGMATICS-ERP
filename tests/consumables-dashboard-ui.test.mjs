import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';

const dashboard = await readFile(new URL('../src/pages/ConsumablesStoreDashboardPage.jsx', import.meta.url), 'utf8');
const api = await readFile(new URL('../src/services/consumablesApi.js', import.meta.url), 'utf8');
const routes = await readFile(new URL('../server/consumablesRoutes.js', import.meta.url), 'utf8');
const css = await readFile(new URL('../src/pages/consumables-store-dashboard.css', import.meta.url), 'utf8');

const auth = JSON.stringify({ isLoggedIn: true, roleKey: 'store_manager', role: 'Store Manager', department: 'Store Department', activeDepartment: 'Store Department' });
globalThis.localStorage = { getItem: (key) => key === 'erp_auth' ? auth : null, setItem: () => {}, removeItem: () => {} };

for (const metric of [
  'Consumable Items', 'Available Stock Units', 'Low Stock Items', 'Out of Stock Items',
  'Pending Purchase Requests', 'Approved Requests Awaiting Inward',
  'Pending Outward Acknowledgements', 'Stock Movements Today'
]) assert.ok(dashboard.includes(`label: '${metric}'`), `dashboard includes ${metric}`);
assert.ok(dashboard.includes('listConsumablesRequests'), 'requests are loaded from the shared Purchase Request system');
assert.ok(dashboard.includes('countConsumablesMovementsToday'), 'today movement count uses the server count API');
assert.match(api, /export const countConsumablesMovementsToday/);
assert.match(routes, /created_at::date=CURRENT_DATE/);
assert.doesNotMatch(dashboard, /consumables_purchase_requests|Recent Stock Movements|Pending Purchase Requests detailed/);

const backgrounds = [...css.matchAll(/consumables-dashboard-metric:nth-child\(\d+\) \{ background: (#[0-9a-f]{6});/gi)]
  .map((match) => match[1].toLowerCase());
assert.equal(backgrounds.length, 8, 'each card has an assigned pastel');
assert.equal(new Set(backgrounds).size, 8, 'every card background is distinct');
assert.match(css, /@media \(max-width: 1000px\)[\s\S]*repeat\(2, minmax\(0, 1fr\)\)/);
assert.match(css, /@media \(max-width: 560px\)[\s\S]*consumables-dashboard-metric-grid \{ grid-template-columns: 1fr;/);

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
try {
  const { default: ConsumablesStoreDashboardPage } = await vite.ssrLoadModule('/src/pages/ConsumablesStoreDashboardPage.jsx');
  const html = renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(ConsumablesStoreDashboardPage)));
  assert.match(html, /Consumables Store Dashboard/);
  assert.match(html, /Refresh/);
  assert.equal((html.match(/class="consumables-dashboard-metric"/g) || []).length, 8);
  assert.doesNotMatch(html, /Recent Stock Movements|Low Stock Items detailed list|Pending Purchase Requests detailed table/);
} finally {
  await vite.close();
}

console.log('Consumables Store Dashboard UI checks passed.');

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dashboard = await readFile(new URL('../src/pages/WorkflowDashboardPage.jsx', import.meta.url), 'utf8');
const notifications = await readFile(new URL('../src/components/NotificationsPanel.jsx', import.meta.url), 'utf8');
const inventory = await readFile(new URL('../src/pages/InventoryPage.jsx', import.meta.url), 'utf8');
const styles = await readFile(new URL('../src/pages/store-dashboard.css', import.meta.url), 'utf8');

assert.match(dashboard, /alert\.type === 'low_stock_alert' && !alert\.read && !alert\.resolved/);
assert.match(dashboard, /role="alertdialog" aria-modal="true"/);
assert.match(dashboard, /View Inventory/);
assert.match(dashboard, /Acknowledge/);
assert.match(dashboard, /markPostgresNotificationsRead\(\[id\]\)/);
assert.match(notifications, /n\.resolved && <span className="notification-resolved-label">Resolved<\/span>/);
assert.match(inventory, /new URLSearchParams\(window\.location\.search\)\.get\('itemCode'\)/);
assert.match(styles, /\.low-stock-alert-dialog/);
assert.match(styles, /background: #fff7ed/);

console.log('Store low-stock dashboard alert UI checks passed.');

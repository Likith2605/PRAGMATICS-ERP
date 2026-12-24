import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reconcileConsumablesLowStock } from '../server/consumablesLowStock.js';

const states = new Map();
const notifications = new Map();
let currentItem = null;

const client = {
  async query(sql, values) {
    const statement = sql.replace(/\s+/g, ' ').trim();
    if (statement.includes('inventory_low_stock_alert_state')) {
      throw new Error('Consumables alerts must not use the Regular Store alert state table');
    }
    if (statement.startsWith('SELECT i.item_code,') && statement.includes('FROM inventory_items i')) {
      return { rows: currentItem && currentItem.item_code === values[0] ? [{ ...currentItem }] : [] };
    }
    if (statement.startsWith('SELECT is_active,episode FROM consumables_low_stock_alert_state')) {
      const state = states.get(values[0]);
      return { rows: state ? [{ ...state }] : [] };
    }
    if (statement.startsWith('INSERT INTO consumables_low_stock_alert_state')) {
      states.set(values[0], { is_active: true, episode: Number(values[1]) });
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith('UPDATE consumables_low_stock_alert_state SET is_active=true')) {
      states.set(values[0], { is_active: true, episode: Number(values[1]) });
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith('UPDATE consumables_low_stock_alert_state SET is_active=false')) {
      states.set(values[0], { ...states.get(values[0]), is_active: false });
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith('UPDATE erp_notifications SET resolved_at=now()')) {
      assert.match(statement, /consumables_low_stock_alert/);
      for (const notification of notifications.values()) {
        if (notification.reference_id === values[0] && !notification.resolved_at) notification.resolved_at = new Date();
      }
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith('INSERT INTO erp_notifications(')) {
      assert.match(statement, /'consumables_low_stock_alert'/);
      assert.match(statement, /'Store Department'/);
      notifications.set(values[0], {
        id: values[0], event_key: values[1], title: values[2], message: values[3],
        reference_id: values[4], navigation_path: values[5], created_by: values[6], resolved_at: null
      });
      return { rowCount: 1, rows: [] };
    }
    throw new Error(`Unexpected SQL in consumables low-stock test: ${statement.slice(0, 120)}`);
  }
};

const gloves = {
  item_code: 'CS-GLOVES', material_name: 'Gloves', part_number: 'GLV-10', unit: 'Nos',
  available_qty: 20, minimum_quantity: 0, reorder_quantity: 10
};
currentItem = gloves;
const reconcile = () => reconcileConsumablesLowStock(client, 'store-manager@example.test', gloves.item_code);

// 1. Stock above reorder level -> Normal, no notification.
assert.equal((await reconcile()).active, false);
assert.equal(notifications.size, 0, 'stock above reorder level does not alert');

// 2. Stock equal to reorder level -> Low Stock, one notification.
gloves.available_qty = 10;
const atLevel = await reconcile();
assert.equal(atLevel.active, true);
assert.equal(notifications.size, 1, 'stock equal to reorder level alerts');
const first = [...notifications.values()][0];
assert.equal(first.title, 'LOW STOCK ALERT');
assert.match(first.message, /Gloves \(GLV-10\)/);
assert.match(first.message, /Available stock: 10 Nos/);
assert.match(first.message, /Reorder level: 10 Nos/);
assert.match(first.message, /Shortage: 0 Nos/);
assert.match(first.navigation_path, /lowStock=1/);
assert.equal(first.created_by, 'store-manager@example.test');

// 8. Repeated checks while low do not duplicate the notification.
assert.equal((await reconcile()).duplicate, true);
assert.equal(notifications.size, 1, 'repeated checks do not duplicate an active alert');

// 3. Stock below reorder level -> still Low Stock, same episode.
gloves.available_qty = 5;
assert.equal((await reconcile()).active, true);
assert.equal(notifications.size, 1, 'further fall while low keeps the same episode');

// 5. Inward (stock back above level) clears and resolves the alert.
gloves.available_qty = 25;
assert.equal((await reconcile()).active, false);
assert.ok(first.resolved_at, 'inward recovery resolves the alert and preserves history');

// 6. Outward below the level triggers a new episode/notification.
gloves.available_qty = 3;
assert.equal((await reconcile()).active, true);
assert.equal(notifications.size, 2, 'a later low-stock episode creates a new notification');
assert.notEqual([...notifications.values()][1].event_key, first.event_key);

// 4. Zero stock -> Critical Stock (same active episode, critical title on a new episode).
gloves.available_qty = 0;
assert.equal((await reconcile()).active, true);
assert.equal(notifications.size, 2, 'dropping to zero within an episode does not duplicate');
gloves.available_qty = 30;
await reconcile();
gloves.available_qty = 0;
await reconcile();
assert.equal(notifications.size, 3, 'zero stock after recovery starts a critical episode');
assert.equal([...notifications.values()][2].title, 'CRITICAL STOCK ALERT');
assert.match([...notifications.values()][2].message, /out of stock/);
assert.match([...notifications.values()][2].message, /Shortage: 10 Nos/);

// No configured level -> never alerts, even at zero.
currentItem = { ...gloves, item_code: 'CS-NOLEVEL', available_qty: 0, minimum_quantity: 0, reorder_quantity: 0 };
assert.equal((await reconcileConsumablesLowStock(client, 'store-manager@example.test', 'CS-NOLEVEL')).active, false);
assert.equal(notifications.size, 3, 'items without a reorder level do not alert');

// Source wiring: every stock-changing Consumables transaction reconciles.
const routes = readFileSync(new URL('../server/consumablesRoutes.js', import.meta.url), 'utf8');
assert.ok((routes.match(/reconcileConsumablesLowStock\(/g) || []).length >= 8, 'all Consumables stock transactions reconcile low stock');
assert.match(routes, /'OUT_OF_STOCK'/, '/stock exposes Out of Stock whenever available quantity is zero');
const dashboard = readFileSync(new URL('../src/pages/ConsumablesStoreDashboardPage.jsx', import.meta.url), 'utf8');
assert.match(dashboard, /View Low Stock Items/);
assert.match(dashboard, /Out of Stock Items/);
assert.match(dashboard, /Shortage Qty/);
const storePage = readFileSync(new URL('../src/pages/ConsumablesStorePage.jsx', import.meta.url), 'utf8');
assert.match(storePage, /Reorder Level \/ Minimum Stock Level/);
assert.match(storePage, /updateConsumablesThresholds/);
assert.match(storePage, /Out of Stock/);

console.log('Consumables low-stock alert checks passed.');

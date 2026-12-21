import assert from 'node:assert/strict';
import { reconcileLowStockAlert } from '../server/stockLedger.js';

const states = new Map();
const notifications = new Map();
const client = {
  async query(sql, values) {
    const statement = sql.replace(/\s+/g, ' ').trim();
    if (statement.startsWith('SELECT is_active,episode FROM inventory_low_stock_alert_state')) {
      const state = states.get(values[0]);
      return { rows: state ? [{ ...state }] : [] };
    }
    if (statement.startsWith('INSERT INTO inventory_low_stock_alert_state')) {
      states.set(values[0], { is_active: true, episode: Number(values[1]) });
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith('UPDATE inventory_low_stock_alert_state SET is_active=true')) {
      states.set(values[0], { is_active: true, episode: Number(values[1]) });
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith('UPDATE inventory_low_stock_alert_state SET is_active=false')) {
      states.set(values[0], { ...states.get(values[0]), is_active: false });
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith('UPDATE erp_notifications SET resolved_at=now()')) {
      for (const notification of notifications.values()) {
        if (notification.reference_id === values[0] && !notification.resolved_at) notification.resolved_at = new Date();
      }
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith('INSERT INTO erp_notifications(')) {
      notifications.set(values[0], {
        id: values[0],
        event_key: values[1],
        message: values[2],
        reference_id: values[3],
        navigation_path: values[4],
        resolved_at: null
      });
      return { rowCount: 1, rows: [] };
    }
    throw new Error(`Unexpected SQL in low-stock test: ${statement}`);
  }
};

const item = {
  item_code: 'STEEL-ROD',
  material_name: 'Steel Rod',
  unit: 'kg',
  reorder_level: 10,
  payload: { reservedQty: 2 }
};
const req = { user: { email: 'store-test@example.test' } };

assert.equal((await reconcileLowStockAlert(client, req, item, 17)).active, false);
assert.equal(notifications.size, 0, 'available stock above the threshold does not alert');

const atThreshold = await reconcileLowStockAlert(client, req, item, 12);
assert.equal(atThreshold.availableQty, 10);
assert.equal(notifications.size, 1, 'available stock equal to the threshold alerts');
const firstNotification = [...notifications.values()][0];
assert.match(firstNotification.message, /Steel Rod \(STEEL-ROD\)/);
assert.match(firstNotification.message, /Available stock: 10 kg/);
assert.match(firstNotification.message, /Minimum reorder level: 10 kg/);
assert.match(firstNotification.navigation_path, /STEEL-ROD/);

await reconcileLowStockAlert(client, req, item, 10);
assert.equal(notifications.size, 1, 'repeated checks do not duplicate an active alert');

await reconcileLowStockAlert(client, req, item, 17);
assert.ok(firstNotification.resolved_at, 'stock above the threshold resolves the alert and preserves history');

const belowThreshold = await reconcileLowStockAlert(client, req, item, 9);
assert.equal(belowThreshold.availableQty, 7);
assert.equal(notifications.size, 2, 'a later low-stock episode creates a new notification');
assert.notEqual([...notifications.values()][1].event_key, firstNotification.event_key);

console.log('Low-stock alert transition checks passed.');

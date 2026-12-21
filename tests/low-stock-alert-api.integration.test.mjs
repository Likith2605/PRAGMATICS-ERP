import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, '')) !== 'vyavastha_test') {
  throw new Error('Refusing low-stock tests outside vyavastha_test.');
}
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required.');

const pool = new pg.Pool({ connectionString: databaseUrl });
const databaseIdentity = await pool.query('SELECT current_database() AS name');
if (databaseIdentity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing low-stock test writes outside vyavastha_test.');
}

const port = Number(process.env.ERP_LOW_STOCK_TEST_PORT || 3398);
const base = `http://127.0.0.1:${port}`;
const itemCode = `LOW-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
let child;
let token = '';
const api = async (path, options = {}, auth = token) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${auth}`, 'X-ERP-Department': 'Admin' } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const json = (method, body) => ({ method, body: JSON.stringify(body) });
const stockAdjustment = (quantity, prefix) => api('/api/inventory/adjustments', json('POST', {
  idempotencyKey: `${prefix}-${randomUUID()}`,
  itemCode,
  quantity,
  unit: 'kg',
  reason: `Low-stock integration test ${prefix}`
}));
const lowStockNotifications = async () => {
  const result = await api('/api/notifications');
  assert.equal(result.status, 200);
  return (result.body.records || []).filter((record) =>
    record.type === 'low_stock_alert' && record.reference === itemCode
  );
};
const start = async () => {
  const env = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete env.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '085_inventory_low_stock_alerts')) return;
    } catch { /* Wait for the isolated server to start. */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Isolated low-stock API server did not start with migration 085.');
};

try {
  await start();
  const login = await api('/api/auth/login', json('POST', {
    email: process.env.ERP_ADMIN_EMAIL,
    password: process.env.ERP_ADMIN_PASSWORD,
    portal: 'admin'
  }), '');
  assert.equal(login.status, 200, login.body.error || 'Admin authentication succeeds');
  token = login.body.token;

  const created = await api('/api/inventory/items', json('POST', {
    data: {
      itemCode,
      materialName: 'Low Stock Alert Integration Item',
      unit: 'kg',
      reorderLevel: 0,
      reservedQty: 2
    }
  }));
  assert.equal(created.status, 201, created.body.error || 'Test item is created');
  const opening = await api('/api/inventory/opening-stock', json('POST', {
    idempotencyKey: `low-opening-${randomUUID()}`,
    itemCode,
    quantity: 17,
    unit: 'kg',
    reason: 'Low-stock integration opening'
  }));
  assert.equal(opening.status, 201, opening.body.error || 'Opening stock is posted');

  const currentItem = await api(`/api/inventory/items/${encodeURIComponent(itemCode)}`);
  const configured = await api('/api/inventory/items', json('POST', {
    version: currentItem.body.record.version,
    data: {
      itemCode,
      materialName: 'Low Stock Alert Integration Item',
      unit: 'kg',
      reorderLevel: 10,
      reservedQty: 2
    }
  }));
  assert.equal(configured.status, 200, configured.body.error || 'Existing reorder level is configured');
  assert.equal((await lowStockNotifications()).length, 0, 'Available stock above the threshold does not notify');

  const equalStock = await stockAdjustment(-5, 'low-equal');
  let history = await lowStockNotifications();
  assert.equal(equalStock.status, 201, equalStock.body.error || 'Stock adjusts to the threshold');
  assert.equal(history.length, 1, 'Available stock equal to the threshold creates one alert');
  const firstAlert = history[0];
  assert.equal(firstAlert.title, 'LOW STOCK ALERT');
  assert.equal(firstAlert.targetDept, 'Store Department');
  assert.match(firstAlert.message, /Available stock: 10 kg/);
  assert.match(firstAlert.message, /Minimum reorder level: 10 kg/);
  assert.match(firstAlert.link, new RegExp(encodeURIComponent(itemCode)));
  assert.ok(firstAlert.createdAt, 'The alert includes a creation timestamp');

  await Promise.all([lowStockNotifications(), lowStockNotifications(), lowStockNotifications()]);
  assert.equal((await lowStockNotifications()).length, 1, 'Repeated dashboard reads do not create duplicate alerts');
  const acknowledged = await api('/api/notifications/read', json('POST', { ids: [firstAlert.id] }));
  assert.equal(acknowledged.status, 200);
  history = await lowStockNotifications();
  assert.equal(history.find((record) => record.id === firstAlert.id)?.read, true, 'Acknowledgement persists per user');

  const replenished = await stockAdjustment(5, 'low-replenished');
  assert.equal(replenished.status, 201, replenished.body.error || 'Stock is replenished');
  history = await lowStockNotifications();
  assert.equal(history.find((record) => record.id === firstAlert.id)?.resolved, true, 'Replenishment resolves alert history');

  const belowStock = await stockAdjustment(-8, 'low-again');
  assert.equal(belowStock.status, 201, belowStock.body.error || 'Stock falls below the threshold again');
  history = await lowStockNotifications();
  assert.equal(history.length, 2, 'Falling below the threshold again creates a fresh alert');
  assert.ok(history.some((record) => record.id !== firstAlert.id && !record.resolved && !record.read
    && record.message.includes('Available stock: 7 kg')));

  const restore = await stockAdjustment(8, 'low-concurrent-restore');
  assert.equal(restore.status, 201);
  const concurrentMovements = await Promise.all([
    stockAdjustment(-4, 'low-concurrent-a'),
    stockAdjustment(-4, 'low-concurrent-b')
  ]);
  assert.ok(concurrentMovements.every((result) => result.status === 201), 'Concurrent stock movements commit');
  history = await lowStockNotifications();
  assert.equal(history.length, 3, 'Concurrent updates create one notification for one new low-stock episode');
  console.log('Low-stock notification API integration checks passed.');
} finally {
  if (child) {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
  }
  await pool.query(
    "DELETE FROM erp_notifications WHERE notification_type='low_stock_alert' AND reference_id=$1",
    [itemCode]
  );
  await pool.query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id=$1", [itemCode]);
  await pool.query('DELETE FROM inventory_items WHERE item_code=$1', [itemCode]);
  await pool.end();
}

/**
 * Regression coverage for the two Production > Item Requirements 404s.
 *
 * The browser failure was caused by a stale Express process, not by a wrong
 * frontend URL. This suite proves that a freshly started API exposes both
 * routes, that the dev orchestrator can detect a stale process, that the
 * frontend calls the canonical PostgreSQL-backed paths, and that Item
 * Requirements create/view/edit/delete still work end to end.
 *
 * Requires ERP_TEST_DATABASE_URL pointing to the isolated vyavastha_test
 * database. It never reads DATABASE_URL and refuses any other database.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, '')) !== 'vyavastha_test')
  throw new Error('Refusing endpoint regression tests outside vyavastha_test.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD)
  throw new Error('ERP Admin test credentials are required.');

const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing DB writes: current_database() is not exactly vyavastha_test.');
}

const port = await new Promise((resolve, reject) => {
  const listener = createServer();
  listener.once('error', reject);
  listener.listen(0, '127.0.0.1', () => {
    const { port: availablePort } = listener.address();
    listener.close((error) => error ? reject(error) : resolve(availablePort));
  });
});
const base = `http://127.0.0.1:${port}`;
let child;
let token = '';
let checks = 0;
const check = (ok, label, detail = '') => {
  assert.ok(ok, detail ? `${label}: ${detail}` : label);
  checks += 1;
  console.log(`PASS ${label}`);
};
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
const source = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

const start = async () => {
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete childEnv.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      const capabilities = health?.capabilities || {};
      if (health.ready && capabilities.inventoryCategoriesMaster === true &&
          capabilities.productionInventoryAvailability === true &&
          capabilities.productionSalesOrderReferences === true)
        return;
    } catch { /* isolated server is still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Isolated endpoint-regression API did not publish the current router capabilities.');
};
const stop = async () => {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  child = null;
};

const suffix = randomUUID().slice(0, 8);
const emptyItemCode = `REQ-E-${suffix}`;
const reservedItemCode = `REQ-R-${suffix}`;
const itemCodes = [emptyItemCode, reservedItemCode];
const categoryId = `REQ-CAT-${suffix}`;
const categoryName = `Regression Category ${suffix}`;
let requirementNumber = '';
let sequenceBefore = new Map();

const captureSequences = async () => {
  const result = await pool.query(
    "SELECT sequence_key,last_number FROM production_sequences WHERE sequence_key='productionRequirement'"
  );
  sequenceBefore = new Map(result.rows.map((row) => [row.sequence_key, Number(row.last_number)]));
};
const restoreSequences = async () => {
  if (!sequenceBefore.has('productionRequirement'))
    await pool.query("DELETE FROM production_sequences WHERE sequence_key='productionRequirement'");
  else
    await pool.query(
      "UPDATE production_sequences SET last_number=$1,updated_at=now() WHERE sequence_key='productionRequirement'",
      [sequenceBefore.get('productionRequirement')]
    );
};

try {
  const serverSource = await source('server.js');
  const devSource = await source('scripts/dev.js');
  const masterRoutesSource = await source('server/masterRoutes.js');
  const productionRoutesSource = await source('server/productionRoutes.js');
  const masterApiSource = await source('src/services/masterApi.js');
  const productionApiSource = await source('src/services/productionApi.js');
  const addableMastersSource = await source('src/utils/addableMasters.js');

  const authMount = serverSource.indexOf("app.use('/api', authenticateRequest)");
  const mastersMount = serverSource.indexOf("app.use('/api/masters', masterRouter)");
  const productionMount = serverSource.indexOf("app.use('/api/production', productionRouter)");
  const catchAll = serverSource.indexOf("app.use('/api', (req, res) => {");
  check(authMount > -1 && mastersMount > authMount && productionMount > authMount &&
        catchAll > mastersMount && catchAll > productionMount,
  'masters and production routers are mounted after auth and before the /api catch-all');

  check(serverSource.includes("hasGetRoute(masterRouter, '/inventoryCategories')") &&
        serverSource.includes("hasGetRoute(productionRouter, '/inventory-availability')") &&
        devSource.includes("'inventoryCategoriesMaster'") &&
        devSource.includes("'productionInventoryAvailability'"),
  'health capabilities and dev orchestrator detect a stale Express router table');

  check(masterRoutesSource.includes('inventoryCategories: {') &&
        masterRoutesSource.includes("table: 'inventory_categories'"),
  'inventoryCategories reuses the PostgreSQL master API and normalized table');
  check(productionRoutesSource.includes("router.get('/inventory-availability'") &&
        productionRoutesSource.includes("requirePermissions(req, 'production.view')") &&
        productionRoutesSource.includes('FROM inventory_items'),
  'inventory availability reuses the scoped PostgreSQL inventory source');

  check(masterApiSource.includes('/masters${path}') &&
        addableMastersSource.includes("listMasters('uoms')") &&
        addableMastersSource.includes("listMasters('inventoryCategories')"),
  'frontend unit and category loading targets /api/masters exactly');
  check(productionApiSource.includes('/production${path}') &&
        productionApiSource.includes("request('/inventory-availability')"),
  'frontend Item Requirements client targets /api/production/inventory-availability exactly');

  await start();
  const health = await api('/api/health', {}, '');
  check(health.status === 200 && health.body.capabilities?.customerPurchaseOrders === true &&
        health.body.capabilities?.inventoryCategoriesMaster === true &&
        health.body.capabilities?.productionInventoryAvailability === true &&
        health.body.capabilities?.productionSalesOrderReferences === true,
  'fresh API health publishes all four required router capabilities', JSON.stringify(health.body.capabilities));

  const login = await api('/api/auth/login', json('POST', {
    email: process.env.ERP_ADMIN_EMAIL,
    password: process.env.ERP_ADMIN_PASSWORD,
    portal: 'admin'
  }), '');
  token = login.body.token || '';
  check(login.status === 200 && Boolean(token), 'Admin session authenticates');

  const categoryList = await api('/api/masters/inventoryCategories');
  check(categoryList.status === 200 && Array.isArray(categoryList.body.records),
    'GET /api/masters/inventoryCategories returns the frontend records structure',
    JSON.stringify(categoryList.body).slice(0, 300));
  const categoryCreate = await api('/api/masters/inventoryCategories', json('POST', {
    data: { id: categoryId, name: categoryName },
    createToken: `${categoryId}-create`
  }));
  check([200, 201].includes(categoryCreate.status), 'inventory category is created through the same master API',
    JSON.stringify(categoryCreate.body));
  const categoryAfterCreate = await api('/api/masters/inventoryCategories');
  check(categoryAfterCreate.body.records?.some((record) => record.id === categoryId),
    'created inventory category is returned by the category GET endpoint');
  const uoms = await api('/api/masters/uoms');
  check(uoms.status === 200 && Array.isArray(uoms.body.records),
    'GET /api/masters/uoms returns the records array used for unit loading');

  check((await api('/api/production/inventory-availability', {}, '')).status === 401,
    'unauthenticated availability reads are rejected before the route handler');
  const missingSearch = await api('/api/production/inventory-availability');
  check(missingSearch.status === 200 && Array.isArray(missingSearch.body.records),
    'availability GET accepts a missing optional search parameter');
  const emptySearch = await api(
    `/api/production/inventory-availability?search=${encodeURIComponent(`NO-SUCH-${suffix}`)}`
  );
  check(emptySearch.status === 200 && emptySearch.body.records.length === 0 &&
        Number(emptySearch.body.count) === 0,
  'empty inventory search returns a clean zero-count PostgreSQL result');

  for (const itemCode of itemCodes) {
    const created = await api('/api/inventory/items', json('POST', {
      data: {
        itemCode,
        materialName: `Endpoint regression ${itemCode}`,
        category: 'Raw Material',
        unit: 'Nos'
      }
    }));
    check([200, 201].includes(created.status), `inventory fixture ${itemCode} is created in PostgreSQL`,
      JSON.stringify(created.body));
  }
  await pool.query(
    `UPDATE inventory_items
        SET current_qty=$1,
            payload=jsonb_set(COALESCE(payload, '{}'::jsonb), '{reservedQty}', to_jsonb($2::numeric))
      WHERE item_code=$3`,
    [10, 5, reservedItemCode]
  );

  const emptyItem = await api(
    `/api/production/inventory-availability?search=${encodeURIComponent(emptyItemCode)}`
  );
  const emptyRecord = emptyItem.body.records?.find((row) => row.item_code === emptyItemCode);
  check(emptyItem.status === 200 && Number(emptyRecord?.current_qty) === 0 &&
        Number(emptyRecord?.availableQty) === 0,
  'zero-stock item is returned with zero available quantity');

  const reservedItem = await api(
    `/api/production/inventory-availability?search=${encodeURIComponent(reservedItemCode)}`
  );
  const reservedRecord = reservedItem.body.records?.find((row) => row.item_code === reservedItemCode);
  check(reservedItem.status === 200 && Number(reservedRecord?.current_qty) === 10 &&
        Number(reservedRecord?.reservedQty) === 5 && Number(reservedRecord?.availableQty) === 5,
  'availability subtracts reserved PostgreSQL stock from the current quantity');

  const duplicateSearch = await api('/api/production/inventory-availability?search=a&search=b');
  check(duplicateSearch.status === 400, 'duplicate search parameters are rejected',
    JSON.stringify(duplicateSearch.body));
  const oversizedSearch = await api(
    `/api/production/inventory-availability?search=${encodeURIComponent('x'.repeat(101))}`
  );
  check(oversizedSearch.status === 400, 'oversized search parameters are rejected',
    JSON.stringify(oversizedSearch.body));
  const dbFailure = await api('/api/production/inventory-availability?search=abc%00def');
  check(dbFailure.status === 500 && dbFailure.body.error === 'Internal server error' &&
        !/syntax|postgres|invalid byte|utf8/i.test(JSON.stringify(dbFailure.body)),
  'PostgreSQL query failures are converted to a generic JSON 500 without SQL disclosure',
    JSON.stringify(dbFailure.body));

  await captureSequences();
  const requirementData = {
    requirementDate: new Date().toISOString().slice(0, 10),
    projectId: `REQ-PROJECT-${suffix}`,
    soNumber: `REQ-SO-${suffix}`,
    customer: 'Endpoint Regression Customer',
    partName: `Endpoint Regression Part ${suffix}`,
    drawingNo: '',
    qty: 10,
    items: [{
      itemCode: emptyItemCode,
      itemName: `Endpoint regression ${emptyItemCode}`,
      quantity: 2,
      unit: 'Nos'
    }]
  };
  const requirementCreate = await api('/api/production/requirements', json('POST', {
    data: requirementData,
    createToken: `requirement-${suffix}`
  }));
  requirementNumber = requirementCreate.body.record?.requirementNumber || '';
  check(requirementCreate.status === 201 && /^PR-\d{6}$/.test(requirementNumber),
    'Item Requirements create persists a PostgreSQL-confirmed record', JSON.stringify(requirementCreate.body));

  const requirementView = await api(`/api/production/requirements/${requirementNumber}`);
  check(requirementView.status === 200 && requirementView.body.record?.requirementNumber === requirementNumber,
    'Item Requirements view reloads the created record from PostgreSQL');

  const editedData = { ...requirementData, partName: `Edited Regression Part ${suffix}` };
  const requirementEdit = await api(`/api/production/requirements/${requirementNumber}`, json('PUT', {
    data: editedData,
    version: requirementView.body.record.version
  }));
  check(requirementEdit.status === 200 && Number(requirementEdit.body.record?.version) === 2,
    'Item Requirements edit commits a new authoritative version', JSON.stringify(requirementEdit.body));
  const editedView = await api(`/api/production/requirements/${requirementNumber}`);
  check(editedView.body.record?.partName === editedData.partName,
    'Item Requirements edit survives a fresh PostgreSQL read');

  const cancelled = await api(`/api/production/requirements/${requirementNumber}/cancel`, json('POST', {
    version: requirementEdit.body.record.version,
    reason: 'endpoint regression cleanup'
  }));
  check(cancelled.status === 200 && cancelled.body.record?.status === 'Cancelled',
    'Item Requirements cancel records the cleanup transition');
  const deleted = await api(`/api/production/requirements/${requirementNumber}`, json('DELETE', {
    version: cancelled.body.record.version,
    reason: 'endpoint regression cleanup'
  }));
  check(deleted.status === 200, 'Item Requirements delete soft-deletes the record', JSON.stringify(deleted.body));
  const afterDelete = await api('/api/production/requirements');
  check(!afterDelete.body.records?.some((row) => row.requirementNumber === requirementNumber),
    'deleted Item Requirement is absent from the authoritative list');

  console.log(`Production Item Requirements endpoint regression: ${checks} checks passed.`);
} catch (error) {
  console.error(`Endpoint regression failed after ${checks} checks: ${error.stack || error.message}`);
  process.exitCode = 1;
} finally {
  try {
    await restoreSequences();
    if (requirementNumber) {
      await pool.query('DELETE FROM production_requirement_items WHERE requirement_number=$1', [requirementNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=$1", [requirementNumber]);
      await pool.query('DELETE FROM production_requirements WHERE requirement_number=$1', [requirementNumber]);
    }
    await pool.query('DELETE FROM stock_ledger_entries WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query('DELETE FROM inventory_location_batch_balances WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query('DELETE FROM inventory_location_balances WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query('DELETE FROM inventory_batches WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id = ANY($1::text[])", [itemCodes]);
    await pool.query('DELETE FROM inventory_items WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query("DELETE FROM erp_audit_log WHERE module='Master Data: Inventory Categories' AND record_id=$1", [categoryId]);
    await pool.query('DELETE FROM inventory_categories WHERE id=$1', [categoryId]);
  } catch (cleanupError) {
    console.error(`Endpoint regression fixture cleanup warning: ${cleanupError.message}`);
    process.exitCode = 1;
  }
  await stop();
  await pool.end();
}

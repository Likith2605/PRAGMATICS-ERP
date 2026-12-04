/** Isolated PostgreSQL integration test for quotations. */
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { hasPermissionForRole } from '../server/departmentAccess.js';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required in the test process environment.');
const parsed = new URL(databaseUrl);
if (decodeURIComponent(parsed.pathname.replace(/^\//, '')) !== 'vyavastha_test') throw new Error('Refusing to run quotation tests outside vyavastha_test.');
const pg = (await import('pg')).default;
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing quotation test writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_QUOTATION_TEST_PORT || 3381);
const base = `http://127.0.0.1:${port}`;
let child;
let token;
let assertions = 0;
let machineItemCode = '';
let storeDeleteItemCode = '';
let salesEmployeeId = '';
let salesEmployeeEmail = '';
let salesSessionHash = '';
let storeManagerEmployeeId = '';
let storeManagerSessionHash = '';
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
  assertions += 1;
  console.log(`PASS ${message}`);
};
const api = async (path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}`, 'X-ERP-Department': 'Admin' } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const start = async () => {
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete childEnv.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: 'ignore' });
  for (let i = 0; i < 100; i += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((item) => item.version === '016_quotation_records')) return;
    } catch { /* server starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Isolated quotation test server did not become ready.');
};
const stop = async () => {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  child = null;
};

try {
  await start();
  const login = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' }) });
  assert(login.status === 200 && login.body.token, 'Admin authentication succeeds on isolated test server');
  token = login.body.token;

  machineItemCode = `QMP-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  await pool.query(
    `INSERT INTO inventory_items(item_code,material_name,category,unit,hsn_code,payload)
     VALUES($1,$2,'Machine Sub-Part','Nos','8479',$3::jsonb)`,
    [machineItemCode, 'Quotation Machine Fixture', JSON.stringify({
      description: 'Quotation sub-part searchable description',
      specification: 'SS304 test spec'
    })]
  );
  salesEmployeeId = `QMP-EMP-${randomUUID().slice(0, 12)}`;
  salesEmployeeEmail = `${salesEmployeeId.toLowerCase()}@example.test`;
  await pool.query(
    `INSERT INTO employees(id,employee_id,name,email,password_hash,active,department,role,role_key,department_assignments,payload,created_by,updated_by)
     VALUES($1,$1,'Quotation Sales Permission Test',$2,'',true,'Sales Department','Sales Employee','sales_employee',$3::jsonb,'{}'::jsonb,'quotation-test','quotation-test')`,
    [salesEmployeeId, salesEmployeeEmail, JSON.stringify([{ department: 'Sales Department', role: 'Sales Employee', roleKey: 'sales_employee' }])]
  );
  const salesToken = `quotation-sales-${randomUUID()}`;
  salesSessionHash = createHash('sha256').update(salesToken).digest('hex');
  await pool.query(
    `INSERT INTO erp_sessions(token_hash,user_id,email,display_name,role,role_key,department,employee_id,expires_at)
     VALUES($1,$2,$3,'Quotation Sales Permission Test','Sales Employee','sales_employee','Sales Department',$2,now()+interval '1 hour')`,
    [salesSessionHash, salesEmployeeId, salesEmployeeEmail]
  );
  const salesHeaders = { Authorization: `Bearer ${salesToken}`, 'X-ERP-Department': 'Sales Department' };
  const salesQuotationPageData = await api('/api/quotations', { headers: salesHeaders });
  assert(salesQuotationPageData.status === 200, 'Sales Employee can load quotation data for the quotation creation page');
  const machineItemByName = await api('/api/inventory/item-lookup?search=Quotation%20Machine%20Fixture', { headers: salesHeaders });
  assert(machineItemByName.status === 200 && machineItemByName.body.records.some((row) => row.itemCode === machineItemCode), 'Sales Employee can read Inventory Item Master lookup results by item name');
  const machineItemByCode = await api(`/api/inventory/item-lookup?search=${encodeURIComponent(machineItemCode)}`, { headers: salesHeaders });
  assert(machineItemByCode.status === 200 && machineItemByCode.body.records.length === 1, 'quotation item search supports item code');
  const machineItemByDescription = await api('/api/inventory/item-lookup?search=searchable%20description', { headers: salesHeaders });
  assert(machineItemByDescription.status === 200 && machineItemByDescription.body.records.some((row) => row.itemCode === machineItemCode), 'quotation item search supports Inventory Item Master descriptions');
  const selectedItem = machineItemByName.body.records.find((row) => row.itemCode === machineItemCode);
  assert(selectedItem.description === 'Quotation sub-part searchable description' && selectedItem.hsnSac === '8479' && selectedItem.specification === 'SS304 test spec' && !('currentQty' in selectedItem) && !('unitCost' in selectedItem), 'quotation item lookup returns only descriptive item fields, never stock quantities or inventory cost');
  const generalInventoryRead = await api('/api/inventory/items', { headers: salesHeaders });
  assert(generalInventoryRead.status === 403, 'Sales Employee still cannot use the general Inventory Item Master API');
  const inventoryWrites = await Promise.all([
    api('/api/inventory/items', { method: 'POST', headers: salesHeaders, body: JSON.stringify({ data: { itemCode: machineItemCode, materialName: 'Blocked' } }) }),
    api(`/api/inventory/items/${encodeURIComponent(machineItemCode)}`, { method: 'DELETE', headers: salesHeaders, body: JSON.stringify({ reason: 'Blocked' }) }),
    api('/api/inventory/opening-stock', { method: 'POST', headers: salesHeaders, body: '{}' }),
    api('/api/inventory/adjustments', { method: 'POST', headers: salesHeaders, body: '{}' }),
    api('/api/inventory/transfers', { method: 'POST', headers: salesHeaders, body: '{}' })
  ]);
  assert(inventoryWrites.every((result) => result.status === 403), 'Sales Employee is denied inventory add, delete, receive/opening-stock, adjust, and transfer operations');
  assert(hasPermissionForRole('sales_employee', 'inventory.item.lookup') &&
    !hasPermissionForRole('sales_employee', 'inventory.view') &&
    !hasPermissionForRole('sales_employee', 'inventory.manage') &&
    !hasPermissionForRole('sales_employee', 'inventory.adjust') &&
    hasPermissionForRole('store_manager', 'inventory.view') && hasPermissionForRole('store_manager', 'inventory.adjust'),
  'quotation-only read scope does not grant Sales general Inventory permissions and preserves Store Manager permissions');
  const adminInventoryRead = await api('/api/inventory/items');
  assert(adminInventoryRead.status === 200, 'Admin retains the existing general Inventory Item Master access');
  storeManagerEmployeeId = `QMP-STORE-${randomUUID().slice(0, 12)}`;
  const storeManagerEmail = `${storeManagerEmployeeId.toLowerCase()}@example.test`;
  await pool.query(
    `INSERT INTO employees(id,employee_id,name,email,password_hash,active,department,role,role_key,department_assignments,payload,created_by,updated_by)
     VALUES($1,$1,'Inventory Store Manager Test',$2,'',true,'Store Department','Store Manager','store_manager',$3::jsonb,'{}'::jsonb,'quotation-test','quotation-test')`,
    [storeManagerEmployeeId, storeManagerEmail, JSON.stringify([{ department: 'Store Department', role: 'Store Manager', roleKey: 'store_manager' }])]
  );
  const storeManagerToken = `quotation-store-manager-${randomUUID()}`;
  storeManagerSessionHash = createHash('sha256').update(storeManagerToken).digest('hex');
  await pool.query(
    `INSERT INTO erp_sessions(token_hash,user_id,email,display_name,role,role_key,department,employee_id,expires_at)
     VALUES($1,$2,$3,'Inventory Store Manager Test','Store Manager','store_manager','Store Department',$2,now()+interval '1 hour')`,
    [storeManagerSessionHash, storeManagerEmployeeId, storeManagerEmail]
  );
  const storeManagerInventoryRead = await api('/api/inventory/items', {
    headers: { Authorization: `Bearer ${storeManagerToken}`, 'X-ERP-Department': 'Store Department' }
  });
  assert(storeManagerInventoryRead.status === 200, 'Store Manager retains general Inventory Item Master reads');
  storeDeleteItemCode = `QMP-D-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const storeDeleteCreated = await api('/api/inventory/items', {
    method: 'POST',
    headers: { Authorization: `Bearer ${storeManagerToken}`, 'X-ERP-Department': 'Store Department' },
    body: JSON.stringify({ data: { itemCode: storeDeleteItemCode, materialName: 'Store deletion test item', unit: 'Nos' }, version: 0 })
  });
  assert(storeDeleteCreated.status === 201, 'Store Manager can create an Inventory Item Master record');
  const storeDeleteResult = await api(`/api/inventory/items/${encodeURIComponent(storeDeleteItemCode)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${storeManagerToken}`, 'X-ERP-Department': 'Store Department' },
    body: JSON.stringify({ version: 1, reason: 'Isolated Store Manager item deletion test' })
  });
  assert(storeDeleteResult.status === 200 && storeDeleteResult.body.record.deleted_at, 'Store Manager can soft-delete an unused zero-stock item with a reason');

  const number = await api('/api/quotations/next-number', { method: 'POST', body: '{}' });
  assert(number.status === 200 && /^QT\d{6,}$/.test(number.body.quotationNumber), 'Database reserves a quotation number in the existing QTYYYY sequence format');
  const quotationNumber = number.body.quotationNumber;
  const createToken = randomUUID();
  const payload = {
    companyDetails: { companyName: 'Test Company' },
    customerDetails: { customerName: 'Isolated Test Customer', companyName: 'Test Company' },
    quotationDetails: { quotationNumber, quotationDate: new Date().toISOString().slice(0, 10), currency: 'INR', exchangeRate: 1, projectId: 'QTEST' },
    items: [{
      itemName: 'Test item', quantity: 2, unitPrice: 10, amount: 20,
      subParts: [
        {
          inventoryItemCode: machineItemCode,
          inventoryItemName: 'Quotation Machine Fixture',
          description: 'Quotation sub-part searchable description',
          quantity: 2,
          unit: 'Nos',
          hsnSac: '8479',
          category: 'Machine Sub-Part',
          specification: 'SS304 test spec',
          inventoryItemSnapshot: selectedItem
        },
        {
          inventoryItemCode: 'SECOND-QMP-FIXTURE',
          inventoryItemName: 'Second quotation sub-part',
          description: 'Second quotation sub-part',
          quantity: 1,
          unit: 'Each'
        }
      ]
    }],
    totals: { grandTotal: 20 }
  };
  const created = await api('/api/quotations', { method: 'POST', body: JSON.stringify({ data: payload, createToken }) });
  assert(created.status === 201 && created.body.record.version === 1, 'Create returns database-confirmed quotation version 1');
  const duplicate = await api('/api/quotations', { method: 'POST', body: JSON.stringify({ data: payload, createToken }) });
  assert(duplicate.status === 200 && duplicate.body.duplicate, 'Retry with the same idempotency token returns the existing quotation');

  const list = await api('/api/quotations');
  assert(list.status === 200 && list.body.records.some((item) => item.reference === quotationNumber), 'List and refresh read the quotation from PostgreSQL');
  const detail = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`);
  assert(detail.status === 200 && detail.body.record.payload.items[0].itemName === 'Test item' &&
    detail.body.record.payload.items[0].subParts[0].inventoryItemCode === machineItemCode &&
    detail.body.record.payload.items[0].subParts[0].inventoryItemSnapshot.specification === 'SS304 test spec' &&
    detail.body.record.payload.items[0].subParts[1].inventoryItemCode === 'SECOND-QMP-FIXTURE',
  'Detail read restores multiple selected machine sub-parts with their item references and descriptive snapshots');

  const updateA = { ...payload, quotationDetails: { ...payload.quotationDetails, notes: 'Concurrent A' } };
  const updateB = { ...payload, quotationDetails: { ...payload.quotationDetails, notes: 'Concurrent B' } };
  const concurrent = await Promise.all([
    api(`/api/quotations/${encodeURIComponent(quotationNumber)}`, { method: 'PUT', body: JSON.stringify({ data: updateA, version: 1 }) }),
    api(`/api/quotations/${encodeURIComponent(quotationNumber)}`, { method: 'PUT', body: JSON.stringify({ data: updateB, version: 1 }) })
  ]);
  assert(concurrent.filter((item) => item.status === 200).length === 1 && concurrent.filter((item) => item.status === 409).length === 1, 'Concurrent edits allow one versioned update and reject the stale update');
  const stale = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`, { method: 'PUT', body: JSON.stringify({ data: payload, version: 1 }) });
  assert(stale.status === 409, 'Stale-version update is rejected');

  const persisted = await pool.query('SELECT version,deleted_at,payload FROM quotations WHERE quotation_number=$1', [quotationNumber]);
  assert(persisted.rowCount === 1 && Number(persisted.rows[0].version) === 2 && persisted.rows[0].payload.quotationDetails.notes?.startsWith('Concurrent'), 'Actual PostgreSQL row contains the winning concurrent edit');
  const deleted = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`, { method: 'DELETE', body: JSON.stringify({ version: 2, reason: 'Automated isolated API test' }) });
  assert(deleted.status === 200, 'Admin deletion is confirmed by the API');
  const tombstone = await pool.query('SELECT deleted_at,deleted_by,delete_reason FROM quotations WHERE quotation_number=$1', [quotationNumber]);
  assert(tombstone.rowCount === 1 && tombstone.rows[0].deleted_at && tombstone.rows[0].deleted_by, 'Delete is durable soft deletion with actor and reason in PostgreSQL');
  const audits = await pool.query("SELECT action FROM erp_audit_log WHERE module='quotations' AND record_id=$1 ORDER BY id", [quotationNumber]);
  assert(audits.rows.some((row) => row.action === 'CREATE') && audits.rows.some((row) => row.action === 'UPDATE') && audits.rows.some((row) => row.action === 'SOFT_DELETE'), 'Create, update, and deletion audit rows are preserved');
  assert((await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`)).status === 404, 'Deleted quotation is absent from authoritative active detail reads');

  await stop();
  await start();
  const afterRestart = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`);
  assert(afterRestart.status === 404, 'Deleted state remains authoritative after server restart');
  const reused = await api('/api/quotations', { method: 'POST', body: JSON.stringify({ data: payload, createToken: randomUUID() }) });
  assert(reused.status === 409, 'Deleted quotation number cannot be recreated after restart');
  console.log(`Quotation PostgreSQL integration: ${assertions} passed, 0 failed.`);
} catch (error) {
  console.error(`Quotation PostgreSQL integration failed after ${assertions} assertions: ${error.stack || error.message}`);
  process.exitCode = 1;
} finally {
  await stop();
  if (storeManagerSessionHash) await pool.query('DELETE FROM erp_sessions WHERE token_hash=$1', [storeManagerSessionHash]).catch(() => {});
  if (storeManagerEmployeeId) await pool.query('DELETE FROM employees WHERE id=$1', [storeManagerEmployeeId]).catch(() => {});
  if (storeDeleteItemCode) await pool.query('DELETE FROM inventory_items WHERE item_code=$1', [storeDeleteItemCode]).catch(() => {});
  if (salesSessionHash) await pool.query('DELETE FROM erp_sessions WHERE token_hash=$1', [salesSessionHash]).catch(() => {});
  if (salesEmployeeId) await pool.query('DELETE FROM employees WHERE id=$1', [salesEmployeeId]).catch(() => {});
  if (machineItemCode) await pool.query('DELETE FROM inventory_items WHERE item_code=$1', [machineItemCode]).catch(() => {});
  await pool.end();
}

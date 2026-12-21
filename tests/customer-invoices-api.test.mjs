/** Guarded PostgreSQL integration test for Customer Invoices. */
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') {
  throw new Error('Refusing Customer Invoice tests outside vyavashta_test.');
}
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required.');

const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing DB writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_CUSTOMER_INVOICE_TEST_PORT || 3384);
const base = `http://127.0.0.1:${port}`;
let child;
let token = '';
let assertions = 0;
let migrationFixture;
let salesOrderFixture;
const assert = (condition, label) => {
  if (!condition) throw new Error(label);
  assertions += 1;
  console.log(`PASS ${label}`);
};
const api = async (path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}`, 'X-ERP-Department': 'Admin' } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const prepareMigrationFixture = async () => {
  const tracking = await pool.query("SELECT to_regclass('public.schema_migrations') AS table_name");
  if (!tracking.rows[0]?.table_name) return;
  const applied = await pool.query("SELECT 1 FROM schema_migrations WHERE version='103_customer_invoice_project_po_and_legacy_receipts'");
  if (applied.rowCount) return;
  const columns = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema='public' AND table_name='customer_invoices'
       AND column_name IN ('amount_received','received_inr')`
  );
  if (columns.rowCount !== 2) return;

  migrationFixture = `CIT-MIGRATION-${Date.now()}`;
  const date = new Date().toISOString().slice(0, 10);
  const payload = {
    invoiceDetails: { invoiceNumber: migrationFixture, invoiceDate: date, amountReceived: 25, paymentStatus: 'Partial' },
    customerDetails: { companyName: 'Migration History Test' },
    totals: { grandTotal: 100 },
    receivedINR: 25
  };
  await pool.query(
    `INSERT INTO customer_invoices
      (invoice_number,invoice_date,customer_name,amount_received,received_inr,grand_total,balance_due,
       amount_inr,balance_inr,payload,created_by,updated_by)
     VALUES($1,$2,'Migration History Test',25,25,100,75,100,75,$3::jsonb,'test','test')`,
    [migrationFixture, date, JSON.stringify(payload)]
  );
};
const start = async () => {
  const env = { ...process.env, ERP_TEST_MODE: '1', ERP_RUN_STARTUP_MIGRATIONS: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete env.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
  for (let index = 0; index < 100; index += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '103_customer_invoice_project_po_and_legacy_receipts')) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Isolated Customer Invoice server did not become ready.');
};
const stop = async () => {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  child = null;
};

try {
  await prepareMigrationFixture();
  await start();
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
  });
  token = login.body.token;
  assert(login.status === 200 && token, 'Admin authentication succeeds');

  const schema = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema='public' AND table_name='customer_invoices'
       AND column_name IN ('amount_received','received_inr','customer_po_number')`
  );
  assert(schema.rows.some((row) => row.column_name === 'customer_po_number') &&
    !schema.rows.some((row) => ['amount_received', 'received_inr'].includes(row.column_name)),
  'Migration adds Customer PO reference and removes only the retired invoice receipt columns');
  if (migrationFixture) {
    const archived = await pool.query('SELECT amount,amount_inr FROM customer_invoice_legacy_receipts WHERE invoice_number=$1', [migrationFixture]);
    assert(archived.rowCount === 1 && Number(archived.rows[0].amount) === 25 && Number(archived.rows[0].amount_inr) === 25,
      'Migration preserves existing invoice receipt aggregates in the legacy history table');
  }

  const reserved = await Promise.all([1, 2].map(() => api('/api/customer-invoices/next-number', {
    method: 'POST', body: JSON.stringify({ date: new Date().toISOString().slice(0, 10) })
  })));
  assert(reserved.every((result) => /^INV-\d{4}-\d{4,}$/.test(result.body.invoiceNumber)) &&
    reserved[0].body.invoiceNumber !== reserved[1].body.invoiceNumber,
  'Concurrent invoice number reservations remain unique');

  const number = `CIT-${Date.now()}`;
  const date = new Date().toISOString().slice(0, 10);
  const salesOrderNumber = `SO-CIT-${Date.now()}`;
  salesOrderFixture = salesOrderNumber;
  await pool.query(
    `INSERT INTO sales_orders(so_number,so_date,customer_name,project_id,payload,created_by,updated_by)
     VALUES($1,$2,'Invoice Test Co','CITEST',$3::jsonb,'invoice-test','invoice-test')`,
    [salesOrderNumber, date, JSON.stringify({
      soDetails: { soNumber: salesOrderNumber, projectId: 'CITEST', customerPoNumber: 'CPO-TEST' },
      items: [
        { itemName: 'Test item', itemPartNo: 'PART-SALES-1', quantity: 2, unitPrice: 15, amount: 30, drawingNo: 'DWG-1', lotNumber: 'LOT-1', hsnSac: '8483', gst: '0' }
      ]
    })]
  );
  const payload = {
    invoiceDetails: {
      invoiceNumber: number, invoiceDate: date, dueDate: date, quotationRef: 'QT-TEST', salesOrderRef: salesOrderNumber,
      dcRef: 'DC-TEST', projectId: 'CITEST', customerPoNumber: 'CPO-TEST',
      paymentStatus: 'Pending', balanceDue: 30, currency: 'INR', exchangeRate: 1
    },
    customerDetails: { customerName: 'Invoice Test Customer', companyName: 'Invoice Test Co' },
    billTo: { name: 'Invoice Test Co' }, shipTo: { name: 'Invoice Test Co' }, companyDetails: {},
    items: [{ itemName: 'Test item', itemPartNo: 'PART-SALES-1', quantity: 2, unitPrice: 15, amount: 30, gst: '0' }],
    totals: { subtotal: 30, grandTotal: 30 }, currency: 'INR', amountINR: 30, balanceINR: 30
  };
  const mismatchedProject = await api('/api/customer-invoices', {
    method: 'POST',
    body: JSON.stringify({
      data: { ...payload, invoiceDetails: { ...payload.invoiceDetails, invoiceNumber: `${number}-BAD`, projectId: 'OTHER-PROJECT' } },
      createToken: randomUUID()
    })
  });
  assert(mismatchedProject.status === 400, 'API rejects a Project ID that conflicts with its linked Sales Order');
  const createToken = randomUUID();
  const created = await api('/api/customer-invoices', { method: 'POST', body: JSON.stringify({ data: payload, createToken }) });
  assert(created.status === 201 && created.body.record.version === 1, 'Create accepts an invoice without any received-payment property');
  assert(created.body.record.customerPoNumber === 'CPO-TEST' &&
    created.body.record.payload.invoiceDetails.projectId === 'CITEST' &&
    !Object.hasOwn(created.body.record.payload.invoiceDetails, 'projectName') &&
    created.body.record.payload.items[0].itemPartNo === 'PART-SALES-1',
  'Customer PO Number and Project ID are returned, Project Name is removed, and Item / Part No. is returned');
  assert(!Object.hasOwn(created.body.record, 'amountReceived') &&
    !Object.hasOwn(created.body.record.payload.invoiceDetails, 'amountReceived') &&
    !Object.hasOwn(created.body.record.payload, 'receivedINR'),
  'Invoice responses do not expose the removed payment-received fields');

  const retry = await api('/api/customer-invoices', { method: 'POST', body: JSON.stringify({ data: payload, createToken }) });
  assert(retry.status === 200 && retry.body.duplicate, 'Create retry remains idempotent');
  const persisted = await pool.query(
    'SELECT version,customer_name,project_id,customer_po_number,grand_total,balance_due FROM customer_invoices WHERE invoice_number=$1',
    [number]
  );
  const lines = await pool.query(
    'SELECT count(*)::int AS n FROM customer_invoice_items WHERE invoice_number=$1',
    [number]
  );
  const persistedLine = await pool.query(
    'SELECT payload FROM customer_invoice_items WHERE invoice_number=$1 ORDER BY line_number LIMIT 1',
    [number]
  );
  assert(persisted.rowCount === 1 && persisted.rows[0].customer_name === 'Invoice Test Co' &&
    persisted.rows[0].project_id === 'CITEST' && persisted.rows[0].customer_po_number === 'CPO-TEST' &&
    Number(persisted.rows[0].grand_total) === 30 && Number(persisted.rows[0].balance_due) === 30 && lines.rows[0].n === 1 &&
    persistedLine.rows[0]?.payload?.itemPartNo === 'PART-SALES-1',
  'PostgreSQL persists invoice, project link, Customer PO and unchanged totals');

  const legacyInput = {
    ...payload,
    invoiceDetails: { ...payload.invoiceDetails, amountReceived: 999, balanceDue: 0, paymentStatus: 'Paid' },
    receivedINR: 999, balanceINR: 0
  };
  const legacyUpdate = await api(`/api/customer-invoices/${number}`, {
    method: 'PUT', body: JSON.stringify({ data: legacyInput, version: 1 })
  });
  assert(legacyUpdate.status === 200 && legacyUpdate.body.record.status === 'Pending' &&
    Number(legacyUpdate.body.record.payload.invoiceDetails.balanceDue) === 30 &&
    !Object.hasOwn(legacyUpdate.body.record.payload.invoiceDetails, 'amountReceived'),
  'Legacy payment fields are ignored and cannot alter invoice balance or status');

  const a = { ...payload, invoiceDetails: { ...payload.invoiceDetails, notes: 'Concurrent edit A' } };
  const b = { ...payload, invoiceDetails: { ...payload.invoiceDetails, notes: 'Concurrent edit B' } };
  const edits = await Promise.all([a, b].map((data) => api(`/api/customer-invoices/${number}`, {
    method: 'PUT', body: JSON.stringify({ data, version: 2 })
  })));
  assert(edits.filter((result) => result.status === 200).length === 1 && edits.filter((result) => result.status === 409).length === 1,
    'Concurrent invoice edits still reject stale versions');
  const row = await pool.query('SELECT version,grand_total,balance_due,payload FROM customer_invoices WHERE invoice_number=$1', [number]);
  assert(Number(row.rows[0].version) === 3 && Number(row.rows[0].grand_total) === 30 && Number(row.rows[0].balance_due) === 30,
    'Invoice revision keeps grand total and balance calculations independent of removed receipt input');

  const listed = await api('/api/customer-invoices');
  const listedRecord = listed.body.records.find((record) => record.reference === number);
  assert(Boolean(listedRecord) && listedRecord.customerPoNumber === 'CPO-TEST' && listedRecord.payload.invoiceDetails.projectId === 'CITEST',
    'List and reopen data retain the selected Project ID and Customer PO');
  assert(!Object.hasOwn(listedRecord, 'amountReceived'), 'Invoice listing omits the removed received amount');

  const genericWrite = await api('/api/state/customerInvoiceHistory', { method: 'PUT', body: JSON.stringify({ data: [] }) });
  assert(genericWrite.status === 400, 'Generic erp_state API still rejects invoice history writes');
  const deleted = await api(`/api/customer-invoices/${number}`, {
    method: 'DELETE', body: JSON.stringify({ version: 3, reason: 'isolated integration test' })
  });
  assert(deleted.status === 200, 'Admin soft-delete behavior remains intact');
  const deletion = await pool.query('SELECT deleted_at,deleted_by,delete_reason FROM customer_invoices WHERE invoice_number=$1', [number]);
  assert(deletion.rows[0].deleted_at && deletion.rows[0].deleted_by && deletion.rows[0].delete_reason,
    'Invoice record and deletion history remain durable in PostgreSQL');
  assert((await api(`/api/customer-invoices/${number}`)).status === 404, 'Soft-deleted invoice is excluded from active reads');

  await stop();
  await start();
  assert((await api(`/api/customer-invoices/${number}`)).status === 404, 'Soft-deleted invoice remains absent after server restart');
  console.log(`Customer Invoice PostgreSQL integration: ${assertions} passed, 0 failed.`);
} catch (error) {
  console.error(`Customer Invoice integration failed after ${assertions}: ${error.stack || error.message}`);
  process.exitCode = 1;
} finally {
  await stop();
  if (salesOrderFixture) {
    await pool.query("UPDATE sales_orders SET deleted_at=COALESCE(deleted_at,now()),deleted_by='invoice-test',delete_reason='test fixture cleanup' WHERE so_number=$1", [salesOrderFixture]).catch(() => {});
  }
  if (migrationFixture) {
    await pool.query("UPDATE customer_invoices SET deleted_at=COALESCE(deleted_at,now()),deleted_by='invoice-test',delete_reason='migration test fixture cleanup' WHERE invoice_number=$1").catch(() => {});
  }
  await pool.end();
}

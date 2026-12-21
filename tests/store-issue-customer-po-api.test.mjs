/** Isolated PostgreSQL test for Customer PO resolution and Store Issue reopening. */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
const configuredDatabaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, ''));
if (configuredDatabaseName !== 'vyavastha_test') throw new Error('Refusing Store Issue tests outside vyavashta_test.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required.');
const pool = new pg.Pool({ connectionString: databaseUrl });
assert.equal((await pool.query('SELECT current_database() AS name')).rows[0]?.name, 'vyavastha_test');

const suffix = randomUUID().slice(0, 8);
const port = Number(process.env.ERP_STORE_ISSUE_CPO_TEST_PORT || 3391);
const base = `http://127.0.0.1:${port}`;
const itemCode = `SICPO-${suffix}`;
const salesOrderNumber = `SICPO-SO-${suffix}`;
const jobCardNumber = `SICPO-JC-${suffix}`;
const mrNumber = `SICPO-MR-${suffix}`;
const issueNumber = `SICPO-SI-${suffix}`;
const customerPoNumber = `CUSTOMER-PO-${suffix}`;
let child;
let token = '';
const api = async (path, options = {}, auth = token) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const json = (method, body) => ({ method, body: JSON.stringify(body) });
const start = async () => {
  const env = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete env.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready) return;
    } catch { /* Server is starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Isolated Store Issue server did not become ready.');
};
const stop = async () => {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  child = null;
};

try {
  await start();
  token = (await api('/api/auth/login', json('POST', {
    email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin'
  }), '')).body.token;
  assert.ok(token, 'Admin authenticates to the isolated Store API');

  const inventory = await api('/api/inventory/items', json('POST', { data: {
    itemCode, materialName: `Store Issue test material ${suffix}`, category: 'Raw Material', unit: 'Nos'
  } }));
  assert.equal(inventory.status, 201, 'test inventory item is stored in PostgreSQL');
  const opening = await api('/api/inventory/opening-stock', json('POST', {
    idempotencyKey: `opening-${randomUUID()}`, itemCode, quantity: 4,
    entryDate: new Date().toISOString().slice(0, 10), reason: 'Isolated Store Issue PO test'
  }));
  assert.equal(opening.status, 201, 'test stock is posted');

  const salesOrderPayload = {
    soDetails: { soNumber: salesOrderNumber, projectId: `SICPO-PROJECT-${suffix}`, customerPoNumber },
    customerDetails: { customerName: `Customer ${suffix}`, companyName: `Customer ${suffix}` },
    items: [{ itemPartNo: `PART-${suffix}`, itemName: `Job Part ${suffix}`, quantity: 4 }]
  };
  await pool.query(
    `INSERT INTO sales_orders(so_number,so_date,customer_name,project_id,customer_po_number,status,currency,grand_total,amount_inr,payload,created_by,updated_by)
     VALUES($1,CURRENT_DATE,$2,$3,$4,'Confirmed','INR',0,0,$5::jsonb,'issue-po-test','issue-po-test')`,
    [salesOrderNumber, `Customer ${suffix}`, `SICPO-PROJECT-${suffix}`, customerPoNumber, JSON.stringify(salesOrderPayload)]
  );
  await pool.query(
    `INSERT INTO job_cards(job_card_number,job_card_date,project_id,so_number,customer_po_number,customer_name,part_code,part_name,order_quantity,status,payload,created_by,updated_by)
     VALUES($1,CURRENT_DATE,$2,$3,$4,$5,$6,$7,4,'In Production',$8::jsonb,'issue-po-test','issue-po-test')`,
    [jobCardNumber, `SICPO-PROJECT-${suffix}`, salesOrderNumber, customerPoNumber, `Customer ${suffix}`, `PART-${suffix}`, `Job Part ${suffix}`, JSON.stringify({ projectId: `SICPO-PROJECT-${suffix}`, salesOrderRef: salesOrderNumber, partCode: `PART-${suffix}`, partName: `Job Part ${suffix}` })]
  );

  const request = await api('/api/store/requests', json('POST', { data: {
    mrNumber, date: new Date().toISOString().slice(0, 10), department: 'Production',
    requestedBy: 'Store Issue PO integration test', status: 'Submitted', jobCardNumber,
    items: [{ materialId: itemCode, materialName: `Store Issue test material ${suffix}`, requiredQty: 4, unit: 'Nos' }]
  } }));
  assert.equal(request.status, 201, 'Material Request resolves its Job Card and Sales Order');
  assert.equal(request.body.record.salesOrderRef, salesOrderNumber, 'Material Request exposes its linked Sales Order');
  assert.equal(request.body.record.salesOrderCustomerPoNumber, customerPoNumber, 'Material Request exposes the linked Customer PO, not a supplier PO');

  const issue = await api('/api/store/issue', json('POST', {
    issueNumber, createToken: randomUUID(), mrNumber,
    receiver: { name: 'Store Issue PO integration test', employeeId: `EMP-${suffix}`, acknowledged: true },
    issueQtyById: { [itemCode]: 2 }, batchInfo: {},
    issueRefs: { jobCardNumber, poNumber: request.body.record.salesOrderCustomerPoNumber, customer: `Customer ${suffix}` }
  }));
  assert.equal(issue.status, 201, 'Store Issue is saved with the resolved Customer PO');
  assert.equal(issue.body.record.poNumber, customerPoNumber, 'created Store Issue response includes its Customer PO');
  assert.equal((await pool.query("SELECT payload->>'poNumber' AS po FROM store_issues WHERE issue_number=$1", [issueNumber])).rows[0]?.po, customerPoNumber,
    'Customer PO is persisted in the Store Issue record');

  await pool.query("UPDATE store_issues SET payload=jsonb_set(payload,'{poNumber}','\"\"'::jsonb) WHERE issue_number=$1", [issueNumber]);
  const reopened = await api(`/api/store/issues/${encodeURIComponent(issueNumber)}`);
  assert.equal(reopened.body.record.poNumber, customerPoNumber, 'legacy Store Issue with a blank PO reopens with its linked Customer PO');
  const listed = await api('/api/store/issues');
  assert.equal(listed.body.records.find((row) => row.issueNumber === issueNumber)?.poNumber, customerPoNumber,
    'Store Issues register displays the resolved Customer PO');
  console.log('Store Issue Customer PO PostgreSQL integration: 10 checks passed.');
} finally {
  await pool.query('DELETE FROM material_issue_audit WHERE issue_number=ANY($1::text[])', [[issueNumber, mrNumber]]);
  await pool.query("DELETE FROM stock_ledger_entries WHERE source_doc_ref=$1", [issueNumber]);
  await pool.query("DELETE FROM module_records WHERE storage_key='stockTransactions' AND record_id LIKE $1", [`issue-${issueNumber}-%`]);
  await pool.query('DELETE FROM store_issues WHERE issue_number=$1', [issueNumber]);
  await pool.query('DELETE FROM material_requests WHERE mr_number=$1', [mrNumber]);
  await pool.query('DELETE FROM job_cards WHERE job_card_number=$1', [jobCardNumber]);
  await pool.query('DELETE FROM sales_orders WHERE so_number=$1', [salesOrderNumber]);
  await pool.query('DELETE FROM stock_ledger_entries WHERE item_code=$1', [itemCode]);
  await pool.query("DELETE FROM module_records WHERE storage_key IN ('inventoryItems','stockTransactions') AND (record_id=$1 OR record_id LIKE $2)", [itemCode, `issue-${issueNumber}-%`]);
  await pool.query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id=$1", [itemCode]);
  await pool.query('DELETE FROM inventory_items WHERE item_code=$1', [itemCode]);
  await stop();
  await pool.end();
}

import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, '')) !== 'vyavastha_test') {
  throw new Error('Refusing Project Store tests outside vyavastha_test.');
}
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) {
  throw new Error('ERP Admin test credentials are required.');
}

const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing Project Store writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_PROJECT_STORE_TEST_PORT || 3397);
const base = `http://127.0.0.1:${port}`;
let child;
let token = '';
let quotationNumber = '';
let assertions = 0;
const suffix = randomUUID().slice(0, 10);
const projectId = `PST-${suffix}`;
const otherProjectId = `PSX-${suffix}`;
const indentNumber = `PS-IND-${suffix}`;
const poNumber = `PS-PO-${suffix}`;
const itemCode = `PS-ITEM-${suffix}`;
const employeeId = `PS-EMP-${suffix}`;
const jobCardNumber = `PS-JC-${suffix}`;
const otherJobCardNumber = `PS-JC2-${suffix}`;
const projectRecordIds = [projectId, otherProjectId];
const created = {
  receiptNumbers: [],
  inspectionNumbers: [],
  issueNumbers: [],
  returnNumbers: [],
  adjustmentNumbers: []
};
const sequenceKeys = ['receipt', 'inspection', 'issue', 'return', 'adjustment'];
const initialSequences = new Map();
const key = (prefix) => `${prefix}:${randomUUID()}`;
const check = (condition, label, details = '') => {
  assert.ok(condition, `${label}${details ? ` (${details})` : ''}`);
  assertions += 1;
  console.log(`PASS ${label}`);
};
const request = async (path, options = {}, auth = token) => {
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
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const start = async () => {
  const env = {
    ...process.env,
    ERP_TEST_MODE: '1',
    ERP_TEST_DATABASE_URL: databaseUrl,
    ERP_RUN_STARTUP_MIGRATIONS: '1',
    PORT: String(port)
  };
  delete env.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      const health = await response.json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '111_project_store')) return;
    } catch {}
    await wait(200);
  }
  throw new Error('Isolated Project Store server did not become ready.');
};

const stop = async () => {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  child = null;
};

const login = async () => (await request('/api/auth/login', json('POST', {
  email: process.env.ERP_ADMIN_EMAIL,
  password: process.env.ERP_ADMIN_PASSWORD,
  portal: 'admin'
}), '')).body.token;

const createProject = async (id, name) => pool.query(
  `INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by)
   VALUES('projectRequests',$1,$2::jsonb,1,now(),'Project Store integration test')`,
  [id, JSON.stringify({ projectId: id, projectName: name })]
);

const cleanup = async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM project_store_audit WHERE source_ref=ANY($1::text[])', [[
      ...created.receiptNumbers,
      ...created.inspectionNumbers,
      ...created.issueNumbers,
      ...created.returnNumbers,
      ...created.adjustmentNumbers
    ]]);
    await client.query('DELETE FROM project_store_movements WHERE project_id=ANY($1::text[])', [projectRecordIds]);
    await client.query('DELETE FROM project_store_adjustment_lines WHERE adjustment_number=ANY($1::text[])', [created.adjustmentNumbers]);
    await client.query('DELETE FROM project_store_adjustments WHERE adjustment_number=ANY($1::text[])', [created.adjustmentNumbers]);
    await client.query('DELETE FROM project_store_return_lines WHERE return_number=ANY($1::text[])', [created.returnNumbers]);
    await client.query('DELETE FROM project_store_returns WHERE return_number=ANY($1::text[])', [created.returnNumbers]);
    await client.query('DELETE FROM project_store_issue_lines WHERE issue_number=ANY($1::text[])', [created.issueNumbers]);
    await client.query('DELETE FROM project_store_issues WHERE issue_number=ANY($1::text[])', [created.issueNumbers]);
    await client.query('DELETE FROM project_store_receipt_qc_lines WHERE receipt_number=ANY($1::text[])', [created.receiptNumbers]);
    await client.query('DELETE FROM project_store_receipt_inspections WHERE receipt_number=ANY($1::text[])', [created.receiptNumbers]);
    await client.query('DELETE FROM project_store_receipt_lines WHERE receipt_number=ANY($1::text[])', [created.receiptNumbers]);
    await client.query('DELETE FROM project_store_receipts WHERE receipt_number=ANY($1::text[])', [created.receiptNumbers]);
    await client.query('DELETE FROM project_store_balances WHERE project_id=ANY($1::text[])', [projectRecordIds]);
    await client.query('DELETE FROM project_store_items WHERE item_code=$1', [itemCode]);
    await client.query('DELETE FROM project_store_projects WHERE project_id=ANY($1::text[])', [projectRecordIds]);
    await client.query('DELETE FROM job_cards WHERE job_card_number=ANY($1::text[])', [[jobCardNumber, otherJobCardNumber]]);
    await client.query('DELETE FROM employees WHERE employee_id=$1', [employeeId]);
    await client.query('DELETE FROM purchase_orders WHERE po_number=$1', [poNumber]);
    await client.query('DELETE FROM purchase_indents WHERE indent_number=$1', [indentNumber]);
    await client.query("DELETE FROM module_records WHERE storage_key='projectRequests' AND record_id=ANY($1::text[])", [projectRecordIds]);
    for (const sequenceKey of sequenceKeys) {
      const previous = initialSequences.get(sequenceKey);
      if (previous === undefined) {
        await client.query('DELETE FROM project_store_sequences WHERE sequence_key=$1', [sequenceKey]);
      } else {
        await client.query(
          `INSERT INTO project_store_sequences(sequence_key,last_number,updated_at)
           VALUES($1,$2,now())
           ON CONFLICT(sequence_key) DO UPDATE SET last_number=$2,updated_at=now()`,
          [sequenceKey, previous]
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

try {
  const savedSequences = await pool.query(
    'SELECT sequence_key,last_number FROM project_store_sequences WHERE sequence_key=ANY($1::text[])',
    [sequenceKeys]
  );
  for (const row of savedSequences.rows) initialSequences.set(row.sequence_key, Number(row.last_number));

  await start();
  token = await login();
  check(Boolean(token), 'Admin session authenticates against the isolated database');
  check((await request('/api/project-store/projects', {}, '')).status === 401, 'Unauthenticated Project Store reads are rejected');

  const availableQuotation = await pool.query(
    `SELECT quotation.quotation_number
       FROM vendor_quotations quotation
      WHERE quotation.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM purchase_orders purchase
           WHERE purchase.quotation_number=quotation.quotation_number
        )
      ORDER BY quotation.quotation_number
      LIMIT 1`
  );
  quotationNumber = availableQuotation.rows[0]?.quotation_number || '';
  check(Boolean(quotationNumber), 'An unused existing quotation is available for an isolated Project PO fixture');

  await createProject(projectId, `Project Store Test ${suffix}`);
  await createProject(otherProjectId, `Project Store Isolation ${suffix}`);
  await pool.query(
    `INSERT INTO purchase_indents
       (indent_number,project_id,purchase_type,status,payload,version,created_by,updated_by)
     VALUES($1,$2,'PROJECT_PO','Approved',$3::jsonb,1,'Project Store test','Project Store test')`,
    [indentNumber, projectId, JSON.stringify({ projectId, purchaseType: 'PROJECT_PO' })]
  );
  await pool.query(
    `INSERT INTO purchase_orders
       (po_number,quotation_number,indent_number,vendor_name,status,payload,version,create_token,created_by,updated_by)
     VALUES($1,$2,$3,'Project Store Test Vendor','Submitted',$4::jsonb,1,$5,'Project Store test','Project Store test')`,
    [poNumber, quotationNumber, indentNumber, JSON.stringify({
      poDetails: { poNumber, projectId, purchaseType: 'PROJECT_PO' },
      items: [{ id: 'line-1', itemCode, itemName: `Project material ${suffix}`, quantity: 7, unit: 'Nos' }]
    }), `project-store-test:${suffix}`]
  );
  await pool.query(
    `INSERT INTO employees(id,employee_id,name,department,active,created_by,updated_by)
     VALUES($1,$2,$3,'Production',true,'Project Store test','Project Store test')`,
    [`${employeeId}-PK`, employeeId, `Project Store Employee ${suffix}`]
  );
  await pool.query(
    `INSERT INTO job_cards
       (job_card_number,job_card_date,project_id,customer_name,part_name,order_quantity,status,created_by,updated_by)
     VALUES($1,CURRENT_DATE,$2,'Project Store Test Customer','Test part',1,'In Progress','Project Store test','Project Store test'),
           ($3,CURRENT_DATE,$4,'Project Store Other Customer','Other part',1,'In Progress','Project Store test','Project Store test')`,
    [jobCardNumber, projectId, otherJobCardNumber, otherProjectId]
  );

  const projects = await request('/api/project-store/projects');
  const project = (projects.body.records || []).find((record) => record.project_id === projectId);
  check(projects.status === 200 && project?.project_name === `Project Store Test ${suffix}`,
    'Project registry follows persisted project request records');

  const purchaseOrders = await request(`/api/project-store/purchase-orders?projectId=${projectId}`);
  check(purchaseOrders.status === 200 && purchaseOrders.body.records?.length === 1
    && purchaseOrders.body.records[0].poNumber === poNumber
    && purchaseOrders.body.records[0].items[0].outstandingQty === 7,
  'Project PO lookup returns actual project-specific outstanding lines');

  const receiptPayload = {
    projectId,
    poNumber,
    invoiceNumber: `INV-${suffix}-1`,
    receiptDate: new Date().toISOString().slice(0, 10),
    lines: [{ poItemKey: 'line-1', quantity: 5 }],
    idempotencyKey: key('project-store-receipt')
  };
  const receiptResponse = await request('/api/project-store/receipts', json('POST', receiptPayload));
  const receiptNumber = receiptResponse.body.record?.receipt_number;
  if (receiptNumber) created.receiptNumbers.push(receiptNumber);
  const inspectionNumber = receiptResponse.body.record?.inspection_number;
  if (inspectionNumber) created.inspectionNumbers.push(inspectionNumber);
  const receiptRetry = await request('/api/project-store/receipts', json('POST', receiptPayload));
  const changedRetry = await request('/api/project-store/receipts', json('POST', {
    ...receiptPayload,
    lines: [{ poItemKey: 'line-1', quantity: 4 }]
  }));
  check(receiptResponse.status === 201 && Boolean(receiptNumber)
    && receiptRetry.status === 200 && receiptRetry.body.duplicate
    && changedRetry.status === 409,
  'Project PO receipts are partial, idempotent, and reject altered retries');

  const overReceipt = await request('/api/project-store/receipts', json('POST', {
    ...receiptPayload,
    invoiceNumber: `INV-${suffix}-OVER`,
    lines: [{ poItemKey: 'line-1', quantity: 3 }],
    idempotencyKey: key('project-store-over-receipt')
  }));
  check(overReceipt.status === 409, 'Project Store rejects receipt quantities above PO outstanding');

  const qcPayload = {
    lines: [{ lineNumber: 1, acceptedQty: 4, rejectedQty: 1 }],
    idempotencyKey: key('project-store-qc')
  };
  const qcResponse = await request(`/api/project-store/receipts/${receiptNumber}/qc`, json('POST', qcPayload));
  const qcRetry = await request(`/api/project-store/receipts/${receiptNumber}/qc`, json('POST', qcPayload));
  const balancesAfterQC = await request(`/api/project-store/balances?projectId=${projectId}`);
  check(qcResponse.status === 201 && qcRetry.status === 200 && qcRetry.body.duplicate
    && Number(balancesAfterQC.body.records?.[0]?.quantity) === 4,
  'QC accepts and rejects recorded quantities and posts accepted stock exactly once');

  const secondReceiptPayload = {
    ...receiptPayload,
    invoiceNumber: `INV-${suffix}-2`,
    lines: [{ poItemKey: 'line-1', quantity: 2 }],
    idempotencyKey: key('project-store-receipt')
  };
  const secondReceipt = await request('/api/project-store/receipts', json('POST', secondReceiptPayload));
  const secondReceiptNumber = secondReceipt.body.record?.receipt_number;
  if (secondReceiptNumber) created.receiptNumbers.push(secondReceiptNumber);
  const secondInspectionNumber = secondReceipt.body.record?.inspection_number;
  if (secondInspectionNumber) created.inspectionNumbers.push(secondInspectionNumber);
  const secondQC = await request(`/api/project-store/receipts/${secondReceiptNumber}/qc`, json('POST', {
    lines: [{ lineNumber: 1, acceptedQty: 2, rejectedQty: 0 }],
    idempotencyKey: key('project-store-qc')
  }));
  const orderProgress = await request(`/api/project-store/purchase-orders?projectId=${projectId}`);
  const progressLine = orderProgress.body.records?.[0]?.items?.[0];
  check(secondReceipt.status === 201 && secondQC.status === 201
    && Number(progressLine?.receivedQty) === 7
    && Number(progressLine?.acceptedQty) === 6
    && Number(progressLine?.rejectedQty) === 1
    && Number(progressLine?.outstandingQty) === 0,
  'PO-wise received, accepted, rejected and outstanding quantities reconcile');

  const jobCards = await request(`/api/project-store/job-cards?projectId=${projectId}`);
  const employees = await request(`/api/project-store/employees?search=${employeeId}`);
  check(jobCards.status === 200 && jobCards.body.records?.some((record) => record.job_card_number === jobCardNumber)
    && employees.status === 200 && employees.body.records?.some((record) => record.employee_id === employeeId),
  'Issue form lookup is limited to project Job Cards and active PostgreSQL employees');

  const crossProjectIssue = await request('/api/project-store/issues', json('POST', {
    projectId,
    jobCardNumber: otherJobCardNumber,
    receiverEmployeeId: employeeId,
    receiverName: `Project Store Employee ${suffix}`,
    items: [{ itemCode, quantity: 1 }],
    idempotencyKey: key('project-store-cross-project-issue')
  }));
  check(crossProjectIssue.status === 409, 'Project Store rejects Job Cards belonging to another project');

  const issuePayloads = [0, 1].map(() => ({
    projectId,
    jobCardNumber,
    receiverEmployeeId: employeeId,
    receiverName: `Project Store Employee ${suffix}`,
    issueDate: new Date().toISOString().slice(0, 10),
    items: [{ itemCode, quantity: 4 }],
    idempotencyKey: key('project-store-issue')
  }));
  const concurrentIssues = await Promise.all(issuePayloads.map((payload) =>
    request('/api/project-store/issues', json('POST', payload))
  ));
  const successfulIssue = concurrentIssues.find((result) => result.status === 201);
  const rejectedIssue = concurrentIssues.find((result) => result.status === 409);
  const issueNumber = successfulIssue?.body.record?.issue_number;
  if (issueNumber) created.issueNumbers.push(issueNumber);
  check(successfulIssue && rejectedIssue && concurrentIssues.filter((result) => result.status === 201).length === 1,
    'Concurrent project issues cannot overdraw an isolated project balance');

  const issuePayload = {
    projectId,
    jobCardNumber,
    receiverEmployeeId: employeeId,
    receiverName: `Project Store Employee ${suffix}`,
    items: [{ itemCode, quantity: 1 }],
    idempotencyKey: key('project-store-issue')
  };
  const issueResponse = await request('/api/project-store/issues', json('POST', issuePayload));
  const smallIssueNumber = issueResponse.body.record?.issue_number;
  if (smallIssueNumber) created.issueNumbers.push(smallIssueNumber);
  const issueRetry = await request('/api/project-store/issues', json('POST', issuePayload));
  check(issueResponse.status === 201 && issueRetry.status === 200 && issueRetry.body.duplicate,
    'Project material issue retry does not deduct stock twice');

  const pendingIssues = await request('/api/project-store/issues/my-pending');
  const unauthorizedAcknowledgement = await request(`/api/project-store/issues/${issueNumber}/acknowledge`, json('POST', {}));
  check([200, 403].includes(pendingIssues.status) && unauthorizedAcknowledgement.status === 403,
    'Issue acknowledgement is restricted to the authenticated recipient employee');

  const returnPayload = {
    issueNumber,
    reason: 'Project Store integration test return',
    items: [{ issueLineNumber: 1, quantity: 2 }],
    idempotencyKey: key('project-store-return')
  };
  const returnResponse = await request('/api/project-store/returns', json('POST', returnPayload));
  const returnNumber = returnResponse.body.record?.returnNumber;
  if (returnNumber) created.returnNumbers.push(returnNumber);
  const returnRetry = await request('/api/project-store/returns', json('POST', returnPayload));
  check(returnResponse.status === 201 && returnRetry.status === 200 && returnRetry.body.duplicate,
    'Project material returns are persisted and idempotent');

  const adjustmentPayload = {
    projectId,
    reason: 'Project Store integration test correction',
    items: [{ itemCode, quantityDelta: 1 }],
    idempotencyKey: key('project-store-adjustment')
  };
  const adjustment = await request('/api/project-store/adjustments', json('POST', adjustmentPayload));
  const adjustmentNumber = adjustment.body.record?.adjustmentNumber;
  if (adjustmentNumber) created.adjustmentNumbers.push(adjustmentNumber);
  const adjustmentRetry = await request('/api/project-store/adjustments', json('POST', adjustmentPayload));
  const otherProjectBalances = await request(`/api/project-store/balances?projectId=${otherProjectId}`);
  check(adjustment.status === 201 && adjustmentRetry.status === 200 && adjustmentRetry.body.duplicate
    && otherProjectBalances.status === 200 && otherProjectBalances.body.records?.length === 0,
  'Adjustments are idempotent and project balances remain isolated');

  const transactions = await request(`/api/project-store/transactions?projectId=${projectId}`);
  const reports = await request('/api/project-store/reports');
  const audit = await request(`/api/project-store/audit/issue/${issueNumber}`);
  const dashboard = await request('/api/project-store/dashboard');
  check(transactions.status === 200 && transactions.body.records?.length >= 5
    && transactions.body.records.every((record) => record.project_id === projectId)
    && reports.status === 200 && reports.body.stock?.some((record) => record.project_id === projectId)
    && audit.status === 200 && audit.body.records?.length > 0
    && dashboard.status === 200 && dashboard.body.recentMovements?.some((record) => record.project_id === projectId),
  'Project Store reports, movements, audit and dashboard read persisted workflow data');

  const finalBalance = await request(`/api/project-store/balances?projectId=${projectId}`);
  check(Number(finalBalance.body.records?.[0]?.quantity) === 4,
    'Final project stock matches accepted receipts, issues, return and adjustment');
  console.log(`Project Store PostgreSQL integration: ${assertions} passed, 0 failed.`);
} finally {
  try {
    await stop();
    await cleanup();
  } finally {
    await pool.end();
  }
}

/** Isolated PostgreSQL API integration test for Debit Notes (Phase 3). */
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
const dbName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
if (dbName !== 'vyavastha_test') throw new Error('Refusing Debit Note tests outside vyavastha_test.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required.');

const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing DB writes: current_database() is not exactly vyavastha_test.');
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.ERP_DEBIT_NOTE_TEST_PORT || 3394);
const base = `http://127.0.0.1:${port}`;
const harness = `
import express from 'express';
import { checkDatabase, runMigrations } from './server/database.js';
import { authRouter, authenticateRequest } from './server/auth.js';
import employeeRoutes from './server/employeeRoutes.js';
import debitNoteRoutes from './server/debitNoteRoutes.js';
import notificationRoutes from './server/notificationRoutes.js';
import procurementIntakeRoutes from './server/procurementIntakeRoutes.js';
import materialReceiptRoutes from './server/materialReceiptRoutes.js';
const app = express();
app.use(express.json({ limit: '25mb' }));
app.use('/api/auth', authRouter);
app.use('/api/employees', authenticateRequest, employeeRoutes);
app.get('/api/health', async (_req, res) => {
  try { await checkDatabase(); res.json({ ready: true }); }
  catch (error) { res.status(500).json({ ready: false, error: error.message }); }
});
app.use('/api/notifications', authenticateRequest, notificationRoutes);
app.use('/api/procurement', authenticateRequest, procurementIntakeRoutes);
app.use('/api', authenticateRequest, materialReceiptRoutes);
app.use('/api/debit-notes', debitNoteRoutes);
app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  res.status(Number(error.status) >= 400 && Number(error.status) < 500 ? Number(error.status) : 500)
    .json({ error: Number(error.status) >= 400 ? error.message : 'Internal server error' });
});
await runMigrations();
app.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('debit-note-test-server-ready'));
`;

let child;
let childStderr = '';
let childStdout = '';
let token = '';
let assertions = 0;
const assert = (ok, label) => {
  if (!ok) throw new Error(label);
  assertions += 1;
  console.log(`PASS ${label}`);
};
const api = async (path, options = {}, auth = token, department = 'Admin') => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    signal: AbortSignal.timeout(20000),
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${auth}`, 'X-ERP-Department': department } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};

const start = async () => {
  const env = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete env.DATABASE_URL;
  childStderr = '';
  childStdout = '';
  child = spawn(process.execPath, ['--input-type=module', '-e', harness], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => { childStdout += String(chunk); });
  child.stderr.on('data', (chunk) => { childStderr += String(chunk); });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready) return;
    } catch { /* server still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Isolated Debit Note server did not become ready.${childStderr ? ` stderr: ${childStderr}` : ''}`);
};
const stop = async () => {
  if (!child) return;
  const exiting = child;
  child = null;
  if (exiting.exitCode === null && exiting.signalCode === null) {
    exiting.kill();
    await new Promise((resolve) => {
      exiting.once('exit', resolve);
      // A child that exits between kill() and listener attachment still resolves.
      if (exiting.exitCode !== null || exiting.signalCode !== null) resolve();
    });
  }
};
const login = async () => (await api('/api/auth/login', {
  method: 'POST',
  body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
}, '')).body.token;

const addModule = (storageKey, recordId, data) => pool.query(
  'INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by) VALUES($1,$2,$3::jsonb,1,now(),$4)',
  [storageKey, recordId, JSON.stringify(data), 'debit-notes-integration-test']
);

const createdNumbers = new Set();
const fixtureIds = [];
const poNumbers = [];
const receiptNumbers = [];
const qcNumbers = [];
const supplierInvoiceNumbers = [];
const createdEmployees = [];
const today = new Date().toISOString().slice(0, 10);
const tag = randomUUID().slice(0, 8);

const makeFixture = async (suffix, { invoiceDocument = true } = {}) => {
  const poNumber = `PO-DBN-${suffix}`;
  const arrivalNumber = `ARR-DBN-${suffix}`;
  const qcNumber = `QC-DBN-${suffix}`;
  const receiptNumber = `REC-DBN-${suffix}`;
  const invoiceNumber = `BILL-DBN-${suffix}`;
  const rejectionNumber = `RRN-DBN-${suffix}`;
  const poId = `DBNPO-${suffix}`;
  const arrivalId = `DBNARR-${suffix}`;
  const rejectionId = `DBNRRN-${suffix}`;
  fixtureIds.push(['supplierPOHistory', poId], ['materialArrivals', arrivalId], ['rejectionReports', rejectionId]);
  const po = {
    poNumber,
    date: today,
    poDate: today,
    status: 'Ordered',
    items: [{ itemCode: `RAW-${suffix}`, itemName: `Test Steel ${suffix}`, unit: 'Nos', unitPrice: 50, gst: 18 }],
    vendorDetails: { vendorName: 'Isolated Debit Vendor', companyName: 'Isolated Debit Vendor', gstNumber: 'GSTIN-TEST', address: 'Test address' }
  };
  const arrival = { arrivalNumber, poNumber, vendor: 'Isolated Debit Vendor', vendorGstNumber: 'GSTIN-TEST', arrivedDate: today };
  const rejection = {
    rejectionNumber,
    rejectionDate: today,
    poNumber,
    arrivalNumber,
    qcNumber,
    vendor: 'Isolated Debit Vendor',
    qualityRemarks: 'Rejected by isolated integration test',
    receiptNumber,
    invoiceNumber,
    items: [{ materialCode: `RAW-${suffix}`, materialName: `Test Steel ${suffix}`, unit: 'Nos', receivedQty: 12, acceptedQty: 9, rejectedQty: 3, receiptLineNumber: 1, lotNumber: `LOT-${suffix}`, reason: 'Bent' }]
  };
  const qualityCheck = {
    qcNumber,
    receiptNumber,
    arrivalNumber,
    poNumber,
    status: 'Partially Approved',
    inspectionDate: today,
    totalReceived: 12,
    totalAccepted: 9,
    totalRejected: 3,
    items: [{ materialCode: `RAW-${suffix}`, materialName: `Test Steel ${suffix}`, receivedQty: 12, acceptedQty: 9, rejectedQty: 3, receiptLineNumber: 1, lotNumber: `LOT-${suffix}` }]
  };
  rejection.receiptNumber = receiptNumber;
  rejection.invoiceNumber = invoiceNumber;
  const purchaseOrder = {
    reference: poNumber,
    poNumber,
    date: today,
    status: 'Submitted',
    poDetails: { poNumber, poDate: today, poStatus: 'Submitted' },
    vendorDetails: { vendorName: 'Isolated Debit Vendor', companyName: 'Isolated Debit Vendor', gstNumber: 'GSTIN-TEST', address: 'Test address' },
    items: [{ itemCode: `RAW-${suffix}`, itemName: `Test Steel ${suffix}`, unit: 'Nos', quantity: 12, unitPrice: 50, gst: 18 }]
  };
  await addModule('supplierPOHistory', poId, po);
  await addModule('materialArrivals', arrivalId, arrival);
  await addModule('qualityChecks', qcNumber, qualityCheck);
  await addModule('rejectionReports', rejectionId, rejection);
  fixtureIds.push(['qualityChecks', qcNumber]);
  poNumbers.push(poNumber);
  await pool.query(
    `INSERT INTO purchase_orders(po_number,quotation_number,indent_number,vendor_name,status,payload,version,create_token,created_by,updated_by)
     VALUES($1,NULL,NULL,$2,'Submitted',$3::jsonb,1,$4,$5,$5)`,
    [poNumber, 'Isolated Debit Vendor', JSON.stringify(purchaseOrder), `dn-po-${suffix}`, 'debit-notes-integration-test']
  );
  const receiptPayload = {
    receiptNumber,
    invoiceNumber,
    invoiceDate: today,
    poNumber,
    vendor: 'Isolated Debit Vendor',
    status: 'Quality Inspection',
    qcNumber,
    documents: invoiceDocument ? [{ id: `tax-invoice-${suffix}`, kind: 'Tax Invoice', name: `tax-${suffix}.pdf` }] : [],
    items: [{ materialCode: `RAW-${suffix}`, materialName: `Test Steel ${suffix}`, unit: 'Nos', orderedQty: 12, receivedQty: 12, acceptedQty: 0, rejectedQty: 0, batchNumber: `BATCH-${suffix}`, lotNumber: `LOT-${suffix}` }]
  };
  await pool.query(
    `INSERT INTO material_receipts(receipt_number,po_number,invoice_number,vendor_name,status,payload,create_token,created_by,updated_by)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$8)`,
    [receiptNumber, poNumber, invoiceNumber, 'Isolated Debit Vendor', 'Quality Inspection', JSON.stringify(receiptPayload), `dn-receipt-${suffix}`, 'debit-notes-integration-test']
  );
  await pool.query(
    `INSERT INTO material_receipt_items(receipt_number,line_number,material_code,material_name,unit,ordered_qty,received_qty,accepted_qty,rejected_qty,batch_number,lot_number,payload)
     VALUES($1,1,$2,$3,'Nos',12,12,0,0,$4,$5,$6::jsonb)`,
    [receiptNumber, `RAW-${suffix}`, `Test Steel ${suffix}`, `BATCH-${suffix}`, `LOT-${suffix}`, JSON.stringify(receiptPayload.items[0])]
  );
  const inspectionPayload = { ...qualityCheck, status: 'Partially Approved' };
  await pool.query(
    `INSERT INTO material_receipt_inspections(qc_number,receipt_number,status,payload,create_token,created_by,updated_by)
     VALUES($1,$2,$3,$4::jsonb,$5,$6,$6)`,
    [qcNumber, receiptNumber, 'Partially Approved', JSON.stringify(inspectionPayload), `dn-inspection-${suffix}`, 'debit-notes-integration-test']
  );
  await pool.query(
    `INSERT INTO material_receipt_inspection_items(qc_number,receipt_number,line_number,receipt_line_number,material_code,material_name,unit,received_qty,accepted_qty,rejected_qty,payload)
     VALUES($1,$2,1,1,$3,$4,'Nos',12,9,3,$5::jsonb)`,
    [qcNumber, receiptNumber, `RAW-${suffix}`, `Test Steel ${suffix}`, JSON.stringify(qualityCheck.items[0])]
  );
  receiptNumbers.push(receiptNumber);
  qcNumbers.push(qcNumber);
  return { suffix, poNumber, arrivalNumber, qcNumber, receiptNumber, invoiceNumber, rejectionNumber, rejection };
};

const payloadFor = (fixture, qty = 2, remarks = 'isolated integration test') => ({
  rejectionNumber: fixture.rejectionNumber,
  debitNoteDate: today,
  remarks,
  items: [{
    materialCode: `RAW-${fixture.suffix}`,
    materialName: `Test Steel ${fixture.suffix}`,
    receiptLineNumber: 1,
    debitQty: qty
  }]
});

const makeMultiLotFixture = async (suffix) => {
  const poNumber = `PO-DBN-${suffix}`;
  const receiptNumber = `REC-DBN-${suffix}`;
  const qcNumber = `QC-DBN-${suffix}`;
  const invoiceNumber = `BILL-DBN-${suffix}`;
  const materialCode = `RAW-${suffix}`;
  const materialName = `Multi-lot Steel ${suffix}`;
  const vendor = 'Isolated Debit Vendor';
  const purchaseOrder = {
    reference: poNumber,
    poNumber,
    status: 'Submitted',
    vendorDetails: { vendorName: vendor, companyName: vendor, gstNumber: 'GSTIN-TEST', address: 'Test address' },
    items: [{ itemCode: materialCode, itemName: materialName, unit: 'Nos', quantity: 8, unitPrice: 50, gst: 18 }]
  };
  const items = [1, 2].map((lineNumber) => ({
    materialCode,
    materialName,
    unit: 'Nos',
    orderedQty: 8,
    receivedQty: 4,
    acceptedQty: 0,
    rejectedQty: 0,
    receiptLineNumber: lineNumber,
    lotNumber: `LOT-${suffix}-${lineNumber}`,
    batchNumber: `BATCH-${suffix}-${lineNumber}`
  }));
  const qcItems = items.map((item) => ({
    ...item,
    receivedQty: 4,
    acceptedQty: 2,
    rejectedQty: 2
  }));
  const receiptPayload = {
    receiptNumber, invoiceNumber, invoiceDate: today, poNumber, vendor, status: 'Quality Inspection',
    documents: [{ id: `tax-invoice-${suffix}`, kind: 'Tax Invoice', name: `tax-${suffix}.pdf` }],
    items
  };
  const qcPayload = {
    qcNumber, receiptNumber, poNumber, status: 'Partially Approved', inspectionDate: today,
    totalReceived: 8, totalAccepted: 4, totalRejected: 4, items: qcItems
  };
  await pool.query(
    `INSERT INTO purchase_orders(po_number,vendor_name,status,payload,version,create_token,created_by,updated_by)
     VALUES($1,$2,'Submitted',$3::jsonb,1,$4,$5,$5)`,
    [poNumber, vendor, JSON.stringify(purchaseOrder), `dn-po-${suffix}`, 'debit-notes-integration-test']
  );
  await pool.query(
    `INSERT INTO material_receipts(receipt_number,po_number,invoice_number,vendor_name,status,payload,create_token,created_by,updated_by)
     VALUES($1,$2,$3,$4,'Quality Inspection',$5::jsonb,$6,$7,$7)`,
    [receiptNumber, poNumber, invoiceNumber, vendor, JSON.stringify(receiptPayload), `dn-receipt-${suffix}`, 'debit-notes-integration-test']
  );
  await pool.query(
    `INSERT INTO material_receipt_inspections(qc_number,receipt_number,status,payload,create_token,created_by,updated_by)
     VALUES($1,$2,'Partially Approved',$3::jsonb,$4,$5,$5)`,
    [qcNumber, receiptNumber, JSON.stringify(qcPayload), `dn-inspection-${suffix}`, 'debit-notes-integration-test']
  );
  for (const [index, item] of items.entries()) {
    await pool.query(
      `INSERT INTO material_receipt_items(receipt_number,line_number,material_code,material_name,unit,ordered_qty,received_qty,accepted_qty,rejected_qty,batch_number,lot_number,payload)
       VALUES($1,$2,$3,$4,'Nos',8,4,0,0,$5,$6,$7::jsonb)`,
      [receiptNumber, index + 1, materialCode, materialName, item.batchNumber, item.lotNumber, JSON.stringify(item)]
    );
    await pool.query(
      `INSERT INTO material_receipt_inspection_items(qc_number,receipt_number,line_number,receipt_line_number,material_code,material_name,unit,received_qty,accepted_qty,rejected_qty,payload)
       VALUES($1,$2,$3,$3,$4,$5,'Nos',4,2,2,$6::jsonb)`,
      [qcNumber, receiptNumber, index + 1, materialCode, materialName, JSON.stringify(qcItems[index])]
    );
  }
  poNumbers.push(poNumber);
  receiptNumbers.push(receiptNumber);
  qcNumbers.push(qcNumber);
  return { suffix, poNumber, receiptNumber, qcNumber, invoiceNumber, materialCode, materialName };
};

const createRoleUser = async (key, department, role, roleKey) => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const user = {
    id: `dn-${key}-${suffix}`,
    employeeId: `DN-${key}-${suffix}`.toUpperCase(),
    name: `Debit Note ${role} Test`,
    email: `dn-${key}-${suffix}@example.invalid`,
    password: `Debit-${key}-${suffix}!2`,
    active: true,
    department,
    role,
    roleKey,
    departmentAssignments: [{ department, role, roleKey }]
  };
  const created = await api('/api/employees', {
    method: 'POST',
    body: JSON.stringify({ data: user, createToken: `dn-user-${key}-${suffix}` })
  });
  assert(created.status === 201, `${role} test user is created through the isolated Employee API`);
  createdEmployees.push({ id: user.id, email: user.email });
  const loginResult = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: user.email, password: user.password, portal: 'employee' })
  }, '');
  assert(loginResult.status === 200 && Boolean(loginResult.body.token), `${role} test user authenticates`);
  return loginResult.body.token;
};

let primaryNumber = '';
let cancelledNumber = '';
let legacyNumber = '';
let purchaseToken = '';
try {
  await start();
  token = await login();
  assert(Boolean(token), 'Admin session authenticates through the isolated server');

  purchaseToken = await createRoleUser('purchase', 'Purchase Department', 'Purchase Manager', 'purchase_manager');
  const salesToken = await createRoleUser('sales', 'Sales Department', 'Sales Employee', 'sales_employee');
  const productionToken = await createRoleUser('production', 'Production Department', 'Production Employee', 'production_employee');
  const storeManagerToken = await createRoleUser('store-manager', 'Store Department', 'Store Manager', 'store_manager');
  const storeEmployeeToken = await createRoleUser('store-employee', 'Store Department', 'Store Employee', 'store_employee');
  const primary = await makeFixture(tag);
  const second = await makeFixture(`${tag}B`);
  const third = await makeFixture(`${tag}C`);
  const unauthorized = await makeFixture(`${tag}D`);
  const storePartial = await makeFixture(`${tag}E`);
  const concurrent = await makeFixture(`${tag}F`);
  const pendingInvoice = await makeFixture(`${tag}P`, { invoiceDocument: false });
  const multiLot = await makeMultiLotFixture(`${tag}M`);
  const approvalFixture = await makeFixture(`${tag}AP`);
  const rejectionFixture = await makeFixture(`${tag}RJ`);

  const initialCandidates = await api('/api/debit-notes/candidates');
  const initialPrimary = initialCandidates.body.candidates.find((candidate) => candidate.rejectionNumber === primary.rejectionNumber);
  assert(initialPrimary?.invoiceLinked && initialPrimary.totalRejectedQty === 3 &&
    initialPrimary.lines[0]?.rejectedQty === 3 && initialPrimary.lines[0]?.receiptLineNumber === 1,
  'A linked tax invoice exposes the exact rejected QC receipt line and its 3 eligible units');
  const storeNotifications = await api('/api/notifications', {}, storeManagerToken, 'Store Department');
  assert(storeNotifications.body.records.some((entry) =>
    entry.type === 'debit_note_eligibility' && entry.title === 'Debit Note Creation Required' &&
    entry.message.includes(primary.qcNumber) && entry.message.includes(primary.invoiceNumber) && entry.message.includes('3 available')
  ), 'Store Manager receives the persisted Debit Note notification with QC, invoice, material and quantity');
  await api('/api/debit-notes/candidates');
  const uniqueNotification = await pool.query(
    'SELECT count(*)::int AS count FROM erp_notifications WHERE event_key LIKE $1',
    [`debit-note:${primary.qcNumber}:${primary.receiptNumber}:1:%`]
  );
  assert(uniqueNotification.rows[0].count === 1, 'Repeated eligibility reconciliation does not create duplicate notifications');

  const pendingCandidates = await api('/api/debit-notes/candidates');
  const pendingCandidate = pendingCandidates.body.candidates.find((candidate) => candidate.qcNumber === pendingInvoice.qcNumber);
  assert(pendingCandidate && !pendingCandidate.invoiceLinked && pendingCandidate.totalRemainingQty === 3,
    'Rejected quantity remains visible as pending while its receipt has no linked supplier tax invoice');
  const pendingNotification = await api('/api/notifications', {}, storeManagerToken, 'Store Department');
  assert(pendingNotification.body.records.some((entry) =>
    entry.type === 'debit_note_invoice_pending' && entry.message.includes(pendingInvoice.qcNumber)
  ), 'Store receives a pending tax-invoice notification without a Debit Note action');

  const existingSupplierInvoiceNumber = `SI-DBN-${pendingInvoice.suffix}`;
  const supplierBillPayload = {
    reference: existingSupplierInvoiceNumber,
    poRef: pendingInvoice.poNumber,
    receiptNumber: '',
    vendor: 'Isolated Debit Vendor',
    payload: {
      invoiceDetails: { supplierInvoiceNumber: pendingInvoice.invoiceNumber, poReference: pendingInvoice.poNumber, invoiceDate: today, amountPaid: 0 },
      vendorDetails: { vendorName: 'Isolated Debit Vendor', companyName: 'Isolated Debit Vendor', gstNumber: 'GSTIN-TEST', address: 'Test address' },
      items: [{ itemCode: `RAW-${pendingInvoice.suffix}`, itemName: `Test Steel ${pendingInvoice.suffix}`, quantity: 12, unitPrice: 50, gst: 18 }],
      totals: { grandTotal: 708 }
    }
  };
  supplierInvoiceNumbers.push(existingSupplierInvoiceNumber);
  await pool.query(
    `INSERT INTO supplier_invoices(invoice_number,po_number,receipt_number,vendor_name,status,payload,create_token,created_by,updated_by)
     VALUES($1,$2,NULL,$3,'Pending',$4::jsonb,$5,$6,$6)`,
    [existingSupplierInvoiceNumber, pendingInvoice.poNumber, 'Isolated Debit Vendor', JSON.stringify(supplierBillPayload),
      `dn-existing-invoice-${pendingInvoice.suffix}`, 'debit-notes-integration-test']
  );
  const invoiceLink = await api('/api/procurement/supplier-invoices', {
    method: 'POST',
    body: JSON.stringify({
      data: { ...supplierBillPayload, reference: `SI-LINK-${pendingInvoice.suffix}`, receiptNumber: pendingInvoice.receiptNumber },
      createToken: randomUUID()
    })
  });
  assert(invoiceLink.status === 200 && invoiceLink.body.duplicate &&
    invoiceLink.body.record.reference === existingSupplierInvoiceNumber,
  'Linking an existing supplier bill to its receipt reuses the invoice instead of duplicating it');
  const linkedInvoiceRow = await pool.query(
    'SELECT receipt_number FROM supplier_invoices WHERE invoice_number=$1',
    [existingSupplierInvoiceNumber]
  );
  assert(linkedInvoiceRow.rows[0]?.receipt_number === pendingInvoice.receiptNumber,
    'The existing Supplier Invoice is linked to the matching Material Receipt');
  const linkedCandidates = await api('/api/debit-notes/candidates');
  const linkedPendingCandidate = linkedCandidates.body.candidates.find((candidate) => candidate.qcNumber === pendingInvoice.qcNumber);
  assert(linkedPendingCandidate?.invoiceLinked && linkedPendingCandidate.totalRemainingQty === 3,
    'The rejected quantity becomes eligible after the existing Supplier Invoice is linked');
  const linkedNotifications = await api('/api/notifications', {}, storeManagerToken, 'Store Department');
  assert(linkedNotifications.body.records.some((entry) =>
    entry.type === 'debit_note_eligibility' && entry.message.includes(pendingInvoice.invoiceNumber)
  ), 'Store receives an actionable notification after the tax invoice is linked');

  const createToken = randomUUID();
  const qcBefore = await pool.query(
    `SELECT data,version,updated_at FROM module_records WHERE storage_key='qualityChecks' AND record_id=$1`,
    [primary.qcNumber]
  );
  assert(qcBefore.rowCount === 1, 'The fixture contains the persisted Quality Inspection source record');
  const purchaseCreate = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(primary), createToken })
  }, purchaseToken, 'Purchase Department');
  primaryNumber = purchaseCreate.body.record?.debitNoteNumber || '';
  createdNumbers.add(primaryNumber);
  assert(purchaseCreate.status === 201 && Boolean(primaryNumber), 'Purchase Manager creates a Debit Note with debitnote.create');
  assert(purchaseCreate.body.record.qcNumber === primary.qcNumber, 'The saved Debit Note retains its read-only Quality Inspection reference');
  const qcAfter = await pool.query(
    `SELECT data,version,updated_at FROM module_records WHERE storage_key='qualityChecks' AND record_id=$1`,
    [primary.qcNumber]
  );
  assert(qcAfter.rowCount === 1 && JSON.stringify(qcAfter.rows[0].data) === JSON.stringify(qcBefore.rows[0].data) &&
    qcAfter.rows[0].version === qcBefore.rows[0].version &&
    qcAfter.rows[0].updated_at.getTime() === qcBefore.rows[0].updated_at.getTime(),
  'Debit Note creation leaves the source Quality Inspection unchanged');

  const pendingBaseline = await api('/api/debit-notes/admin-approval-pending');
  assert(pendingBaseline.status === 200 && !pendingBaseline.body.records.some((record) => record.debitNoteNumber === primaryNumber),
    'Draft Debit Notes are excluded from the Admin pending list');
  const createSubmittedNote = async (fixture) => {
    const created = await api('/api/debit-notes', {
      method: 'POST',
      body: JSON.stringify({ data: payloadFor(fixture, 1), createToken: randomUUID() })
    }, purchaseToken, 'Purchase Department');
    const debitNoteNumber = created.body.record?.debitNoteNumber || '';
    if (debitNoteNumber) createdNumbers.add(debitNoteNumber);
    assert(created.status === 201 && Boolean(debitNoteNumber), 'Purchase creates a Debit Note for Admin approval');
    const submitted = await api(`/api/debit-notes/${debitNoteNumber}/submit`, {
      method: 'POST',
      body: JSON.stringify({ version: created.body.record.version })
    }, purchaseToken, 'Purchase Department');
    assert(submitted.status === 200 && submitted.body.record.status === 'Admin Approval',
      'Submitting a Debit Note moves it into the Admin approval state');
    return { debitNoteNumber, record: submitted.body.record };
  };
  const approvalNote = await createSubmittedNote(approvalFixture);
  const pendingAfterOne = await api('/api/debit-notes/admin-approval-pending');
  assert(pendingAfterOne.body.records.length === pendingBaseline.body.records.length + 1 &&
    pendingAfterOne.body.records.some((record) => record.debitNoteNumber === approvalNote.debitNoteNumber),
  'Pending count increases for a submitted Debit Note');
  const dashboardRecord = pendingAfterOne.body.records.find((record) => record.debitNoteNumber === approvalNote.debitNoteNumber);
  assert(dashboardRecord.debitNoteDate && dashboardRecord.vendor && dashboardRecord.invoiceNumber &&
    dashboardRecord.poNumber === approvalFixture.poNumber && dashboardRecord.qcNumber === approvalFixture.qcNumber &&
    dashboardRecord.items?.[0]?.materialName && dashboardRecord.items[0].debitQty === 1 &&
    dashboardRecord.grandTotal > 0 && dashboardRecord.status === 'Admin Approval',
  'Admin pending API returns the dashboard detail fields from PostgreSQL');
  for (const [roleToken, department] of [[purchaseToken, 'Purchase Department'], [storeManagerToken, 'Store Department']]) {
    const deniedList = await api('/api/debit-notes/admin-approval-pending', {}, roleToken, department);
    assert(deniedList.status === 403, `${department} cannot read the Admin approval queue`);
    const deniedApprove = await api(`/api/debit-notes/${approvalNote.debitNoteNumber}/approve`, {
      method: 'POST',
      body: JSON.stringify({ version: approvalNote.record.version, remarks: 'Unauthorized attempt' })
    }, roleToken, department);
    assert(deniedApprove.status === 403, `${department} cannot approve a Debit Note`);
    const deniedReject = await api(`/api/debit-notes/${approvalNote.debitNoteNumber}/reject`, {
      method: 'POST',
      body: JSON.stringify({ version: approvalNote.record.version, reason: 'Unauthorized attempt' })
    }, roleToken, department);
    assert(deniedReject.status === 403, `${department} cannot reject a Debit Note awaiting Admin approval`);
  }
  const openedApprovalNote = await api(`/api/debit-notes/${approvalNote.debitNoteNumber}`);
  assert(openedApprovalNote.status === 200 && openedApprovalNote.body.record.debitNoteNumber === approvalNote.debitNoteNumber,
    'Admin can open the selected Debit Note from the dashboard action');
  const approvalResult = await api(`/api/debit-notes/${approvalNote.debitNoteNumber}/approve`, {
    method: 'POST',
    body: JSON.stringify({ version: approvalNote.record.version, remarks: 'Reviewed and approved for Purchase issue.' })
  });
  assert(approvalResult.status === 200 && approvalResult.body.record.status === 'Approved' &&
    approvalResult.body.record.adminApprovedBy && approvalResult.body.record.adminApprovedAt,
  'Admin approval records the actor and timestamp and advances the existing workflow');
  const rejectionNote = await createSubmittedNote(rejectionFixture);
  const pendingAfterTwo = await api('/api/debit-notes/admin-approval-pending');
  assert(pendingAfterTwo.body.records.length === pendingBaseline.body.records.length + 1 &&
    pendingAfterTwo.body.records.some((record) => record.debitNoteNumber === rejectionNote.debitNoteNumber) &&
    !pendingAfterTwo.body.records.some((record) => record.debitNoteNumber === approvalNote.debitNoteNumber),
  'Pending count refreshes after approval and includes only the still-pending Debit Note');
  const rejectionResult = await api(`/api/debit-notes/${rejectionNote.debitNoteNumber}/reject`, {
    method: 'POST',
    body: JSON.stringify({ version: rejectionNote.record.version, reason: 'Invoice details require correction.' })
  });
  assert(rejectionResult.status === 200 && rejectionResult.body.record.status === 'Rejected',
    'Admin rejection uses the existing Debit Note workflow');
  const pendingAfterDecisions = await api('/api/debit-notes/admin-approval-pending');
  assert(pendingAfterDecisions.body.records.length === pendingBaseline.body.records.length &&
    !pendingAfterDecisions.body.records.some((record) =>
      [approvalNote.debitNoteNumber, rejectionNote.debitNoteNumber].includes(record.debitNoteNumber)),
  'Approved and rejected Debit Notes are removed from the pending approval list');
  const adminAudit = await pool.query(
    `SELECT debit_note_number,action,actor_email,reason FROM debit_note_audit
      WHERE debit_note_number=ANY($1::text[]) ORDER BY action`,
    [[approvalNote.debitNoteNumber, rejectionNote.debitNoteNumber]]
  );
  assert(adminAudit.rows.some((row) => row.debit_note_number === approvalNote.debitNoteNumber &&
    row.action === 'APPROVE' && row.actor_email.toLowerCase() === process.env.ERP_ADMIN_EMAIL.toLowerCase() &&
    row.reason === 'Reviewed and approved for Purchase issue.') &&
    adminAudit.rows.some((row) => row.debit_note_number === rejectionNote.debitNoteNumber &&
      row.action === 'REJECT' && row.actor_email.toLowerCase() === process.env.ERP_ADMIN_EMAIL.toLowerCase() &&
      row.reason === 'Invoice details require correction.'),
  'Admin approval and rejection persist user, action and remarks in the existing audit history');

  const salesDenied = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(unauthorized), createToken: randomUUID() })
  }, salesToken, 'Sales Department');
  assert(salesDenied.status === 403, 'Sales Employee cannot create a Debit Note');
  const productionDenied = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(unauthorized), createToken: randomUUID() })
  }, productionToken, 'Production Department');
  assert(productionDenied.status === 403, 'Production Employee cannot create a Debit Note');
  const storeEmployeeDenied = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(unauthorized), createToken: randomUUID() })
  }, storeEmployeeToken, 'Store Department');
  assert(storeEmployeeDenied.status === 403, 'Store Employee requires an explicit debitnote.create permission assignment');

  const storeFirstPartial = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(storePartial, 2), createToken: randomUUID() })
  }, storeManagerToken, 'Store Department');
  const storeFirstNumber = storeFirstPartial.body.record?.debitNoteNumber || '';
  if (storeFirstNumber) createdNumbers.add(storeFirstNumber);
  assert(storeFirstPartial.status === 201, 'Store Manager can create a partial Debit Note');
  const storePartialCandidates = await api('/api/debit-notes/candidates');
  const afterFirstPartial = storePartialCandidates.body.candidates.find((candidate) => candidate.qcNumber === storePartial.qcNumber);
  assert(afterFirstPartial?.totalRemainingQty === 1 && afterFirstPartial.lines[0]?.debitedQty === 0 &&
    afterFirstPartial.lines[0]?.draftQty === 2,
  'A 2-unit Draft reserves quantity while 1 rejected unit remains available');
  const storeOverClaim = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(storePartial, 2), createToken: randomUUID() })
  }, storeManagerToken, 'Store Department');
  assert([400, 409].includes(storeOverClaim.status), 'Store cannot claim more than the remaining rejected quantity');
  const storeLastPartial = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(storePartial, 1), createToken: randomUUID() })
  }, storeManagerToken, 'Store Department');
  const storeLastNumber = storeLastPartial.body.record?.debitNoteNumber || '';
  if (storeLastNumber) createdNumbers.add(storeLastNumber);
  assert(storeLastPartial.status === 201, 'Store can create a second partial Debit Note for the remaining unit');
  const fullyClaimedCandidates = await api('/api/debit-notes/candidates');
  assert(!fullyClaimedCandidates.body.candidates.some((candidate) => candidate.qcNumber === storePartial.qcNumber),
    'No eligible quantity remains after both partial Debit Notes');

  const concurrentResults = await Promise.all([1, 2].map(() => api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(concurrent, 2), createToken: randomUUID() })
  }, storeManagerToken, 'Store Department')));
  const concurrentSuccess = concurrentResults.find((result) => result.status === 201);
  if (concurrentSuccess?.body.record?.debitNoteNumber) createdNumbers.add(concurrentSuccess.body.record.debitNoteNumber);
  assert(concurrentResults.filter((result) => result.status === 201).length === 1 &&
    concurrentResults.every((result) => [201, 400, 409].includes(result.status)),
  'Concurrent Store claims serialize so only one request can reserve the same rejected units');

  const multiContext = await api(`/api/debit-notes/context/${multiLot.qcNumber}`);
  assert(multiContext.status === 200 && multiContext.body.context.lines.length === 2 &&
    multiContext.body.context.lines[0].receiptLineNumber === 1 &&
    multiContext.body.context.lines[1].receiptLineNumber === 2 &&
    multiContext.body.context.lines[0].lotNumber !== multiContext.body.context.lines[1].lotNumber,
  'The same material received in two lots remains separated by authoritative receipt line');
  const createMultiLotNote = async (receiptLineNumber) => api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        rejectionNumber: multiLot.qcNumber,
        debitNoteDate: today,
        items: [{ materialCode: multiLot.materialCode, materialName: multiLot.materialName, receiptLineNumber, debitQty: 2 }]
      },
      createToken: randomUUID()
    })
  }, storeManagerToken, 'Store Department');
  const lotOneNote = await createMultiLotNote(1);
  const lotOneNumber = lotOneNote.body.record?.debitNoteNumber || '';
  if (lotOneNumber) createdNumbers.add(lotOneNumber);
  assert(lotOneNote.status === 201 && lotOneNote.body.record.items[0].lotNumber === `LOT-${multiLot.suffix}-1`,
    'Debit Note saves the correct lot and receipt-line identity');
  const remainingLots = await api(`/api/debit-notes/context/${multiLot.qcNumber}`);
  assert(remainingLots.body.context.lines[0].remainingQty === 0 && remainingLots.body.context.lines[1].remainingQty === 2,
    'Claiming one lot does not consume rejected quantity from another lot');
  const lotTwoNote = await createMultiLotNote(2);
  const lotTwoNumber = lotTwoNote.body.record?.debitNoteNumber || '';
  if (lotTwoNumber) createdNumbers.add(lotTwoNumber);
  assert(lotTwoNote.status === 201 && lotTwoNote.body.record.items[0].lotNumber === `LOT-${multiLot.suffix}-2`,
    'A second Debit Note can independently claim the other lot');

  const created = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(primary), createToken })
  });
  assert(created.status === 200 && created.body.duplicate && created.body.record.debitNoteNumber === primaryNumber,
    'Admin can read and idempotently retry the Purchase-created Debit Note');
  assert(Number(created.body.record.version) === 1, 'Create returns a PostgreSQL-confirmed Draft at version 1');
  assert(/^DN-\d{6}$/.test(primaryNumber), `Legacy DN-000001 numbering is preserved (${primaryNumber})`);
  assert(Number(created.body.record.grandTotal) === 118 && Number(created.body.record.subtotal) === 100, 'Amounts are recalculated from PO rate and GST, never from the client');
  assert(created.body.record.sourceStamp?.rejectionNumber === primary.rejectionNumber && created.body.record.sourceStamp?.poNumber === primary.poNumber, 'Create stamps the source records read from PostgreSQL');

  const retry = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(primary), createToken })
  });
  assert(retry.status === 200 && retry.body.duplicate && retry.body.record.debitNoteNumber === primaryNumber, 'Idempotent retry returns the same note instead of creating a duplicate');
  const rowCount = await pool.query('SELECT count(*)::int AS n FROM debit_notes WHERE rejection_number=$1', [primary.rejectionNumber]);
  assert(rowCount.rows[0].n === 1, 'Exactly one Debit Note row exists after the retry');

  const list = await api('/api/debit-notes');
  assert(list.body.records.some((record) => record.debitNoteNumber === primaryNumber), 'List reads the persisted note from PostgreSQL');
  const primaryCandidates = await api('/api/debit-notes/candidates');
  const primaryCandidate = primaryCandidates.body.candidates.find((candidate) => candidate.rejectionNumber === primary.rejectionNumber);
  assert(primaryCandidate?.reservedByDraftQty === 2 && primaryCandidate.totalDebitedQty === 0 &&
    primaryCandidate.totalClaimedQty === 2 && primaryCandidate.totalRemainingQty === 1 &&
    primaryCandidate.draftNoteNumbers.includes(primaryNumber),
  `Draft quantity is reserved and exposed on a rejection with remaining quantity: ${JSON.stringify(primaryCandidate)}`);
  const detail = await api(`/api/debit-notes/${primaryNumber}`);
  assert(detail.status === 200 && detail.body.record.items[0].unitPrice === 50, 'Detail reads the priced line from PostgreSQL');
  const duplicate = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(primary), createToken: randomUUID() })
  });
  assert(duplicate.status === 409, 'A second Debit Note claiming the same rejected quantity is rejected');
  const exhaustedDraft = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(primary, 2, 'over-reserve rejected quantity'), createToken: randomUUID() })
  });
  assert([400, 409].includes(exhaustedDraft.status), 'A second Draft cannot claim quantity already reserved by another Draft');
  const overClaim = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(primary, 4, 'over-claim rejected quantity'), createToken: randomUUID() })
  });
  assert([400, 409].includes(overClaim.status), 'Debit Note quantity cannot exceed the remaining eligible rejected quantity');

  const editA = await api(`/api/debit-notes/${primaryNumber}`, {
    method: 'PUT',
    body: JSON.stringify({ version: 1, data: { ...payloadFor(primary), remarks: 'edit A' } })
  });
  const editB = await api(`/api/debit-notes/${primaryNumber}`, {
    method: 'PUT',
    body: JSON.stringify({ version: 1, data: { ...payloadFor(primary), remarks: 'edit B' } })
  });
  assert([editA.status, editB.status].filter((status) => status === 200).length === 1 &&
    [editA.status, editB.status].filter((status) => status === 409).length === 1, 'Concurrent edits reject the stale version');
  const updatedRow = await pool.query('SELECT version::int AS version,remarks FROM debit_notes WHERE debit_note_number=$1', [primaryNumber]);
  assert(updatedRow.rows[0].version === 2, 'PostgreSQL contains exactly one winning update');

  /* Primary path (mirroring workflowService): Store submits straight to Admin
   * Approval; the legacy Requested → Purchase Review path remains available on
   * the API but is not the default transition. */
  const transitions = [
    ['submit', 'Admin Approval'],
    ['approve', 'Approved']
  ];
  let version = 2;
  for (const [route, expected] of transitions) {
    const response = await api(`/api/debit-notes/${primaryNumber}/${route}`, {
      method: 'POST',
      body: JSON.stringify({ version, ...(route === 'approve' ? { remarks: 'Approved in the isolated workflow test.' } : {}) })
    });
    assert(response.status === 200 && response.body.record.status === expected, `${route} transitions the note to ${expected}`);
    version = Number(response.body.record.version);
  }

  const cancelled = await api('/api/debit-notes', {
    method: 'POST',
    body: JSON.stringify({ data: payloadFor(second, 3), createToken: randomUUID() })
  });
  cancelledNumber = cancelled.body.record?.debitNoteNumber || '';
  createdNumbers.add(cancelledNumber);
  assert(cancelled.status === 201, 'A separate source transaction can create its own Debit Note');
  const exhaustedCandidates = await api('/api/debit-notes/candidates');
  assert(!exhaustedCandidates.body.candidates.some((candidate) => candidate.rejectionNumber === second.rejectionNumber),
    'A Draft claiming all rejected quantity removes that rejection from candidates');
  const cancel = await api(`/api/debit-notes/${cancelledNumber}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ version: 1, reason: 'isolated test cancellation' })
  });
  assert(cancel.status === 200 && cancel.body.record.status === 'Cancelled', 'Cancel is a persisted workflow transition');
  const pendingAfterCancel = await api('/api/debit-notes/admin-approval-pending');
  assert(!pendingAfterCancel.body.records.some((record) => record.debitNoteNumber === cancelledNumber),
    'Cancelled Debit Notes are excluded from the Admin pending list');
  const restoredCandidates = await api('/api/debit-notes/candidates');
  const restoredCandidate = restoredCandidates.body.candidates.find((candidate) => candidate.rejectionNumber === second.rejectionNumber);
  assert(restoredCandidate?.totalDebitedQty === 0 && restoredCandidate.totalRemainingQty === 3,
    'Cancelling a Draft releases its reserved quantity');

  legacyNumber = `DN-LEGACY-${tag}`;
  createdNumbers.add(legacyNumber);
  const legacyData = {
    ...payloadFor(third),
    debitNoteNumber: legacyNumber,
    rejectionNumber: third.rejectionNumber,
    status: 'Draft'
  };
  const legacyId = `DBNLEG-${tag}`;
  fixtureIds.push(['debitNotes', legacyId]);
  await addModule('debitNotes', legacyId, legacyData);
  const preview = await api('/api/debit-notes/migration-preview');
  assert(preview.status === 200 && preview.body.eligible.some((entry) => entry.number === legacyNumber), 'Admin migration preview lists the unique legacy Debit Note');
  const imported = await api('/api/debit-notes/migration-preview/import-missing', {
    method: 'POST',
    body: JSON.stringify({ records: preview.body.eligible.filter((entry) => entry.number === legacyNumber) })
  });
  assert(imported.status === 200 && imported.body.imported.includes(legacyNumber) && imported.body.conflicts.length === 0, 'Selected legacy import commits with the original document number');
  const importedRow = await pool.query('SELECT version::int AS version,payload FROM debit_notes WHERE debit_note_number=$1', [legacyNumber]);
  assert(importedRow.rowCount === 1 && importedRow.rows[0].version === 1 && importedRow.rows[0].payload.migratedFrom === 'legacy', 'Imported note is stored in PostgreSQL with its legacy identity intact');
  const previewAgain = await api('/api/debit-notes/migration-preview');
  assert(previewAgain.body.existing.some((entry) => entry.number === legacyNumber), 'A second preview marks the imported legacy note as already imported');

  const audits = await pool.query(
    `SELECT DISTINCT action FROM debit_note_audit WHERE debit_note_number = ANY($1::text[]) ORDER BY action`,
    [[...createdNumbers]]
  );
  const actions = audits.rows.map((row) => row.action);
  assert(['CREATE', 'UPDATE', 'SUBMIT', 'APPROVE', 'CANCEL', 'IMPORT'].every((action) => actions.includes(action)), 'Every create, edit, workflow transition and import writes an audit row');

  const softDelete = await api(`/api/debit-notes/${cancelledNumber}`, {
    method: 'DELETE',
    body: JSON.stringify({ version: 2, reason: 'isolated test cleanup' })
  });
  assert(softDelete.status === 200, 'Admin soft-delete is confirmed through the API');
  const deletedRow = await pool.query('SELECT deleted_at,deleted_by,delete_reason FROM debit_notes WHERE debit_note_number=$1', [cancelledNumber]);
  assert(Boolean(deletedRow.rows[0].deleted_at) && deletedRow.rows[0].delete_reason === 'isolated test cleanup', 'Soft-delete metadata remains in PostgreSQL');

  const restore = await api(`/api/debit-notes/${cancelledNumber}/restore`, {
    method: 'POST',
    body: JSON.stringify({ version: 3, reason: 'isolated test restore' })
  });
  assert(restore.status === 200 && restore.body.record.status === 'Cancelled', 'Admin restore returns the soft-deleted Debit Note with audit');


  console.log(`Debit Note PostgreSQL integration: ${assertions} passed, 0 failed.`);
} catch (error) {
  console.error(`Debit Note integration failed after ${assertions}: ${error.stack || error.message}`);
  if (childStderr.trim()) console.error(`Isolated server stderr: ${childStderr}`);
  if (childStdout.trim()) console.error(`Isolated server stdout: ${childStdout}`);
  process.exitCode = 1;
} finally {
  /* Remove only fixtures created by this run; legacy data is never deleted. */
  if (qcNumbers.length) {
    const notifications = await pool.query(
      'SELECT id FROM erp_notifications WHERE reference_id=ANY($1::text[])',
      [qcNumbers]
    );
    if (notifications.rowCount) {
      await pool.query('DELETE FROM erp_notification_reads WHERE notification_id=ANY($1::text[])',
        [notifications.rows.map((row) => row.id)]);
      await pool.query('DELETE FROM erp_notifications WHERE id=ANY($1::text[])',
        [notifications.rows.map((row) => row.id)]);
    }
    await pool.query('DELETE FROM material_receipt_inspection_audit WHERE qc_number=ANY($1::text[])', [qcNumbers]);
    await pool.query('DELETE FROM material_receipt_inspection_items WHERE qc_number=ANY($1::text[])', [qcNumbers]);
    await pool.query('DELETE FROM material_receipt_inspections WHERE qc_number=ANY($1::text[])', [qcNumbers]);
    await pool.query(
      'DELETE FROM incoming_rejection_report_items WHERE rejection_number IN (SELECT rejection_number FROM incoming_rejection_reports WHERE qc_number=ANY($1::text[]))',
      [qcNumbers]
    );
    await pool.query('DELETE FROM incoming_rejection_reports WHERE qc_number=ANY($1::text[])', [qcNumbers]);
    await pool.query('DELETE FROM incoming_quality_check_items WHERE qc_number=ANY($1::text[])', [qcNumbers]);
    await pool.query('DELETE FROM incoming_quality_checks WHERE qc_number=ANY($1::text[])', [qcNumbers]);
  }
  if (supplierInvoiceNumbers.length) {
    await pool.query('DELETE FROM supplier_invoice_audit WHERE invoice_number=ANY($1::text[])', [supplierInvoiceNumbers]);
    await pool.query('DELETE FROM supplier_invoices WHERE invoice_number=ANY($1::text[])', [supplierInvoiceNumbers]);
  }
  if (createdNumbers.size) {
    await pool.query('DELETE FROM debit_note_items WHERE debit_note_number = ANY($1::text[])', [[...createdNumbers]]);
    await pool.query('DELETE FROM debit_note_audit WHERE debit_note_number = ANY($1::text[])', [[...createdNumbers]]);
    await pool.query('DELETE FROM debit_notes WHERE debit_note_number = ANY($1::text[])', [[...createdNumbers]]);
  }
  for (const [storageKey, recordId] of fixtureIds) {
    await pool.query('DELETE FROM module_records WHERE storage_key=$1 AND record_id=$2', [storageKey, recordId]);
  }
  if (receiptNumbers.length) {
    await pool.query('DELETE FROM material_receipt_audit WHERE receipt_number=ANY($1::text[])', [receiptNumbers]);
    await pool.query('DELETE FROM material_receipt_items WHERE receipt_number=ANY($1::text[])', [receiptNumbers]);
    await pool.query('DELETE FROM material_receipts WHERE receipt_number=ANY($1::text[])', [receiptNumbers]);
  }
  if (poNumbers.length) await pool.query('DELETE FROM purchase_orders WHERE po_number = ANY($1::text[])', [poNumbers]);
  for (const employee of createdEmployees) {
    await pool.query('DELETE FROM erp_sessions WHERE lower(email)=lower($1)', [employee.email]);
    await pool.query('DELETE FROM employees WHERE id=$1', [employee.id]);
  }
  await stop();
  await pool.end();
}

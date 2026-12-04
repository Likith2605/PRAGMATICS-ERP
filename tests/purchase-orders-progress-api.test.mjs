import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { File } from 'node:buffer';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { createServer } from 'vite';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') {
  throw new Error('Refusing Purchase Order progress tests outside vyavastha_test.');
}
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) {
  throw new Error('ERP Admin test credentials are required.');
}

const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing DB writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_PO_PROGRESS_TEST_PORT || 3398);
const base = `http://127.0.0.1:${port}`;
const suffix = randomUUID().slice(0, 8);
const poNumber = `PO-PROGRESS-${suffix}`;
const itemCode = `PROGRESS-ITEM-${suffix}`;
const fullyReceivedPONumber = `PO-PROGRESS-FULL-${suffix}`;
const fullyReceivedItemCode = `PROGRESS-FULL-${suffix}`;
const fullyReceivedReceiptNumber = `REC-PROGRESS-${suffix}`;
const storeEmployee = {
  id: `vendor-record-store-${suffix}`,
  employeeId: `VDR-STORE-${suffix}`.toUpperCase(),
  name: `Vendor Record Store ${suffix}`,
  email: `vendor-record-store-${suffix}@example.invalid`,
  password: `Vendor-Store-${suffix}!2`,
  active: true,
  department: 'Store Department',
  role: 'Store Manager',
  roleKey: 'store_manager',
  departmentAssignments: [{
    department: 'Store Department',
    role: 'Store Manager',
    roleKey: 'store_manager'
  }]
};
let server;
let token = '';
let storeToken = '';
const fileIds = [];
const roleEmployees = [];
const roleTokens = {};

const api = async (path, options = {}, auth = token, department = 'Admin') => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${auth}`, 'X-ERP-Department': department } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const json = (method, body) => ({ method, body: JSON.stringify(body) });
const stopServer = async () => {
  if (!server) return;
  server.kill();
  await new Promise((resolve) => server.once('exit', resolve));
  server = null;
};

try {
  const occupied = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })
    .then(() => true).catch(() => false);
  if (occupied) throw new Error(`Port ${port} is already serving an ERP server.`);

  const env = {
    ...process.env,
    ERP_TEST_MODE: '1',
    ERP_TEST_DATABASE_URL: databaseUrl,
    PORT: String(port),
    MAX_FILE_BYTES: '128'
  };
  delete env.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '031_receipt_stock_postings')) {
        ready = true;
        break;
      }
    } catch { /* isolated server is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(ready, 'isolated PostgreSQL-backed server becomes ready');

  const login = await api('/api/auth/login', json('POST', {
    email: process.env.ERP_ADMIN_EMAIL,
    password: process.env.ERP_ADMIN_PASSWORD,
    portal: 'admin'
  }), '');
  assert.equal(login.status, 200);
  token = login.body.token;
  assert.ok(token);

  const insertPO = (reference, materialCode) => pool.query(
    `INSERT INTO purchase_orders(po_number,quotation_number,indent_number,vendor_name,status,payload,version,create_token,created_by,updated_by)
     VALUES($1,NULL,NULL,$2,$3,$4::jsonb,1,$5,$6,$6)`,
    [reference, 'Progress Test Vendor', 'Submitted', JSON.stringify({
      reference,
      date: '2026-12-02',
      vendor: 'Progress Test Vendor',
      status: 'Submitted',
      poDetails: { poNumber: reference, poDate: '2026-12-02', poStatus: 'Submitted' },
      vendorDetails: { companyName: 'Progress Test Vendor' },
      items: [{ itemCode: materialCode, itemName: 'Progress Test Material', quantity: 3, unit: 'kg' }],
      totals: { grandTotal: 30 }
    }), `progress-test-${reference}`, 'Progress Test']);
  await insertPO(poNumber, itemCode);
  await insertPO(fullyReceivedPONumber, fullyReceivedItemCode);
  await pool.query(
    `INSERT INTO material_receipts(receipt_number,po_number,invoice_number,vendor_name,status,payload,create_token,created_by,updated_by)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$8)`,
    [
      fullyReceivedReceiptNumber,
      fullyReceivedPONumber,
      `INV-PROGRESS-${suffix}`,
      'Progress Test Vendor',
      'Received',
      JSON.stringify({
        receiptNumber: fullyReceivedReceiptNumber,
        poNumber: fullyReceivedPONumber,
        invoiceNumber: `INV-PROGRESS-${suffix}`,
        invoiceDate: '2026-12-02',
        items: [{ materialCode: fullyReceivedItemCode, materialName: 'Progress Test Material', unit: 'kg', receivedQty: 3 }]
      }),
      `progress-receipt-${suffix}`,
      'Progress Test'
    ]
  );

  const list = await api('/api/procurement/purchase-orders');
  assert.equal(list.status, 200);
  assert.ok(list.body.records.every((record) => Array.isArray(record.progress?.lines)),
    'every Purchase Order in the list has progress.lines as an array');
  const listed = list.body.records.find((record) => record.reference === poNumber);
  assert.ok(listed, 'PO without stored progress is included in the list');
  assert.equal(listed.progress.ordered, 3);
  assert.equal(listed.progress.pending, 3);
  assert.equal(listed.progress.lines[0]?.materialCode, itemCode);

  const detail = await api(`/api/procurement/purchase-orders/${encodeURIComponent(poNumber)}`);
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray(detail.body.record?.progress?.lines), 'PO detail also includes progress lines');

  const employeeCreate = await api('/api/employees', json('POST', {
    data: storeEmployee,
    createToken: `vendor-record-employee-${suffix}`
  }));
  assert.equal(employeeCreate.status, 201, `Store Manager test user is created (${employeeCreate.body.error || ''})`);
  const storeLogin = await api('/api/auth/login', json('POST', {
    email: storeEmployee.email,
    password: storeEmployee.password,
    portal: 'employee'
  }), '');
  assert.equal(storeLogin.status, 200, `Store Manager test user signs in (${storeLogin.body.error || ''})`);
  storeToken = storeLogin.body.token;

  for (const [key, department, role, roleKey] of [
    ['sales', 'Sales Department', 'Sales Employee', 'sales_employee'],
    ['production', 'Production Department', 'Production Employee', 'production_employee']
  ]) {
    const user = {
      id: `vendor-record-${key}-${suffix}`,
      employeeId: `VDR-${key}-${suffix}`.toUpperCase(),
      name: `Vendor Record ${role} ${suffix}`,
      email: `vendor-record-${key}-${suffix}@example.invalid`,
      password: `Vendor-${key}-${suffix}!2`,
      active: true,
      department,
      role,
      roleKey,
      departmentAssignments: [{ department, role, roleKey }]
    };
    roleEmployees.push(user);
    const created = await api('/api/employees', json('POST', { data: user, createToken: `vendor-record-${key}-${suffix}` }));
    assert.equal(created.status, 201, `${role} test user is created (${created.body.error || ''})`);
    const employeeLogin = await api('/api/auth/login', json('POST', {
      email: user.email,
      password: user.password,
      portal: 'employee'
    }), '');
    assert.equal(employeeLogin.status, 200, `${role} test user signs in (${employeeLogin.body.error || ''})`);
    roleTokens[key] = employeeLogin.body.token;
  }

  const savedGlobals = {
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    FileReader: globalThis.FileReader,
    indexedDB: globalThis.indexedDB,
    fetch: globalThis.fetch
  };
  const originalFetch = globalThis.fetch;
  let indexedDBOpenAttempts = 0;
  globalThis.window = { location: { port: '3000', hostname: '127.0.0.1' } };
  globalThis.localStorage = {
    getItem: (key) => key === 'erp_auth' ? JSON.stringify({ token: storeToken, activeDepartment: 'Store Department' }) : null
  };
  globalThis.FileReader = class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((buffer) => {
        this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
        this.onload?.();
      }).catch((error) => {
        this.error = error;
        this.onerror?.();
      });
    }
  };
  globalThis.indexedDB = {
    open() {
      indexedDBOpenAttempts += 1;
      throw new Error('test IndexedDB open');
    }
  };
  globalThis.fetch = (input, options) => originalFetch(new URL(String(input), base), options);

  const uploadFile = async (id, name, mimeType, bytes) => {
    fileIds.push(id);
    return api(`/api/files/${encodeURIComponent(id)}`, json('POST', {
      fileName: name,
      mimeType,
      scope: 'workflow',
      metadata: { id, name, type: mimeType, size: bytes.length },
      contentBase64: bytes.toString('base64')
    }), storeToken, 'Store Department');
  };
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l3sAAAAASUVORK5CYII=', 'base64');
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  let uploadedPdf;
  let uploadedImage;
  try {
    const { getWorkflowDocument, saveWorkflowDocument } = await vite.ssrLoadModule('/src/utils/workflowFiles.js');
    uploadedPdf = await saveWorkflowDocument(new File([pdfBytes], 'supplier-invoice.pdf', { type: 'application/pdf' }));
    uploadedImage = await saveWorkflowDocument(new File([pngBytes], 'delivery-challan.png', { type: 'image/png' }));
    globalThis.fetch = async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'PostgreSQL unavailable for test' })
    });
    await assert.rejects(
      saveWorkflowDocument(new File([pngBytes], 'unavailable.png', { type: 'image/png' })),
      (error) => error.status === 503,
      'PostgreSQL file-storage failure is surfaced to the form'
    );
    assert.equal(indexedDBOpenAttempts, 2, 'failed PostgreSQL upload never writes a browser-side file cache');
    await assert.rejects(
      getWorkflowDocument('cached-file-not-authoritative'),
      (error) => error.status === 503,
      'PostgreSQL file-read failure is surfaced instead of falling back to IndexedDB'
    );
    assert.equal(indexedDBOpenAttempts, 2, 'failed PostgreSQL file read does not consult the browser cache');
  } finally {
    await vite.close();
    for (const [key, value] of Object.entries(savedGlobals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
  fileIds.push(uploadedPdf.id, uploadedImage.id);
  assert.ok(uploadedPdf.id && uploadedImage.id, 'Store Manager uploads PDF and image through saveWorkflowDocument → putFile → POST /api/files');
  for (const [file, bytes] of [[uploadedPdf, pdfBytes], [uploadedImage, pngBytes]]) {
    const readback = await api(`/api/files/${encodeURIComponent(file.id)}`, {}, storeToken, 'Store Department');
    assert.equal(readback.status, 200, `Store Manager reads back PostgreSQL file ${file.name}`);
    assert.equal(readback.body.contentBase64, bytes.toString('base64'), `${file.name} bytes are the saved PostgreSQL file`);
  }

  const invalidType = await uploadFile(`wfdoc-${suffix}-type`, 'not-a-document.txt', 'text/plain', Buffer.from('text'));
  assert.equal(invalidType.status, 400);
  assert.match(invalidType.body.error, /PDF or image files/i, 'unsupported workflow file type receives an actionable error');
  const oversized = await uploadFile(`wfdoc-${suffix}-large`, 'too-large.png', 'image/png', Buffer.alloc(129, 1));
  assert.equal(oversized.status, 413);
  assert.match(oversized.body.error, /128 byte limit/i, 'oversized upload explains the configured file-size limit');

  const pendingVendorRecord = await api('/api/vendor-delivery-records', json('POST', {
    data: {
      poNumber,
      invoiceNumber: `INV-VDR-PENDING-${suffix}`,
      invoiceDate: '2026-12-02',
      contactNumber: '9876543210',
      documents: []
    },
    createToken: `vendor-record-pending-${suffix}`
  }), storeToken, 'Store Department');
  assert.equal(pendingVendorRecord.status, 409, 'Vendor Delivery Record is rejected while PO quantity remains pending');

  const [receiptsBefore, inspectionsBefore, stockBefore, progressBefore] = await Promise.all([
    pool.query('SELECT count(*)::int AS count FROM material_receipts WHERE po_number=$1', [fullyReceivedPONumber]),
    pool.query('SELECT count(*)::int AS count FROM material_receipt_inspections WHERE receipt_number=$1', [fullyReceivedReceiptNumber]),
    pool.query("SELECT count(*)::int AS count FROM stock_ledger_entries WHERE source_doc_ref=$1 OR payload->>'poNumber'=$1", [fullyReceivedPONumber]),
    api(`/api/procurement/purchase-orders/${encodeURIComponent(fullyReceivedPONumber)}`)
  ]);
  assert.equal(progressBefore.status, 200);
  const fullVendorData = {
    poNumber: fullyReceivedPONumber,
    invoiceNumber: `INV-PROGRESS-${suffix}`,
    invoiceDate: '2026-12-02',
    dcNumber: 'DC-VDR-01',
    dcDate: '2026-12-02',
    vehicleNumber: 'KA-01-AB-1234',
    deliveredBy: 'Store Test Driver',
    contactNumber: '9876543210',
    transporter: 'Test Transport',
    remarks: 'Documents only',
    documents: [
      { ...uploadedPdf, kind: 'Tax Invoice' },
      { ...uploadedImage, kind: 'Delivery Challan' }
    ]
  };
  const fullVendorToken = `vendor-record-full-${suffix}`;
  const fullVendorRecord = await api('/api/vendor-delivery-records', json('POST', {
    data: fullVendorData,
    createToken: fullVendorToken
  }), storeToken, 'Store Department');
  assert.equal(fullVendorRecord.status, 201, `Vendor Delivery Record is accepted for a fully received PO (${fullVendorRecord.body.error || ''})`);
  assert.equal(fullVendorRecord.body.record.recordType, 'Vendor Delivery Record');
  assert.equal(fullVendorRecord.body.record.documents.length, 2);
  assert.equal(fullVendorRecord.body.record.poNumber, fullyReceivedPONumber);
  assert.equal(fullVendorRecord.body.record.receiptNumber, fullyReceivedReceiptNumber,
    'Vendor Delivery Record retains its linked PostgreSQL receipt number');
  assert.ok(fullVendorRecord.body.record.receiptDate, 'Vendor Delivery Record retains the linked receipt date');
  assert.equal(fullVendorRecord.body.record.invoiceNumber, fullVendorData.invoiceNumber);
  assert.equal(fullVendorRecord.body.record.dcNumber, fullVendorData.dcNumber);
  assert.equal(fullVendorRecord.body.record.vehicleNumber, fullVendorData.vehicleNumber);
  assert.equal(fullVendorRecord.body.record.deliveredBy, fullVendorData.deliveredBy);
  assert.equal(fullVendorRecord.body.record.quantityReceived, 3,
    'Vendor Delivery Record snapshots received quantity without changing receipt quantities');
  assert.equal(fullVendorRecord.body.record.qualityCheckStatus, 'Pending Quality Check',
    'Vendor Delivery Record snapshots the existing QC status without changing it');
  const sameTokenRetry = await api('/api/vendor-delivery-records', json('POST', {
    data: fullVendorData,
    createToken: fullVendorToken
  }), storeToken, 'Store Department');
  assert.equal(sameTokenRetry.status, 200, 'a retried request with the same idempotency token succeeds');
  assert.equal(sameTokenRetry.body.duplicate, true);
  assert.equal(sameTokenRetry.body.record.recordNumber, fullVendorRecord.body.record.recordNumber,
    'idempotent retry returns the original persisted record');
  const alteredTokenRetry = await api('/api/vendor-delivery-records', json('POST', {
    data: { ...fullVendorData, remarks: 'Changed after an uncertain network response' },
    createToken: fullVendorToken
  }), storeToken, 'Store Department');
  assert.equal(alteredTokenRetry.status, 409, 'same token with changed business content is not treated as a successful retry');
  const sameInvoiceRetry = await api('/api/vendor-delivery-records', json('POST', {
    data: fullVendorData,
    createToken: `vendor-record-retry-${suffix}`
  }), storeToken, 'Store Department');
  assert.equal(sameInvoiceRetry.status, 200, 'same invoice and content does not create a second Vendor Delivery Record');
  assert.equal(sameInvoiceRetry.body.record.recordNumber, fullVendorRecord.body.record.recordNumber);
  const storeReadback = await api(`/api/procurement/purchase-orders/${encodeURIComponent(fullyReceivedPONumber)}`, {}, storeToken, 'Store Department');
  assert.equal(storeReadback.status, 200, 'Store Manager reads back the updated Purchase Order');
  const persistedVendorRecord = storeReadback.body.record.vendorDeliveryRecords?.find(
    (record) => record.recordNumber === fullVendorRecord.body.record.recordNumber
  );
  assert.ok(persistedVendorRecord,
    'Store Manager reads back the saved Vendor Delivery Record');
  assert.deepEqual(persistedVendorRecord.documents.map((document) => document.id), [uploadedPdf.id, uploadedImage.id],
    'Open/readback returns the correct Vendor Delivery Record and associated PostgreSQL file references');
  const refreshedList = await api('/api/procurement/purchase-orders', {}, storeToken, 'Store Department');
  const refreshedListRecord = refreshedList.body.records.find((row) => row.reference === fullyReceivedPONumber)
    ?.vendorDeliveryRecords?.find((row) => row.recordNumber === fullVendorRecord.body.record.recordNumber);
  assert.ok(refreshedListRecord, 'Vendor Delivery Record appears through the PostgreSQL list API after a browser refresh');
  for (const key of ['sales', 'production']) {
    const denied = await api('/api/vendor-delivery-records', json('POST', {
      data: {
        poNumber: fullyReceivedPONumber,
        invoiceNumber: `INV-VDR-${key.toUpperCase()}-${suffix}`,
        invoiceDate: '2026-12-02',
        contactNumber: '9876543210',
        documents: []
      },
      createToken: `vendor-record-${key}-denied-${suffix}`
    }), roleTokens[key], key === 'sales' ? 'Sales Department' : 'Production Department');
    assert.equal(denied.status, 403, `${key} employee cannot create a Vendor Delivery Record`);
    assert.match(denied.body.error, /receipt\.create/, `${key} denial names the required permission`);
  }
  const storedPO = await pool.query('SELECT payload FROM purchase_orders WHERE po_number=$1', [fullyReceivedPONumber]);
  assert.equal(storedPO.rows[0]?.payload?.vendorDeliveryRecords?.length, 1, 'documents-only record is stored against the PO');
  const receiptsAfter = await pool.query('SELECT count(*)::int AS count FROM material_receipts WHERE po_number=$1', [fullyReceivedPONumber]);
  assert.equal(receiptsAfter.rows[0]?.count, receiptsBefore.rows[0]?.count, 'documents-only save does not create or alter quantity receipts');
  const [inspectionsAfter, stockAfter, progressAfter] = await Promise.all([
    pool.query('SELECT count(*)::int AS count FROM material_receipt_inspections WHERE receipt_number=$1', [fullyReceivedReceiptNumber]),
    pool.query("SELECT count(*)::int AS count FROM stock_ledger_entries WHERE source_doc_ref=$1 OR payload->>'poNumber'=$1", [fullyReceivedPONumber]),
    api(`/api/procurement/purchase-orders/${encodeURIComponent(fullyReceivedPONumber)}`)
  ]);
  assert.equal(inspectionsAfter.rows[0]?.count, inspectionsBefore.rows[0]?.count, 'documents-only save does not change receipt QC');
  assert.equal(stockAfter.rows[0]?.count, stockBefore.rows[0]?.count, 'documents-only save does not post inventory');
  for (const field of ['ordered', 'received', 'originalReceived', 'replacementReceived', 'pending', 'accepted', 'rejected']) {
    assert.equal(progressAfter.body.record?.progress?.[field], progressBefore.body.record?.progress?.[field],
      `documents-only save leaves PO ${field} progress unchanged`);
  }

  const adminVendorRecord = await api('/api/vendor-delivery-records', json('POST', {
    data: {
      poNumber: fullyReceivedPONumber,
      invoiceNumber: `INV-VDR-ADMIN-${suffix}`,
      invoiceDate: '2026-12-02',
      contactNumber: '9876543210',
      documents: []
    },
    createToken: `vendor-record-admin-${suffix}`
  }));
  assert.equal(adminVendorRecord.status, 201, 'Administrator Vendor Delivery Record authorization remains unchanged');

  console.log('Purchase Order list/detail progress API checks passed.');
} finally {
  await pool.query('DELETE FROM purchase_order_audit WHERE po_number=$1', [poNumber]).catch(() => {});
  await pool.query('DELETE FROM purchase_order_audit WHERE po_number=$1', [fullyReceivedPONumber]).catch(() => {});
  await pool.query('DELETE FROM erp_sessions WHERE lower(email)=lower($1)', [storeEmployee.email]).catch(() => {});
  await pool.query('DELETE FROM employees WHERE id=$1', [storeEmployee.id]).catch(() => {});
  for (const user of roleEmployees) {
    await pool.query('DELETE FROM erp_sessions WHERE lower(email)=lower($1)', [user.email]).catch(() => {});
    await pool.query('DELETE FROM employees WHERE id=$1', [user.id]).catch(() => {});
  }
  if (fileIds.length) await pool.query('DELETE FROM file_blobs WHERE id=ANY($1::text[])', [fileIds]).catch(() => {});
  await pool.query('DELETE FROM material_receipt_items WHERE receipt_number=$1', [fullyReceivedReceiptNumber]).catch(() => {});
  await pool.query('DELETE FROM material_receipts WHERE receipt_number=$1', [fullyReceivedReceiptNumber]).catch(() => {});
  await pool.query('DELETE FROM purchase_orders WHERE po_number=$1', [poNumber]).catch(() => {});
  await pool.query('DELETE FROM purchase_orders WHERE po_number=$1', [fullyReceivedPONumber]).catch(() => {});
  await stopServer();
  await pool.end();
}

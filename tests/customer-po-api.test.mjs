import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { calculateGSTAmount, calculateLineAmount, calculateTotals } from '../src/utils/calculations.js';

const testDatabaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) {
  throw new Error('ERP_ADMIN_EMAIL / ERP_ADMIN_PASSWORD are required for the isolated integration test.');
}
const parsedTestUrl = new URL(testDatabaseUrl);
const testDatabaseName = decodeURIComponent(parsedTestUrl.pathname.replace(/^\//, ''));
if (testDatabaseName !== 'vyavastha_test') throw new Error('Refusing Customer PO test unless ERP_TEST_DATABASE_URL names exactly vyavastha_test.');
const safetyPool = new pg.Pool({ connectionString: testDatabaseUrl });
const identity = await safetyPool.query('SELECT current_database() AS name');
await safetyPool.end();
if (identity.rows[0]?.name !== 'vyavastha_test') throw new Error('Refusing Customer PO test writes: current_database() is not exactly vyavastha_test.');
process.env.ERP_TEST_MODE = '1';
const { getPool, closeDatabase } = await import('../server/database.js');

const port = 3347;
const vitePort = 5174;
const base = `http://127.0.0.1:${port}`;
const viteBase = `http://127.0.0.1:${vitePort}`;
const prefix = `TEST-CUSTOMER-ISSUED-${Date.now()}-`;
const projectId = `PE-CPO-${Date.now()}`;
const quotationNumber = `QT-${prefix}PRICE`;
const quotationPoNumber = `TEST-CUSTOMER-QUOTE-FLOW-${Date.now()}-PO`;
let server;
let vite;
let adminToken = '';
let secondClientToken = '';
let passed = 0;
const check = (condition, message) => { assert.ok(condition, message); passed += 1; console.log(`PASS: ${message}`); };
const request = async (path, { token = adminToken, ...options } = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const proxyRequest = async (path, { token = adminToken, ...options } = {}) => {
  const response = await fetch(`${viteBase}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const login = async () => {
  const response = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
  });
  return response.json();
};
const item = (description, quantity, deliveredQuantity, unitPrice, amount, serialNumber) => ({
  serialNumber, description, quantity, deliveredQuantity, balanceQuantity: quantity - deliveredQuantity,
  unitPrice, amount, poBalanceQuantityPrice: amount / 2
});
const historical = (number, items, values = {}) => ({
  poNumber: `${prefix}${number}`, poDate: values.poDate ?? '2022-08-15',
  customerName: values.customerName ?? 'Fixture Customer', poBalanceValue: 123.5, items
});
const cleanup = async () => {
  await getPool().query('DELETE FROM customer_purchase_orders WHERE po_number=$1', [quotationPoNumber]);
  await getPool().query("DELETE FROM erp_audit_log WHERE module='Customer Purchase Orders' AND record_id=$1", [quotationPoNumber]);
  await getPool().query('DELETE FROM customer_purchase_orders WHERE po_number LIKE $1', [`${prefix}%`]);
  await getPool().query("DELETE FROM erp_audit_log WHERE module='Customer Purchase Orders' AND record_id LIKE $1", [`${prefix}%`]);
  await getPool().query('DELETE FROM quotation_items WHERE quotation_number=$1', [quotationNumber]);
  await getPool().query('DELETE FROM quotations WHERE quotation_number=$1', [quotationNumber]);
  await getPool().query("DELETE FROM erp_audit_log WHERE module='quotations' AND record_id=$1", [quotationNumber]);
};

try {
  const serverEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: testDatabaseUrl, PORT: String(port) };
  delete serverEnv.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  let healthy = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      const health = await response.json();
      if (health.ready && health.database?.migrations?.some((item) => item.version === '017_customer_po_versions')) { healthy = true; break; }
    } catch { /* server is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(healthy, 'PostgreSQL API server starts with migrations available');

  vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(vitePort), '--strictPort'], {
    env: serverEnv, stdio: ['ignore', 'pipe', 'pipe']
  });
  vite.stdout.on('data', () => {});
  vite.stderr.on('data', () => {});
  let proxyReady = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${viteBase}/`);
      if (response.ok) { proxyReady = true; break; }
    } catch { /* Vite is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(proxyReady, 'Vite starts with proxy targeting the isolated Express API');

  const anonymous = await request('/api/customer-purchase-orders', { token: '' });
  check(anonymous.status === 401, 'Customer PO API requires authentication');
  adminToken = (await login()).token;
  secondClientToken = (await login()).token;
  check(Boolean(adminToken && secondClientToken && adminToken !== secondClientToken), 'two independent client sessions can authenticate');
  const legacyMirror = await request('/api/state/customerPOHistory', { method: 'PUT', body: JSON.stringify({ data: [] }) });
  check(legacyMirror.status === 400, 'generic ERP state API rejects Customer PO transaction history after conversion');

  const quoteItem = {
    itemName: 'Quotation-priced rotor',
    drawingNo: 'DWG-ROTOR-01',
    hsnSac: '8483',
    quantity: 2,
    unit: 'Nos',
    unitPrice: 125.55,
    gst: '18'
  };
  quoteItem.amount = calculateLineAmount(quoteItem.quantity, quoteItem.unitPrice);
  quoteItem.gstAmount = calculateGSTAmount(quoteItem.amount, quoteItem.gst);
  const quoteTotals = calculateTotals([quoteItem], 10, 'intra');
  const quotationPayload = {
    customerDetails: { customerName: 'Quotation PO Fixture Customer', companyName: 'Quotation PO Fixture Ltd' },
    companyDetails: {},
    quotationDetails: {
      quotationNumber,
      projectId,
      quotationDate: '2026-06-01',
      currency: 'INR',
      discount: 10,
      taxMode: 'intra',
      exchangeRate: ''
    },
    items: [quoteItem],
    totals: quoteTotals,
    balanceStatus: 'Pending'
  };
  const createdQuotation = await request('/api/quotations', {
    method: 'POST',
    body: JSON.stringify({ data: quotationPayload, createToken: `${prefix}QUOTE-CREATE` })
  });
  check(createdQuotation.status === 201, 'Sales Quotation with agreed pricing is saved through the PostgreSQL API');

  const quotationItemsInDatabase = await getPool().query(
    'SELECT quantity,unit_price,line_amount,payload FROM quotation_items WHERE quotation_number=$1',
    [quotationNumber]
  );
  check(
    quotationItemsInDatabase.rowCount === 1 &&
      Number(quotationItemsInDatabase.rows[0].quantity) === 2 &&
      Number(quotationItemsInDatabase.rows[0].unit_price) === 125.55 &&
      Number(quotationItemsInDatabase.rows[0].line_amount) === 251.1 &&
      quotationItemsInDatabase.rows[0].payload.gst === '18',
    'Quotation PostgreSQL item row retains quantity, unit price, line amount, and GST'
  );

  const quotationListResponse = await request('/api/quotations');
  const savedQuotation = quotationListResponse.body.records.find((record) => record.reference === quotationNumber);
  check(
    savedQuotation?.payload?.items?.[0]?.unitPrice === 125.55 &&
      savedQuotation.payload.items[0].amount === 251.1 &&
      savedQuotation.payload.items[0].gst === '18',
    'Existing quotation list API returns the persisted priced line items'
  );

  const quotedPoPayload = {
    poDetails: {
      customerPoNumber: quotationPoNumber,
      customerPoDate: '2026-06-02',
      projectId,
      quotationRef: quotationNumber,
      discount: quotationPayload.quotationDetails.discount,
      currency: quotationPayload.quotationDetails.currency,
      taxMode: quotationPayload.quotationDetails.taxMode
    },
    customerDetails: quotationPayload.customerDetails,
    companyDetails: quotationPayload.companyDetails,
    items: savedQuotation.payload.items,
    totals: savedQuotation.payload.totals,
    amountInWords: 'fixture',
    currency: savedQuotation.payload.quotationDetails.currency
  };
  const createdQuotedPO = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `${prefix}QUOTE-PO-CREATE`,
      record: {
        reference: quotationPoNumber,
        date: '2026-06-02',
        company: quotationPayload.customerDetails.companyName,
        payload: quotedPoPayload
      }
    })
  });
  check(
    createdQuotedPO.status === 201 &&
      createdQuotedPO.body.record.payload.items[0].unitPrice === 125.55 &&
      createdQuotedPO.body.record.payload.items[0].amount === 251.1,
    'Customer PO save preserves quotation unit price and line amount'
  );

  const poPricingInDatabase = await getPool().query(
    `SELECT item.unit_price,item.amount,item.item_data,header.header_data
       FROM customer_purchase_order_items item
       JOIN customer_purchase_orders header ON header.id=item.customer_po_id
      WHERE header.po_number=$1`,
    [quotationPoNumber]
  );
  check(
    poPricingInDatabase.rowCount === 1 &&
      Number(poPricingInDatabase.rows[0].unit_price) === 125.55 &&
      Number(poPricingInDatabase.rows[0].amount) === 251.1 &&
      poPricingInDatabase.rows[0].item_data.gst === '18' &&
      Number(poPricingInDatabase.rows[0].header_data.totals.subtotal) === quoteTotals.subtotal &&
      Number(poPricingInDatabase.rows[0].header_data.totals.taxableAmount) === quoteTotals.taxableAmount &&
      Number(poPricingInDatabase.rows[0].header_data.totals.totalGST) === quoteTotals.totalGST &&
      Number(poPricingInDatabase.rows[0].header_data.totals.grandTotal) === quoteTotals.grandTotal,
    'Customer PO PostgreSQL rows retain quotation prices, GST, discount, and totals'
  );
  const reopenedQuotedPO = await request(`/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}`);
  check(
    reopenedQuotedPO.status === 200 &&
      reopenedQuotedPO.body.record.payload.items[0].unitPrice === 125.55 &&
      reopenedQuotedPO.body.record.payload.items[0].amount === 251.1 &&
      reopenedQuotedPO.body.record.payload.items[0].gst === '18' &&
      reopenedQuotedPO.body.record.payload.totals.totalGST === quoteTotals.totalGST &&
      reopenedQuotedPO.body.record.payload.totals.grandTotal === quoteTotals.grandTotal,
    'Reopening Customer PO retrieves the saved quotation pricing and totals from PostgreSQL'
  );

  const one = historical('SINGLE', [item('Single item', 3, 1, 50, 150, '01')]);
  const multiple = historical('MULTI', [item('Part A', 2, 1, 10, 20, '001'), item('Part B', 5, 2, 12.5, 62.5, '002')]);
  const secondPO = historical('SECOND', [item('Second PO item', 1, 0, 44, 44, '1')], { poDate: '2024-04-01' });
  const imported = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [one, multiple, secondPO] }) });
  check(imported.status === 200 && imported.body.imported === 3, 'one item, multiple items, and multiple PO headers import successfully');
  check(imported.body.outcomes.every((outcome) => outcome.status === 'imported'), 'each imported PO returns a successful transaction outcome');

  const appended = historical('SINGLE', [item('Single item', 3, 1, 50, 150, '01'), item('MS Sheet', 4, 1, 20, 80, '02')]);
  const appendResult = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [appended] }) });
  check(appendResult.body.newHeaders === 0 && appendResult.body.existingHeaders === 1 && appendResult.body.newItems === 1 && appendResult.body.skippedItems === 1, `an existing PO adds a different description and skips an identical item line: ${JSON.stringify(appendResult.body)}`);
  check(appendResult.body.outcomes[0].status === 'existing_updated', 'matching existing header is retained while new item is appended');

  const identicalResult = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('SINGLE', [item('MS Sheet', 4, 1, 20, 80, '98')])] }) });
  check(identicalResult.body.newItems === 0 && identicalResult.body.skippedItems === 1 && identicalResult.body.outcomes[0].status === 'existing_unchanged', 'an identical item line is skipped on repeated import');

  const multiNewResult = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('SINGLE', [item('Copper Sheet', 2, 0, 30, 60, '03'), item('Aluminium Sheet', 5, 1, 40, 200, '04')])] }) });
  check(multiNewResult.body.existingHeaders === 1 && multiNewResult.body.newItems === 2 && multiNewResult.body.skippedItems === 0, 'multiple new descriptions append under one existing header');

  const customerConflict = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('SINGLE', [item('Must not save', 1, 0, 1, 1, '05')], { customerName: 'Different Customer' })] }) });
  check(customerConflict.body.conflicts === 1 && customerConflict.body.outcomes[0].status === 'review' && customerConflict.body.outcomes[0].errors[0].includes('Customer Name'), 'conflicting customer name is flagged for review without overwrite');
  const dateConflict = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('SINGLE', [item('Must not save either', 1, 0, 1, 1, '06')], { poDate: '2022-08-16' })] }) });
  check(dateConflict.body.conflicts === 1 && dateConflict.body.outcomes[0].errors[0].includes('PO Date'), 'conflicting PO date is flagged for review without overwrite');
  const singleDetail = await request(`/api/customer-purchase-orders/${encodeURIComponent(`${prefix}SINGLE`)}`);
  check(singleDetail.body.record.payload.items.length === 4, 'conflicted records are not saved and the existing PO has one header with four distinct item rows');

  const listFromOtherClient = await proxyRequest('/api/customer-purchase-orders', { token: secondClientToken });
  const testRecords = listFromOtherClient.body.records.filter((record) => record.reference.startsWith(prefix));
  check(testRecords.length === 3, 'a second client retrieves the imported POs from PostgreSQL');
  check(testRecords.every((record) => record.recordType === 'Historical' && record.status === 'Archived (Pre-ERP)' && record.dataSource === 'Excel Import'), 'historical classification and data source are persisted');
  check(testRecords.find((record) => record.reference.endsWith('MULTI')).payload.items.length === 2, 'list response preserves both item rows on a grouped PO');
  check(testRecords.find((record) => record.reference.endsWith('SINGLE')).fyLabel === 'FY 2022-23', 'financial year follows the PO date using April-to-March rules');

  const multiDetail = await request(`/api/customer-purchase-orders/${encodeURIComponent(`${prefix}MULTI`)}`, { token: secondClientToken });
  check(multiDetail.status === 200 && multiDetail.body.record.payload.items[1].itemName === 'Part B', 'individual detail endpoint returns associated item data for View / Print');
  check(multiDetail.body.record.payload.items[0].serialNumber === '001', 'serial text including leading zeros is retained');
  check(multiDetail.body.record.payload.items[0].balanceQty === 1 && multiDetail.body.record.payload.poDetails.poBalanceValue === 123.5, 'balance quantities and PO balance value are retained');
  check(multiDetail.body.record.payload.items[0].gst === null && multiDetail.body.record.payload.totals.totalGST === null, 'unprovided GST remains unprovided');

  const livePoNumber = `${prefix}ACME/PO-2026-01`;
  const livePayload = {
    poDetails: { customerPoNumber: livePoNumber, customerPoDate: '2024-06-01', poStatus: 'Received' },
    customerDetails: { customerName: 'Live Fixture Customer', companyName: 'Live Fixture Customer' },
    items: [{ itemName: 'Live created item', quantity: 2, deliveredQty: 0, unitPrice: 8, amount: 16, gst: '18', unit: 'Nos' }],
    totals: { subtotal: 16, grandTotal: 18.88, totalGST: 2.88 }, amountInWords: 'fixture', currency: 'INR'
  };
  const createdLive = await request('/api/customer-purchase-orders', { method: 'POST', body: JSON.stringify({ createToken: prefix + 'TOKEN-LIVE', record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: livePayload } }) });
  check(createdLive.status === 201 && createdLive.body.record.recordType === 'Live' && createdLive.body.record.reference === livePoNumber, 'manually supplied customer PO number is saved unchanged in PostgreSQL');
  const retriedLive = await request('/api/customer-purchase-orders', { method: 'POST', body: JSON.stringify({ createToken: prefix + 'TOKEN-LIVE', record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: livePayload } }) });
  check(retriedLive.status === 200 && retriedLive.body.duplicate === true, 'retry with the same idempotency token returns the existing Customer PO');
  const duplicateLive = await request('/api/customer-purchase-orders', { method: 'POST', body: JSON.stringify({ createToken: prefix + 'TOKEN-OTHER', record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: livePayload } }) });
  check(duplicateLive.status === 409 && duplicateLive.body.error === `Customer PO ${livePoNumber} already exists.`, 'a duplicate manually supplied customer PO number returns the explicit 409 message');
  const editedPayload = { ...livePayload, poDetails: { ...livePayload.poDetails, notes: 'Version 2' } };
  const editedLive = await request(`/api/customer-purchase-orders/${encodeURIComponent(livePoNumber)}`, { method: 'PUT', body: JSON.stringify({ version: createdLive.body.record.version, record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: editedPayload } }) });
  check(editedLive.status === 200 && editedLive.body.record.version === 2, 'edit is committed in PostgreSQL and increments the version');
  const staleEdit = await request(`/api/customer-purchase-orders/${encodeURIComponent(livePoNumber)}`, { method: 'PUT', body: JSON.stringify({ version: createdLive.body.record.version, record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: livePayload } }) });
  check(staleEdit.status === 409, 'stale Customer PO edit is rejected');
  const deletedLive = await request(`/api/customer-purchase-orders/${encodeURIComponent(livePoNumber)}`, { method: 'DELETE', body: JSON.stringify({ version: editedLive.body.record.version, reason: 'isolated integration test' }) });
  check(deletedLive.status === 200, 'Admin soft-delete of Customer PO is confirmed');
  const deletedRow = await getPool().query('SELECT deleted_at,deleted_by,version FROM customer_purchase_orders WHERE po_number=$1', [livePoNumber]);
  check(deletedRow.rowCount === 1 && deletedRow.rows[0].deleted_at && deletedRow.rows[0].deleted_by, 'Customer PO deletion metadata persists in PostgreSQL');
  check((await request(`/api/customer-purchase-orders/${encodeURIComponent(livePoNumber)}`)).status === 404, 'soft-deleted Customer PO is absent from active reads');
  const deletedImport = await request('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('ACME/PO-2026-01', [item('Should not restore', 1, 0, 1, 1, 'X')])] }) });
  check(deletedImport.body.outcomes[0]?.status === 'review', 'legacy import cannot restore a soft-deleted Customer PO number');

  const repeated = await request('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [one, multiple, secondPO] }) });
  check(repeated.body.imported === 0 && repeated.body.duplicates === 0 && repeated.body.skippedItems === 4, 'repeated upload skips all four identical item lines without creating duplicate headers');

  const invalidRecords = [
    historical('BAD-DATE', [item('Bad date', 1, 0, 2, 2, '1')], { poDate: '2024-02-30' }),
    historical('BAD-QTY', [item('Bad quantity', 0, 0, 2, 0, '1')]),
    historical('BAD-PRICE', [item('Bad price', 1, 0, -2, 2, '1')]),
    historical('MISSING-CUSTOMER', [item('Missing customer', 1, 0, 2, 2, '1')], { customerName: '' })
  ];
  const invalidResult = await request('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: invalidRecords }) });
  check(invalidResult.body.failed === 4 && invalidResult.body.outcomes.every((outcome) => outcome.status === 'invalid'), 'invalid dates, quantities, prices, and required fields are rejected');

  const rollbackRecord = historical('ROLLBACK', [item('Valid leading item', 1, 0, 1, 1, '1'), item('Database overflow item', 1, 0, 1e20, 1e20, '2')]);
  const rollbackResult = await request('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [rollbackRecord] }) });
  check(rollbackResult.body.failed === 1 && rollbackResult.body.outcomes[0].status === 'failed', 'a database item-save failure is reported');
  const rollbackRows = await getPool().query('SELECT count(*)::int AS headers FROM customer_purchase_orders WHERE lower(po_number)=lower($1)', [rollbackRecord.poNumber]);
  check(rollbackRows.rows[0].headers === 0, 'header and earlier item rows roll back together when a later item cannot save');

  const finalRead = await proxyRequest('/api/customer-purchase-orders');
  check(finalRead.body.records.some((record) => record.reference === `${prefix}SINGLE`), 'dashboard refresh query returns committed records');
  const audit = await getPool().query("SELECT count(*)::int AS count FROM erp_audit_log WHERE module='Customer Purchase Orders' AND record_id LIKE $1 AND action IN ('CUSTOMER PURCHASE ORDER HISTORICAL EXCEL IMPORTED','CUSTOMER PURCHASE ORDER ITEMS ADDED BY HISTORICAL EXCEL IMPORT')", [`${prefix}%`]);
  check(audit.rows[0].count === 5, 'new PO headers and appended items have audit entries while skipped/conflicted rows do not');

  console.log(`PASS: ${passed} Customer PO PostgreSQL API checks.`);
} finally {
  if (server) server.kill();
  if (vite) vite.kill();
  try { await cleanup(); } finally { await closeDatabase(); }
}

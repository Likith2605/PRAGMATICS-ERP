/**
 * Guarded Stage 1 integration suite: indent-linked Quality Check stock posting.
 * Requires ERP_TEST_DATABASE_URL pointing to the isolated vyavastha_test database;
 * refuses any other database identity and never reads DATABASE_URL.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') {
  throw new Error('Refusing indent QC stock-posting tests outside vyavastha_test.');
}
const pg = (await import('pg')).default;
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing database writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_INDENT_STOCK_TEST_PORT || 3354);
const base = `http://127.0.0.1:${port}`;
const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const ids = { indents: [], qcs: [], pos: [], quotations: [], enquiries: [], items: [] };
let server;
let token = '';
let checks = 0;
const check = (ok, message) => { assert.ok(ok, message); checks += 1; console.log(`PASS ${message}`); };
const call = async (path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}`, 'X-ERP-Department': 'Admin' } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const num = (value) => Number(value || 0);

const createFixture = async (label, lines, { status = null, extraItemCodes = [] } = {}) => {
  const code = `IQ-${label}-${stamp}`;
  const materialCode = `${code}-M1`;
  const otherCode = `${code}-M2`;
  const indentNumber = `IND-IQ-${label}-${stamp}`;
  const qcNumber = `QC-IQ-${label}-${stamp}`;
  const enquiryNumber = `VE-IQ-${label}-${stamp}`;
  const quotationNumber = `VQ-IQ-${label}-${stamp}`;
  const poNumber = `PO-IQ-${label}-${stamp}`;
  const poItems = [
    { itemCode: materialCode, itemName: `Indented Material ${label}`, quantity: 10, unit: 'Nos' },
    { itemCode: otherCode, itemName: `Second Material ${label}`, quantity: 10, unit: 'Nos' }
  ];
  ids.enquiries.push(enquiryNumber);
  ids.quotations.push(quotationNumber);
  ids.pos.push(poNumber);
  ids.indents.push(indentNumber);
  ids.qcs.push(qcNumber);
  const createdIndent = await call('/api/procurement/purchaseIndent', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `indent-${label}-${stamp}`,
      data: {
        indentNumber,
        status: 'Approved',
        poNumber,
        soNumber: `SO-IQ-${label}-${stamp}`,
        projectId: `P-IQ-${label}`,
        vendor: 'Indent Test Vendor',
        adminApprovedAt: new Date().toISOString(),
        items: poItems.map((item) => ({ materialCode: item.itemCode, materialName: item.itemName, unit: item.unit, purchaseQty: item.quantity })),
        history: []
      }
    })
  });
  assert.equal(createdIndent.status, 201, `indent fixture ${label}: ${JSON.stringify(createdIndent.body)}`);
  await pool.query(
    `INSERT INTO vendor_enquiries(enquiry_number,indent_number,status,payload,version,create_token,created_by,updated_by)
     VALUES($1,$2,'Draft',$3::jsonb,1,$4,'stage1-test','stage1-test')`,
    [enquiryNumber, indentNumber, JSON.stringify({ enquiryNumber, indentNumber, items: poItems }), `ve-${label}-${stamp}`]
  );
  await pool.query(
    `INSERT INTO vendor_quotations(quotation_number,enquiry_number,vendor_id,vendor_name,status,payload,version,create_token,created_by,updated_by)
     VALUES($1,$2,'V-IQ','Indent Test Vendor','Accepted',$3::jsonb,1,$4,'stage1-test','stage1-test')`,
    [quotationNumber, enquiryNumber, JSON.stringify({ quotationNumber, enquiryNumber, items: poItems }), `vq-${label}-${stamp}`]
  );
  await pool.query(
    `INSERT INTO purchase_orders(po_number,quotation_number,indent_number,vendor_name,status,payload,version,create_token,created_by,updated_by)
     VALUES($1,$2,$3,'Indent Test Vendor','Submitted',$4::jsonb,1,$5,'stage1-test','stage1-test')`,
    [poNumber, quotationNumber, indentNumber, JSON.stringify({ reference: poNumber, poDetails: { poNumber }, vendorDetails: { vendorName: 'Indent Test Vendor' }, items: poItems }), `po-${label}-${stamp}`]
  );
  const qcItems = lines.map((line, index) => ({
    materialCode: line.materialCode || (index === 0 ? materialCode : otherCode),
    materialName: line.materialName || (index === 0 ? `Indented Material ${label}` : `Second Material ${label}`),
    unit: 'Nos',
    receivedQty: line.receivedQty ?? 5,
    acceptedQty: line.acceptedQty ?? 5,
    rejectedQty: line.rejectedQty ?? 0,
    batchNumber: line.batchNumber || `BATCH-${label}-${index + 1}-${stamp}`,
    lotNumber: line.lotNumber || `LOT-${label}-${index + 1}-${stamp}`,
    internalBatchId: line.internalBatchId || '',
    result: line.result || 'Accepted'
  }));
  const derivedStatus = qcItems.every((line) => line.acceptedQty === 0) ? 'Rejected'
    : qcItems.every((line) => line.rejectedQty === 0) ? 'Approved' : 'Partially Approved';
  const createdQC = await call('/api/procurement/purchase-indent-quality-checks', {
    method: 'POST',
    body: JSON.stringify({
      indentVersion: Number(createdIndent.body.record.version),
      data: {
        qcNumber,
        indentNumber,
        poNumber,
        vendor: 'Indent Test Vendor',
        status: status || derivedStatus,
        inspectionDate: new Date().toISOString().slice(0, 10),
        inspector: 'Stage One Test',
        items: qcItems,
        history: []
      }
    })
  });
  assert.ok([200, 201].includes(createdQC.status), `QC fixture ${label}: ${JSON.stringify(createdQC.body)}`);
  for (const itemCode of [materialCode, otherCode, ...extraItemCodes]) {
    const createdItem = await call('/api/inventory/items', {
      method: 'POST',
      body: JSON.stringify({ data: { itemCode, materialName: `Fixture ${itemCode}`, category: 'Raw Material', unit: 'Nos', location: 'Main Store' }, version: 0 })
    });
    if (![200, 201].includes(createdItem.status)) {
      const existing = await pool.query('SELECT 1 FROM inventory_items WHERE item_code=$1', [itemCode]);
      if (!existing.rowCount) throw new Error(`inventory item fixture ${itemCode} failed: ${JSON.stringify(createdItem.body)}`);
    }
  }
  return { indentNumber, qcNumber, poNumber, materialCode, otherCode, qcItems, status: status || derivedStatus };
};

const cleanup = async () => {
  for (const qc of ids.qcs) {
    await pool.query('DELETE FROM purchase_indent_qc_stock_audit WHERE qc_number=$1', [qc]);
    await pool.query('DELETE FROM purchase_indent_qc_stock_movements WHERE qc_number=$1', [qc]);
    await pool.query('DELETE FROM purchase_indent_quality_audit WHERE qc_number=$1', [qc]);
  }
  for (const itemCode of ids.items) {
    await pool.query('DELETE FROM stock_ledger_entries WHERE item_code=$1', [itemCode]);
    await pool.query('DELETE FROM inventory_location_batch_balances WHERE item_code=$1', [itemCode]);
    await pool.query('DELETE FROM inventory_location_balances WHERE item_code=$1', [itemCode]);
    await pool.query('DELETE FROM inventory_batches WHERE item_code=$1', [itemCode]);
  }
  await pool.query('DELETE FROM erp_audit_log WHERE record_id = ANY($1::text[]) AND module=\'inventoryItems\'', [ids.items]);
  await pool.query('DELETE FROM erp_audit_log WHERE record_id = ANY($1::text[]) AND module=\'purchaseIndent\'', [ids.indents]);
  await pool.query('DELETE FROM procurement_record_audit WHERE record_id = ANY($1::text[])', [ids.indents]);
  for (const qc of ids.qcs) await pool.query('DELETE FROM purchase_indent_quality_checks WHERE qc_number=$1', [qc]);
  for (const po of ids.pos) {
    await pool.query('DELETE FROM purchase_order_audit WHERE po_number=$1', [po]);
    await pool.query('DELETE FROM purchase_orders WHERE po_number=$1', [po]);
  }
  for (const quotation of ids.quotations) await pool.query('DELETE FROM vendor_quotations WHERE quotation_number=$1', [quotation]);
  for (const enquiry of ids.enquiries) await pool.query('DELETE FROM vendor_enquiries WHERE enquiry_number=$1', [enquiry]);
  for (const indent of ids.indents) await pool.query('DELETE FROM purchase_indents WHERE indent_number=$1', [indent]);
  for (const itemCode of ids.items) await pool.query('DELETE FROM inventory_items WHERE item_code=$1', [itemCode]);
};

try {
  const foreign = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) }).then(() => true).catch(() => false);
  if (foreign) throw new Error(`Port ${port} is already serving a server; refusing to test against a foreign process.`);
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete childEnv.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: 'ignore' });
  let ready = false;
  for (let n = 0; n < 100; n += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '054_indent_qc_stock_postings')) { ready = true; break; }
    } catch { /* isolated server is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(ready, 'isolated server applied migration 054 and became ready');

  const login = await call('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
  });
  assert.equal(login.status, 200, `Admin test login: ${JSON.stringify(login.body)}`);
  token = login.body.token;

  // Full acceptance, batch/lot, balance, ledger and audit consistency.
  const full = await createFixture('FULL', [{ receivedQty: 4, acceptedQty: 4, rejectedQty: 0 }]);
  ids.items.push(full.materialCode, full.otherCode);
  const fullPost = await call(`/api/procurement/purchase-indent-quality-checks/${full.qcNumber}/post-stock`, { method: 'POST', body: '{}' });
  const fullMovement = await pool.query('SELECT * FROM purchase_indent_qc_stock_movements WHERE qc_number=$1', [full.qcNumber]);
  const fullItem = await pool.query('SELECT current_qty FROM inventory_items WHERE item_code=$1', [full.materialCode]);
  const fullLedger = await pool.query('SELECT * FROM stock_ledger_entries WHERE id=$1', [`indent-qc-stock-${full.qcNumber}-1`]);
  const fullBatch = await pool.query('SELECT * FROM inventory_batches WHERE item_code=$1', [full.materialCode]);
  const fullAudit = await pool.query('SELECT count(*)::int AS n FROM purchase_indent_qc_stock_audit WHERE qc_number=$1', [full.qcNumber]);
  check(fullPost.status === 200 && !fullPost.body.duplicate && num(fullMovement.rows[0]?.quantity) === 4, 'full acceptance posts exactly the accepted quantity once');
  check(num(fullItem.rows[0]?.current_qty) === 4 && num(fullLedger.rows[0]?.balance_after) === 4 && num(fullLedger.rows[0]?.quantity) === 4, 'inventory item balance and central ledger agree with the posted quantity');
  const fullAvailability = await call(`/api/production/inventory-availability?search=${encodeURIComponent(full.materialCode)}`);
  const fullAvailableRow = fullAvailability.body.records?.find((row) => row.item_code === full.materialCode);
  check(fullAvailability.status === 200 && num(fullAvailableRow?.current_qty) === 4 && num(fullAvailableRow?.availableQty) === 4,
    'accepted QC stock is visible through the Production inventory availability API');
  check(fullBatch.rows[0]?.batch_number === full.qcItems[0].batchNumber && fullBatch.rows[0]?.lot_number === full.qcItems[0].lotNumber && num(fullBatch.rows[0]?.available_qty) === 4, 'batch/lot identity and available quantity are preserved in PostgreSQL');
  check(fullAudit.rows[0]?.n === 1, 'stock movement audit row is committed with the posting');

  // Duplicate posting and concurrent retry.
  const [retryA, retryB] = await Promise.all([
    call(`/api/procurement/purchase-indent-quality-checks/${full.qcNumber}/post-stock`, { method: 'POST', body: '{}' }),
    call(`/api/procurement/purchase-indent-quality-checks/${full.qcNumber}/post-stock`, { method: 'POST', body: '{}' })
  ]);
  const retryMovements = await pool.query('SELECT count(*)::int AS n FROM purchase_indent_qc_stock_movements WHERE qc_number=$1', [full.qcNumber]);
  check([retryA, retryB].every((result) => result.status === 200 && result.body.duplicate === true) && retryMovements.rows[0]?.n === 1 && num(fullItem.rows[0]?.current_qty) === 4, 'concurrent and repeated approvals return duplicate without posting stock twice');

  // PostgreSQL readback after a fresh API list request.
  const refreshedQC = await call('/api/procurement/purchase-indent-quality-checks');
  const refreshedIndent = await call(`/api/procurement/purchaseIndent/${full.indentNumber}`);
  const itemLookup = await call(`/api/inventory/item-lookup?search=${encodeURIComponent(full.materialCode)}`);
  check(refreshedQC.body.records?.some((row) => row.qcNumber === full.qcNumber && row.postedToInventory && row.inventoryPostedQty === 4) && refreshedIndent.body.record?.inventoryPosted === true, 'posted QC and indent state survive a fresh PostgreSQL read');
  check(itemLookup.body.records?.some((row) => row.itemCode === full.materialCode), 'accepted stock is visible in the PostgreSQL item lookup used by downstream workflows');

  // Partial acceptance: rejected quantity must not enter stock.
  const partial = await createFixture('PART', [{ receivedQty: 5, acceptedQty: 3, rejectedQty: 2, result: 'Partially Accepted' }]);
  ids.items.push(partial.materialCode, partial.otherCode);
  const partialPost = await call(`/api/procurement/purchase-indent-quality-checks/${partial.qcNumber}/post-stock`, { method: 'POST', body: '{}' });
  const partialItem = await pool.query('SELECT current_qty FROM inventory_items WHERE item_code=$1', [partial.materialCode]);
  check(partialPost.status === 200 && num(partialItem.rows[0]?.current_qty) === 3, 'partial acceptance posts only the accepted quantity and excludes rejected stock');

  // Full rejection must not create inventory.
  const rejected = await createFixture('REJECT', [{ receivedQty: 5, acceptedQty: 0, rejectedQty: 5, result: 'Rejected' }]);
  ids.items.push(rejected.materialCode, rejected.otherCode);
  const rejectedPost = await call(`/api/procurement/purchase-indent-quality-checks/${rejected.qcNumber}/post-stock`, { method: 'POST', body: '{}' });
  const rejectedMoves = await pool.query('SELECT count(*)::int AS n FROM purchase_indent_qc_stock_movements WHERE qc_number=$1', [rejected.qcNumber]);
  check(rejectedPost.status === 409 && rejectedMoves.rows[0]?.n === 0, 'full rejection cannot increase available stock');

  // Mixed lines: only accepted lines are posted.
  const mixed = await createFixture('MIX', [
    { receivedQty: 5, acceptedQty: 2, rejectedQty: 3, result: 'Partially Accepted' },
    { receivedQty: 5, acceptedQty: 0, rejectedQty: 5, result: 'Rejected' }
  ]);
  ids.items.push(mixed.materialCode, mixed.otherCode);
  const mixedPost = await call(`/api/procurement/purchase-indent-quality-checks/${mixed.qcNumber}/post-stock`, { method: 'POST', body: '{}' });
  const mixedMoves = await pool.query('SELECT material_code,quantity FROM purchase_indent_qc_stock_movements WHERE qc_number=$1 ORDER BY line_number', [mixed.qcNumber]);
  check(mixedPost.status === 200 && mixedMoves.rowCount === 1 && num(mixedMoves.rows[0]?.quantity) === 2 && mixedMoves.rows[0]?.material_code === mixed.materialCode, 'mixed acceptance posts only the accepted line');

  // Invalid material reference is rejected before any stock write.
  const invalidItem = await createFixture('BADITEM', [{ receivedQty: 5, acceptedQty: 5, rejectedQty: 0, materialCode: `NOT-ON-PO-${stamp}`, materialName: 'Unknown Material' }]);
  ids.items.push(invalidItem.materialCode, invalidItem.otherCode);
  const invalidItemPost = await call(`/api/procurement/purchase-indent-quality-checks/${invalidItem.qcNumber}/post-stock`, { method: 'POST', body: '{}' });
  check(invalidItemPost.status === 400 && /not a material on Purchase Order/.test(invalidItemPost.body.error || ''), 'invalid item reference is rejected with a clear error');

  // Invalid quantity is rejected before any stock write.
  const invalidQty = await createFixture('BADQTY', [{ receivedQty: 2, acceptedQty: 9, rejectedQty: 0 }], { status: 'Approved' });
  ids.items.push(invalidQty.materialCode, invalidQty.otherCode);
  const invalidQtyPost = await call(`/api/procurement/purchase-indent-quality-checks/${invalidQty.qcNumber}/post-stock`, { method: 'POST', body: '{}' });
  check(invalidQtyPost.status === 400 && /Invalid inspection quantities/.test(invalidQtyPost.body.error || ''), 'invalid accepted quantity is rejected with a clear error');

  // Transaction rollback when a later batch conflict occurs.
  const foreignItemCode = `FOREIGN-${stamp}`;
  const foreignBatchId = `foreign-batch-${stamp}`;
  ids.items.push(foreignItemCode);
  await call('/api/inventory/items', { method: 'POST', body: JSON.stringify({ data: { itemCode: foreignItemCode, materialName: 'Foreign Batch Item', unit: 'Nos' }, version: 0 }) });
  await pool.query(
    `INSERT INTO inventory_batches(id,item_code,batch_number,lot_number,available_qty,initial_qty,unit,status)
     VALUES($1,$2,'BATCH-FOREIGN-${stamp}','LOT-FOREIGN-${stamp}',5,5,'Nos','Active')`,
    [foreignBatchId, foreignItemCode]
  );
  const rollback = await createFixture('ROLLBACK', [
    { receivedQty: 5, acceptedQty: 2, rejectedQty: 0 },
    { receivedQty: 5, acceptedQty: 2, rejectedQty: 0, internalBatchId: foreignBatchId, batchNumber: `BATCH-${stamp}-2`, lotNumber: `LOT-${stamp}-2` }
  ]);
  ids.items.push(rollback.materialCode, rollback.otherCode);
  const beforeRollback = await pool.query('SELECT current_qty FROM inventory_items WHERE item_code=$1', [rollback.materialCode]);
  const rollbackPost = await call(`/api/procurement/purchase-indent-quality-checks/${rollback.qcNumber}/post-stock`, { method: 'POST', body: '{}' });
  const afterRollback = await pool.query('SELECT current_qty FROM inventory_items WHERE item_code=$1', [rollback.materialCode]);
  const rollbackMoves = await pool.query('SELECT count(*)::int AS n FROM purchase_indent_qc_stock_movements WHERE qc_number=$1', [rollback.qcNumber]);
  const rollbackLedger = await pool.query('SELECT count(*)::int AS n FROM stock_ledger_entries WHERE source_doc_ref=$1', [rollback.qcNumber]);
  check(rollbackPost.status === 409 && num(beforeRollback.rows[0]?.current_qty) === num(afterRollback.rows[0]?.current_qty) && rollbackMoves.rows[0]?.n === 0 && rollbackLedger.rows[0]?.n === 0, 'a later batch conflict rolls back item balance, movement, ledger and audit together');

  console.log(`Indent QC stock posting: ${checks} checks passed.`);
} finally {
  if (server) server.kill();
  try { await cleanup(); } catch (error) { console.error('Fixture cleanup error:', error.message); }
  await pool.end();
}

import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { buildReplacementOptions } from '../src/utils/replacementEligibility.js';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') {
  throw new Error('Refusing Material Replacement tests outside vyavastha_test.');
}
const pg = (await import('pg')).default;
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing database writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_REPLACEMENT_TEST_PORT || 3342);
const base = `http://127.0.0.1:${port}`;
const runId = Date.now();
const poNumber = `PO-REPL-${runId}`;
const materialCode = `REPL-${runId}`;
const qcNumber = `QC-REPL-${runId}`;
const rejectionNumber = `RRN-${qcNumber}`;
const reportRecordId = `REJECTION-ROW-${runId}`;
const receiptNumbers = [];
const inspectionNumbers = [];
let server;
let token = '';
let checks = 0;
const check = (condition, message) => {
  assert.ok(condition, message);
  checks += 1;
  console.log(`PASS ${message}`);
};
const call = async (path, options = {}) => {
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
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const foreign = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) })
    .then(() => true)
    .catch(() => false);
  if (foreign) throw new Error(`Port ${port} is already serving an ERP server; refusing a foreign process.`);
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete childEnv.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: 'ignore' });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await fetch(`${base}/api/health`).then((response) => response.json());
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '058_incoming_quality_relational')) {
        ready = true;
        break;
      }
    } catch { /* isolated server is starting */ }
    await wait(200);
  }
  check(ready, 'isolated PostgreSQL server is ready with incoming quality migrations');
  const login = await call('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({
      email: process.env.ERP_ADMIN_EMAIL,
      password: process.env.ERP_ADMIN_PASSWORD,
      portal: 'admin'
    })
  });
  check(login.status === 200 && Boolean(login.body.token), 'authenticates the isolated Admin test user');
  token = login.body.token;

  const purchaseOrder = {
    date: '2026-12-08',
    reference: poNumber,
    vendor: 'Replacement Test Supplier',
    status: 'Submitted',
    payload: {
      poDetails: { poNumber, poDate: '2026-12-08', poStatus: 'Submitted' },
      vendorDetails: { companyName: 'Replacement Test Supplier' },
      items: [{ itemCode: materialCode, itemName: 'Replacement Test Material', quantity: 3, unit: 'Nos', unitPrice: 1 }],
      totals: { grandTotal: 3 }
    }
  };
  const importedPO = await call('/api/procurement/purchase-orders/import', {
    method: 'POST',
    body: JSON.stringify({ records: [purchaseOrder] })
  });
  const importedPORecord = await pool.query('SELECT po_number FROM purchase_orders WHERE po_number=$1', [poNumber]);
  check(importedPO.status === 200 && importedPORecord.rows[0]?.po_number === poNumber,
    'creates an isolated three-unit Purchase Order fixture in PostgreSQL');

  const receiptNumber = (await call('/api/material-receipts/sequences/next')).body.number;
  receiptNumbers.push(receiptNumber);
  const originalReceipt = {
    receiptNumber,
    poNumber,
    invoiceNumber: `TAX-ORIGINAL-${runId}`,
    invoiceDate: '2026-12-08',
    vendor: 'Replacement Test Supplier',
    status: 'Received / Awaiting Quality Check',
    items: [{
      purchaseOrderId: poNumber,
      poLineNumber: 1,
      purchaseOrderLineId: `${poNumber}:1`,
      materialId: materialCode,
      materialCode,
      materialName: 'Replacement Test Material',
      unit: 'Nos',
      orderedQty: 3,
      receivedQty: 3,
      batchNumber: `BATCH-${runId}`,
      lotNumber: `LOT-${runId}`
    }]
  };
  const originalSave = await call('/api/material-receipts', {
    method: 'POST',
    body: JSON.stringify({ data: originalReceipt, createToken: `original-receipt:${runId}` })
  });
  check(originalSave.status === 201, 'persists the original three-unit Material Receipt');

  const qc = {
    qcNumber,
    source: 'Material Receipt',
    inspectionType: 'Material Receipt Inspection',
    receiptNumber,
    poNumber,
    vendor: 'Replacement Test Supplier',
    status: 'Rejected',
    inspectionDate: '2026-12-08',
    inspector: 'Isolated Test',
    items: [{
      receiptNumber,
      receiptLineNumber: 1,
      materialId: materialCode,
      materialCode,
      materialName: 'Replacement Test Material',
      unit: 'Nos',
      receivedQty: 3,
      acceptedQty: 0,
      rejectedQty: 3,
      batchNumber: `BATCH-${runId}`,
      lotNumber: `LOT-${runId}`,
      result: 'Rejected'
    }]
  };
  const savedQC = await call(`/api/material-receipts/${receiptNumber}/quality-check`, {
    method: 'PUT',
    body: JSON.stringify({ version: 0, data: qc })
  });
  check(savedQC.status === 201 && savedQC.body.record.status === 'Rejected',
    'records the original QC rejection of all three units in PostgreSQL');
  inspectionNumbers.push(qcNumber);

  const rejectionReport = {
    rejectionNumber,
    qcNumber,
    receiptNumber,
    poNumber,
    status: 'Raised',
    items: [{
      receiptLineNumber: 1,
      materialCode,
      materialName: 'Replacement Test Material',
      unit: 'Nos',
      rejectedQty: 3,
      replacementQty: 0
    }]
  };
  await pool.query(
    `INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by)
     VALUES('rejectionReports',$1,$2::jsonb,1,now(),'replacement regression test')`,
    [reportRecordId, JSON.stringify(rejectionReport)]
  );
  const reportResolution = await pool.query(
    'SELECT record_id FROM module_records WHERE storage_key=$1 AND data->>$2=$3',
    ['rejectionReports', 'rejectionNumber', rejectionNumber]
  );
  check(reportResolution.rows[0]?.record_id === reportRecordId && reportRecordId !== rejectionNumber,
    'stores a Rejection Report under a stable row ID distinct from its display number');

  const createReplacement = async (quantity, tag, projected = false) => {
    const replacementNumber = (await call('/api/material-receipts/sequences/next?replacement=true')).body.number;
    const record = {
      receiptNumber: replacementNumber,
      poNumber,
      invoiceNumber: `TAX-REPLACEMENT-${tag}-${runId}`,
      invoiceDate: '2026-12-08',
      vendor: 'Replacement Test Supplier',
      status: 'Received / Awaiting Quality Check',
      isReplacement: true,
      receiptType: 'Replacement Receipt',
      rejectionNumber,
      replacementForRejection: rejectionNumber,
      replacementForQc: qcNumber,
      replacementForReceiptNumber: receiptNumber,
      originalQcNumber: qcNumber,
      originalReceiptNumber: receiptNumber,
      replacementReportProjected: projected,
      items: [{
        purchaseOrderId: poNumber,
        poLineNumber: 1,
        purchaseOrderLineId: `${poNumber}:1`,
        materialId: materialCode,
        materialCode,
        materialName: 'Replacement Test Material',
        unit: 'Nos',
        orderedQty: 3,
        receivedQty: quantity,
        batchNumber: `BATCH-${runId}`,
        lotNumber: `LOT-${runId}`,
        replacementForReceiptLineNumber: 1,
        originalReceiptLineNumber: 1,
        originalReceiptNumber: receiptNumber,
        originalReceiptLineId: `${receiptNumber}:1`,
        replacementForQcLineNumber: 1,
        qualityCheckLineId: `${qcNumber}:1`
      }]
    };
    const result = await call('/api/material-receipts', {
      method: 'POST',
      body: JSON.stringify({ data: record, createToken: `replacement:${tag}:${runId}` })
    });
    if (result.status === 201) receiptNumbers.push(replacementNumber);
    return { result, receiptNumber: replacementNumber };
  };

  const firstReplacement = await createReplacement(2, 'STORED-REPORT');
  const firstReceiptLink = await pool.query(
    `SELECT payload->>'rejectionReportId' AS report_id,
            payload->'items'->0->>'rejectionReportLineId' AS report_line_id
       FROM material_receipts WHERE receipt_number=$1`,
    [firstReplacement.receiptNumber]
  );
  const storedReport = await pool.query(
    `SELECT data->'items'->0->>'replacementQty' AS received,
            data->'items'->0->>'pendingReplacementQty' AS pending
       FROM module_records WHERE storage_key='rejectionReports' AND record_id=$1`,
    [reportRecordId]
  );
  const relationalReport = await pool.query(
    `SELECT report.module_record_id,line.replacement_qty
       FROM incoming_rejection_reports report
       JOIN incoming_rejection_report_items line USING(rejection_number)
      WHERE report.rejection_number=$1 AND line.line_number=1`,
    [rejectionNumber]
  );
  check(firstReplacement.result.status === 201 &&
    firstReplacement.result.body.rejectionReport?.id === reportRecordId &&
    firstReplacement.result.body.rejectionReport?.replacementQty === 2 &&
    firstReplacement.result.body.rejectionReport?.pendingReplacementQty === 1 &&
    firstReplacement.result.body.replacementLink?.rejectionReportId === reportRecordId &&
    firstReceiptLink.rows[0]?.report_id === reportRecordId &&
    firstReceiptLink.rows[0]?.report_line_id === `${rejectionNumber}:1` &&
    Number(storedReport.rows[0]?.received) === 2 &&
    Number(storedReport.rows[0]?.pending) === 1 &&
    relationalReport.rows[0]?.module_record_id === reportRecordId &&
    Number(relationalReport.rows[0]?.replacement_qty) === 2,
  'saves two replacements against the resolved report ID and returns/persists received 2, pending 1');

  const concurrentStored = await Promise.all([
    createReplacement(1, 'STORED-CONCURRENT-A'),
    createReplacement(1, 'STORED-CONCURRENT-B')
  ]);
  check(concurrentStored.filter((entry) => entry.result.status === 201).length === 1 &&
    concurrentStored.filter((entry) => entry.result.status === 409).length === 1,
  'serializes concurrent claims on the last stored-report replacement unit');
  const storedReportAfterLastUnit = await pool.query(
    `SELECT data->'items'->0->>'replacementQty' AS received,
            data->'items'->0->>'pendingReplacementQty' AS pending
       FROM module_records WHERE storage_key='rejectionReports' AND record_id=$1`,
    [reportRecordId]
  );
  check(Number(storedReportAfterLastUnit.rows[0]?.received) === 3 &&
    Number(storedReportAfterLastUnit.rows[0]?.pending) === 0,
  'reports all three stored-report replacement units with none pending');

  for (const entry of [firstReplacement, ...concurrentStored.filter((row) => row.result.status === 201)]) {
    const deleted = await call(`/api/material-receipts/${entry.receiptNumber}`, {
      method: 'DELETE',
      body: JSON.stringify({ version: entry.result.body.record.version, reason: 'isolated replacement test cleanup' })
    });
    check(deleted.status === 200, 'reverses an isolated replacement receipt before the projection-only case');
  }
  await pool.query('DELETE FROM incoming_rejection_report_items WHERE rejection_number=$1', [rejectionNumber]);
  await pool.query('DELETE FROM incoming_rejection_reports WHERE rejection_number=$1', [rejectionNumber]);
  await pool.query('DELETE FROM erp_audit_log WHERE module=$1 AND record_id=$2', ['rejectionReports', reportRecordId]);
  await pool.query('DELETE FROM module_records WHERE storage_key=$1 AND record_id=$2', ['rejectionReports', reportRecordId]);

  const firstProjectedReplacement = await createReplacement(2, 'PROJECTED-REPORT', false);
  check(firstProjectedReplacement.result.status === 201 &&
    firstProjectedReplacement.result.body.rejectionReport?.readOnlyProjection === true &&
    firstProjectedReplacement.result.body.qualityCheck?.qcNumber === qcNumber &&
    Number(firstProjectedReplacement.result.body.rejectionReport?.items?.[0]?.replacementReceivedQty) === 2 &&
    Number(firstProjectedReplacement.result.body.rejectionReport?.items?.[0]?.pendingReplacementQty) === 1,
  'validates a non-persisted RRN from current PostgreSQL QC and returns its live projected progress');

  const concurrentProjected = await Promise.all([
    createReplacement(1, 'PROJECTED-CONCURRENT-A', false),
    createReplacement(1, 'PROJECTED-CONCURRENT-B', false)
  ]);
  const projectedSaved = concurrentProjected.find((entry) => entry.result.status === 201);
  check(concurrentProjected.filter((entry) => entry.result.status === 201).length === 1 &&
    concurrentProjected.filter((entry) => entry.result.status === 409).length === 1 &&
    Number(projectedSaved?.result.body.rejectionReport?.items?.[0]?.replacementReceivedQty) === 3 &&
    Number(projectedSaved?.result.body.rejectionReport?.items?.[0]?.pendingReplacementQty) === 0,
  'serializes concurrent claims against the projected report and returns zero pending after the final unit');
  const noDuplicateReport = await pool.query(
    `SELECT count(*)::int AS module_count,
            (SELECT count(*)::int FROM incoming_rejection_reports WHERE rejection_number=$1) AS relational_count
       FROM module_records WHERE storage_key='rejectionReports' AND data->>'rejectionNumber'=$1`,
    [rejectionNumber]
  );
  check(noDuplicateReport.rows[0]?.module_count === 0 && noDuplicateReport.rows[0]?.relational_count === 0,
    'does not create a duplicate rejection report for a QC-derived projection');
  const exhausted = await createReplacement(1, 'PROJECTED-EXHAUSTED', false);
  check(exhausted.result.status === 409,
    'rejects repeated attempts after all projected replacement units are reserved');

  for (const entry of [firstProjectedReplacement, ...concurrentProjected.filter((row) => row.result.status === 201)]) {
    const qcId = `QC-${entry.receiptNumber}`;
    const qcResult = await call(`/api/material-receipts/${entry.receiptNumber}/quality-check`, {
      method: 'PUT',
      body: JSON.stringify({
        version: 0,
        data: {
          qcNumber: qcId,
          source: 'Material Receipt',
          inspectionType: 'Replacement Material Receipt Inspection',
          receiptNumber: entry.receiptNumber,
          poNumber,
          vendor: 'Replacement Test Supplier',
          status: 'Approved',
          inspectionDate: '2026-12-08',
          inspector: 'Isolated Test',
          items: [{
            receiptNumber: entry.receiptNumber,
            receiptLineNumber: 1,
            materialId: materialCode,
            materialCode,
            materialName: 'Replacement Test Material',
            unit: 'Nos',
            receivedQty: entry.result.body.record.items[0].receivedQty,
            acceptedQty: entry.result.body.record.items[0].receivedQty,
            rejectedQty: 0,
            result: 'Accepted'
          }]
        }
      })
    });
    check(qcResult.status === 201, 'sends a saved replacement receipt through the existing Quality Check workflow');
    inspectionNumbers.push(qcId);
  }
  const [allReceipts, allQualityChecks] = await Promise.all([
    call('/api/material-receipts'),
    call('/api/material-receipt-quality-checks')
  ]);
  const options = buildReplacementOptions({
    reports: [],
    receipts: allReceipts.body.records.filter((row) => row.poNumber === poNumber),
    qualityChecks: allQualityChecks.body.records.filter((row) => [qcNumber, ...inspectionNumbers].includes(row.qcNumber)),
    poNumber
  });
  const sourceLine = options.find((option) => option.qcNumber === qcNumber)?.items?.[0];
  const original = await pool.query(
    `SELECT receipt.receipt_number,receipt_line.received_qty
       FROM material_receipts receipt
       JOIN material_receipt_items receipt_line USING(receipt_number)
      WHERE receipt.receipt_number=$1 AND receipt.po_number=$2 AND receipt_line.line_number=1`,
    [receiptNumber, poNumber]
  );
  check(sourceLine === undefined && original.rowCount === 1 && Number(original.rows[0].received_qty) === 3,
    'replacement QC approval clears eligibility without changing the original PO delivery line');
  console.log(`\n${checks} PostgreSQL replacement checks passed; all data is isolated to vyavastha_test.`);
} finally {
  if (server) {
    server.kill();
    await new Promise((resolve) => server.once('exit', resolve));
  }
  await pool.query('DELETE FROM incoming_rejection_report_items WHERE rejection_number=$1', [rejectionNumber]);
  await pool.query('DELETE FROM incoming_rejection_reports WHERE rejection_number=$1', [rejectionNumber]);
  await pool.query('DELETE FROM erp_audit_log WHERE module=$1 AND record_id=$2', ['rejectionReports', reportRecordId]);
  await pool.query('DELETE FROM module_records WHERE storage_key=$1 AND record_id=$2', ['rejectionReports', reportRecordId]);
  if (inspectionNumbers.length) {
    await pool.query('DELETE FROM material_receipt_inspection_audit WHERE qc_number=ANY($1::text[])', [inspectionNumbers]);
    await pool.query('DELETE FROM material_receipt_inspection_items WHERE qc_number=ANY($1::text[])', [inspectionNumbers]);
    await pool.query('DELETE FROM material_receipt_inspections WHERE qc_number=ANY($1::text[])', [inspectionNumbers]);
    await pool.query('DELETE FROM incoming_quality_check_items WHERE qc_number=ANY($1::text[])', [inspectionNumbers]);
    await pool.query('DELETE FROM incoming_quality_checks WHERE qc_number=ANY($1::text[])', [inspectionNumbers]);
    await pool.query("DELETE FROM module_records WHERE storage_key='qualityChecks' AND data->>'qcNumber'=ANY($1::text[])", [inspectionNumbers]);
  }
  if (receiptNumbers.length) {
    await pool.query('DELETE FROM material_receipt_audit WHERE receipt_number=ANY($1::text[])', [receiptNumbers]);
    await pool.query('DELETE FROM material_receipt_items WHERE receipt_number=ANY($1::text[])', [receiptNumbers]);
    await pool.query('DELETE FROM material_receipts WHERE receipt_number=ANY($1::text[])', [receiptNumbers]);
  }
  await pool.query('DELETE FROM purchase_order_audit WHERE po_number=$1', [poNumber]);
  await pool.query('DELETE FROM purchase_orders WHERE po_number=$1', [poNumber]);
  await pool.end();
}

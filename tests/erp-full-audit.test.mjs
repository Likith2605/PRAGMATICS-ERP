/**
 * Full ERP PostgreSQL End-to-End Audit & Verification Suite
 *
 * Verifies all modules, endpoints, schema, data persistence across restart,
 * password preservation, and single/bulk ERP state operations.
 */

import 'dotenv/config';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { runMigrations } from '../server/database.js';

// Never fall back to DATABASE_URL: this suite writes, so it must be pinned to
// the explicitly approved test database before any connection is opened.
if (!process.env.ERP_TEST_DATABASE_URL) {
  console.log('SKIP: ERP_TEST_DATABASE_URL is required; refusing to audit DATABASE_URL.');
  process.exit(0);
}
const testDatabaseUrl = process.env.ERP_TEST_DATABASE_URL;
const databaseName = decodeURIComponent(new URL(testDatabaseUrl).pathname.replace(/^\//, ''));
if (databaseName !== 'vyavastha_test') {
  throw new Error('Refusing full audit unless ERP_TEST_DATABASE_URL names exactly vyavastha_test.');
}
const auditPool = new pg.Pool({ connectionString: testDatabaseUrl });
const identity = await auditPool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await auditPool.end();
  throw new Error('Refusing full audit writes: current_database() is not exactly vyavastha_test.');
}

const PORT = 3322;
const BASE_URL = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
const failures = [];

const ok = (label) => { passed++; console.log(`  ✓  ${label}`); };
const fail = (label, detail = '') => {
  failed++;
  failures.push(`${label}${detail ? ': ' + detail : ''}`);
  console.error(`  ✗  ${label}${detail ? ' — ' + detail : ''}`);
};
const check = (cond, label, detail = '') => (cond ? ok(label) : fail(label, detail));
const section = (name) => console.log(`\n── ${name}`);

const isDeepEqual = (a, b) => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => isDeepEqual(item, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => isDeepEqual(a[k], b[k]));
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let authToken = '';
const request = async (path, options = {}) => {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(authToken ? { Authorization: `Bearer ${authToken}`, 'X-ERP-Department': 'Admin' } : {}),
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
};

let serverProcess = null;

const startServer = () => {
  return new Promise((resolve, reject) => {
    serverProcess = spawn(process.execPath, ['server.js'], {
      env: { ...process.env, PORT: String(PORT), DATABASE_URL: testDatabaseUrl, ERP_TEST_MODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    serverProcess.stdout.on('data', () => {});
    serverProcess.stderr.on('data', () => {});
    serverProcess.on('error', reject);
    setTimeout(resolve, 800);
  });
};

const stopServer = () => {
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
};

/* PUT /api/state/:key REPLACES the whole module value (ON CONFLICT DO UPDATE
   SET data = EXCLUDED.data), and this suite runs against the same
   DATABASE_URL as the live server. Without a snapshot every run would wipe a
   module down to a single *-TEST-* record and never put it back, so read each
   key first and restore it once the persistence checks are done. Keys that did
   not exist are deleted again rather than recreated as empty arrays.
   Declared at module scope so the finally block can always reach it, even when
   the audit aborts in an early section. */
const originalState = new Map();
const genericAuditKeys = [];

const snapshotModule = async (key) => {
  const before = await request(`/api/state/${key}`);
  if (before.status === 404) originalState.set(key, { absent: true });
  // Only snapshot a value we actually read back: writing `{ data: undefined }`
  // would store an empty object and destroy the module instead of restoring it.
  else if (before.ok) originalState.set(key, { data: before.data?.data });
  else console.error(`       [snapshot skipped] ${key}: status ${before.status}`);
};

const restoreModuleSnapshots = async () => {
  for (const [key, original] of [...originalState]) {
    try {
      // Whole-key DELETE is disabled; restore an absent key directly in the
      // already-verified test database, and supply the required admin reason
      // when restoring a key whose previous records were temporarily replaced.
      if (original.absent) await auditPool.query('DELETE FROM erp_state WHERE storage_key = $1', [key]);
      else await request(`/api/state/${key}`, {
        method: 'PUT',
        body: JSON.stringify({
          data: original.data,
          reasons: { default: 'Full audit snapshot restored after verification.' }
        })
      });
      originalState.delete(key);
    } catch (err) {
      // Left in the map so restoreViaDatabase() can retry it directly.
      console.error(`       [restore failed] ${key}: ${err.message}`);
    }
  }
};

/* Last resort for keys the HTTP restore could not put back — used when the
   spawned server is down (for example the restart in section 7 failed). Writes
   straight to erp_state with the same upsert/delete the API route performs. */
const restoreViaDatabase = async () => {
  if (originalState.size === 0) return;
  for (const [key, original] of [...originalState]) {
    try {
      if (original.absent) {
        await auditPool.query('DELETE FROM erp_state WHERE storage_key = $1', [key]);
      } else {
        await auditPool.query(
          `INSERT INTO erp_state (storage_key, data, updated_at)
           VALUES ($1, $2::jsonb, now())
           ON CONFLICT (storage_key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
          [key, JSON.stringify(original.data ?? null)]
        );
      }
      originalState.delete(key);
      console.log(`       [restored via database] ${key}`);
    } catch (err) {
      console.error(`       [restore failed] ${key}: ${err.message}`);
    }
  }
};

try {
  section('1. Database Connectivity & Migration Schema Check');
  const connectivity = await auditPool.query('SELECT 1 AS ok');
  check(connectivity.rows[0]?.ok === 1, 'PostgreSQL is reachable on vyavastha_test (SELECT 1)');

  await runMigrations(auditPool);
  ok('Migrations applied cleanly');

  const pool = auditPool;
  const tablesRes = await pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
  );
  const tables = tablesRes.rows.map(r => r.table_name);
  console.log('     Found public tables:', tables.join(', '));
  check(tables.includes('erp_state'), "Table 'erp_state' exists");
  check(tables.includes('ballooning_projects'), "Table 'ballooning_projects' exists");
  check(tables.includes('ballooning_drawings'), "Table 'ballooning_drawings' exists");
  check(tables.includes('ballooning_balloons'), "Table 'ballooning_balloons' exists");
  check(tables.includes('ballooning_characteristics'), "Table 'ballooning_characteristics' exists");
  check(tables.includes('ballooning_inspections'), "Table 'ballooning_inspections' exists");
  check(tables.includes('ballooning_approvals'), "Table 'ballooning_approvals' exists");
  check(tables.includes('schema_migrations'), "Table 'schema_migrations' exists");

  section('2. Start Server Process & Health Probe');
  await startServer();
  let serverReady = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const h = await request('/api/health');
      if (h.ok && h.data?.database?.connected) {
        serverReady = true;
        break;
      }
    } catch {
      /* waiting for server */
    }
    await sleep(200);
  }
  check(serverReady === true, `Express backend operational on port ${PORT}`);

  const loginRes = await request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({
      email: process.env.ERP_ADMIN_EMAIL,
      password: process.env.ERP_ADMIN_PASSWORD,
      portal: 'admin'
    })
  });
  authToken = loginRes.data?.token || '';
  check(loginRes.ok && Boolean(authToken), 'Administrator session established for the audit');

  section('3. erp_state Bulk API Operations');
  const bulkTestKey = `__bulk_test_${Date.now()}`;
  const putBulkRes = await request('/api/state', {
    method: 'PUT',
    body: JSON.stringify({ records: { [bulkTestKey]: { name: 'Audit Test', timestamp: Date.now() } } })
  });
  check(putBulkRes.ok && putBulkRes.data?.success, 'PUT /api/state bulk upsert success');

  const postBeaconKey = `__beacon_test_${Date.now()}`;
  const postBeaconRes = await request('/api/state', {
    method: 'POST',
    body: JSON.stringify({ records: { [postBeaconKey]: { name: 'Beacon Test', timestamp: Date.now() } } })
  });
  check(postBeaconRes.ok && postBeaconRes.data?.success, 'POST /api/state unload beacon upsert success');

  const getBulkRes = await request('/api/state');
  check(getBulkRes.ok && getBulkRes.data?.records?.[bulkTestKey]?.name === 'Audit Test', 'GET /api/state retrieves inserted record');
  check(getBulkRes.ok && getBulkRes.data?.records?.[postBeaconKey]?.name === 'Beacon Test', 'GET /api/state retrieves unload beacon record');

  // Clean up beacon key (whole-key DELETE is intentionally unavailable).
  await auditPool.query('DELETE FROM erp_state WHERE storage_key = $1', [postBeaconKey]);

  section('4. erp_state Single-Key Granular Operations (GET, PUT, DELETE)');
  const singleKey = `__single_key_${Date.now()}`;
  const putSingleRes = await request(`/api/state/${singleKey}`, {
    method: 'PUT',
    body: JSON.stringify({ data: { message: 'Single key test', count: 42 } })
  });
  check(putSingleRes.ok && putSingleRes.data?.success, `PUT /api/state/${singleKey} creates single record`);

  const getSingleRes = await request(`/api/state/${singleKey}`);
  check(getSingleRes.ok && getSingleRes.data?.data?.count === 42, `GET /api/state/${singleKey} reads back record data`);

  const delSingleRes = await request(`/api/state/${singleKey}`, { method: 'DELETE' });
  check(delSingleRes.status === 409 && /record-specific controlled action/i.test(delSingleRes.data?.error || ''),
    `DELETE /api/state/${singleKey} is rejected to preserve audit history`);

  const getAfterDel = await request(`/api/state/${singleKey}`);
  check(getAfterDel.ok && getAfterDel.data?.data?.count === 42,
    `GET /api/state/${singleKey} still returns the protected record after rejected delete`);
  await auditPool.query('DELETE FROM erp_state WHERE storage_key = $1', [singleKey]);

  section('5. Employee Credential Authority Boundary');
  // Employee records are owned by /api/employees. The old whole-key mirror is
  // rejected so a browser copy cannot become an authority for credentials.
  const employeeWrite = await request('/api/state/employees', {
    method: 'PUT',
    body: JSON.stringify({ data: [{ id: `EMP-TEST-${Date.now()}`, password: 'Secure@Pass1234' }] })
  });
  check(employeeWrite.status === 400 && /excluded/i.test(employeeWrite.data?.error || ''),
    'Generic state writes to employees are rejected');
  const employeeRead = await request('/api/state/employees');
  check(employeeRead.status === 400, 'Generic state reads of employees are rejected');

  section('6. Module-by-Module Persistence Verification');
  const MODULE_TESTS = [
    { module: 'Quotations', key: 'quotationHistory', sample: [{ quotationNumber: `QT-TEST-${Date.now()}`, clientName: 'Audit Customer', totalAmount: 150000 }] },
    { module: 'Customer Purchase Orders', key: 'customerPOHistory', sample: [{ poNumber: `CPO-TEST-${Date.now()}`, customerName: 'Audit Corp', grandTotal: 250000 }] },
    { module: 'Sales Orders', key: 'salesOrderHistory', sample: [{ soNumber: `SO-TEST-${Date.now()}`, customerName: 'Audit Corp', grandTotal: 180000 }] },
    { module: 'Purchase Orders', key: 'supplierPOHistory', sample: [{ poNumber: `PO-TEST-${Date.now()}`, vendorName: 'Audit Steel Vendor', grandTotal: 95000 }] },
    { module: 'Vendor Enquiries', key: 'vendorEnquiries', sample: [{ enquiryNumber: `VE-TEST-${Date.now()}`, vendorName: 'Audit Metals' }] },
    { module: 'Vendor Quotations', key: 'vendorQuotations', sample: [{ quotationNumber: `VQ-TEST-${Date.now()}`, status: 'Received', totalAmount: 48000 }] },
    { module: 'Inventory & Items', key: 'inventoryItems', perRecord: true, sample: [{ itemCode: `ITM-TEST-${Date.now()}`, itemName: 'Aluminum Bar 50mm', currentStock: 120, unit: 'Kg' }] },
    { module: 'Stock Transactions', key: 'stockTransactions', perRecord: true, sample: [{ transactionId: `TX-TEST-${Date.now()}`, type: 'Receipt', quantity: 50 }] },
    { module: 'Material Requests', key: 'materialRequests', sample: [{ mrNumber: `MR-TEST-${Date.now()}`, department: 'Production Department', status: 'Submitted' }] },
    { module: 'Store Issues', key: 'storeIssueHistory', sample: [{ issueNumber: `SI-TEST-${Date.now()}`, issuedTo: 'Operator A', status: 'Issued' }] },
    { module: 'Material Returns', key: 'materialReturnHistory', sample: [{ returnNumber: `SR-TEST-${Date.now()}`, reason: 'Excess Material' }] },
    { module: 'Production Job Cards', key: 'productionJobCards', sample: [{ jobCardNumber: `JC-TEST-${Date.now()}`, partName: 'Spindle Shaft', targetQty: 10 }] },
    { module: 'Bill of Materials (BOM)', key: 'boms', sample: [{ bomId: `BOM-TEST-${Date.now()}`, assemblyName: 'Gearbox Housing' }] },
    { module: 'Purchase Indents', key: 'purchaseIndents', sample: [{ indentNumber: `IND-TEST-${Date.now()}`, status: 'Under Purchase Review' }] },
    { module: 'Material Receipts', key: 'materialReceipts', sample: [{ receiptNumber: `MRN-TEST-${Date.now()}`, invoiceNumber: 'INV-999', status: 'Received' }] },
    { module: 'Quality Checks', key: 'qualityChecks', perRecord: true, sample: [{ qcNumber: `QC-TEST-${Date.now()}`, inspector: 'Tester', acceptedQty: 50, rejectedQty: 0 }] },
    { module: 'Debit Notes', key: 'debitNotes', sample: [{ debitNoteNumber: `DN-TEST-${Date.now()}`, vendorName: 'Rejected Vendor Ltd', debitAmount: 4500 }] },
    { module: 'Customer Invoices', key: 'customerInvoiceHistory', sample: [{ invoiceNumber: `INV-TEST-${Date.now()}`, customerName: 'Client Alpha', amount: 120000 }] },
    { module: 'Export Invoices', key: 'exportInvoiceHistory', sample: [{ invoiceNumber: `EXP-TEST-${Date.now()}`, currency: 'USD', amount: 5000 }] },
    { module: 'Delivery Challans', key: 'deliveryChallanHistory', sample: [{ dcNumber: `DC-TEST-${Date.now()}`, vehicleNumber: 'KA-01-AB-1234' }] },
    { module: 'Supplier Invoices', key: 'supplierInvoiceHistory', sample: [{ billNumber: `SUP-TEST-${Date.now()}`, vendorName: 'Vendor Beta', totalAmount: 34000 }] },
    { module: 'Vendor Master', key: 'vendorMaster', sample: [{ name: 'AUDIT SPECIALTY ALLOYS', product: 'Titanium Rods', phone: '9999988888' }] },
    { module: 'Machine Master', key: 'machines', sample: [{ id: `MCH-TEST-${Date.now()}`, machineName: 'VMC Haas VF2', status: 'Running' }] },
    { module: 'Company Settings', key: 'companySettings', sample: { companyName: 'Pragmatic Engineers', gstin: '29ABCDE1234F1Z5', verified: true } },
    { module: 'Notifications', key: 'notifications', sample: [{ id: `NOTIF-${Date.now()}`, title: 'Test Alert', message: 'System verification' }] },
    { module: 'Store Audit Log', key: 'storeAuditLog', sample: [{ id: `LOG-${Date.now()}`, action: 'VERIFICATION', at: new Date().toISOString() }] }
  ];

  // Keys with a dedicated API or per-record ownership are no longer writable
  // through the whole-key mirror. Verify that boundary instead of overwriting
  // them here; only still-generic keys receive round-trip samples.
  const EXCLUDED_STATE_KEYS = new Set([
    'employees', 'quotationHistory', 'customerPOHistory', 'salesOrderHistory',
    'supplierPOHistory', 'vendorEnquiries', 'vendorQuotations', 'purchaseIndents',
    'materialReceipts', 'qualityChecks', 'debitNotes', 'customerInvoiceHistory',
    'exportInvoiceHistory', 'deliveryChallanHistory', 'supplierInvoiceHistory',
    'vendorMaster', 'machines', 'companySettings', 'productionJobCards', 'boms'
  ]);
  const persistedSamples = new Map();

  for (const m of MODULE_TESTS) {
    // Modules that graduated to per-record storage (Phase 2) are verified
    // through /api/records instead of the generic /api/state mirror.
    if (m.perRecord) {
      const recordId = `AUDIT-${Date.now()}`;
      const writeRes = await request(`/api/records/${m.key}`, {
        method: 'PUT',
        body: JSON.stringify({ records: [{ id: recordId, data: m.sample[0], version: 0 }], updatedBy: 'audit-suite' })
      });
      if (!writeRes.ok || (writeRes.data.saved || []).length !== 1) {
        fail(`Module [${m.module}] per-record write failed`, writeRes.data?.error || `status ${writeRes.status}`);
        continue;
      }
      const readRes = await request(`/api/records/${m.key}`);
      const row = (readRes.data?.records || []).find((r) => r.id === recordId);
      const matches = row && isDeepEqual(row.data, m.sample[0]) && Number(row.version) === 1;
      check(matches, `Module [${m.module}] (${m.key}) CRUD round-trip verified in PostgreSQL (per-record API)`);
      // Clean the audit record so the live table keeps only real data
      await request(`/api/records/${m.key}`, {
        method: 'PUT',
        body: JSON.stringify({ deletes: [{ id: recordId, version: row ? row.version : 1 }], updatedBy: 'audit-suite' })
      });
      continue;
    }

    if (EXCLUDED_STATE_KEYS.has(m.key)) {
      const blocked = await request(`/api/state/${m.key}`, {
        method: 'PUT',
        body: JSON.stringify({ data: m.sample })
      });
      check(blocked.status === 400 && /excluded/i.test(blocked.data?.error || ''),
        `Module [${m.module}] is rejected by the generic state API (one authority)`);
      continue;
    }

    // The whole-key mirror is tested with a namespaced audit key so the
    // audit never replaces real module data or triggers controlled-deletion
    // reasons for production records.
    const genericKey = `__audit_${m.key}`;
    const writeRes = await request(`/api/state/${genericKey}`, {
      method: 'PUT',
      body: JSON.stringify({ data: m.sample })
    });
    if (!writeRes.ok) {
      fail(`Module [${m.module}] generic-state write failed`, writeRes.data?.error || `status ${writeRes.status}`);
      continue;
    }
    genericAuditKeys.push(genericKey);

    // 2. Read back from PostgreSQL
    const readRes = await request(`/api/state/${genericKey}`);
    const matches = isDeepEqual(readRes.data?.data, m.sample);
    if (!matches) {
      console.error(`       [DEBUG ${genericKey}] expected:`, JSON.stringify(m.sample));
      console.error(`       [DEBUG ${genericKey}] actual:  `, JSON.stringify(readRes.data));
    }
    check(matches, `Module [${m.module}] (${m.key}) generic-state CRUD round-trip verified in PostgreSQL`);
    if (matches) persistedSamples.set(genericKey, m.sample);
  }

  section('7. Persistence Across Server Restart (Simulation)');
  // Stop the server and restart it on the same port
  console.log('     Restarting backend server...');
  stopServer();
  await sleep(1000);
  await startServer();

  let restartedReady = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const h = await request('/api/health');
      if (h.ok && h.data?.database?.connected) {
        restartedReady = true;
        break;
      }
    } catch {
      /* wait */
    }
    await sleep(200);
  }
  check(restartedReady === true, 'Backend restarted and reconnected to PostgreSQL');

  // Verify records persist unchanged after server restart
  let restartVerifiedCount = 0;
  for (const [key, sample] of persistedSamples) {
    const readRes = await request(`/api/state/${key}`);
    if (isDeepEqual(readRes.data?.data, sample)) restartVerifiedCount++;
  }
  check(persistedSamples.size > 0 && restartVerifiedCount === persistedSamples.size,
    `All ${persistedSamples.size} generic-state samples intact after backend restart`);

  // The samples have served their purpose (module round-trip + restart
  // persistence); put the real module values back before anything else runs.
  await restoreModuleSnapshots();
  ok('Module snapshots restored to their pre-audit values');

  section('8. Ballooning Module End-to-End PostgreSQL Integration');
  // 1. Create project
  const projectRes = await request('/api/ballooning/projects', {
    method: 'POST',
    body: JSON.stringify({
      drawingNumber: `DWG-AUDIT-${Date.now()}`,
      partName: 'Turbine Rotor Component',
      unit: 'mm',
      status: 'Draft',
      inspector: 'Inspector QA',
      reviewer: 'Lead Engineer'
    })
  });
  check(projectRes.ok && projectRes.data?._id, 'Ballooning: Create project in ballooning_projects table');
  const projId = projectRes.data?._id;

  // 2. Add balloon
  const balloonRes = await request(`/api/ballooning/projects/${projId}/balloons`, {
    method: 'POST',
    body: JSON.stringify({
      number: 1,
      text: '25.4 ± 0.05',
      nominal: 25.4,
      upperTolerance: 0.05,
      lowerTolerance: -0.05,
      x: 0.45,
      y: 0.62,
      page: 1,
      status: 'Draft'
    })
  });
  check(balloonRes.ok && balloonRes.data?._id, 'Ballooning: Create balloon in ballooning_balloons table');
  const balloonId = balloonRes.data?._id;

  // 3. Add characteristic
  const charRes = await request(`/api/ballooning/projects/${projId}/characteristics`, {
    method: 'POST',
    body: JSON.stringify({
      balloonId,
      number: '1',
      description: 'Outer Diameter',
      nominal: 25.4,
      upper: 0.05,
      lower: -0.05,
      measured: 25.42,
      result: 'PASS',
      status: 'PASS'
    })
  });
  check(charRes.ok && charRes.data?._id, 'Ballooning: Create characteristic in ballooning_characteristics table');

  // 4. Update ballooning project approval
  const appRes = await request(`/api/ballooning/projects/${projId}/approval`, {
    method: 'POST',
    body: JSON.stringify({
      status: 'Approved',
      approvedBy: 'Quality Manager',
      comments: 'All dimensions within specified tolerance'
    })
  });
  check(appRes.ok && appRes.data?.status === 'Approved', 'Ballooning: Submit approval to ballooning_approvals table');

  // 5. Verify project updated status
  const projCheck = await request(`/api/ballooning/projects/${projId}`);
  check(projCheck.data?.status === 'Approved', 'Ballooning: Project status updated to Approved in PostgreSQL');

  // 6. An approved project with workflow history cannot be permanently deleted.
  const delProj = await request(`/api/ballooning/projects/${projId}`, {
    method: 'DELETE',
    body: JSON.stringify({ reason: 'Full audit cleanup attempt' })
  });
  check(delProj.status === 409 && /workflow or drawing history/i.test(delProj.data?.error || ''),
    'Ballooning: approved project with approval history is protected from deletion');

  const balloonsAfter = await request(`/api/ballooning/projects/${projId}/balloons`);
  check(balloonsAfter.ok && (balloonsAfter.data || []).some((balloon) => balloon._id === balloonId),
    'Ballooning: related balloon remains after blocked project deletion');

  // Test-fixture cleanup only: the API protection above is left intact.
  await auditPool.query('DELETE FROM ballooning_projects WHERE id = $1', [projId]);
  const cascadeCheck = await auditPool.query(
    'SELECT count(*)::int AS remaining FROM ballooning_balloons WHERE project_id = $1', [projId]
  );
  check(cascadeCheck.rows[0]?.remaining === 0, 'Ballooning: fixture balloons are removed by FK CASCADE');

  // Clean up bulk test key (whole-key DELETE is intentionally unavailable).
  await auditPool.query('DELETE FROM erp_state WHERE storage_key = $1', [bulkTestKey]);

} catch (err) {
  fail('Fatal audit exception', err.message);
  console.error(err);
} finally {
  // Put the live module values back even when the audit aborts midway — the
  // samples are only meant to exist for the duration of section 6/7. HTTP first
  // (server still up), then straight to PostgreSQL if it is not reachable.
  await restoreModuleSnapshots();
  for (const key of genericAuditKeys) {
    await auditPool.query('DELETE FROM erp_state WHERE storage_key = $1', [key]);
  }
  stopServer();
  await restoreViaDatabase();
  await auditPool.end();
}

console.log(`\n${'═'.repeat(60)}`);
console.log(`Full Audit Results: ${passed} passed, ${failed} failed`);
if (failures.length > 0) {
  console.error('Audit Failures:');
  failures.forEach(f => console.error(`  • ${f}`));
  process.exit(1);
} else {
  console.log('ALL AUDIT TESTS PASSED SUCCESSFULLY! ✓');
}

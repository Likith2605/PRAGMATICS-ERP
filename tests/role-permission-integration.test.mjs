import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { getPool, closeDatabase } from '../server/database.js';

const testDatabaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(testDatabaseUrl).pathname.replace(/^\/+/, '')) !== 'vyavastha_test') {
  throw new Error('Refusing role permission tests outside vyavastha_test.');
}
process.env.ERP_TEST_MODE = '1';
process.env.ERP_TEST_DATABASE_URL = testDatabaseUrl;
assert.equal((await getPool().query('SELECT current_database() AS name')).rows[0]?.name, 'vyavastha_test',
  'role permission test writes are restricted to vyavastha_test');

const port = await new Promise((resolve, reject) => {
  const listener = net.createServer();
  listener.once('error', reject);
  listener.listen(0, '127.0.0.1', () => {
    const { port: availablePort } = listener.address();
    listener.close((error) => error ? reject(error) : resolve(availablePort));
  });
});
const base = `http://127.0.0.1:${port}`;
const serverEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: testDatabaseUrl, PORT: String(port), QC_PULL_ENABLED: '0' };
delete serverEnv.DATABASE_URL;
const startServer = () => spawn(process.execPath, ['server.js'], { env: serverEnv, stdio: 'ignore' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const request = async (path, { token, ...options } = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
};
const json = (value) => JSON.stringify(value);
const waitForServer = async () => {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok && (await response.json().catch(() => ({}))).ready === true) return true;
    } catch { /* server starting */ }
    await sleep(250);
  }
  return false;
};

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const department = { id: `permission-dept-${suffix}`, name: `Permission Test ${suffix}`, active: true };
const storeFixtureItemCodes = [`AUTH-${suffix}-A`, `AUTH-${suffix}-B`];
const storeFixtureRequestNumber = `MR-AUTH-${suffix}`;
const storeFixtureAdjustmentKey = `adjust-auth-${suffix}`;
const role = {
  id: `permission-role-${suffix}`, departmentId: department.id, department: department.name,
  name: `Permission Operator ${suffix}`, roleKey: `permission_operator_${suffix.replace(/[^a-z0-9]+/gi, '_')}`, active: true
};
const employee = {
  id: `permission-employee-${suffix}`, employeeId: `PERM-${suffix}`.toUpperCase(),
  name: `Permission Employee ${suffix}`, email: `permission-${suffix}@example.invalid`,
  password: `Permission-${suffix}!2`, active: true, department: department.name, role: role.name,
  roleKey: role.roleKey,
  departmentAssignments: [{ department: department.name, departmentId: department.id, role: role.name, roleKey: role.roleKey, roleId: role.id }]
};
const tokens = [];
let server;
let adminToken = '';
let employeeCreated = false;
const additionalEmployees = [];
const failures = [];
let storeRequestCreated = false;
let testUomId = '';
const testQualityCheckIds = [];
const qualityCheckFileIds = [];

try {
  assert.ok(process.env.ERP_ADMIN_EMAIL && process.env.ERP_ADMIN_PASSWORD, 'Admin credentials must be configured');
  server = startServer();
  assert.ok(await waitForServer(), 'test Express server starts');
  const adminLogin = await request('/api/auth/login', {
    method: 'POST', body: json({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
  });
  assert.equal(adminLogin.status, 200, `Admin login works (${adminLogin.data.error || ''})`);
  adminToken = adminLogin.data.token;

  const anonList = await request('/api/organization-catalogs/departments');
  assert.equal(anonList.status, 401, 'catalog APIs require authentication');
  assert.equal((await request('/api/organization-catalogs/departments', { token: adminToken })).status, 200);

  const departmentToken = `permission-department-${suffix}`;
  const roleToken = `permission-role-create-${suffix}`;
  tokens.push(departmentToken, roleToken);
  const createdDepartment = await request('/api/organization-catalogs/departments', {
    method: 'POST', token: adminToken, body: json({ data: department, idempotencyToken: departmentToken })
  });
  assert.equal(createdDepartment.status, 201, `dedicated department API creates a scoped department (${createdDepartment.data.error || ''})`);
  const createdRole = await request('/api/organization-catalogs/roles', {
    method: 'POST', token: adminToken, body: json({ data: role, idempotencyToken: roleToken })
  });
  assert.equal(createdRole.status, 201, `dedicated role API creates a department-scoped role (${createdRole.data.error || ''})`);
  assert.equal((await request('/api/organization-catalogs/roles', { token: adminToken })).data.records.some((item) => item.id === role.id), true);

  const employeeCreateToken = `permission-employee-create-${suffix}`;
  tokens.push(employeeCreateToken);
  assert.equal((await request('/api/state/roleCatalog', {
    method: 'PUT', token: adminToken, body: json({ data: [role] })
  })).status, 409, 'generic synchronization rejects catalog whole-key writes');
  assert.equal((await request('/api/state', {
    method: 'PUT', token: adminToken, body: json({ records: { departmentCatalog: [department] } })
  })).status, 400, 'bulk generic synchronization rejects catalog keys');
  const createdEmployee = await request('/api/employees', {
    method: 'POST', token: adminToken, body: json({ data: employee, createToken: employeeCreateToken })
  });
  assert.equal(createdEmployee.status, 201, `employee API preserves scoped assignments (${createdEmployee.data.error || ''})`);
  employeeCreated = true;

  const permissionA = ['inventory.view'];
  const permissionB = ['job_card.view'];
  const permissionPath = `/api/organization-catalogs/role-permissions/${department.id}/${role.id}`;
  const initialPermissions = await request(permissionPath, { token: adminToken });
  assert.equal(initialPermissions.status, 200);
  assert.equal(initialPermissions.data.version, 0);
  const permissionToken = `permission-save-${suffix}`;
  tokens.push(permissionToken);
  const savedPermissions = await request(permissionPath, {
    method: 'PUT', token: adminToken,
    body: json({ permissions: permissionA, version: initialPermissions.data.version, idempotencyToken: permissionToken })
  });
  assert.equal(savedPermissions.status, 200, `Admin saves permissions (${savedPermissions.data.error || ''})`);
  assert.deepEqual(savedPermissions.data.permissions, permissionA);
  assert.equal((await getPool().query(
    'SELECT permissions FROM role_permission_catalog WHERE department_id=$1 AND role_id=$2', [department.id, role.id]
  )).rows[0]?.permissions instanceof Array, true, 'permissions persist in the normalized PostgreSQL table');

  const staleWrite = await request(permissionPath, {
    method: 'PUT', token: adminToken,
    body: json({ permissions: permissionB, version: 0, idempotencyToken: `permission-stale-${suffix}` })
  });
  assert.equal(staleWrite.status, 409, 'stale permission versions are rejected');
  const employeeLoginA = await request('/api/auth/login', {
    method: 'POST', body: json({ email: employee.email, password: employee.password, portal: 'employee' })
  });
  assert.equal(employeeLoginA.status, 200, `employee login still works (${employeeLoginA.data.error || ''})`);
  const employeeToken = employeeLoginA.data.token;
  assert.equal((await request('/api/masters/uoms', { token: employeeToken })).status, 200,
    'a custom role override grants UOM reads when it includes inventory.view');
  const unauthorizedWrite = await request(permissionPath, {
    method: 'PUT', token: employeeToken,
    body: json({ permissions: permissionB, version: savedPermissions.data.version, idempotencyToken: `permission-employee-${suffix}` })
  });
  assert.equal(unauthorizedWrite.status, 403, 'employee cannot invoke Admin-only permission mutation');
  const removedLegacyPermissionWrite = await request(`/api/state/rolePermissions/${department.id}/${role.id}`, {
    method: 'PUT', token: adminToken,
    body: json({ permissions: permissionB })
  });
  assert.equal(removedLegacyPermissionWrite.status, 404, 'the legacy scoped permission endpoint is removed in favor of versioned catalog APIs');
  assert.equal((await request('/api/organization-catalogs/departments', { token: employeeToken })).status, 403,
    'catalog listing preserves Admin-only authorization');

  const authMe = await request('/api/auth/me', { token: employeeToken, headers: { 'x-erp-department': department.name } });
  const assignment = authMe.data.user.assignments.find((item) => item.departmentId === department.id);
  assert.deepEqual(assignment.permissions, permissionA, 'authentication refresh resolves the saved PostgreSQL permissions');
  assert.equal(assignment.roleId, role.id, 'employee role assignment identity remains stable');
  assert.equal(assignment.departmentId, department.id, 'employee department assignment identity remains stable');

  const snapshot = await getPool().query(
    "SELECT data FROM erp_state WHERE storage_key='roleCatalog'"
  );
  assert.equal((snapshot.rows[0]?.data || []).some((record) => record.id === role.id), false,
    'dedicated catalog writes do not replace or append to the preserved legacy snapshot');

  const history = await request('/api/organization-catalogs/history?module=rolePermissions', { token: adminToken });
  assert.equal(history.status, 200);
  assert.ok(history.data.entries.some((entry) => entry.record_id === `${department.id}:${role.id}` && entry.action === 'UPDATE'),
    'permission changes are audit logged');
  assert.equal((await getPool().query(
    'SELECT count(*)::int AS count FROM erp_audit_log WHERE module=$1 AND record_id=$2',
    ['rolePermissions', `${department.id}:${role.id}`]
  )).rows[0].count > 0, true);

  const createBuiltinRoleUser = async (key, departmentName, roleName, roleKey) => {
    const user = {
      id: `${key}-employee-${suffix}`,
      employeeId: `${key}-${suffix}`.toUpperCase(),
      name: `${roleName} Permission Test`,
      email: `${key}-${suffix}@example.invalid`,
      password: `Role-${key}-${suffix}!2`,
      active: true,
      department: departmentName,
      role: roleName,
      roleKey,
      departmentAssignments: [{ department: departmentName, role: roleName, roleKey }]
    };
    const createToken = `${key}-employee-${suffix}`;
    tokens.push(createToken);
    const created = await request('/api/employees', {
      method: 'POST', token: adminToken,
      body: json({ data: user, createToken })
    });
    assert.equal(created.status, 201, `${roleName} test employee is created (${created.data.error || ''})`);
    additionalEmployees.push(user);
    const login = await request('/api/auth/login', {
      method: 'POST', body: json({ email: user.email, password: user.password, portal: 'employee' })
    });
    assert.equal(login.status, 200, `${roleName} test employee signs in (${login.data.error || ''})`);
    return login.data.token;
  };

  assert.equal((await request('/api/masters/uoms', { token: adminToken })).status, 200, 'Administrator can read the UOM master');
  testUomId = `ROLE-UOM-${suffix}`;
  const adminUomWrite = await request('/api/masters/uoms', {
    method: 'POST', token: adminToken,
    body: json({
      data: { id: testUomId, code: `ROLE-${suffix}`, name: 'Role Permission Test Unit', symbol: 'RPTU' },
      createToken: `role-uom-${suffix}`
    })
  });
  assert.equal(adminUomWrite.status, 201, 'Administrator can create a UOM master');
  console.log('PASS administrator UOM read/write remain authorized');

  const productionToken = await createBuiltinRoleUser('production', 'Production Department', 'Production Manager', 'production_manager');
  assert.equal((await request('/api/masters/uoms', { token: productionToken })).status, 200, 'Production Manager can read UOMs through material_request.view');
  assert.equal((await request('/api/masters/uoms', {
    method: 'POST', token: productionToken,
    body: json({ data: { id: `PROD-UOM-${suffix}`, code: `PROD-${suffix}`, name: 'Production Test Unit' }, createToken: `prod-uom-${suffix}` })
  })).status, 403, 'Production Manager cannot write UOMs without inventory.adjust');
  console.log('PASS production manager UOM read allowed and write denied');

  const salesEmployeeToken = await createBuiltinRoleUser('sales-employee', 'Sales Department', 'Sales Employee', 'sales_employee');
  assert.equal((await request('/api/masters/uoms', { token: salesEmployeeToken })).status, 403, 'Sales Employee cannot read UOMs without a listed UOM permission');
  assert.equal((await request('/api/inventory/availability?codes=AUTH-NONEXISTENT', { token: salesEmployeeToken })).status, 403,
    'Sales Employee cannot read scoped Inventory availability');
  console.log('PASS Sales Employee is denied scoped Inventory availability');
  console.log('PASS sales employee UOM read denied');

  const storeToken = await createBuiltinRoleUser('store', 'Store Department', 'Store Manager', 'store_manager');
  const storeIdentity = await request('/api/auth/me', {
    token: storeToken, headers: { 'x-erp-department': 'Store Department' }
  });
  assert.equal(storeIdentity.data.user.department, 'Store Department');
  assert.equal(storeIdentity.data.user.roleKey, 'store_manager', 'the active Store Department resolves to Store Manager');
  const qcImageId = `wf-qc-image-${suffix}`;
  const qcStoreUploadId = `wf-qc-image-store-${suffix}`;
  const qcReportId = `wf-qc-report-${suffix}`;
  qualityCheckFileIds.push(qcImageId, qcStoreUploadId, qcReportId);
  const qcImageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n9sAAAAASUVORK5CYII=';
  const qcImageUpload = await request(`/api/files/${qcImageId}`, {
    method: 'PUT', token: productionToken,
    body: json({
      fileName: 'inspection.png',
      mimeType: 'image/png',
      scope: 'workflow',
      metadata: { qualityCheckUpload: true, qcNumber: `QC-${suffix}`, receiptNumber: `REC-${suffix}` },
      contentBase64: qcImageBase64
    })
  });
  assert.ok([200, 201].includes(qcImageUpload.status), `Production Manager stores an inspection image in PostgreSQL (${qcImageUpload.data.error || ''})`);
  assert.equal((await getPool().query(
    'SELECT scope,metadata FROM file_blobs WHERE id=$1', [qcImageId]
  )).rows[0]?.metadata?.qualityCheckUpload, true, 'inspection image bytes and metadata are persisted in file_blobs');
  assert.equal((await request(`/api/files/${qcImageId}`, { token: storeToken })).status, 200,
    'Store with receipt.view can read a saved inspection image');
  assert.equal((await request(`/api/files/${qcImageId}`, { token: salesEmployeeToken })).status, 403,
    'Sales cannot read Quality Check attachments');
  assert.equal((await request(`/api/files/${qcStoreUploadId}`, {
    method: 'PUT', token: storeToken,
    body: json({
      fileName: 'inspection.png', mimeType: 'image/png', scope: 'workflow',
      metadata: { qualityCheckUpload: true, qcNumber: `QC-${suffix}` }, contentBase64: qcImageBase64
    })
  })).status, 403, 'Store cannot upload Quality Check images');
  const pdfBase64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF').toString('base64');
  const qcReportUpload = await request(`/api/files/${qcReportId}`, {
    method: 'PUT', token: productionToken,
    body: json({
      fileName: 'incoming-qc.pdf',
      mimeType: 'application/pdf',
      scope: 'quality-report',
      metadata: { qcNumber: `QC-${suffix}`, reportVersion: 1 },
      contentBase64: pdfBase64
    })
  });
  assert.ok([200, 201].includes(qcReportUpload.status), `Quality role stores a report in PostgreSQL (${qcReportUpload.data.error || ''})`);
  assert.equal((await request(`/api/files/${qcReportId}`, { token: storeToken })).status, 200,
    'Store with receipt.view can download a Quality Check report');
  assert.equal((await request(`/api/files/${qcReportId}`, { token: salesEmployeeToken })).status, 403,
    'Sales cannot download a Quality Check report');
  assert.equal((await request(`/api/material-receipt-quality-checks/QC-${suffix}/report`, {
    method: 'POST', token: storeToken, body: json({})
  })).status, 403, 'Store cannot generate or link a Quality Check report');
  assert.equal((await request(`/api/material-receipts/REC-${suffix}/quality-check`, {
    method: 'PUT', token: storeToken, body: json({})
  })).status, 403, 'Store cannot edit or approve Quality Check results');
  console.log('PASS Quality Check attachments/report files use PostgreSQL and Store remains read-only');
  const inventory = await request('/api/inventory/items', { token: storeToken });
  assert.equal(inventory.status, 200, `Store Manager reads Inventory from PostgreSQL (${inventory.data.error || ''})`);
  assert.ok(Array.isArray(inventory.data.records), 'Inventory list returns records to Store Manager');
  assert.ok(inventory.data.records.length > 0, 'Store Manager receives existing PostgreSQL inventory records');
  assert.equal((await request('/api/inventory/item-lookup', { token: storeToken })).status, 200, 'Store Manager can use the shared Item Master lookup');
  const itemCode = inventory.data.records[0].item_code;
  const requirementAvailability = await request(
    `/api/inventory/availability?codes=${encodeURIComponent(itemCode)}`,
    { token: productionToken }
  );
  assert.equal(requirementAvailability.status, 200, 'Production Manager can read restricted requirement stock availability');
  assert.deepEqual(Object.keys(requirementAvailability.data.records[0] || {}).sort(),
    ['currentQty', 'itemCode', 'itemName', 'reservedQty', 'unit'].sort(),
    'requirement availability returns only the approved item/quantity fields');
  assert.equal(Number(requirementAvailability.data.records[0]?.currentQty), Number(inventory.data.records[0]?.current_qty),
    'requirement availability returns the current authoritative stock balance');
  console.log('PASS Production Manager receives the restricted current inventory availability');
  const itemDetail = await request(`/api/inventory/items/${encodeURIComponent(itemCode)}`, { token: storeToken });
  assert.equal(itemDetail.status, 200, 'Store Manager can read an Inventory item detail');
  assert.equal((await request('/api/inventory/ledger', { token: storeToken })).status, 200, 'Store Manager can read stock movement history');
  assert.equal((await request('/api/production/requirements', { token: storeToken })).status, 200, 'Store Manager can read Item Requirements');
  assert.equal((await request('/api/store/requests', { token: storeToken })).status, 200, 'Store Manager can read Material Requests');
  assert.equal((await request('/api/store/issues', { token: storeToken })).status, 200, 'Store Manager can read Store Issues');
  assert.equal((await request('/api/store/returns', { token: storeToken })).status, 200, 'Store Manager can read Store Returns');
  assert.equal((await request('/api/material-receipts', { token: storeToken })).status, 200, 'Store Manager can read Material Receipts');
  assert.equal((await request('/api/material-receipt-quality-checks', { token: storeToken })).status, 200, 'Store Manager can read receipt-specific Quality status');
  assert.equal((await request('/api/procurement/purchaseIndent', { token: storeToken })).status, 200, 'Store Manager can read Purchase Indents');
  assert.equal((await request('/api/procurement/vendorEnquiry', { token: storeToken })).status, 200, 'Store Manager can read permitted vendor enquiries');
  assert.equal((await request('/api/procurement/vendorQuotation', { token: storeToken })).status, 200, 'Store Manager can read permitted vendor quotations');
  assert.equal((await request('/api/procurement/purchase-orders', { token: storeToken })).status, 200, 'Store Manager can read Purchase Orders needed for receipt tracking');
  assert.equal((await request('/api/store/issues', { token: storeToken })).status, 200, 'Store Manager can read Store Issues');
  assert.equal((await request('/api/procurement/purchase-indent-quality-checks', { token: storeToken })).status, 200, 'Store Manager can read related quality status without mutation access');
  assert.equal((await request('/api/production/ht-outsource', { token: storeToken })).status, 200, 'Store Manager can read HT Outsource records');
  assert.equal((await request('/api/debit-notes', { token: storeToken })).status, 200, 'Store Manager can read Debit Notes');
  assert.equal((await request('/api/inventory/location-balances', { token: storeToken })).status, 200, 'Store Manager can read inventory balances');
  assert.equal((await request('/api/inventory/transfer-documents', { token: storeToken })).status, 200, 'Store Manager can read stock transfers');
  assert.equal((await request('/api/inventory/verifications', { token: storeToken })).status, 200, 'Store Manager can read stock verification records');
  assert.equal((await request('/api/inventory/valuation', { token: storeToken })).status, 200, 'Store Manager can read inventory valuation');
  assert.equal((await request('/api/inventory/lots', { token: storeToken })).status, 200, 'Store Manager can read shelf-life and expiry lots');
  assert.equal((await request('/api/records/stockTransactions', { token: storeToken })).status, 200, 'Store Manager can read the shared stock transaction records');
  assert.equal((await request('/api/records/materialArrivals', { token: storeToken })).status, 200, 'Store Manager can read material arrival workflow records');
  assert.equal((await request('/api/records/qualityChecks', { token: storeToken })).status, 200, 'Store Manager can read linked receipt quality workflow records');
  assert.equal((await request('/api/records/rejectionReports', { token: storeToken })).status, 200, 'Store Manager can read rejection reports');
  assert.equal((await request('/api/availability-checks', { token: storeToken })).status, 200, 'Store Manager can read Store workflow availability data');

  const pendingQcId = `QC-PENDING-${suffix}`;
  const pendingQc = {
    id: pendingQcId,
    qcNumber: pendingQcId,
    status: 'Pending Quality Check',
    items: [{ materialCode: 'QC-TEST', receivedQty: 2, acceptedQty: 0, rejectedQty: 0 }]
  };
  testQualityCheckIds.push(pendingQcId);
  const pendingQcCreate = await request('/api/records/qualityChecks', {
    method: 'PUT', token: storeToken,
    body: json({ records: [{ id: pendingQcId, data: pendingQc, version: 0 }], deletes: [] })
  });
  assert.equal(pendingQcCreate.status, 200,
    `Store Manager can create a pending Quality Check with receipt.create (${pendingQcCreate.data.error || ''})`);
  const pendingQcReadback = await request('/api/records/qualityChecks', { token: storeToken });
  assert.equal(pendingQcReadback.status, 200);
  assert.equal(pendingQcReadback.data.records.some((row) => row.id === pendingQcId && row.data.status === 'Pending Quality Check'), true,
    'Store Manager reads back the server-owned pending Quality Check');

  const underInspection = { ...pendingQc, status: 'Under Inspection', remarks: 'Inspection started' };
  const pendingQcUpdate = await request('/api/records/qualityChecks', {
    method: 'PUT', token: storeToken,
    body: json({ records: [{ id: pendingQcId, data: underInspection, version: 1 }], deletes: [] })
  });
  assert.equal(pendingQcUpdate.status, 200, 'Store Manager can update a pending QC without changing approval fields');
  const changedApprovalFields = await request('/api/records/qualityChecks', {
    method: 'PUT', token: storeToken,
    body: json({
      records: [{
        id: pendingQcId,
        data: { ...underInspection, items: [{ materialCode: 'QC-TEST', receivedQty: 2, acceptedQty: 1, rejectedQty: 1 }] },
        version: 2
      }],
      deletes: []
    })
  });
  assert.equal(changedApprovalFields.status, 403, 'Store Manager cannot change accepted/rejected QC quantities while the check is pending');
  assert.match(changedApprovalFields.data.error, /production\.qc\.manage/, 'Approval-field denial names the required permission');
  for (const [status, acceptedQty, rejectedQty] of [['Approved', 2, 0], ['Rejected', 0, 2]]) {
    const approval = {
      ...underInspection,
      status,
      items: [{ materialCode: 'QC-TEST', receivedQty: 2, acceptedQty, rejectedQty }]
    };
    const deniedApproval = await request('/api/records/qualityChecks', {
      method: 'PUT', token: storeToken,
      body: json({ records: [{ id: pendingQcId, data: approval, version: 2 }], deletes: [] })
    });
    assert.equal(deniedApproval.status, 403, `Store Manager cannot set QC status ${status}`);
    assert.match(deniedApproval.data.error, /production\.qc\.manage/, 'QC approval denial names the required permission');
  }
  const salesQc = await request('/api/records/qualityChecks', {
    method: 'PUT', token: salesEmployeeToken,
    body: json({ records: [{ id: `QC-SALES-${suffix}`, data: { id: `QC-SALES-${suffix}`, status: 'Pending Quality Check' }, version: 0 }], deletes: [] })
  });
  assert.equal(salesQc.status, 403, 'Sales Employee cannot create pending Quality Checks');

  const productionQcId = `QC-PRODUCTION-${suffix}`;
  testQualityCheckIds.push(productionQcId);
  const productionQc = await request('/api/records/qualityChecks', {
    method: 'PUT', token: productionToken,
    body: json({
      records: [{
        id: productionQcId,
        data: { id: productionQcId, qcNumber: productionQcId, status: 'Approved', items: [{ acceptedQty: 2, rejectedQty: 0 }] },
        version: 0
      }],
      deletes: []
    })
  });
  assert.equal(productionQc.status, 200, 'Production Quality Manager retains QC approval authority');

  const adminQcId = `QC-ADMIN-${suffix}`;
  testQualityCheckIds.push(adminQcId);
  const adminQc = await request('/api/records/qualityChecks', {
    method: 'PUT', token: adminToken,
    body: json({ records: [{ id: adminQcId, data: { id: adminQcId, status: 'Approved' }, version: 0 }], deletes: [] })
  });
  assert.equal(adminQc.status, 200, 'Administrator QC authorization remains unchanged');

  const [firstCode, secondCode] = storeFixtureItemCodes;
  for (const code of storeFixtureItemCodes) {
    const createdItem = await request('/api/inventory/items', {
      method: 'POST', token: storeToken,
      body: json({ data: {
        itemCode: code, materialName: `Authorization fixture ${suffix}`,
        category: code === firstCode ? 'Raw Material' : 'Component',
        unit: code === firstCode ? 'Kg' : 'Nos', unitPrice: 3
      } })
    });
    assert.equal(createdItem.status, 201, `Store Manager creates Inventory item ${code} (${createdItem.data.error || ''})`);
  }
  const editedItem = await request('/api/inventory/items', {
    method: 'POST', token: storeToken,
    body: json({ data: {
      itemCode: firstCode, materialName: `Authorization fixture ${suffix}`,
      category: 'Raw Material', unit: 'Box', unitPrice: 3
    }, version: 1 })
  });
  assert.equal(editedItem.status, 200, 'Store Manager edits an existing item without creating another master row');
  const duplicateNames = await request(`/api/inventory/items?search=${encodeURIComponent(`Authorization fixture ${suffix}`)}`, { token: storeToken });
  assert.equal(duplicateNames.data.records.filter((row) => storeFixtureItemCodes.includes(row.item_code)).length, 2,
    'same-name items with distinct stable PostgreSQL IDs remain separate records');
  assert.equal(duplicateNames.data.records.find((row) => row.item_code === firstCode)?.unit, 'Box',
    'item edits persist the selected unit for material selectors');
  assert.equal(duplicateNames.data.records.find((row) => row.item_code === secondCode)?.unit, 'Nos',
    'same-name item retains its own unit');
  const adjustmentPayload = {
    idempotencyKey: storeFixtureAdjustmentKey, itemCode: firstCode, quantity: 5, unit: 'Box',
    reason: 'Store Manager authorization integration fixture', entryDate: new Date().toISOString().slice(0, 10)
  };
  const adjustment = await request('/api/inventory/adjustments', {
    method: 'POST', token: storeToken, body: json(adjustmentPayload)
  });
  const adjustmentRetry = await request('/api/inventory/adjustments', {
    method: 'POST', token: storeToken, body: json(adjustmentPayload)
  });
  assert.equal(adjustment.status, 201, `Store Manager posts an authorized stock adjustment (${adjustment.data.error || ''})`);
  assert.equal(adjustmentRetry.status, 200, 'retrying a stock adjustment is idempotent');
  assert.equal(adjustmentRetry.data.duplicate, true, 'adjustment retry returns the existing movement');
  const [fixtureItemCount, fixtureLedgerCount] = await Promise.all([
    getPool().query('SELECT count(*)::int AS count,current_qty FROM inventory_items WHERE item_code=$1 GROUP BY current_qty', [firstCode]),
    getPool().query('SELECT count(*)::int AS count FROM stock_ledger_entries WHERE id=$1', [storeFixtureAdjustmentKey])
  ]);
  assert.equal(fixtureItemCount.rows.length, 1, 'stock adjustments do not create duplicate inventory master rows');
  assert.equal(Number(fixtureItemCount.rows[0].current_qty), 5, 'stock adjustment updates the authoritative item quantity');
  assert.equal(fixtureLedgerCount.rows[0]?.count, 1, 'stock adjustment retry does not duplicate the ledger movement');
  assert.equal((await request('/api/inventory/items', { token: storeToken })).data.records
    .filter((row) => row.item_code === firstCode).length, 1, 'newly persisted Inventory items remain available after refresh');

  const createdRequest = await request('/api/store/requests', {
    method: 'POST', token: storeToken,
    body: json({ data: {
      mrNumber: storeFixtureRequestNumber, date: new Date().toISOString().slice(0, 10),
      department: 'Store', requestedBy: 'Store Manager integration test', status: 'Draft',
      items: [{ materialId: firstCode, materialName: `Authorization fixture ${suffix}`, requiredQty: 2, unit: 'Box' }]
    } })
  });
  assert.equal(createdRequest.status, 201, `Store Manager creates a Material Request (${createdRequest.data.error || ''})`);
  storeRequestCreated = true;
  const updatedRequest = await request(`/api/store/requests/${encodeURIComponent(storeFixtureRequestNumber)}`, {
    method: 'PUT', token: storeToken,
    body: json({ version: 1, data: { remarks: 'Store Manager authorization integration update' } })
  });
  assert.equal(updatedRequest.status, 200, 'Store Manager updates an authorized Material Request');
  const submittedRequest = await request(`/api/store/requests/${encodeURIComponent(storeFixtureRequestNumber)}/submit`, {
    method: 'POST', token: storeToken, body: json({ version: 2 })
  });
  assert.equal(submittedRequest.status, 200, 'Store Manager submits the persisted Material Request');
  assert.equal(submittedRequest.data.record.status, 'Submitted', 'Material Request status transition persists');
  assert.equal((await getPool().query(
    "SELECT count(*)::int AS count FROM material_issue_audit WHERE issue_number=$1", [storeFixtureRequestNumber]
  )).rows[0].count >= 3, true, 'Material Request create, update and submit are audited');

  assert.equal((await request('/api/sales-orders', { token: storeToken })).status, 403, 'Store Manager cannot read the Sales-only Sales Order API');
  assert.equal((await request('/api/advances/customer', { token: storeToken })).status, 403, 'Store Manager cannot read customer financial advances');
  assert.equal((await request('/api/organization-catalogs/roles', { token: storeToken })).status, 403, 'Store Manager cannot manage role catalogs');
  assert.equal((await request('/api/sales-orders', {
    method: 'POST', token: storeToken, body: json({ data: {} })
  })).status, 403, 'direct Sales Order creation is denied to Store Manager');
  assert.equal((await request('/api/production/requirements', {
    method: 'POST', token: storeToken, body: json({ data: {} })
  })).status, 403, 'Store Manager cannot create Production Requirements');
  assert.equal((await request('/api/production/requirements/PR-STORE-DENIED', {
    method: 'PUT', token: storeToken, body: json({ version: 1, data: {} })
  })).status, 403, 'Store Manager cannot update Production Requirements');
  assert.equal((await request('/api/procurement/purchase-indent-quality-checks', {
    method: 'POST', token: storeToken, body: json({ data: {} })
  })).status, 410, 'The retired Purchase Indent Quality Check endpoint cannot be used for Quality approvals');
  assert.equal((await request('/api/quality', { token: storeToken })).status, 403, 'Store Manager cannot access unrestricted Production Quality authority');
  assert.equal((await request('/api/production/job-cards', {
    method: 'POST', token: storeToken, body: json({ data: {} })
  })).status, 403, 'Store Manager cannot create Production Job Cards');
  assert.equal((await request('/api/production/ht-outsource', {
    method: 'POST', token: storeToken, body: json({ data: {} })
  })).status, 403, 'Store Manager cannot create Production HT Outsource work');
  assert.equal((await request('/api/procurement/purchase-orders/from-quotation', {
    method: 'POST', token: storeToken, body: json({ data: {} })
  })).status, 403, 'Store Manager cannot create Purchase Orders');
  assert.equal((await request('/api/commercial-returns/sales', {
    method: 'POST', token: storeToken, body: json({ data: {} })
  })).status, 403, 'Store Manager cannot create Sales commercial returns');
  assert.equal((await request('/api/commercial-returns/purchase', {
    method: 'POST', token: storeToken, body: json({ data: {} })
  })).status, 403, 'Store Manager cannot create Purchase commercial returns');
  const firstItemDetail = await request(`/api/inventory/items/${encodeURIComponent(firstCode)}`, { token: storeToken });
  assert.equal(firstItemDetail.status, 200, 'Store Manager can reload the current item version');
  assert.equal((await request(`/api/inventory/items/${encodeURIComponent(firstCode)}`, {
    method: 'DELETE', token: storeToken,
    body: json({ version: firstItemDetail.data.record.version, reason: 'Stock protection integration test' })
  })).status, 409, 'Store Manager cannot delete an item while it still has stock');

  const purchaseToken = await createBuiltinRoleUser('purchase', 'Purchase Department', 'Purchase Manager', 'purchase_manager');
  assert.equal((await request('/api/procurement/purchase-orders', { token: purchaseToken })).status, 200, 'Purchase Manager Purchase Order access remains unchanged');
  assert.equal((await request('/api/inventory/item-lookup', { token: purchaseToken })).status, 200, 'Purchase Manager can use the shared Item Master lookup');
  assert.equal((await request('/api/sales-orders', { token: purchaseToken })).status, 403, 'Purchase Manager remains restricted from Sales Orders');
  assert.equal((await request('/api/store/issues', { token: purchaseToken })).status, 403, 'Purchase Manager cannot read unrelated Store Issues');
  assert.equal((await request('/api/production/inventory-availability', { token: purchaseToken })).status, 403, 'Purchase Manager cannot read Production-scoped stock availability');
  const purchaseEmployeeToken = await createBuiltinRoleUser('purchase-employee', 'Purchase Department', 'Purchase Employee', 'purchase_employee');
  assert.equal((await request('/api/procurement/purchase-orders', { token: purchaseEmployeeToken })).status, 200, 'Purchase Employee retains authorized Purchase Order reads');
  assert.equal((await request('/api/store/issues', { token: purchaseEmployeeToken })).status, 403, 'Purchase Employee cannot read unrelated Store Issues');

  const salesToken = await createBuiltinRoleUser('sales', 'Sales Department', 'Sales Manager', 'sales_manager');
  assert.equal((await request('/api/sales-orders', { token: salesToken })).status, 200, 'Sales Manager Sales Order access remains unchanged');
  assert.equal((await request('/api/procurement/purchase-orders', { token: salesToken })).status, 403, 'Sales Manager remains restricted from Purchase Orders');
  assert.equal((await request('/api/inventory/valuation', { token: salesToken })).status, 403, 'Sales Manager cannot read Store inventory valuation');
  assert.equal((await request('/api/inventory/lots', { token: salesToken })).status, 403, 'Sales Manager cannot read Store expiry lot records');
  const salesItemLookup = await request('/api/inventory/item-lookup', { token: salesToken });
  assert.equal(salesItemLookup.status, 200, 'Sales Manager can read the restricted Item Master lookup for quotations');
  assert.equal(JSON.stringify(salesItemLookup.data).includes('current_qty'), false, 'Sales item lookup omits stock quantities');
  assert.equal(JSON.stringify(salesItemLookup.data).includes('unit_price'), false, 'Sales item lookup omits inventory cost');
  assert.equal((await request('/api/inventory/items', { token: salesToken })).status, 403, 'Sales Manager cannot use the general Inventory API');

  assert.equal((await request('/api/production/requirements', { token: productionToken })).status, 200, 'Production Manager requirement access remains unchanged');
  assert.equal((await request('/api/procurement/purchase-indent-quality-checks', { token: productionToken })).status, 200, 'Production Manager Quality read access remains unchanged');
  assert.equal((await request('/api/procurement/purchase-orders', { token: productionToken })).status, 403, 'Production Manager remains restricted from Purchase Orders');
  assert.equal((await request('/api/material-receipts', { token: productionToken })).status, 200, 'Production Manager can read Store receipt data for Quality workflows');
  assert.equal((await request('/api/material-receipt-quality-checks', { token: productionToken })).status, 200, 'Production Manager can read receipt-linked Quality Checks');
  const productionInventory = await request('/api/production/inventory-availability', { token: productionToken });
  assert.equal(productionInventory.status, 200, 'Production Manager can read scoped stock availability');
  assert.equal(JSON.stringify(productionInventory.data).includes('unit_price'), false, 'Production stock availability does not expose Inventory pricing');
  assert.equal((await request('/api/inventory/item-lookup', { token: productionToken })).status, 200, 'Production Manager can use the shared Item Master lookup');
  const salesOrderReferences = await request('/api/production/sales-order-references', { token: productionToken });
  assert.equal(salesOrderReferences.status, 200, 'Production Manager can read scoped Sales Order references');
  assert.equal(JSON.stringify(salesOrderReferences.data).includes('unitPrice'), false, 'Production Sales Order references omit pricing fields');
  const customerOrderReferences = await request('/api/production/customer-order-references', { token: productionToken });
  assert.equal(customerOrderReferences.status, 200, 'Production Manager can read scoped Customer PO references');
  assert.equal(JSON.stringify(customerOrderReferences.data).includes('unitPrice'), false, 'Production Customer PO references omit pricing fields');
  assert.equal((await request('/api/customer-purchase-orders', { token: productionToken })).status, 403, 'Production cannot access the full Sales Customer PO API');
  assert.equal((await request('/api/inventory/items', {
    method: 'POST', token: productionToken, body: json({ data: {} })
  })).status, 403, 'Production Manager cannot perform Inventory write operations');
  assert.equal((await request('/api/inventory/items', { token: productionToken })).status, 403, 'Production Manager cannot access the general Inventory API');
  assert.equal((await request('/api/store/issues', { token: productionToken })).status, 200, 'Production Manager can read Store Issue information related to material requests');
  const productionEmployeeToken = await createBuiltinRoleUser('production-employee', 'Production Department', 'Production Employee', 'production_employee');
  assert.equal((await request('/api/material-receipts', { token: productionEmployeeToken })).status, 200, 'Production Employee can read Store receipt data');
  assert.equal((await request('/api/production/requirements', { token: productionEmployeeToken })).status, 200, 'Production Employee can read item requirements');
  assert.equal((await request('/api/production/requirements', {
    method: 'POST', token: productionEmployeeToken, body: json({ data: {} })
  })).status, 403, 'Production Employee cannot manage Item Requirements');
  assert.equal((await request('/api/production/inventory-availability', { token: productionEmployeeToken })).status, 200, 'Production Employee can read scoped stock availability');
  assert.equal((await request('/api/inventory/item-lookup', { token: productionEmployeeToken })).status, 200, 'Production Employee can use the shared Item Master lookup');
  assert.equal((await request('/api/production/sales-order-references', { token: productionEmployeeToken })).status, 200, 'Production Employee can read scoped Sales Order references');
  assert.equal((await request('/api/production/customer-order-references', { token: productionEmployeeToken })).status, 200, 'Production Employee can read scoped Customer PO references');
  assert.equal((await request('/api/inventory/items', { token: productionEmployeeToken })).status, 403, 'Production Employee cannot access general Inventory management');
  assert.equal((await request('/api/procurement/purchase-orders', { token: productionEmployeeToken })).status, 403, 'Production Employee cannot access Purchase Order records');

  console.log('Department-scoped permission integration passed: authenticated catalog APIs, Admin authorization, generic-sync rejection, version conflicts, PostgreSQL persistence, assignment identity preservation, permission refresh and audit history.');
} catch (error) {
  failures.push(error);
} finally {
  try {
    if (server) { server.kill(); await new Promise((resolve) => server.once('exit', resolve)).catch(() => {}); }
    if (employeeCreated) {
      await getPool().query('DELETE FROM erp_sessions WHERE lower(email)=lower($1)', [employee.email]);
      await getPool().query('DELETE FROM employees WHERE id=$1', [employee.id]);
    }
    for (const user of additionalEmployees) {
      await getPool().query('DELETE FROM erp_sessions WHERE lower(email)=lower($1)', [user.email]);
      await getPool().query('DELETE FROM employees WHERE id=$1', [user.id]);
    }
    if (storeRequestCreated) {
      await getPool().query('DELETE FROM material_issue_audit WHERE issue_number=$1', [storeFixtureRequestNumber]);
      await getPool().query('DELETE FROM material_request_items WHERE mr_number=$1', [storeFixtureRequestNumber]);
      await getPool().query('DELETE FROM material_requests WHERE mr_number=$1', [storeFixtureRequestNumber]);
    }
    if (testUomId) {
      await getPool().query('DELETE FROM uom_master WHERE id=$1', [testUomId]);
      await getPool().query("DELETE FROM erp_audit_log WHERE module='Master Data: UOM' AND record_id=$1", [testUomId]);
    }
    if (testQualityCheckIds.length) {
      await getPool().query("DELETE FROM erp_audit_log WHERE module='qualityChecks' AND record_id=ANY($1::text[])", [testQualityCheckIds]);
      await getPool().query("DELETE FROM module_records WHERE storage_key='qualityChecks' AND record_id=ANY($1::text[])", [testQualityCheckIds]);
    }
    if (qualityCheckFileIds.length) {
      await getPool().query('DELETE FROM file_blobs WHERE id=ANY($1::text[])', [qualityCheckFileIds]);
    }
    await getPool().query('DELETE FROM stock_ledger_entries WHERE id=$1', [storeFixtureAdjustmentKey]);
    await getPool().query('DELETE FROM inventory_batches WHERE item_code=ANY($1::text[])', [storeFixtureItemCodes]);
    await getPool().query('DELETE FROM inventory_location_balances WHERE item_code=ANY($1::text[])', [storeFixtureItemCodes]);
    await getPool().query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id=ANY($1::text[])", [storeFixtureItemCodes]);
    await getPool().query('DELETE FROM inventory_items WHERE item_code=ANY($1::text[])', [storeFixtureItemCodes]);
    await getPool().query('DELETE FROM role_permission_catalog WHERE department_id=$1 AND role_id=$2', [department.id, role.id]);
    await getPool().query('DELETE FROM role_catalog WHERE id=$1', [role.id]);
    await getPool().query('DELETE FROM department_catalog WHERE id=$1', [department.id]);
    if (tokens.length) await getPool().query('DELETE FROM master_idempotency WHERE token=ANY($1::text[])', [tokens]);
  } catch (cleanupError) {
    failures.push(cleanupError);
  }
  await closeDatabase().catch(() => {});
}

if (failures.length) {
  for (const error of failures) console.error(error);
  process.exitCode = 1;
}

import 'dotenv/config';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
const productionFixtureRequestNumber = `MR-PROD-AUTH-${suffix}`;
const adminFixtureRequestNumber = `MR-ADMIN-AUTH-${suffix}`;
const itemRequirementSourceSalesOrderNumber = `SO-ITEM-REQ-${suffix}`;
const itemRequirementSourcePartNo = `PROD-SO-PART-${suffix}`;
const itemRequirementSourceLineId = `SO-LINE-ITEM-REQ-${suffix}`;
const detailFixtureRequestNumber = `MR-DETAIL-${suffix}`;
const detailFixtureJobCardNumber = `JC-DETAIL-${suffix}`;
const detailFixtureSalesOrderNumber = `SO-DETAIL-${suffix}`;
const detailFixtureProjectId = `PE-DETAIL-${suffix}`;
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
const workflowRequestNumbers = [];
let workflowInventoryCode = '';
let workflowStockMovementId = '';
const quantityRequestNumbers = [];
const quantityInventoryCodes = [];
const quantityStockMovementIds = [];
const itemRequirementNumbers = [];
let quantityRequirementNumber = '';
let quantityIssueNumber = '';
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
  assert.equal((await getPool().query(
    "SELECT 1 FROM schema_migrations WHERE version='075_production_material_request_workflow_permissions'"
  )).rowCount, 1, 'Production Material Request permission migration is applied in the isolated PostgreSQL test database');
  const itemRequirementSourceOrderPayload = {
    soDetails: {
      soNumber: itemRequirementSourceSalesOrderNumber,
      soDate: new Date().toISOString().slice(0, 10),
      projectId: `PROJECT-SO-ITEM-REQ-${suffix}`,
      deliveryDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10)
    },
    customerDetails: { customerName: 'Item Requirement Permission Customer', companyName: 'Item Requirement Permission Customer' },
    items: [{
      lineId: itemRequirementSourceLineId,
      partNumber: itemRequirementSourcePartNo,
      itemName: 'Production source Sales Order description',
      quantity: 4,
      unit: 'Set',
      specification: 'S235',
      size: '40mm',
      purpose: 'Production source'
    }, {
      lineId: `${itemRequirementSourceLineId}-DRAWING`,
      partNumber: '',
      drawingNo: `DRAWING-ONLY-${suffix}`,
      itemName: 'Drawing-only Sales Order line',
      quantity: 2,
      unit: 'Nos'
    }]
  };
  await getPool().query(
    `INSERT INTO sales_orders(so_number,so_date,customer_name,project_id,status,payload,created_by,updated_by)
     VALUES($1,$2,$3,$4,'Confirmed',$5::jsonb,$6,$6)`,
    [
      itemRequirementSourceSalesOrderNumber,
      itemRequirementSourceOrderPayload.soDetails.soDate,
      itemRequirementSourceOrderPayload.customerDetails.customerName,
      itemRequirementSourceOrderPayload.soDetails.projectId,
      JSON.stringify(itemRequirementSourceOrderPayload),
      adminLogin.data.user?.email || process.env.ERP_ADMIN_EMAIL
    ]
  );
  for (const [index, item] of itemRequirementSourceOrderPayload.items.entries()) {
    await getPool().query(
      `INSERT INTO sales_order_items(so_number,line_number,item_name,quantity,payload)
       VALUES($1,$2,$3,$4,$5::jsonb)`,
      [itemRequirementSourceSalesOrderNumber, index + 1, item.itemName, item.quantity, JSON.stringify(item)]
    );
  }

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

  const permissionMigration = await readFile(new URL('../migrations/074_production_job_card_read_permissions.sql', import.meta.url), 'utf8');
  const migrationClient = await getPool().connect();
  try {
    await migrationClient.query('BEGIN');
    const fixtures = [
      { departmentId: `migration-prod-${suffix}`, roleId: `migration-prod-employee-${suffix}`, department: 'Production Department', roleKey: 'production_employee' },
      { departmentId: `migration-prod-manager-${suffix}`, roleId: `migration-prod-manager-role-${suffix}`, department: 'Production Department', roleKey: 'production_manager' },
      { departmentId: `migration-custom-${suffix}`, roleId: `migration-custom-role-${suffix}`, department: 'Production Department', roleKey: 'production_custom' },
      { departmentId: `migration-store-${suffix}`, roleId: `migration-store-role-${suffix}`, department: 'Store Department', roleKey: 'store_manager' }
    ];
    for (const fixture of fixtures) {
      await migrationClient.query(
        `INSERT INTO role_catalog(id,department_id,department,name,role_key,created_by,updated_by)
         VALUES($1,$2,$3,$4,$5,'test','test')`,
        [fixture.roleId, fixture.departmentId, fixture.department, fixture.roleKey, fixture.roleKey]
      );
      await migrationClient.query(
        `INSERT INTO role_permission_catalog(department_id,role_id,department,role_key,permissions,version,updated_by)
         VALUES($1,$2,$3,$4,'["job_card.update_progress"]'::jsonb,1,'test')`,
        [fixture.departmentId, fixture.roleId, 'Stale department label', 'stale_role_key']
      );
    }
    await migrationClient.query(permissionMigration);
    const migrated = await migrationClient.query(
      `SELECT permission.department,permission.role_key,permission.permissions,permission.version,role.role_key AS catalog_role_key
         FROM role_permission_catalog permission
         JOIN role_catalog role ON role.id=permission.role_id AND role.department_id=permission.department_id
        WHERE permission.department_id=ANY($1::text[])
        ORDER BY permission.role_id`,
      [fixtures.map((fixture) => fixture.departmentId)]
    );
    const byRole = new Map(migrated.rows.map((row) => [row.catalog_role_key, row]));
    const requiredProductionReads = [
      'production.view', 'job_card.view', 'material_request.view',
      'material_issue.view', 'indent.view', 'inventory.item.lookup'
    ];
    for (const roleKey of ['production_employee', 'production_manager']) {
      const row = byRole.get(roleKey);
      assert.equal(row.department, 'Production Department', `${roleKey} permission row is reconciled to its canonical department`);
      assert.equal(row.version, 2, `${roleKey} permission reconciliation advances the version`);
      assert.ok(requiredProductionReads.every((key) => row.permissions.includes(key)), `${roleKey} gains only the required scoped read baseline`);
      assert.ok(row.permissions.includes('job_card.update_progress'), `${roleKey} retains pre-existing role permissions`);
      assert.equal(row.permissions.includes('inventory.view'), false, `${roleKey} does not gain unrestricted Inventory reads`);
      assert.equal(row.permissions.includes('inventory.adjust'), false, `${roleKey} does not gain inventory write access`);
    }
    assert.deepEqual(byRole.get('production_custom').permissions, ['job_card.update_progress'], 'custom Production roles are not silently expanded');
    assert.deepEqual(byRole.get('store_manager').permissions, ['job_card.update_progress'], 'Store role permissions are not changed');

    const workflowPermissionMigration = await readFile(new URL('../migrations/075_production_material_request_workflow_permissions.sql', import.meta.url), 'utf8');
    await migrationClient.query(workflowPermissionMigration);
    const workflowMigrated = await migrationClient.query(
      `SELECT permission.department,permission.role_key,permission.permissions,permission.version,role.role_key AS catalog_role_key
         FROM role_permission_catalog permission
         JOIN role_catalog role ON role.id=permission.role_id AND role.department_id=permission.department_id
        WHERE permission.department_id=ANY($1::text[])
        ORDER BY permission.role_id`,
      [fixtures.map((fixture) => fixture.departmentId)]
    );
    const workflowByRole = new Map(workflowMigrated.rows.map((row) => [row.catalog_role_key, row]));
    const productionWorkflowPermissions = [
      'material_request.view', 'material_request.create', 'material_request.edit', 'material_request.submit'
    ];
    for (const roleKey of ['production_employee', 'production_manager']) {
      const row = workflowByRole.get(roleKey);
      assert.ok(productionWorkflowPermissions.every((permission) => row.permissions.includes(permission)),
        `${roleKey} receives draft/edit/submit permissions`);
      assert.equal(row.permissions.includes('material_request.approve'), false, `${roleKey} does not receive approval authority`);
      assert.ok(row.permissions.includes('job_card.update_progress'), `${roleKey} retains other saved permissions`);
    }
    assert.ok(workflowByRole.get('store_manager').permissions.includes('material_request.submit'),
      'Store Manager retains its existing submit workflow capability');
    assert.ok(workflowByRole.get('store_manager').permissions.includes('material_request.approve'),
      'Store Manager receives request approval authority');
    assert.deepEqual(workflowByRole.get('production_custom').permissions, ['job_card.update_progress'],
      'custom Production role remains unchanged by the workflow migration');
  } finally {
    await migrationClient.query('ROLLBACK');
    migrationClient.release();
  }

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
  assert.equal((await request('/api/production/job-cards', { token: productionToken })).status, 200, 'Production Manager can read authorized Job Cards');
  assert.equal((await request('/api/masters/uoms', {
    method: 'POST', token: productionToken,
    body: json({ data: { id: `PROD-UOM-${suffix}`, code: `PROD-${suffix}`, name: 'Production Test Unit' }, createToken: `prod-uom-${suffix}` })
  })).status, 403, 'Production Manager cannot write UOMs without inventory.adjust');
  console.log('PASS production manager UOM read allowed and write denied');

  const multiDepartmentUser = {
    id: `multi-department-employee-${suffix}`,
    employeeId: `MULTI-${suffix}`.toUpperCase(),
    name: `Multi Department Permission Test ${suffix}`,
    email: `multi-department-${suffix}@example.invalid`,
    password: `Multi-${suffix}!2`,
    active: true,
    department: 'Production Department',
    role: 'Production Employee',
    roleKey: 'production_employee',
    departmentAssignments: [
      { department: 'Production Department', role: 'Production Employee', roleKey: 'production_employee' },
      { department: 'Store Department', role: 'Store Manager', roleKey: 'store_manager' }
    ]
  };
  const multiDepartmentCreateToken = `multi-department-create-${suffix}`;
  tokens.push(multiDepartmentCreateToken);
  const multiDepartmentCreated = await request('/api/employees', {
    method: 'POST', token: adminToken,
    body: json({ data: multiDepartmentUser, createToken: multiDepartmentCreateToken })
  });
  assert.equal(multiDepartmentCreated.status, 201, `multi-department test employee is created (${multiDepartmentCreated.data.error || ''})`);
  additionalEmployees.push(multiDepartmentUser);
  const multiDepartmentLogin = await request('/api/auth/login', {
    method: 'POST',
    body: json({ email: multiDepartmentUser.email, password: multiDepartmentUser.password, portal: 'employee' })
  });
  assert.equal(multiDepartmentLogin.status, 200, 'multi-department employee signs in');
  const multiDepartmentToken = multiDepartmentLogin.data.token;
  const multiProductionIdentity = await request('/api/auth/me', {
    token: multiDepartmentToken, headers: { 'x-erp-department': 'Production Department' }
  });
  assert.equal(multiProductionIdentity.data.user.roleKey, 'production_employee', 'Production department selection resolves its own role');
  assert.equal((await request('/api/production/job-cards', {
    token: multiDepartmentToken, headers: { 'x-erp-department': 'Production Department' }
  })).status, 200, 'Production selection can read Job Cards');
  assert.equal((await request('/api/inventory/items', {
    token: multiDepartmentToken, headers: { 'x-erp-department': 'Production Department' }
  })).status, 403, 'Production selection remains denied unrestricted Inventory reads');
  const multiStoreIdentity = await request('/api/auth/me', {
    token: multiDepartmentToken, headers: { 'x-erp-department': 'Store Department' }
  });
  assert.equal(multiStoreIdentity.data.user.roleKey, 'store_manager', 'department switch resolves the selected Store role');
  assert.equal((await request('/api/inventory/items', {
    token: multiDepartmentToken, headers: { 'x-erp-department': 'Store Department' }
  })).status, 200, 'department switch updates backend authorization without reusing Production permissions');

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
  const salesToken = await createBuiltinRoleUser('sales', 'Sales Department', 'Sales Manager', 'sales_manager');
  assert.equal((await request('/api/store/sales-orders/lookup', { token: storeToken })).status, 200,
    'Store Manager can read the narrowly scoped Sales Order lookup');
  assert.equal((await request('/api/store/sales-orders/lookup', { token: salesToken })).status, 403,
    'Sales Manager cannot read the Store scoped Sales Order lookup');
  assert.equal((await request('/api/store/sales-orders/lookup')).status, 401,
    'Unauthenticated access to the Store Sales Order lookup is denied');
  assert.equal((await request('/api/sales-orders', { token: storeToken })).status, 200,
    'Store Manager can read Sales Orders required to prepare Delivery Challans');
  assert.equal((await request('/api/sales-orders', { method: 'POST', token: storeToken, body: json({ data: {} }) })).status, 403,
    'Store Manager cannot create Sales Orders');
  assert.equal((await request('/api/sales-orders/SO-NOT-FOUND', { method: 'PUT', token: storeToken, body: json({ data: {}, version: 1 }) })).status, 403,
    'Store Manager cannot edit Sales Orders');
  assert.equal((await request('/api/sales-orders/SO-NOT-FOUND', { method: 'DELETE', token: storeToken, body: json({ version: 1, reason: 'test' }) })).status, 403,
    'Store Manager cannot delete Sales Orders');
  assert.equal((await request('/api/customer-invoices', { token: storeToken })).status, 200,
    'Store Manager can read Customer Invoices required to prepare Delivery Challans');
  assert.equal((await request('/api/customer-invoices', { method: 'POST', token: storeToken, body: json({ data: {} }) })).status, 403,
    'Store Manager cannot create Customer Invoices');
  assert.equal((await request('/api/customer-invoices/INV-NOT-FOUND', { method: 'PUT', token: storeToken, body: json({ data: {}, version: 1 }) })).status, 403,
    'Store Manager cannot edit Customer Invoices');
  assert.equal((await request('/api/customer-invoices/INV-NOT-FOUND', { method: 'DELETE', token: storeToken, body: json({ version: 1, reason: 'test' }) })).status, 403,
    'Store Manager cannot delete Customer Invoices');
  assert.equal((await request('/api/customer-invoices', { method: 'POST', token: salesToken, body: json({ data: {} }) })).status, 400,
    'Existing Sales access to Customer Invoice write routes is unchanged');
  assert.equal((await request('/api/delivery-challans/invoice/INV-NOT-FOUND', { token: storeToken })).status, 404,
    'Store Manager passes the Delivery Challan invoice-line read guard');
  assert.equal((await request('/api/delivery-challans', { token: storeToken })).status, 200, 'Store Manager can open the Delivery Challan API');
  assert.equal((await request('/api/records/productionDispatchRequests', {
    method: 'PUT', token: storeToken, body: json({ records: [{ id: 'forged-request', data: { status: 'Pending' }, version: 0 }] })
  })).status, 403, 'Store cannot bypass Final QC by writing dispatch requests through generic record sync');
  assert.equal((await request('/api/delivery-challan-references', { token: salesToken })).status, 200, 'Sales Manager can read compact Delivery Challan status references');
  assert.equal((await request('/api/delivery-challans', { token: salesToken })).status, 403, 'Sales Manager cannot open the Store-owned Delivery Challan API');
  assert.equal((await request('/api/delivery-challans', { method: 'POST', token: salesToken, body: json({ data: {} }) })).status, 403, 'Sales Manager cannot create Delivery Challans');

  workflowInventoryCode = `MR-WORKFLOW-ITEM-${suffix}`;
  workflowStockMovementId = `mr-workflow-stock-${suffix}`;
  const workflowInventoryItem = await request('/api/inventory/items', {
    method: 'POST', token: storeToken,
    body: json({ data: {
      itemCode: workflowInventoryCode,
      materialName: `Workflow fixture ${suffix}`,
      category: 'Raw Material',
      unit: 'Nos',
      unitPrice: 1
    } })
  });
  assert.equal(workflowInventoryItem.status, 201, 'Store creates an Item Master record for the Production request fixture');
  const workflowStock = await request('/api/inventory/adjustments', {
    method: 'POST', token: storeToken,
    body: json({
      idempotencyKey: workflowStockMovementId,
      itemCode: workflowInventoryCode,
      quantity: 3,
      unit: 'Nos',
      reason: 'Production request workflow integration fixture',
      entryDate: new Date().toISOString().slice(0, 10)
    })
  });
  assert.equal(workflowStock.status, 201, 'Store records eligible stock for the Production request fixture');

  await getPool().query(
    `INSERT INTO sales_orders (so_number,so_date,customer_name,project_id,payload,created_by,updated_by)
     VALUES ($1,CURRENT_DATE,$2,$3,$4::jsonb,$5,$5)`,
    [detailFixtureSalesOrderNumber, 'Fixture Contact', detailFixtureProjectId, JSON.stringify({
      customerDetails: { customerName: 'Fixture Contact', companyName: 'Fixture Customer Ltd.' },
      soDetails: { projectId: detailFixtureProjectId },
      items: [{ itemCode: workflowInventoryCode, itemName: 'Fixture Part', quantity: 1, drawingNo: 'DRAW-DETAIL-01' }]
    }), process.env.ERP_ADMIN_EMAIL]
  );
  await getPool().query(
    `INSERT INTO sales_order_items (so_number,line_number,item_name,quantity,payload)
     VALUES ($1,1,'Fixture Part',1,$2::jsonb)`,
    [detailFixtureSalesOrderNumber, JSON.stringify({
      itemCode: workflowInventoryCode, itemName: 'Fixture Part', quantity: 1, drawingNo: 'DRAW-DETAIL-01'
    })]
  );
  await getPool().query(
    `INSERT INTO job_cards
       (job_card_number,job_card_date,so_number,project_id,customer_name,part_code,part_name,status,payload,created_by,updated_by)
     VALUES ($1,CURRENT_DATE,$2,$3,'Fixture Customer Ltd.',$4,'Fixture Part','Active',$5::jsonb,$6,$6)`,
    [detailFixtureJobCardNumber, detailFixtureSalesOrderNumber, detailFixtureProjectId, workflowInventoryCode,
      JSON.stringify({ jobCardNumber: detailFixtureJobCardNumber, projectId: detailFixtureProjectId,
        partName: 'Fixture Part', drawingNumber: 'DRAW-DETAIL-01' }), process.env.ERP_ADMIN_EMAIL]
  );
  await getPool().query(
    `INSERT INTO module_records (storage_key,record_id,data,version,updated_at,updated_by)
     VALUES ('projectRequests',$1,$2::jsonb,1,now(),$3)`,
    [detailFixtureProjectId, JSON.stringify({ projectId: detailFixtureProjectId, projectName: 'Fixture Project' }),
      process.env.ERP_ADMIN_EMAIL]
  );
  workflowRequestNumbers.push(detailFixtureRequestNumber);
  const detailRequest = await request('/api/store/requests', {
    method: 'POST', token: adminToken,
    body: json({ data: {
      mrNumber: detailFixtureRequestNumber,
      status: 'Submitted',
      jobCardNumber: detailFixtureJobCardNumber,
      salesOrderRef: detailFixtureSalesOrderNumber,
      projectId: '',
      projectName: '',
      customer: '',
      partName: '',
      drawingNumber: '',
      requiredDate: '',
      items: [{ materialId: workflowInventoryCode, materialName: 'Workflow fixture', requiredQty: 1, unit: 'Nos' }]
    } })
  });
  assert.equal(detailRequest.status, 201, `Linked detail fixture request is created (${detailRequest.data.error || ''})`);
  assert.equal(detailRequest.data.record.projectId, detailFixtureProjectId, 'Project ID resolves from the linked Job Card');
  assert.equal(detailRequest.data.record.projectName, 'Fixture Project', 'Project Name resolves from its exact Project Request record');
  assert.equal(detailRequest.data.record.customer, 'Fixture Customer Ltd.', 'Customer resolves from linked Sales Order details');
  assert.equal(detailRequest.data.record.partName, 'Fixture Part', 'Part Name resolves from the linked Job Card');
  assert.equal(detailRequest.data.record.drawingNumber, 'DRAW-DETAIL-01', 'Drawing Number resolves from the linked Job Card');
  assert.equal(detailRequest.data.record.requestDate, detailRequest.data.record.createdAt.slice(0, 10),
    'Request Date uses the creation audit timestamp when the record was created directly as Submitted');
  assert.equal(detailRequest.data.record.requiredDate, '', 'Required Date remains empty when it was not saved');
  assert.ok(detailRequest.data.record.createdAt, 'Created uses the original PostgreSQL creation timestamp');
  const detailRequestList = await request('/api/store/requests', { token: adminToken });
  const listedDetailRequest = detailRequestList.data.records?.find((record) => record.mrNumber === detailFixtureRequestNumber);
  assert.equal(detailRequestList.status, 200, 'Material Request list endpoint returns enriched detail records');
  assert.equal(listedDetailRequest?.projectName, 'Fixture Project', 'list response keeps linked project metadata for the detail view');
  assert.equal(listedDetailRequest?.drawingNumber, 'DRAW-DETAIL-01', 'list response keeps linked Job Card drawing metadata');

  const productionDraft = await request('/api/store/requests', {
    method: 'POST', token: productionToken,
    body: json({ data: {
      mrNumber: productionFixtureRequestNumber, date: new Date().toISOString().slice(0, 10),
      department: 'Production Department', requestedBy: 'Production Manager integration test', status: 'Draft',
      projectId: `PROJECT-${suffix}`,
      items: [{ materialId: workflowInventoryCode, materialName: `Workflow fixture ${suffix}`, requiredQty: 3, unit: 'Nos' }]
    } })
  });
  assert.equal(productionDraft.status, 201, `Production creates a PostgreSQL Draft Material Request (${productionDraft.data.error || ''})`);
  assert.equal(productionDraft.data.record.status, 'Draft', 'new Production Material Request persists as Draft');
  assert.equal(productionDraft.data.record.department, 'Production Department', 'Production request is scoped to its department');
  workflowRequestNumbers.push(productionFixtureRequestNumber);
  const storeCannotEditDraft = await request(`/api/store/requests/${encodeURIComponent(productionFixtureRequestNumber)}`, {
    method: 'PUT', token: storeToken,
    body: json({ version: 1, data: { remarks: 'Unauthorized Store draft edit' } })
  });
  assert.equal(storeCannotEditDraft.status, 403, 'Store cannot edit an unsubmitted Production draft');
  const forcedSubmission = await request('/api/store/requests', {
    method: 'POST', token: productionToken,
    body: json({ data: {
      mrNumber: `MR-PROD-FORCED-${suffix}`, status: 'Submitted',
      items: [{ materialId: storeFixtureItemCodes[0], requiredQty: 1 }]
    } })
  });
  assert.equal(forcedSubmission.status, 403, 'Production cannot bypass the submit transition during request creation');
  const productionDraftUpdate = await request(`/api/store/requests/${encodeURIComponent(productionFixtureRequestNumber)}`, {
    method: 'PUT', token: productionToken,
    body: json({ version: 1, data: { remarks: 'Production draft edit integration test', status: 'Draft' } })
  });
  assert.equal(productionDraftUpdate.status, 200, 'Production edits its own Draft request');
  const submittedProductionRequest = await request(`/api/store/requests/${encodeURIComponent(productionFixtureRequestNumber)}/submit`, {
    method: 'POST', token: productionToken, body: json({ version: 2 })
  });
  assert.equal(submittedProductionRequest.status, 200, `Production submits its Draft request (${submittedProductionRequest.data.error || ''})`);
  assert.equal(submittedProductionRequest.data.record.status, 'Submitted', 'Production submit transition persists');
  const deniedProductionApproval = await request(`/api/store/requests/${encodeURIComponent(productionFixtureRequestNumber)}/approve`, {
    method: 'POST', token: productionToken, body: json({ version: 3 })
  });
  assert.equal(deniedProductionApproval.status, 403, 'Production cannot approve its own Store request');
  const deniedProductionIssue = await request('/api/store/issue', {
    method: 'POST', token: productionToken, body: json({})
  });
  assert.equal(deniedProductionIssue.status, 403, 'Production cannot issue stock');
  const storeRequestList = await request('/api/store/requests', { token: storeToken });
  assert.equal(storeRequestList.status, 200, 'Store can read submitted Production Material Requests');
  assert.equal(storeRequestList.data.records.some((record) => record.mrNumber === productionFixtureRequestNumber && record.status === 'Submitted'),
    true, 'submitted Production request appears in the Store review queue data');
  const storeNotificationList = await request('/api/notifications', { token: storeToken });
  const storeSubmitNotification = storeNotificationList.data.records?.find((record) => record.reference === productionFixtureRequestNumber);
  assert.ok(storeSubmitNotification, 'Production submission creates a Store notification');
  assert.equal(storeSubmitNotification.targetDept, 'Store Department', 'submission notification is scoped to Store');
  assert.equal(storeSubmitNotification.link, '/store/issues?tab=pending', 'notification opens Store Pending Requests');
  const storeApproval = await request(`/api/store/requests/${encodeURIComponent(productionFixtureRequestNumber)}/approve`, {
    method: 'POST', token: storeToken, body: json({ version: 3 })
  });
  assert.equal(storeApproval.status, 200, `Store Manager can review and approve the request (${storeApproval.data.error || ''})`);
  assert.equal(storeApproval.data.record.status, 'Approved', 'Store review transition persists');
  const adminDraft = await request('/api/store/requests', {
    method: 'POST', token: adminToken,
    body: json({ data: {
      mrNumber: adminFixtureRequestNumber, department: 'Production Department', status: 'Draft',
      items: [{ materialId: workflowInventoryCode, requiredQty: 1 }]
    } })
  });
  assert.equal(adminDraft.status, 201, 'Administrator retains Material Request creation access');
  workflowRequestNumbers.push(adminFixtureRequestNumber);
  const adminSubmit = await request(`/api/store/requests/${encodeURIComponent(adminFixtureRequestNumber)}/submit`, {
    method: 'POST', token: adminToken, body: json({ version: 1 })
  });
  assert.equal(adminSubmit.status, 200, 'Administrator retains Material Request submit access');
  const adminApproval = await request(`/api/store/requests/${encodeURIComponent(adminFixtureRequestNumber)}/approve`, {
    method: 'POST', token: adminToken, body: json({ version: 2 })
  });
  assert.equal(adminApproval.status, 200, 'Administrator retains Material Request approval access');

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
  const lockedStockFixture = await getPool().query(
    'SELECT item_code FROM inventory_items WHERE deleted_at IS NULL AND lower(item_code)=ANY($1::text[])',
    [storeFixtureItemCodes.map((code) => code.toLowerCase())]
  );
  assert.equal(lockedStockFixture.rowCount, storeFixtureItemCodes.length,
    'the stock validation query resolves the just-created PostgreSQL Item Master rows');

  const quantitySalesOrder = `SO-QTY-${suffix}`;
  const quantityJobCard = `JC-QTY-${suffix}`;
  const quantityLineIds = Array.from({ length: 5 }, (_, index) => `MR-REQ-LINE-${suffix}-${index + 1}`);
  const quantityMaterialNames = [
    'Welding Electrode 3.15mm',
    'Abrasive Grinding Wheel 7in',
    'Brass Hex Rod 20mm',
    'HSS Drill Bit 10mm',
    'Mild Steel Plate 5mm'
  ];
  const quantityMaterialCodes = quantityMaterialNames.map((_, index) => `QTY-MATERIAL-${suffix}-${index + 1}`);
  const quantityStockLimitCode = `QTY-MATERIAL-${suffix}-STOCK-LIMIT`;
  for (const [index, itemCode] of [...quantityMaterialCodes, quantityStockLimitCode].entries()) {
    quantityInventoryCodes.push(itemCode);
    const materialName = index < quantityMaterialNames.length
      ? quantityMaterialNames[index]
      : `Stock cap fixture ${suffix}`;
    const createdItem = await request('/api/inventory/items', {
      method: 'POST', token: storeToken,
      body: json({ data: {
        itemCode,
        materialName,
        category: 'Raw Material',
        unit: 'Nos',
        unitPrice: 1
      } })
    });
    assert.equal(createdItem.status, 201, `quantity fixture Inventory item ${itemCode} is created`);
    const movementId = `qty-stock-${suffix}-${index + 1}`;
    quantityStockMovementIds.push(movementId);
    const stockAdded = await request('/api/inventory/adjustments', {
      method: 'POST', token: storeToken,
      body: json({
        idempotencyKey: movementId,
        itemCode,
        quantity: index < quantityMaterialNames.length ? 12 : 5,
        unit: 'Nos',
        reason: 'Material request quantity integration fixture',
        entryDate: new Date().toISOString().slice(0, 10)
      })
    });
    assert.equal(stockAdded.status, 201, `eligible stock is established for ${itemCode}`);
  }
  const quantitySalesOrderProject = `PROJECT-QTY-${suffix}`;
  const quantitySalesOrderPayload = {
    soDetails: {
      soNumber: quantitySalesOrder,
      soDate: new Date().toISOString().slice(0, 10),
      projectId: quantitySalesOrderProject
    },
    customerDetails: { customerName: 'Material Request Quantity Test' },
    items: quantityMaterialNames.map((materialName, index) => ({
      lineId: quantityLineIds[index],
      itemCode: quantityMaterialCodes[index],
      itemName: materialName,
      quantity: 12,
      unit: 'Nos'
    }))
  };
  await getPool().query(
    `INSERT INTO sales_orders(so_number,so_date,customer_name,project_id,status,payload,created_by,updated_by)
     VALUES($1,$2,'Material Request Quantity Test',$3,'Confirmed',$4::jsonb,$5,$5)`,
    [
      quantitySalesOrder,
      quantitySalesOrderPayload.soDetails.soDate,
      quantitySalesOrderProject,
      JSON.stringify(quantitySalesOrderPayload),
      adminLogin.data.user?.email || process.env.ERP_ADMIN_EMAIL
    ]
  );
  for (const [index, item] of quantitySalesOrderPayload.items.entries()) {
    await getPool().query(
      `INSERT INTO sales_order_items(so_number,line_number,item_name,quantity,payload)
       VALUES($1,$2,$3,$4,$5::jsonb)`,
      [quantitySalesOrder, index + 1, item.itemName, item.quantity, JSON.stringify(item)]
    );
  }
  const requirementToken = `material-request-quantity-${suffix}`;
  tokens.push(requirementToken);
  const quantityRequirement = await request('/api/production/requirements', {
    method: 'POST', token: productionToken,
    body: json({
      createToken: requirementToken,
      data: {
        soNumber: quantitySalesOrder,
        jobCardNumber: quantityJobCard,
        projectId: quantitySalesOrderProject,
        partName: 'Material Request Quantity Test',
        purchaseType: 'REGULAR_PO',
        requiredQty: 1,
        status: 'Draft',
        items: quantityMaterialNames.map((materialName, index) => ({
          lineId: quantityLineIds[index],
          materialCode: quantityMaterialCodes[index],
          materialName,
          requiredQty: 12,
          unit: 'Nos'
        }))
      }
    })
  });
  assert.equal(quantityRequirement.status, 201, `PostgreSQL requirement fixture is created (${quantityRequirement.data.error || ''})`);
  quantityRequirementNumber = quantityRequirement.data.record.requirementNumber;
  const storedQuantityRequirement = await getPool().query(
    'SELECT so_number,payload FROM production_requirements WHERE requirement_number=$1',
    [quantityRequirementNumber]
  );
  assert.equal(storedQuantityRequirement.rows[0]?.so_number, quantitySalesOrder,
    'quantity fixture is linked to its Sales Order in PostgreSQL');
  assert.equal(storedQuantityRequirement.rows[0]?.payload?.jobCardNumber, quantityJobCard,
    'quantity fixture preserves its Job Card scope in PostgreSQL');
  const storedRequirementItems = await getPool().query(
    'SELECT material_code,payload FROM production_requirement_items WHERE requirement_number=$1 ORDER BY line_number',
    [quantityRequirementNumber]
  );
  assert.equal(storedRequirementItems.rows[0]?.material_code, quantityMaterialCodes[0],
    'the first requirement material code is stored relationally');
  assert.equal(storedRequirementItems.rows[0]?.payload?.lineId, quantityLineIds[0],
    'the requirement line has its stable source identifier');

  const createQuantityRequest = async (label, lineIndex, requiredQty, token = productionToken) => {
    const mrNumber = `MR-QTY-${suffix}-${label}`;
    quantityRequestNumbers.push(mrNumber);
    workflowRequestNumbers.push(mrNumber);
    return request('/api/store/requests', {
      method: 'POST', token,
      body: json({ data: {
        mrNumber,
        date: new Date().toISOString().slice(0, 10),
        department: 'Production Department',
        requestedBy: 'Production quantity integration test',
        status: 'Draft',
        salesOrderRef: quantitySalesOrder,
        jobCardNumber: quantityJobCard,
        items: [{
          materialId: quantityMaterialCodes[lineIndex],
          materialName: quantityMaterialNames[lineIndex],
          unit: 'Nos',
          requiredQty,
          termsRequiredQty: 12,
          sourceType: 'TERMS_REQUIREMENT',
          termsRequirementItemId: quantityLineIds[lineIndex],
          termsRequirementItemIds: [quantityLineIds[lineIndex]]
        }]
      } })
    });
  };

  const stockLimitedRequestNumber = `MR-QTY-${suffix}-STOCK-LIMIT`;
  quantityRequestNumbers.push(stockLimitedRequestNumber);
  workflowRequestNumbers.push(stockLimitedRequestNumber);
  const stockLimitedRequest = await request('/api/store/requests', {
    method: 'POST', token: productionToken,
    body: json({ data: {
      mrNumber: stockLimitedRequestNumber,
      date: new Date().toISOString().slice(0, 10),
      department: 'Production Department',
      requestedBy: 'Production quantity integration test',
      status: 'Draft',
      salesOrderRef: quantitySalesOrder,
      jobCardNumber: quantityJobCard,
      items: [{
        materialId: quantityStockLimitCode,
        materialName: `Stock cap fixture ${suffix}`,
        unit: 'Nos',
        requiredQty: 6,
        sourceType: 'ADDITIONAL',
        reason: 'Stock cap validation test'
      }]
    } })
  });
  assert.equal(stockLimitedRequest.status, 409, 'the PostgreSQL API caps an additional request by eligible stock');
  assert.match(stockLimitedRequest.data.error, /eligible Store stock 5/,
    'the stock cap error reports the independently loaded PostgreSQL availability');

  const fiveCommitted = await createQuantityRequest('A1', 0, 5);
  assert.equal(fiveCommitted.status, 201, `request 5 of 12 is accepted (${fiveCommitted.data.error || ''})`);
  const fiveCommittedEdit = await request(`/api/store/requests/${encodeURIComponent(fiveCommitted.data.record.mrNumber)}`, {
    method: 'PUT', token: productionToken,
    body: json({ version: fiveCommitted.data.record.recordVersion, data: {
      salesOrderRef: quantitySalesOrder,
      jobCardNumber: quantityJobCard,
      items: fiveCommitted.data.record.items.map((item) => ({ ...item, requiredQty: 5 }))
    } })
  });
  assert.equal(fiveCommittedEdit.status, 200, 'editing a draft excludes its own reservation');
  const remainingSeven = await createQuantityRequest('A2', 0, 7);
  assert.equal(remainingSeven.status, 201, `requesting the remaining 7 of 12 is accepted (${remainingSeven.data.error || ''})`);
  const overRequest = await createQuantityRequest('A3', 0, 0.0001);
  assert.equal(overRequest.status, 409, 'an additional request above a fully committed requirement is rejected');
  const invalidPrecision = await createQuantityRequest('BAD-PRECISION', 1, 1.23456);
  assert.equal(invalidPrecision.status, 400, 'quantities exceeding PostgreSQL four-decimal precision are rejected');
  const negativeQuantity = await createQuantityRequest('NEGATIVE', 1, -1);
  assert.equal(negativeQuantity.status, 400, 'negative request quantities are rejected');

  const fullRequest = await createQuantityRequest('B1', 1, 12);
  assert.equal(fullRequest.status, 201, 'the full required quantity is accepted when no prior request exists');
  const fullRequestEdit = await request(`/api/store/requests/${encodeURIComponent(fullRequest.data.record.mrNumber)}`, {
    method: 'PUT', token: productionToken,
    body: json({ version: fullRequest.data.record.recordVersion, data: {
      items: fullRequest.data.record.items.map((item) => ({ ...item, requiredQty: 12 }))
    } })
  });
  assert.equal(fullRequestEdit.status, 200, 'editing an existing request of 12 does not count itself twice');

  const cancelledRequest = await createQuantityRequest('CANCELLED', 2, 12);
  assert.equal(cancelledRequest.status, 201, 'a new material can be fully requested before cancellation');
  const cancelResult = await request(`/api/store/requests/${encodeURIComponent(cancelledRequest.data.record.mrNumber)}`, {
    method: 'PUT', token: adminToken,
    body: json({ version: cancelledRequest.data.record.recordVersion, data: { status: 'Cancelled' } })
  });
  assert.equal(cancelResult.status, 200, 'Administrator can cancel the request through the existing status workflow');
  const concurrentRequests = await Promise.all([
    createQuantityRequest('C1', 2, 7),
    createQuantityRequest('C2', 2, 7)
  ]);
  assert.deepEqual(concurrentRequests.map((result) => result.status).sort(), [201, 409],
    'serialized balance validation permits only one concurrent request for the remaining 7 units');

  const rejectedRequest = await createQuantityRequest('REJECTED', 3, 12);
  assert.equal(rejectedRequest.status, 201, 'a new material can be fully requested before rejection');
  const rejectedSubmit = await request(`/api/store/requests/${encodeURIComponent(rejectedRequest.data.record.mrNumber)}/submit`, {
    method: 'POST', token: productionToken,
    body: json({ version: rejectedRequest.data.record.recordVersion })
  });
  assert.equal(rejectedSubmit.status, 200, 'the quantity test request can be submitted to Store');
  const rejected = await request(`/api/store/requests/${encodeURIComponent(rejectedRequest.data.record.mrNumber)}/reject`, {
    method: 'POST', token: storeToken,
    body: json({ version: rejectedSubmit.data.record.recordVersion, reason: 'Quantity validation test' })
  });
  assert.equal(rejected.status, 200, 'Store rejection releases the request reservation');
  const afterRejected = await createQuantityRequest('AFTER-REJECT', 3, 12);
  assert.equal(afterRejected.status, 201, 'a rejected request does not reserve the requirement');

  const partiallyIssued = await createQuantityRequest('PARTIAL-ISSUE', 4, 5);
  assert.equal(partiallyIssued.status, 201, 'a partial request is accepted for the final material');
  const partiallyIssuedSubmit = await request(`/api/store/requests/${encodeURIComponent(partiallyIssued.data.record.mrNumber)}/submit`, {
    method: 'POST', token: productionToken,
    body: json({ version: partiallyIssued.data.record.recordVersion })
  });
  assert.equal(partiallyIssuedSubmit.status, 200, 'partial-issue request is submitted');
  quantityIssueNumber = `SI-QTY-${suffix}`;
  await getPool().query(
    `INSERT INTO store_issues (issue_number,issue_date,mr_number,job_card_number,sales_order_ref,project_id,
       receiver_name,receiver_employee_id,acknowledged,issued_by,issued_by_dept,remarks,status,version,payload)
     VALUES($1,$2,$3,$4,$5,$6,'Quantity Test Receiver','QTY-RECEIVER',true,'Quantity Test Store','Store Department',
       'Partial issue quantity fixture','Issued',1,$7::jsonb)`,
    [quantityIssueNumber, new Date().toISOString().slice(0, 10), partiallyIssued.data.record.mrNumber,
      quantityJobCard, quantitySalesOrder, `PROJECT-QTY-${suffix}`,
       json({ mrNumber: partiallyIssued.data.record.mrNumber, items: [{ materialId: quantityMaterialCodes[4], currentIssueQty: 2 }] })]
  );
  await getPool().query(
    `INSERT INTO store_issue_items (issue_number,line_number,material_id,material_name,quantity,unit,payload)
     VALUES($1,1,$2,$3,2,'Nos',$4::jsonb)`,
    [quantityIssueNumber, quantityMaterialCodes[4], quantityMaterialNames[4], json({
      lineNumber: 1, materialId: quantityMaterialCodes[4], materialName: quantityMaterialNames[4], currentIssueQty: 2
    })]
  );
  await getPool().query(
    `UPDATE material_request_items SET issued_qty=2 WHERE mr_number=$1 AND material_id=$2`,
    [partiallyIssued.data.record.mrNumber, quantityMaterialCodes[4]]
  );
  await getPool().query(
    `UPDATE material_requests SET status='Partially Issued',version=version+1 WHERE mr_number=$1`,
    [partiallyIssued.data.record.mrNumber]
  );
  const protectedPartialEdit = await request(`/api/store/requests/${encodeURIComponent(partiallyIssued.data.record.mrNumber)}`, {
    method: 'PUT', token: storeToken,
    body: json({
      version: Number(partiallyIssuedSubmit.data.record.recordVersion) + 1,
      data: { items: partiallyIssued.data.record.items.map((item) => ({ ...item, requiredQty: 5 })) }
    })
  });
  assert.equal(protectedPartialEdit.status, 409, 'request lines cannot be replaced after a partial issue');
  const preservedIssueQty = await getPool().query(
    'SELECT issued_qty FROM material_request_items WHERE mr_number=$1 AND material_id=$2',
    [partiallyIssued.data.record.mrNumber, quantityMaterialCodes[4]]
  );
  assert.equal(Number(preservedIssueQty.rows[0].issued_qty), 2, 'a rejected line edit preserves the existing issued quantity');
  const afterPartialIssue = await createQuantityRequest('AFTER-PARTIAL-ISSUE', 4, 7);
  assert.equal(afterPartialIssue.status, 201,
    `partial issue leaves 7 of the 12-unit requirement available without double subtraction (${afterPartialIssue.data.error || ''})`);
  const afterPartialOverRequest = await createQuantityRequest('AFTER-PARTIAL-OVER', 4, 0.0001);
  assert.equal(afterPartialOverRequest.status, 409, 'partial issue plus pending requests still cannot exceed the requirement');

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
  const productionCannotEditStoreRequest = await request(`/api/store/requests/${encodeURIComponent(storeFixtureRequestNumber)}`, {
    method: 'PUT', token: productionToken,
    body: json({ version: 3, data: { remarks: 'Unauthorized cross-department edit' } })
  });
  assert.equal(productionCannotEditStoreRequest.status, 403, 'Production cannot edit another department request');
  assert.equal((await getPool().query(
    "SELECT count(*)::int AS count FROM material_issue_audit WHERE issue_number=$1", [storeFixtureRequestNumber]
  )).rows[0].count >= 3, true, 'Material Request create, update and submit are audited');

  assert.equal((await request('/api/sales-orders', { token: storeToken })).status, 403, 'Store Manager cannot read the Sales-only Sales Order API');
  const storeSalesOrderLookup = await request('/api/store/sales-orders/lookup', { token: storeToken });
  assert.equal(storeSalesOrderLookup.status, 200, 'Store Manager can read the Store-scoped Sales Order lookup');
  assert.equal(JSON.stringify(storeSalesOrderLookup.data).includes('created_by'), false, 'Store Sales Order lookup omits internal audit fields');
  assert.equal((await request('/api/store/sales-orders/lookup', { token: productionToken })).status, 403, 'Production cannot use the Store Sales Order lookup');
  assert.equal((await request('/api/store/sales-orders/lookup')).status, 401, 'Unauthenticated users cannot use the Store Sales Order lookup');
  assert.equal((await request('/api/delivery-challans', { token: storeToken })).status, 200, 'Store Manager can open the Delivery Challan API');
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

  assert.equal((await request('/api/sales-orders', { token: salesToken })).status, 200, 'Sales Manager Sales Order access remains unchanged');
  assert.equal((await request('/api/store/sales-orders/lookup', { token: salesToken })).status, 403, 'Sales users cannot use the Store-scoped Sales Order lookup');
  assert.equal((await request('/api/procurement/purchase-orders', { token: salesToken })).status, 403, 'Sales Manager remains restricted from Purchase Orders');
  assert.equal((await request('/api/inventory/valuation', { token: salesToken })).status, 403, 'Sales Manager cannot read Store inventory valuation');
  assert.equal((await request('/api/inventory/lots', { token: salesToken })).status, 403, 'Sales Manager cannot read Store expiry lot records');
  const salesItemLookup = await request('/api/inventory/item-lookup', { token: salesToken });
  assert.equal(salesItemLookup.status, 200, 'Sales Manager can read the restricted Item Master lookup for quotations');
  assert.equal(JSON.stringify(salesItemLookup.data).includes('current_qty'), false, 'Sales item lookup omits stock quantities');
  assert.equal(JSON.stringify(salesItemLookup.data).includes('unit_price'), false, 'Sales item lookup omits inventory cost');
  assert.equal((await request('/api/inventory/items', { token: salesToken })).status, 403, 'Sales Manager cannot use the general Inventory API');
  assert.equal((await request(
    `/api/production/sales-order-references/${encodeURIComponent(itemRequirementSourceSalesOrderNumber)}`,
    { token: salesToken }
  )).status, 403, 'Sales Manager cannot access the Item Requirements Sales Order detail endpoint');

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
  const verifyProductionRequirementAccess = async (label, token) => {
    const lookup = await request(
      `/api/production/requirement-item-lookup?search=${encodeURIComponent(quantityInventoryCodes[0])}`,
      { token }
    );
    assert.equal(lookup.status, 200, `${label} can search Inventory from Item Requirements`);
    assert.ok(lookup.data.records.some((item) => item.itemCode === quantityInventoryCodes[0]),
      `${label} receives matching Inventory suggestions`);

    const sourceOrder = await request(
      `/api/production/sales-order-references/${encodeURIComponent(itemRequirementSourceSalesOrderNumber)}`,
      { token }
    );
    assert.equal(sourceOrder.status, 200, `${label} can fetch an authorized Sales Order`);
    const sourceItems = sourceOrder.data.record?.payload?.items || [];
    assert.equal(sourceItems.length, 2, `${label} receives all ordered Sales Order lines`);
    assert.equal(sourceItems[0]?.itemPartNo, itemRequirementSourcePartNo,
      `${label} gets the stored Item / Part No. rather than the Drawing No.`);
    assert.equal(sourceItems[0]?.itemName, 'Production source Sales Order description',
      `${label} gets the Sales Order Item Description`);
    assert.equal(sourceItems[0]?.quantity, 4, `${label} gets the Sales Order quantity`);
    assert.equal(sourceItems[1]?.itemPartNo, '', `${label} does not substitute a Drawing No for Item / Part No.`);

    const partNo = `MANUAL-${label.replace(/\s+/g, '-')}-${suffix}`;
    const createToken = `item-requirement-${label.replace(/\s+/g, '-')}-${suffix}`;
    tokens.push(createToken);
    const created = await request('/api/production/requirements', {
      method: 'POST',
      token,
      body: json({
        createToken,
        data: {
          projectId: itemRequirementSourceOrderPayload.soDetails.projectId,
          soNumber: itemRequirementSourceSalesOrderNumber,
          partName: 'Permission Regression Requirement',
          purchaseType: 'REGULAR_PO',
          requiredQty: 1,
          items: [
            {
              itemPartNo: sourceItems[0].itemPartNo,
              materialDescription: sourceItems[0].itemName,
              sourceSalesOrderRef: itemRequirementSourceSalesOrderNumber,
              sourceSalesOrderLineId: sourceItems[0].lineId,
              requiredQty: sourceItems[0].quantity,
              unit: sourceItems[0].unit,
              specification: sourceItems[0].specification,
              size: sourceItems[0].size,
              purpose: sourceItems[0].purpose
            },
            { itemPartNo: partNo, materialDescription: `${label} manual component`, requiredQty: 1, unit: 'Nos' }
          ]
        }
      })
    });
    assert.equal(created.status, 201, `${label} can create an Item Requirement (${created.data.error || ''})`);
    const requirementNumber = created.data.record.requirementNumber;
    itemRequirementNumbers.push(requirementNumber);

    const reopened = await request(`/api/production/requirements/${encodeURIComponent(requirementNumber)}`, { token });
    assert.equal(reopened.status, 200, `${label} can reopen a saved Item Requirement`);
    assert.equal(reopened.data.record.items[0]?.itemPartNo, itemRequirementSourcePartNo,
      `${label} retrieves the fetched Item / Part No.`);
    assert.equal(reopened.data.record.items[0]?.sourceSalesOrderRef, itemRequirementSourceSalesOrderNumber,
      `${label} retrieves the source Sales Order reference`);

    const updated = await request(`/api/production/requirements/${encodeURIComponent(requirementNumber)}`, {
      method: 'PUT',
      token,
      body: json({
        version: reopened.data.record.version,
        data: {
          ...reopened.data.record,
          items: [
            {
              ...reopened.data.record.items[0],
              itemPartNo: `EDITED-${itemRequirementSourcePartNo}`,
              materialDescription: `${label} edited component`,
              requiredQty: 5,
              quantity: 5
            },
            reopened.data.record.items[1]
          ]
        }
      })
    });
    assert.equal(updated.status, 200, `${label} can edit an Item Requirement (${updated.data.error || ''})`);
    assert.equal(updated.data.record.items[0]?.materialDescription, `${label} edited component`,
      `${label} persists edited material description`);
    const savedItem = await getPool().query(
      'SELECT item_part_no,material_description,inventory_item_id,source_sales_order_ref,source_sales_order_line_id FROM production_requirement_items WHERE requirement_number=$1 ORDER BY line_number',
      [requirementNumber]
    );
    assert.equal(savedItem.rows[0]?.item_part_no, `EDITED-${itemRequirementSourcePartNo}`,
      `${label} saves an edited fetched part number in PostgreSQL`);
    assert.equal(savedItem.rows[0]?.inventory_item_id, null, `${label} manual source entry does not require an Inventory reference`);
    assert.equal(savedItem.rows[0]?.source_sales_order_ref, itemRequirementSourceSalesOrderNumber,
      `${label} preserves source Sales Order reference through edits`);
    assert.equal(savedItem.rows[0]?.source_sales_order_line_id, itemRequirementSourceLineId,
      `${label} preserves source Sales Order line ID through edits`);
    const originalOrderAfterEdit = await getPool().query(
      'SELECT version,payload FROM sales_orders WHERE so_number=$1',
      [itemRequirementSourceSalesOrderNumber]
    );
    assert.equal(originalOrderAfterEdit.rows[0]?.version, 1, `${label} editing requirements does not update the Sales Order`);
    assert.equal(originalOrderAfterEdit.rows[0]?.payload?.items?.[0]?.partNumber, itemRequirementSourcePartNo,
      `${label} leaves the original Sales Order item unchanged`);
  };
  await verifyProductionRequirementAccess('Production Manager', productionToken);
  const productionEmployeeToken = await createBuiltinRoleUser('production-employee', 'Production Department', 'Production Employee', 'production_employee');
  assert.equal((await request('/api/material-receipts', { token: productionEmployeeToken })).status, 200, 'Production Employee can read Store receipt data');
  assert.equal((await request('/api/production/requirements', { token: productionEmployeeToken })).status, 200, 'Production Employee can read item requirements');
  await verifyProductionRequirementAccess('Production Employee', productionEmployeeToken);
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
    if (itemRequirementNumbers.length) {
      await getPool().query(
        "DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=ANY($1::text[])",
        [itemRequirementNumbers]
      );
      await getPool().query('DELETE FROM production_requirement_items WHERE requirement_number=ANY($1::text[])', [itemRequirementNumbers]);
      await getPool().query('DELETE FROM production_requirements WHERE requirement_number=ANY($1::text[])', [itemRequirementNumbers]);
    }
    await getPool().query('DELETE FROM sales_order_items WHERE so_number=$1', [itemRequirementSourceSalesOrderNumber]);
    await getPool().query('DELETE FROM sales_orders WHERE so_number=$1', [itemRequirementSourceSalesOrderNumber]);
    if (quantityIssueNumber) {
      await getPool().query('DELETE FROM store_issue_items WHERE issue_number=$1', [quantityIssueNumber]);
      await getPool().query('DELETE FROM store_issues WHERE issue_number=$1', [quantityIssueNumber]);
    }
    if (storeRequestCreated) {
      await getPool().query('DELETE FROM material_issue_audit WHERE issue_number=$1', [storeFixtureRequestNumber]);
      await getPool().query('DELETE FROM material_request_items WHERE mr_number=$1', [storeFixtureRequestNumber]);
      await getPool().query('DELETE FROM material_requests WHERE mr_number=$1', [storeFixtureRequestNumber]);
    }
    if (workflowRequestNumbers.length) {
      await getPool().query('DELETE FROM erp_notifications WHERE reference_id=ANY($1::text[])', [workflowRequestNumbers]);
      await getPool().query('DELETE FROM material_issue_audit WHERE issue_number=ANY($1::text[])', [workflowRequestNumbers]);
      await getPool().query('DELETE FROM material_request_items WHERE mr_number=ANY($1::text[])', [workflowRequestNumbers]);
      await getPool().query('DELETE FROM material_requests WHERE mr_number=ANY($1::text[])', [workflowRequestNumbers]);
    }
    await getPool().query('DELETE FROM module_records WHERE storage_key=$1 AND record_id=$2', ['projectRequests', detailFixtureProjectId]);
    await getPool().query('DELETE FROM job_cards WHERE job_card_number=$1', [detailFixtureJobCardNumber]);
    await getPool().query('DELETE FROM sales_order_items WHERE so_number=$1', [detailFixtureSalesOrderNumber]);
    await getPool().query('DELETE FROM sales_orders WHERE so_number=$1', [detailFixtureSalesOrderNumber]);
    if (quantityRequirementNumber) {
      await getPool().query(
        "DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=$1",
        [quantityRequirementNumber]
      );
      await getPool().query('DELETE FROM production_requirement_items WHERE requirement_number=$1', [quantityRequirementNumber]);
      await getPool().query('DELETE FROM production_requirements WHERE requirement_number=$1', [quantityRequirementNumber]);
    }
    await getPool().query('DELETE FROM sales_order_items WHERE so_number=$1', [`SO-QTY-${suffix}`]);
    await getPool().query('DELETE FROM sales_orders WHERE so_number=$1', [`SO-QTY-${suffix}`]);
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
    if (workflowStockMovementId) {
      await getPool().query('DELETE FROM stock_ledger_entries WHERE id=$1', [workflowStockMovementId]);
    }
    if (quantityStockMovementIds.length) {
      await getPool().query('DELETE FROM stock_ledger_entries WHERE id=ANY($1::text[])', [quantityStockMovementIds]);
    }
    if (quantityInventoryCodes.length) {
      await getPool().query('DELETE FROM inventory_batches WHERE item_code=ANY($1::text[])', [quantityInventoryCodes]);
      await getPool().query('DELETE FROM inventory_location_balances WHERE item_code=ANY($1::text[])', [quantityInventoryCodes]);
      await getPool().query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id=ANY($1::text[])", [quantityInventoryCodes]);
      await getPool().query('DELETE FROM inventory_items WHERE item_code=ANY($1::text[])', [quantityInventoryCodes]);
    }
    if (workflowInventoryCode) {
      await getPool().query('DELETE FROM inventory_batches WHERE item_code=$1', [workflowInventoryCode]);
      await getPool().query('DELETE FROM inventory_location_balances WHERE item_code=$1', [workflowInventoryCode]);
      await getPool().query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id=$1", [workflowInventoryCode]);
      await getPool().query('DELETE FROM inventory_items WHERE item_code=$1', [workflowInventoryCode]);
    }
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

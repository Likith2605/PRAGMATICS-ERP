import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildNotificationVisibility,
  defaultCategoryForType,
  defaultSeverityFor,
  effectivePermissions,
  isAdminUser,
  notificationFailureVisibility,
  notifyEvent,
  resolveActor
} from '../server/notificationService.js';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const calls = [];
const written = new Set();
let failNotificationWrite = false;

const client = {
  async query(sql, values = []) {
    const statement = sql.replace(/\s+/g, ' ').trim();
    calls.push({ statement, values });
    if (statement.startsWith('SAVEPOINT') || statement.startsWith('RELEASE SAVEPOINT') || statement.startsWith('ROLLBACK TO SAVEPOINT')) {
      return { rows: [] };
    }
    if (statement.startsWith('INSERT INTO erp_notifications(')) {
      assert.match(statement, /ON CONFLICT \(event_key\) DO NOTHING/);
      if (failNotificationWrite) {
        failNotificationWrite = false;
        throw new Error('simulated notification insert failure');
      }
      if (written.has(values[1])) return { rowCount: 0, rows: [] };
      written.add(values[1]);
      return { rowCount: 1, rows: [{ id: values[0] }] };
    }
    if (statement.startsWith('INSERT INTO erp_notification_failures')) {
      return { rowCount: 1, rows: [{ id: values[0] }] };
    }
    if (statement.startsWith('UPDATE erp_notification_failures')) {
      return { rowCount: 0, rows: [] };
    }
    throw new Error(`Unexpected SQL: ${statement.slice(0, 140)}`);
  },
  release() {}
};

const req = { user: { id: 'employee-db-1', employeeId: 'EMP-001', email: 'store@example.test', username: 'Store Manager', roleKey: 'store_manager', role: 'Store Manager', department: 'Store Department', rolePermissions: ['material_request.approve', 'inventory.view'] } };

// 1. A successful write persists full routing metadata and is savepoint-protected.
const first = await notifyEvent(client, req, {
  eventKey: 'test-event:1',
  targetDepartment: 'Admin',
  targetPermission: 'purchase_request.approve',
  targetUserId: 'admin-user',
  type: 'purchase_request_pending_approval',
  title: 'Purchase Request Pending Approval',
  message: 'PR-000001 is awaiting approval.',
  referenceId: 'PR-000001',
  navigationPath: '/purchase-requests?pr=PR-000001',
  metadata: { mrNumber: 'MR-1' }
});
assert.equal(first.inserted, true);
assert.equal(first.duplicate, false);
const write = calls.find((call) => call.statement.startsWith('INSERT INTO erp_notifications('));
assert.ok(write, 'notification insert is issued');
assert.equal(write.values[1], 'test-event:1');
assert.equal(write.values[2], 'Admin');
assert.equal(write.values[10], 'approvals', 'pending approval is categorised as an approval');
assert.equal(write.values[11], 'warning');
assert.equal(write.values[19], null, 'no role restriction when target is a department/permission');
assert.equal(write.values[20], 'purchase_request.approve');
assert.equal(write.values[21], 'admin-user');
assert.deepEqual(JSON.parse(write.values[23]), { mrNumber: 'MR-1' });
assert.ok(calls.some((call) => call.statement === 'SAVEPOINT erp_notification_write'));
assert.ok(calls.some((call) => call.statement === 'RELEASE SAVEPOINT erp_notification_write'));

// 2. Retrying the same event key does not create a duplicate.
calls.length = 0;
const duplicate = await notifyEvent(client, req, {
  eventKey: 'test-event:1', targetDepartment: 'Admin', type: 'purchase_request_pending_approval',
  title: 'Purchase Request Pending Approval', message: 'PR-000001 is awaiting approval.', referenceId: 'PR-000001'
});
assert.equal(duplicate.inserted, false);
assert.equal(duplicate.duplicate, true);

// 3. A failed notification write rolls back its savepoint, is logged, and never
//    throws into the business transaction.
calls.length = 0;
failNotificationWrite = true;
const failed = await notifyEvent(client, req, {
  eventKey: 'test-event:2', targetDepartment: 'Store Department', type: 'material_issued',
  title: 'Material Issued', message: 'Issue SI-1', referenceId: 'SI-1'
});
assert.equal(failed.failed, true);
assert.match(failed.error, /simulated notification insert failure/);
assert.ok(calls.some((call) => call.statement === 'ROLLBACK TO SAVEPOINT erp_notification_write'));
assert.ok(calls.some((call) => call.statement.startsWith('INSERT INTO erp_notification_failures')),
  'the underlying failure is recorded for the originator/Admin warning');

// 4. Visibility: Admin reads everything, other departments are scoped.
assert.equal(isAdminUser({ roleKey: 'admin', role: 'Administrator', department: 'Admin' }), true);
assert.equal(buildNotificationVisibility({ roleKey: 'admin', role: 'Administrator' }), 'TRUE');
const params = [];
const predicate = buildNotificationVisibility(req.user, params, 'n');
assert.match(predicate, /n\.target_user_id = \$1/);
assert.match(predicate, /n\.target_employee_id = \$2/);
assert.match(predicate, /n\.target_department = \$3/);
assert.match(predicate, /n\.target_permission = ANY\(\$4::text\[\]\)/);
assert.match(predicate, /n\.target_role_keys && \$5::text\[\]/);
assert.equal(params[2], 'Store Department');
assert.ok(!params.includes('Sales Department'), 'no other department is added to the visible scope');
assert.deepEqual(params[3], effectivePermissions(req.user));
assert.deepEqual(params[4], ['store_manager']);

const salesParams = [];
const salesPredicate = buildNotificationVisibility({ id: 'emp-2', roleKey: 'sales_employee', department: 'Sales Department', rolePermissions: ['sales.enquiry'] }, salesParams, 'n');
assert.match(salesPredicate, /target_department = \$2/);
assert.equal(salesParams[1], 'Sales Department');

assert.equal(buildNotificationVisibility({ roleKey: 'guest' }, [], 'n'), '(FALSE)', 'a user without identity or department sees nothing');
const failureParams = [];
assert.match(notificationFailureVisibility(req.user, failureParams, 'f'), /lower\(f\.actor_email\) = lower\(\$1\)/);
assert.equal(notificationFailureVisibility({ roleKey: 'admin' }, [], 'f'), 'TRUE');

// 5. Defaults and actor resolution.
assert.equal(defaultCategoryForType('consumables_low_stock_alert', 'LOW STOCK ALERT'), 'alerts');
assert.equal(defaultCategoryForType('vendor_quotation_pending_approval', 'Vendor Quotation Awaiting Approval'), 'approvals');
assert.equal(defaultCategoryForType('project_material_request_issued', 'Project material request issued'), 'transfers');
assert.equal(defaultSeverityFor('consumables_low_stock_alert', 'CRITICAL STOCK ALERT', 'out of stock'), 'critical');
assert.equal(defaultSeverityFor('material_request_rejected', 'Rejected'), 'danger');
assert.equal(defaultSeverityFor('purchase_request_approved', 'Approved'), 'warning');
assert.equal(resolveActor({ user: { email: 'a@b.c', username: 'A', activeDepartment: 'Store' } }).department, 'Store Department');

// 6. Source wiring: every interdepartmental module uses the shared service.
const migration = source('migrations/126_notification_system.sql');
assert.match(migration, /ADD COLUMN IF NOT EXISTS category/);
assert.match(migration, /ADD COLUMN IF NOT EXISTS severity/);
assert.match(migration, /ADD COLUMN IF NOT EXISTS metadata jsonb/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS erp_notification_failures/);
assert.match(migration, /CREATE INDEX IF NOT EXISTS erp_notifications_target_department_created_idx/);
assert.match(migration, /CREATE INDEX IF NOT EXISTS erp_notifications_target_user_idx/);
assert.doesNotMatch(migration, /DROP TABLE\s+erp_notifications/i, 'the existing notification table is extended, never replaced');

const notificationRoutes = source('server/notificationRoutes.js');
assert.match(notificationRoutes, /buildNotificationVisibility/);
assert.match(notificationRoutes, /criticalUnreadCount/);
assert.match(notificationRoutes, /router\.post\('\/read'/);
assert.match(notificationRoutes, /router\.post\('\/:id\/read'/);
assert.match(notificationRoutes, /erp_notification_failures/);
assert.match(notificationRoutes, /return department \? \{ allDepartments/);

const panel = source('src/components/NotificationsPanel.jsx');
for (const label of ['All', 'Requests', 'Approvals', 'Transfers', 'Alerts']) assert.match(panel, new RegExp(`label: '${label}'`));
assert.match(panel, /Mark All as Read/);
assert.match(panel, /Mark as Read/);
assert.match(panel, /Open Related Record/);
assert.match(panel, /notification-failure-warning/);
assert.match(panel, /severity-\$\{severity\}/);
assert.match(panel, /n\.resolved && <span className="notification-resolved-label">Resolved<\/span>/);

for (const file of [
  'server/purchaseRequestRoutes.js', 'server/storeRoutes.js', 'server/projectStoreRoutes.js',
  'server/productionRoutes.js', 'server/consumablesRoutes.js', 'server/procurementIntakeRoutes.js',
  'server/materialReceiptRoutes.js', 'server/qualityRoutes.js', 'server/salesOrderRoutes.js',
  'server/deliveryChallanRoutes.js', 'server/vyavasthaRoutes.js', 'server/customerInvoiceRoutes.js',
  'server/exportInvoiceRoutes.js'
]) {
  assert.match(source(file), /notifyEvent|createVyNotification/, `${file} uses the shared notification service`);
}
assert.match(source('server/consumablesLowStore.js'.replace('LowStore', 'LowStock')), /requiredReplenishment/);
assert.match(source('server/stockLedger.js'), /requiredReplenishment/);

console.log('Notification service and wiring checks passed.');

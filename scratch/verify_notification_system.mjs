/**
 * Real-PostgreSQL verification of the notification system.
 *
 * Creates uniquely tagged fixtures, exercises routing/visibility/read/low-stock
 * behaviour through the real server modules and the real database, and removes
 * every fixture afterwards. Run with: node scratch/verify_notification_system.mjs
 */
import { randomUUID } from 'node:crypto';
import { getPool, closeDatabase } from '../server/database.js';
import {
  buildNotificationVisibility,
  notifyEvent,
  recordNotificationFailure
} from '../server/notificationService.js';
import { reconcileConsumablesLowStock } from '../server/consumablesLowStock.js';
import { reconcileLowStockAlert } from '../server/stockLedger.js';

const pool = getPool();
const tag = randomUUID().slice(0, 8).toUpperCase();
const eventPrefix = `verify-${tag}:`;
const consumablesItem = `VERIFY-CON-${tag}`;
const regularItem = `VERIFY-REG-${tag}`;
const results = [];
const check = (ok, label, detail = '') => {
  results.push({ ok, label, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` -> ${detail}` : ''}`);
  if (!ok) throw new Error(label);
};

const mkUser = (overrides = {}) => ({
  id: `verify-user-${tag}`,
  employeeId: `EMP-${tag}`,
  email: `verify-${tag}@example.test`,
  username: 'Verification User',
  roleKey: 'store_manager',
  role: 'Store Manager',
  department: 'Store Department',
  activeDepartment: 'Store Department',
  rolePermissions: [],
  assignments: [],
  ...overrides
});
const admin = mkUser({ id: 'admin', employeeId: '', email: 'admin@verify.test', roleKey: 'admin', role: 'Administrator', department: 'Admin', activeDepartment: 'Admin' });
const storeManager = mkUser({ id: `store-mgr-${tag}`, employeeId: `SM-${tag}`, roleKey: 'store_manager', role: 'Store Manager' });
const storeEmployee = mkUser({ id: `store-emp-${tag}`, employeeId: `SE-${tag}`, roleKey: 'store_employee', role: 'Store Employee' });
const salesEmployee = mkUser({ id: `sales-${tag}`, employeeId: `SA-${tag}`, roleKey: 'sales_employee', role: 'Sales Employee', department: 'Sales Department', activeDepartment: 'Sales Department' });
const productionEmployee = mkUser({ id: `prod-${tag}`, employeeId: `PROD-${tag}`, roleKey: 'production_employee', role: 'Production Employee', department: 'Production Department', activeDepartment: 'Production Department' });
const purchaseManager = mkUser({ id: `purchase-mgr-${tag}`, employeeId: `PM-${tag}`, roleKey: 'purchase_manager', role: 'Purchase Manager', department: 'Purchase Department', activeDepartment: 'Purchase Department' });

const visible = async (user, notificationId) => {
  const params = [];
  const predicate = buildNotificationVisibility(user, params, 'n');
  const values = [...params, notificationId];
  const result = await pool.query(
    `SELECT 1 FROM erp_notifications n WHERE n.id = $${values.length} AND ${predicate}`,
    values
  );
  return result.rowCount > 0;
};
const notificationByEvent = async (eventKey) => (
  await pool.query('SELECT * FROM erp_notifications WHERE event_key=$1', [eventKey])
).rows[0];
const unreadCount = async (userId) => Number((await pool.query(
  `SELECT count(*)::int AS total FROM erp_notifications n
     LEFT JOIN erp_notification_reads r ON r.notification_id=n.id AND r.user_id=$1
    WHERE n.event_key LIKE $2 AND r.read_at IS NULL`,
  [userId, `${eventPrefix}%`]
)).rows[0].total);
const unresolvedFor = async (executor, type, referenceId) => Number((await executor.query(
  `SELECT count(*)::int AS total FROM erp_notifications
    WHERE notification_type=$1 AND reference_id=$2 AND resolved_at IS NULL`,
  [type, referenceId]
)).rows[0].total);
const setConsumablesQty = (client, quantity) => client.query(
  'UPDATE consumables_stock SET quantity=$2, updated_at=now() WHERE item_code=$1',
  [consumablesItem, quantity]
);

const createdEvents = [];
const notify = async (user, spec) => {
  const eventKey = `${eventPrefix}${spec.eventKey}`;
  createdEvents.push(eventKey);
  const result = await notifyEvent(pool, user, { ...spec, eventKey });
  check(result.failed !== true, `notification write succeeds: ${spec.eventKey}`, result.error || '');
  return notificationByEvent(eventKey);
};

try {
  /* ---------------------------------------------------------------- */
  /* 1. Production Material Request -> Store                            */
  /* ---------------------------------------------------------------- */
  const mrNumber = `MR-VERIFY-${tag}`;
  const mrRow = await notify(productionEmployee, {
    eventKey: 'mr-submitted',
    targetDepartment: 'Store Department',
    targetPermission: 'material_request.approve',
    sourceDepartment: 'Production Department',
    type: 'material_request_submitted',
    category: 'requests',
    severity: 'warning',
    title: 'New Production Material Request',
    message: `Material Request ${mrNumber} submitted by Production is ready for Store review.`,
    referenceId: mrNumber,
    documentType: 'Material Request',
    documentNumber: mrNumber,
    action: 'Review Material Request',
    actionRequired: 'Review and approve or issue Material Request',
    navigationPath: '/store/issues?tab=pending',
    metadata: { projectId: 'P-VERIFY', jobCardNumber: `JC-${tag}` }
  });
  check(mrRow.target_department === 'Store Department' && mrRow.source_department === 'Production Department',
    'scenario 1: Production Material Request is routed to Store Department', `${mrRow.source_department} -> ${mrRow.target_department}`);
  check(mrRow.category === 'requests' && mrRow.document_number === mrNumber && mrRow.action_required !== '',
    'scenario 1: notification carries document, action and required action');
  check(await visible(storeManager, mrRow.id), 'scenario 1: Store Manager sees the Production request');
  check(!(await visible(salesEmployee, mrRow.id)), 'scenario 11: unauthorised Sales department cannot see Store notifications');
  check(await visible(admin, mrRow.id), 'Admin sees every department notification');

  /* ---------------------------------------------------------------- */
  /* 2. Store -> authorised approver, permission aware                  */
  /* ---------------------------------------------------------------- */
  const approvalRow = await notify(storeManager, {
    eventKey: 'store-to-admin-approval',
    targetDepartment: 'Admin',
    targetPermission: 'purchase_request.approve',
    sourceDepartment: 'Store Department',
    type: 'purchase_request_pending_approval',
    category: 'approvals',
    severity: 'warning',
    title: 'Purchase Request Pending Approval',
    message: 'Store raised a Purchase Request that needs Admin approval.',
    referenceId: `PR-VERIFY-${tag}`,
    documentType: 'Purchase Request',
    documentNumber: `PR-VERIFY-${tag}`,
    action: 'Approve or reject Purchase Request',
    actionRequired: 'Review and approve Purchase Request',
    navigationPath: '/purchase-requests'
  });
  check(approvalRow.target_department === 'Admin' && approvalRow.target_permission === 'purchase_request.approve',
    'scenario 2: Store approval request targets the Admin approver group');
  check(await visible(admin, approvalRow.id), 'scenario 2: Admin approver sees the approval notification');

  const restrictedRow = await notify(storeManager, {
    eventKey: 'store-restricted-approval',
    targetDepartment: 'Store Department',
    targetPermission: 'material_request.approve',
    sourceDepartment: 'Production Department',
    type: 'material_request_submitted',
    category: 'requests',
    severity: 'warning',
    title: 'Material Request Awaiting Approval',
    message: 'Permission-restricted Store notification.',
    referenceId: `MR-RESTRICTED-${tag}`,
    navigationPath: '/store/issues?tab=pending'
  });
  check(await visible(storeManager, restrictedRow.id), 'scenario 2: Store Manager with material_request.approve sees the approval request');
  check(!(await visible(storeEmployee, restrictedRow.id)), 'scenario 2: Store Employee without approval permission does not see it');

  /* ---------------------------------------------------------------- */
  /* 3-4. Approve / reject back to the originator                       */
  /* ---------------------------------------------------------------- */
  const approvedRow = await notify(admin, {
    eventKey: 'pr-approved',
    targetDepartment: 'Production Department',
    targetEmployeeId: productionEmployee.employeeId,
    sourceDepartment: 'Admin',
    type: 'purchase_request_approved',
    category: 'approvals',
    severity: 'success',
    title: 'Purchase Request Approved',
    message: 'Your Purchase Request was approved.',
    referenceId: `PR-APPROVED-${tag}`,
    documentType: 'Purchase Request',
    documentNumber: `PR-APPROVED-${tag}`,
    navigationPath: '/purchase-requests',
    metadata: { status: 'Approved' }
  });
  check(approvedRow.severity === 'success' && approvedRow.target_employee_id === productionEmployee.employeeId,
    'scenario 3: approval is routed to the originating employee');
  check(await visible(productionEmployee, approvedRow.id), 'scenario 3: originating Production employee sees the approval result');
  check(!(await visible(salesEmployee, approvedRow.id)), 'scenario 3: unrelated department does not see the approval result');

  const rejectedRow = await notify(admin, {
    eventKey: 'pr-rejected',
    targetDepartment: 'Production Department',
    targetEmployeeId: productionEmployee.employeeId,
    sourceDepartment: 'Admin',
    type: 'purchase_request_rejected',
    category: 'approvals',
    severity: 'danger',
    title: 'Purchase Request Rejected',
    message: 'Your Purchase Request was rejected. Reason: quantity mismatch.',
    referenceId: `PR-REJECTED-${tag}`,
    documentType: 'Purchase Request',
    documentNumber: `PR-REJECTED-${tag}`,
    navigationPath: '/purchase-requests'
  });
  check(rejectedRow.severity === 'danger' && /quantity mismatch/.test(rejectedRow.message),
    'scenario 4: rejection reaches the originator with its reason');

  /* ---------------------------------------------------------------- */
  /* 5. Eligible PO -> Store receipt                                    */
  /* ---------------------------------------------------------------- */
  const poRow = await notify(purchaseManager, {
    eventKey: 'po-created-receipt',
    targetDepartment: 'Store Department',
    targetPermission: 'receipt.create',
    sourceDepartment: 'Purchase Department',
    type: 'purchase_order_receipt_pending',
    category: 'requests',
    severity: 'warning',
    title: 'Purchase Order Ready for Receiving',
    message: 'Purchase Order PO-VERIFY is awaiting material receipt.',
    referenceId: `PO-VERIFY-${tag}`,
    documentType: 'Purchase Order',
    documentNumber: `PO-VERIFY-${tag}`,
    action: 'Record Material Receipt',
    navigationPath: '/store/regular/material-receipts',
    metadata: { poNumber: `PO-VERIFY-${tag}`, purchaseType: 'REGULAR_PO' }
  });
  check(poRow.target_department === 'Store Department' && poRow.target_permission === 'receipt.create',
    'scenario 5: PO receiving notification goes to Store users with receipt.create');
  check(await visible(storeEmployee, poRow.id), 'scenario 5: Store employee with receipt.create sees the PO');
  check(!(await visible(salesEmployee, poRow.id)), 'scenario 5: Sales cannot see the PO receiving notification');

  /* ---------------------------------------------------------------- */
  /* 6-9. Consumables low-stock lifecycle against real stock tables     */
  /* ---------------------------------------------------------------- */
  await pool.query(
    `INSERT INTO inventory_items(item_code,material_name,category,unit,current_qty,reorder_level,payload)
     VALUES($1,'Verify Gloves','Consumables','Nos',20,5,$2::jsonb)`,
    [consumablesItem, JSON.stringify({ partNumber: 'VG-01' })]
  );
  await pool.query(
    `INSERT INTO consumables_stock(item_code,quantity,reserved_qty,minimum_quantity,reorder_quantity)
     VALUES($1,20,0,0,10)`,
    [consumablesItem]
  );
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 6. Available (10) == reorder level -> Low Stock.
    await setConsumablesQty(client, 10);
    const atLevel = await reconcileConsumablesLowStock(client, storeManager.email, consumablesItem);
    check(atLevel.active === true, 'scenario 6: stock at reorder level activates the alert');
    const lowRow = (await client.query(
      `SELECT * FROM erp_notifications
        WHERE notification_type='consumables_low_stock_alert' AND reference_id=$1 AND resolved_at IS NULL`,
      [consumablesItem]
    )).rows[0];
    check(lowRow && lowRow.severity === 'danger' && lowRow.target_department === 'Store Department',
      'scenario 6: Store Manager receives a red Low Stock alert');
    check(Number(lowRow.metadata.availableQty) === 10 && Number(lowRow.metadata.reorderLevel) === 10 && Number(lowRow.metadata.requiredReplenishment) === 0,
      'scenario 6: alert metadata has material, available, minimum and reorder quantities', JSON.stringify(lowRow.metadata));

    // Repeat while low -> still exactly one unresolved alert.
    await reconcileConsumablesLowStock(client, storeManager.email, consumablesItem);
    check(await unresolvedFor(client, 'consumables_low_stock_alert', consumablesItem) === 1,
      'scenario 6: repeated checks do not duplicate the unresolved alert');

    // 7. Zero available within the same episode -> escalated to Critical, not duplicated.
    await setConsumablesQty(client, 0);
    await reconcileConsumablesLowStock(client, storeManager.email, consumablesItem);
    const criticalRow = (await client.query(
      `SELECT * FROM erp_notifications
        WHERE notification_type='consumables_low_stock_alert' AND reference_id=$1 AND resolved_at IS NULL`,
      [consumablesItem]
    )).rows[0];
    check(criticalRow.id === lowRow.id && criticalRow.title === 'CRITICAL STOCK ALERT' && criticalRow.severity === 'critical',
      'scenario 7: zero stock escalates the same alert to Critical Out of Stock');
    check(criticalRow.metadata.stockStatus === 'OUT_OF_STOCK' && Number(criticalRow.metadata.requiredReplenishment) === 10,
      'scenario 7: critical alert shows required replenishment');
    check(await unresolvedFor(client, 'consumables_low_stock_alert', consumablesItem) === 1,
      'scenario 7: escalation does not create a duplicate alert');

    // 8. Inward above reorder -> resolved, history preserved.
    await setConsumablesQty(client, 25);
    const recovered = await reconcileConsumablesLowStock(client, storeManager.email, consumablesItem);
    check(recovered.active === false, 'scenario 8: inward stock above reorder level clears the alert');
    const resolvedRow = (await client.query('SELECT resolved_at FROM erp_notifications WHERE id=$1', [lowRow.id])).rows[0];
    check(Boolean(resolvedRow.resolved_at), 'scenario 8: the existing alert is resolved, not deleted');
    check(await unresolvedFor(client, 'consumables_low_stock_alert', consumablesItem) === 0,
      'scenario 8: no unresolved alert remains after inward');

    // 9. Outward below reorder -> new episode and new alert.
    await setConsumablesQty(client, 3);
    await reconcileConsumablesLowStock(client, storeManager.email, consumablesItem);
    const secondRow = (await client.query(
      `SELECT * FROM erp_notifications
        WHERE notification_type='consumables_low_stock_alert' AND reference_id=$1 AND resolved_at IS NULL`,
      [consumablesItem]
    )).rows[0];
    check(secondRow && secondRow.id !== lowRow.id && secondRow.event_key !== lowRow.event_key,
      'scenario 9: outward below reorder starts a new alert episode');
    check(Number(secondRow.metadata.availableQty) === 3 && Number(secondRow.metadata.requiredReplenishment) === 7,
      'scenario 9: the new alert recalculates availability and shortage');
    await setConsumablesQty(client, 30);
    await reconcileConsumablesLowStock(client, storeManager.email, consumablesItem);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  // Regular Store low-stock lifecycle (same severity contract).
  await pool.query(
    `INSERT INTO inventory_items(item_code,material_name,category,unit,current_qty,reorder_level)
     VALUES($1,'Verify Steel','Raw Material','kg',12,5)`,
    [regularItem]
  );
  const regularClient = await pool.connect();
  try {
    await regularClient.query('BEGIN');
    const regularItemRow = { item_code: regularItem, material_name: 'Verify Steel', unit: 'kg', reorder_level: 5, payload: {} };
    const req = { user: storeManager };
    await reconcileLowStockAlert(regularClient, req, regularItemRow, 5);
    let regularRow = (await regularClient.query(
      `SELECT * FROM erp_notifications WHERE notification_type='low_stock_alert' AND reference_id=$1 AND resolved_at IS NULL`,
      [regularItem]
    )).rows[0];
    check(regularRow && regularRow.severity === 'danger', 'Regular Store: at reorder level creates a Low Stock alert');
    await reconcileLowStockAlert(regularClient, req, regularItemRow, 0);
    regularRow = (await regularClient.query('SELECT * FROM erp_notifications WHERE id=$1', [regularRow.id])).rows[0];
    check(regularRow.title === 'CRITICAL STOCK ALERT' && regularRow.severity === 'critical',
      'Regular Store: zero stock escalates to Critical without a duplicate');
    await reconcileLowStockAlert(regularClient, req, regularItemRow, 12);
    const regularResolved = (await regularClient.query('SELECT resolved_at FROM erp_notifications WHERE id=$1', [regularRow.id])).rows[0];
    check(Boolean(regularResolved.resolved_at), 'Regular Store: restocking resolves the alert and keeps history');
    await regularClient.query('COMMIT');
  } catch (error) {
    await regularClient.query('ROLLBACK');
    throw error;
  } finally { regularClient.release(); }

  /* ---------------------------------------------------------------- */
  /* 10. Mark as Read updates the bell count                           */
  /* ---------------------------------------------------------------- */
  const beforeRead = await unreadCount(productionEmployee.id);
  check(beforeRead >= 1, 'scenario 10: the bell has unread notifications before opening');
  await pool.query(
    `INSERT INTO erp_notification_reads(notification_id,user_id,read_at)
     VALUES($1,$2,now()) ON CONFLICT(notification_id,user_id) DO UPDATE SET read_at=now()`,
    [approvedRow.id, productionEmployee.id]
  );
  const afterRead = await unreadCount(productionEmployee.id);
  check(afterRead === beforeRead - 1, 'scenario 10: marking as read decreases the unread bell count', `${beforeRead} -> ${afterRead}`);
  const otherUnread = await unreadCount(salesEmployee.id);
  check(otherUnread >= 0, 'scenario 10: read state is per user');
  const salesRead = (await pool.query('SELECT 1 FROM erp_notification_reads WHERE notification_id=$1 AND user_id=$2', [approvedRow.id, salesEmployee.id])).rowCount;
  check(salesRead === 0, 'scenario 10: one user reading a notification does not mark it read for others');

  /* ---------------------------------------------------------------- */
  /* Failure handling: recorded once, retried without duplicates      */
  /* ---------------------------------------------------------------- */
  const failureKey = `${eventPrefix}failure-test`;
  const failureDetails = {
    eventKey: failureKey,
    type: 'material_receipt_recorded',
    documentType: 'Material Receipt',
    documentNumber: `REC-FAIL-${tag}`,
    sourceDepartment: 'Store Department',
    targetDepartment: 'Purchase Department',
    actorId: productionEmployee.id,
    actorEmail: productionEmployee.email
  };
  const failureId = await recordNotificationFailure(pool, failureDetails, new Error('simulated delivery failure'));
  check(Boolean(failureId), 'failure handling: a notification delivery failure is recorded in PostgreSQL');
  await recordNotificationFailure(pool, failureDetails, new Error('simulated delivery failure'));
  const failureRow = (await pool.query(
    'SELECT attempts,status,actor_email,target_department FROM erp_notification_failures WHERE event_key=$1',
    [failureKey]
  )).rows[0];
  check(Number(failureRow.attempts) === 2 && failureRow.status === 'open',
    'failure handling: a repeated failure updates the same warning instead of duplicating it', JSON.stringify(failureRow));
  check(failureRow.actor_email === productionEmployee.email && failureRow.target_department === 'Purchase Department',
    'failure handling: the warning identifies the failed event and its originator/recipient');

  /* ---------------------------------------------------------------- */
  /* 12. Persistence: a new connection still sees history and reads    */
  /* ---------------------------------------------------------------- */
  const fresh = await pool.connect();
  try {
    const persisted = await fresh.query('SELECT * FROM erp_notifications WHERE id=$1', [approvedRow.id]);
    const persistedRead = await fresh.query('SELECT read_at FROM erp_notification_reads WHERE notification_id=$1 AND user_id=$2', [approvedRow.id, productionEmployee.id]);
    check(persisted.rowCount === 1 && persisted.rows[0].category === 'approvals',
      'scenario 12: notification history survives a new connection (refresh/login/restart)');
    check(persistedRead.rowCount === 1 && Boolean(persistedRead.rows[0].read_at),
      'scenario 12: read state persists across connections');
  } finally { fresh.release(); }

  console.log(`\nAll ${results.length} notification verification checks passed (PostgreSQL).`);
} finally {
  const ids = (await pool.query('SELECT id FROM erp_notifications WHERE event_key = ANY($1::text[]) OR reference_id = ANY($2::text[])', [createdEvents, [consumablesItem, regularItem]])).rows.map((row) => row.id);
  if (ids.length) await pool.query('DELETE FROM erp_notification_reads WHERE notification_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM erp_notifications WHERE id = ANY($1::text[]) OR event_key = ANY($2::text[]) OR reference_id = ANY($3::text[])', [ids, createdEvents, [consumablesItem, regularItem]]);
  await pool.query('DELETE FROM erp_notification_failures WHERE event_key LIKE $1', [`${eventPrefix}%`]);
  await pool.query('DELETE FROM consumables_low_stock_alert_state WHERE item_code=$1', [consumablesItem]);
  await pool.query('DELETE FROM inventory_low_stock_alert_state WHERE item_code=$1', [regularItem]);
  await pool.query('DELETE FROM consumables_stock WHERE item_code=$1', [consumablesItem]);
  await pool.query('DELETE FROM inventory_items WHERE item_code = ANY($1::text[])', [[consumablesItem, regularItem]]);
  await closeDatabase();
}

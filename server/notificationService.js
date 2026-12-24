import { createHash } from 'node:crypto';
import { normalizeDepartment, permissionsForRole } from './departmentAccess.js';

/**
 * Shared ERP notification service.
 *
 * Business modules call notifyEvent() inside their existing transaction. The
 * notification insert runs in a savepoint so a notification problem never
 * rolls back a completed business transaction; the failure is recorded in
 * erp_notification_failures and surfaced to the originator/Admin as a warning.
 * event_key + ON CONFLICT(event_key) keeps writes idempotent.
 */

export const NOTIFICATION_CATEGORY = Object.freeze({
  REQUESTS: 'requests',
  APPROVALS: 'approvals',
  TRANSFERS: 'transfers',
  ALERTS: 'alerts',
  GENERAL: 'general'
});

export const NOTIFICATION_SEVERITY = Object.freeze({
  NEUTRAL: 'neutral',
  INFO: 'info',
  SUCCESS: 'success',
  WARNING: 'warning',
  DANGER: 'danger',
  CRITICAL: 'critical'
});

export const NOTIFICATION_CATEGORIES = Object.freeze(Object.values(NOTIFICATION_CATEGORY));
export const NOTIFICATION_SEVERITIES = Object.freeze(Object.values(NOTIFICATION_SEVERITY));

const clean = (value) => String(value ?? '').trim();
const hash = (value, length = 40) => createHash('sha256').update(String(value)).digest('hex').slice(0, length);

export const notificationIdFor = (eventKey) => `ntf-${hash(eventKey)}`;
export const failureIdFor = (eventKey, errorMessage) => `ntf-fail-${hash(`${eventKey}:${errorMessage}`)}`;

export const isAdminUser = (user = {}) => {
  const roleKey = clean(user.roleKey).toLowerCase();
  const role = clean(user.role).toLowerCase();
  const department = normalizeDepartment(user.activeDepartment || user.department);
  return roleKey === 'admin' || roleKey === 'administrator' || role === 'administrator' ||
    role === 'admin' || department === 'Admin' || user.id === 'admin';
};

export const resolveActor = (reqOrUser = {}) => {
  const user = reqOrUser?.user && typeof reqOrUser.user === 'object' ? reqOrUser.user : (reqOrUser || {});
  const email = clean(user.email);
  return {
    id: clean(user.id),
    email,
    employeeId: clean(user.employeeId),
    name: clean(user.username || user.name || user.displayName || email || 'System'),
    department: normalizeDepartment(user.activeDepartment || user.department || '')
  };
};

export const effectivePermissions = (user = {}) => {
  const direct = Array.isArray(user?.rolePermissions) ? user.rolePermissions : null;
  let rolePermissions = [];
  try {
    rolePermissions = permissionsForRole(clean(user?.roleKey), direct?.length ? direct : undefined) || [];
  } catch {
    rolePermissions = direct || [];
  }
  return [...new Set([...(direct || []), ...(Array.isArray(rolePermissions) ? rolePermissions : [])]
    .map((permission) => clean(permission))
    .filter(Boolean))];
};

export const effectiveRoleKeys = (user = {}) => {
  const keys = new Set();
  const add = (value) => {
    const key = clean(value).toLowerCase();
    if (key) keys.add(key);
  };
  add(user.roleKey);
  const activeDepartment = normalizeDepartment(user.activeDepartment || user.department || '');
  const assignments = Array.isArray(user.assignments) ? user.assignments : [];
  for (const assignment of assignments) {
    if (!assignment || typeof assignment !== 'object') continue;
    if (activeDepartment && normalizeDepartment(assignment.department) !== activeDepartment) continue;
    add(assignment.roleKey);
  }
  return [...keys];
};

export const defaultCategoryForType = (type = '', title = '') => {
  const source = `${type} ${title}`.toLowerCase();
  if (/low[_ -]?stock|stock[_ -]?alert|out[_ -]?of[_ -]?stock/.test(source)) return NOTIFICATION_CATEGORY.ALERTS;
  if (/transfer|handover|dispatch|issued|issue\b/.test(source)) return NOTIFICATION_CATEGORY.TRANSFERS;
  if (/approval|approve|approved|reject|rejected|decision|pending_review|eligibility/.test(source)) return NOTIFICATION_CATEGORY.APPROVALS;
  if (/submitted|submit|request|enquiry|indent|requirement|receipt|created|issued|returned/.test(source)) return NOTIFICATION_CATEGORY.REQUESTS;
  return NOTIFICATION_CATEGORY.GENERAL;
};

export const defaultSeverityFor = (type = '', title = '', message = '') => {
  const source = `${type} ${title} ${message}`.toLowerCase();
  if (/low[_ -]?stock|stock[_ -]?alert/.test(source)) {
    return /critical|out of stock/.test(source) ? NOTIFICATION_SEVERITY.CRITICAL : NOTIFICATION_SEVERITY.DANGER;
  }
  if (/reject|failed|failure|error/.test(source)) return NOTIFICATION_SEVERITY.DANGER;
  if (/approval|approve|approved|pending_approval|awaiting approval/.test(source)) return NOTIFICATION_SEVERITY.WARNING;
  if (/issued|submitted|created|received|enquiry|indent/.test(source)) return NOTIFICATION_SEVERITY.INFO;
  if (/completed|done|success/.test(source)) return NOTIFICATION_SEVERITY.SUCCESS;
  return NOTIFICATION_SEVERITY.NEUTRAL;
};

const normaliseRoleKeys = (value) => {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return [...new Set(list.map((entry) => clean(entry).toLowerCase()).filter(Boolean))];
};

const queryWithOptionalSavepoint = async (client, savepoint, work) => {
  const canSavepoint = client && typeof client.query === 'function' && typeof client.release === 'function';
  if (!canSavepoint) return work();
  await client.query(`SAVEPOINT ${savepoint}`);
  try {
    const result = await work();
    await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // Preserve the original error.
    }
    throw error;
  }
};

/**
 * Records a notification delivery failure without changing business outcome.
 * The same event failing repeatedly updates the existing row instead of
 * creating duplicate warnings.
 */
export const recordNotificationFailure = async (executor, details = {}, error = null) => {
  if (!executor || typeof executor.query !== 'function') return null;
  const eventKey = clean(details.eventKey) || clean(details.event_key) || 'unknown-event';
  const eventType = clean(details.type || details.notificationType || details.eventType);
  const errorMessage = clean(
    typeof error === 'string' ? error : (error?.message || details.errorMessage || 'Unknown notification failure')
  ).slice(0, 2000) || 'Unknown notification failure';
  const payload = details.payload && typeof details.payload === 'object' ? details.payload : {};
  try {
    const result = await executor.query(
      `INSERT INTO erp_notification_failures
         (id,event_key,event_type,document_type,document_number,source_department,target_department,
          actor_id,actor_email,error_message,payload,attempts,status,created_at,last_occurred_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,1,'open',now(),now())
       ON CONFLICT (event_key, error_message) DO UPDATE SET
         event_type=EXCLUDED.event_type,
         document_type=EXCLUDED.document_type,
         document_number=EXCLUDED.document_number,
         source_department=EXCLUDED.source_department,
         target_department=EXCLUDED.target_department,
         actor_id=EXCLUDED.actor_id,
         actor_email=EXCLUDED.actor_email,
         payload=EXCLUDED.payload,
         attempts=erp_notification_failures.attempts + 1,
         status='open',
         resolved_at=NULL,
         last_occurred_at=now()
       RETURNING id`,
      [
        failureIdFor(eventKey, errorMessage),
        eventKey,
        eventType,
        clean(details.documentType),
        clean(details.documentNumber || details.referenceId),
        normalizeDepartment(details.sourceDepartment),
        normalizeDepartment(details.targetDepartment),
        clean(details.actorId),
        clean(details.actorEmail),
        errorMessage,
        JSON.stringify(payload)
      ]
    );
    return result?.rows?.[0]?.id || failureIdFor(eventKey, errorMessage);
  } catch (failureError) {
    console.error(`[notifications] Failed to record notification failure for ${eventKey}:`, failureError?.message || failureError);
    return null;
  }
};

/**
 * Writes one persistent notification. Never throws for notification-layer
 * problems (unless called outside a client); failures are logged instead.
 */
export const notifyEvent = async (client, reqOrUser, spec = {}) => {
  const actor = resolveActor(reqOrUser);
  const eventKey = clean(spec.eventKey) || `notification:${clean(spec.type) || 'event'}:${clean(spec.referenceId)}:${actor.email || 'system'}`;
  const type = clean(spec.type || spec.notificationType) || 'general_notification';
  const title = clean(spec.title) || 'Notification';
  const message = clean(spec.message) || title;
  const referenceId = clean(spec.referenceId ?? spec.reference);
  const navigationPath = clean(spec.navigationPath ?? spec.link);
  const targetDepartment = normalizeDepartment(clean(spec.targetDepartment || spec.department));
  const sourceDepartment = normalizeDepartment(clean(spec.sourceDepartment) || actor.department);
  const documentType = clean(spec.documentType) || type;
  const documentNumber = clean(spec.documentNumber) || referenceId;
  const action = clean(spec.action) || title;
  const actionRequired = clean(spec.actionRequired);
  const category = NOTIFICATION_CATEGORIES.includes(clean(spec.category))
    ? clean(spec.category)
    : defaultCategoryForType(type, title);
  const severity = NOTIFICATION_SEVERITIES.includes(clean(spec.severity))
    ? clean(spec.severity)
    : defaultSeverityFor(type, title, message);
  const targetRoleKeys = normaliseRoleKeys(spec.targetRoleKeys ?? spec.targetRole);
  const targetPermission = clean(spec.targetPermission) || null;
  const targetUserId = clean(spec.targetUserId) || null;
  const targetEmployeeId = clean(spec.targetEmployeeId) || null;
  const metadata = spec.metadata && typeof spec.metadata === 'object' && !Array.isArray(spec.metadata) ? spec.metadata : {};
  const createdAt = spec.createdAt ? new Date(spec.createdAt) : new Date();
  const notificationId = clean(spec.id) || notificationIdFor(eventKey);
  const actorEmail = clean(spec.actorEmail) || actor.email || 'System';
  const initiatorName = clean(spec.initiatorName) || actor.name;
  const initiatorEmail = clean(spec.initiatorEmail) || actor.email;

  const write = () => client.query(
    `INSERT INTO erp_notifications(
       id,event_key,target_department,notification_type,title,message,reference_id,
       navigation_path,created_by,created_at,category,severity,source_department,
       document_type,document_number,action,action_required,initiator_name,initiator_email,
       target_role_keys,target_permission,target_user_id,target_employee_id,metadata
     ) VALUES(
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
       $20::text[],$21,$22,$23,$24::jsonb
     )
     ON CONFLICT (event_key) DO NOTHING
     RETURNING id`,
    [
      notificationId, eventKey, targetDepartment || 'Admin', type, title, message, referenceId,
      navigationPath, actorEmail, createdAt, category, severity, sourceDepartment,
      documentType, documentNumber, action, actionRequired, initiatorName, initiatorEmail,
      targetRoleKeys.length ? targetRoleKeys : null, targetPermission, targetUserId, targetEmployeeId,
      JSON.stringify(metadata)
    ]
  );

  try {
    const result = await queryWithOptionalSavepoint(client, 'erp_notification_write', write);
    // A successful retry of the same event clears its failure warning.
    await queryWithOptionalSavepoint(client, 'erp_notification_failure_resolve', () => client.query(
      `UPDATE erp_notification_failures
          SET status='resolved', resolved_at=now()
        WHERE event_key=$1 AND status <> 'resolved'`,
      [eventKey]
    )).catch(() => {});
    return {
      inserted: Number(result?.rowCount || 0) > 0,
      duplicate: Number(result?.rowCount || 0) === 0,
      id: result?.rows?.[0]?.id || notificationId,
      failed: false
    };
  } catch (error) {
    const failureId = await recordNotificationFailure(client, {
      eventKey, type, documentType, documentNumber, sourceDepartment, targetDepartment,
      actorId: actor.id, actorEmail, referenceId,
      payload: { title, message, navigationPath, category, severity, targetRoleKeys, targetPermission, targetUserId, targetEmployeeId }
    }, error);
    return { inserted: false, duplicate: false, id: null, failed: true, error: error?.message || String(error), failureId };
  }
};

/** Fire-and-forget variant for non-critical paths with no transaction client. */
export const notifyPool = async (executor, reqOrUser, spec = {}) => {
  try {
    return await notifyEvent(executor, reqOrUser, spec);
  } catch (error) {
    console.error('[notifications] Unable to write notification:', error?.message || error);
    return { inserted: false, duplicate: false, failed: true, error: error?.message || String(error) };
  }
};

/**
 * SQL visibility predicate for a notification row alias. Admin sees every
 * notification; everyone else sees personal notifications plus notifications
 * for their currently active department whose role/permission restrictions
 * allow their current assignment. `params` is mutated with new bind values.
 */
export const buildNotificationVisibility = (user = {}, params = [], alias = 'n') => {
  if (isAdminUser(user)) return 'TRUE';
  const personal = [];
  const userId = clean(user.id);
  if (userId) {
    params.push(userId);
    personal.push(`${alias}.target_user_id = $${params.length}`);
  }
  const employeeId = clean(user.employeeId);
  if (employeeId) {
    params.push(employeeId);
    personal.push(`(COALESCE(${alias}.target_employee_id,'') <> '' AND ${alias}.target_employee_id = $${params.length})`);
  }
  const parts = [personal.length ? `(${personal.join(' OR ')})` : 'FALSE'];
  const department = normalizeDepartment(user.activeDepartment || user.department || '');
  if (department) {
    params.push(department);
    const departmentIndex = params.length;
    const permissions = effectivePermissions(user);
    params.push(permissions);
    const permissionIndex = params.length;
    const roleKeys = effectiveRoleKeys(user);
    params.push(roleKeys);
    const roleIndex = params.length;
    parts.push(`(${alias}.target_department = $${departmentIndex}
      AND COALESCE(${alias}.target_user_id,'') = ''
      AND COALESCE(${alias}.target_employee_id,'') = ''
      AND (COALESCE(${alias}.target_permission,'') = '' OR ${alias}.target_permission = ANY($${permissionIndex}::text[]))
      AND (COALESCE(cardinality(${alias}.target_role_keys),0) = 0 OR ${alias}.target_role_keys && $${roleIndex}::text[]))`);
  }
  return `(${parts.join(' OR ')})`;
};

export const notificationFailureVisibility = (user = {}, params = [], alias = 'f') => {
  if (isAdminUser(user)) return "TRUE";
  const parts = [];
  const email = clean(user.email);
  if (email) {
    params.push(email);
    parts.push(`lower(${alias}.actor_email) = lower($${params.length})`);
  }
  const userId = clean(user.id);
  if (userId) {
    params.push(userId);
    parts.push(`${alias}.actor_id = $${params.length}`);
  }
  return parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
};

export default {
  NOTIFICATION_CATEGORY,
  NOTIFICATION_SEVERITY,
  notifyEvent,
  notifyPool,
  recordNotificationFailure,
  buildNotificationVisibility,
  notificationFailureVisibility,
  effectivePermissions,
  effectiveRoleKeys,
  isAdminUser,
  resolveActor
};

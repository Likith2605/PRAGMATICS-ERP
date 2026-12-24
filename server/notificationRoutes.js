import express from 'express';
import { getPool } from './database.js';
import { normalizeDepartment } from './departmentAccess.js';
import { bad, forbidden, notFound } from './productionSupport.js';
import { reconcileDebitNoteNotifications } from './debitNoteNotifications.js';
import {
  NOTIFICATION_CATEGORIES,
  buildNotificationVisibility,
  isAdminUser,
  notificationFailureVisibility
} from './notificationService.js';

const router = express.Router();
const STORE_DEPARTMENT = 'Store Department';
const VALID_FILTERS = new Set(['all', 'requests', 'approvals', 'transfers', 'alerts', 'general']);

const accessFor = (req) => {
  const department = normalizeDepartment(req.user?.activeDepartment || req.user?.department || '');
  // Admin can read the whole notification centre; every other user is scoped
  // to their active department. allDepartments mirrors that decision for
  // callers that display the current scope.
  return department ? { allDepartments: isAdminUser(req.user), department } : { allDepartments: isAdminUser(req.user), department: '' };
};

const readIds = (value) => {
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw bad('Notification ids must be provided as a list.');
  const ids = [...new Set(value.map((id) => String(id || '').trim()).filter(Boolean))];
  if (ids.length > 200 || ids.some((id) => id.length > 100)) throw bad('The notification id list is invalid.');
  return ids;
};

const mapNotification = (row) => ({
  id: row.id,
  type: row.notification_type,
  notificationType: row.notification_type,
  title: row.title,
  message: row.message,
  reference: row.reference_id,
  referenceId: row.reference_id,
  targetDept: row.target_department,
  targetDepartment: row.target_department,
  link: row.navigation_path,
  navigationPath: row.navigation_path,
  dateTime: new Date(row.created_at).toLocaleString(),
  createdAt: row.created_at,
  resolvedAt: row.resolved_at,
  resolved: Boolean(row.resolved_at),
  read: Boolean(row.is_read),
  category: row.category || 'general',
  severity: row.severity || 'neutral',
  sourceDepartment: row.source_department || '',
  documentType: row.document_type || row.notification_type,
  documentNumber: row.document_number || row.reference_id,
  action: row.action || row.title,
  actionRequired: row.action_required || '',
  initiatorName: row.initiator_name || row.created_by || '',
  initiatorEmail: row.initiator_email || row.created_by || '',
  targetRoleKeys: Array.isArray(row.target_role_keys) ? row.target_role_keys : [],
  targetPermission: row.target_permission || '',
  targetUserId: row.target_user_id || '',
  targetEmployeeId: row.target_employee_id || '',
  metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : {}
});

const mapFailure = (row) => ({
  id: row.id,
  eventKey: row.event_key,
  eventType: row.event_type,
  documentType: row.document_type,
  documentNumber: row.document_number,
  sourceDepartment: row.source_department,
  targetDepartment: row.target_department,
  actorEmail: row.actor_email,
  errorMessage: row.error_message,
  attempts: Number(row.attempts || 1),
  status: row.status,
  createdAt: row.created_at,
  lastOccurredAt: row.last_occurred_at,
  resolvedAt: row.resolved_at,
  metadata: row.payload && typeof row.payload === 'object' ? row.payload : {}
});

const loadFailures = async (req) => {
  try {
    const params = [];
    const visibility = notificationFailureVisibility(req.user, params, 'f');
    const result = await getPool().query(
      `SELECT f.* FROM erp_notification_failures f
        WHERE f.status <> 'resolved' AND f.resolved_at IS NULL AND ${visibility}
        ORDER BY f.last_occurred_at DESC, f.created_at DESC
        LIMIT 25`,
      params
    );
    return result.rows.map(mapFailure);
  } catch (error) {
    // The failure table is part of migration 126; keep notifications usable if
    // an older database has not been migrated yet.
    if (/erp_notification_failures/i.test(String(error?.message || ''))) return [];
    throw error;
  }
};

const markRead = async (req, ids) => {
  const userId = String(req.user?.id || '').trim();
  if (!userId) throw forbidden('A signed-in user is required to update notification status.');
  if (ids && ids.length === 0) return 0;
  const values = [userId];
  const visibility = buildNotificationVisibility(req.user, values, 'n');
  const conditions = [visibility];
  if (ids) {
    values.push(ids);
    conditions.push(`n.id = ANY($${values.length}::text[])`);
  }
  const result = await getPool().query(
    `INSERT INTO erp_notification_reads(notification_id, user_id, read_at)
     SELECT n.id, $1, now()
     FROM erp_notifications n
     WHERE ${conditions.join(' AND ')}
     ON CONFLICT (notification_id, user_id)
     DO UPDATE SET read_at = COALESCE(erp_notification_reads.read_at, EXCLUDED.read_at)`,
    values
  );
  return result.rowCount;
};

router.get('/', async (req, res) => {
  const access = accessFor(req);
  if (access.department === STORE_DEPARTMENT || req.user?.roleKey === 'admin') {
    try {
      await reconcileDebitNoteNotifications(getPool());
    } catch (error) {
      // Notification reads must remain available even if debit-note
      // reconciliation hits a transient record problem.
      if (!/debit|invoice|inspection/i.test(String(error?.message || ''))) throw error;
    }
  }

  const userId = String(req.user?.id || '');
  const visibilityParams = [userId];
  const visibility = buildNotificationVisibility(req.user, visibilityParams, 'n');

  // Global visible counts drive the bell badge regardless of the active filter.
  const countResult = await getPool().query(
    `SELECT count(*)::int AS total_count,
            count(*) FILTER (WHERE r.read_at IS NULL)::int AS unread_count,
            count(*) FILTER (WHERE r.read_at IS NULL AND n.severity = 'critical')::int AS critical_unread_count,
            count(*) FILTER (WHERE r.read_at IS NULL AND n.category = 'alerts')::int AS alert_unread_count,
            count(*) FILTER (WHERE n.resolved_at IS NOT NULL)::int AS resolved_count
       FROM erp_notifications n
       LEFT JOIN erp_notification_reads r
         ON r.notification_id = n.id AND r.user_id = $1
      WHERE ${visibility}`,
    visibilityParams
  );
  const counts = countResult.rows[0] || {};

  const requestedFilter = String(req.query?.category || req.query?.filter || 'all').trim().toLowerCase();
  const filter = VALID_FILTERS.has(requestedFilter) ? requestedFilter : 'all';
  const statusFilter = String(req.query?.status || '').trim().toLowerCase();
  const params = [userId];
  const where = [buildNotificationVisibility(req.user, params, 'n')];
  if (filter !== 'all') {
    params.push(filter);
    where.push(`n.category = $${params.length}`);
  }
  if (statusFilter === 'unread' || String(req.query?.unread || '').toLowerCase() === 'true' ||
      String(req.query?.unread || '') === '1') {
    where.push('r.read_at IS NULL');
  } else if (statusFilter === 'read') {
    where.push('r.read_at IS NOT NULL');
  } else if (statusFilter === 'resolved') {
    where.push('n.resolved_at IS NOT NULL');
  } else if (statusFilter === 'open' || statusFilter === 'unresolved') {
    where.push('n.resolved_at IS NULL');
  }
  const limit = Math.max(1, Math.min(Number(req.query?.limit) || 300, 500));
  const offset = Math.max(0, Number(req.query?.offset) || 0);
  params.push(limit);
  const limitIndex = params.length;
  params.push(offset);
  const offsetIndex = params.length;

  const result = await getPool().query(
    `SELECT n.id, n.notification_type, n.title, n.message, n.reference_id,
            n.target_department, n.navigation_path, n.created_at, n.resolved_at,
            n.category, n.severity, n.source_department, n.document_type,
            n.document_number, n.action, n.action_required, n.initiator_name,
            n.initiator_email, n.target_role_keys, n.target_permission,
            n.target_user_id, n.target_employee_id, n.metadata, n.created_by,
            (r.read_at IS NOT NULL) AS is_read
     FROM erp_notifications n
     LEFT JOIN erp_notification_reads r
       ON r.notification_id = n.id AND r.user_id = $1
     WHERE ${where.join(' AND ')}
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
    params
  );
  const failures = await loadFailures(req);
  res.json({
    records: result.rows.map(mapNotification),
    unreadCount: Number(counts.unread_count || 0),
    totalCount: Number(counts.total_count || 0),
    criticalUnreadCount: Number(counts.critical_unread_count || 0),
    alertUnreadCount: Number(counts.alert_unread_count || 0),
    resolvedCount: Number(counts.resolved_count || 0),
    activeFilter: filter,
    failures,
    failureCount: failures.length
  });
});

router.get('/failures', async (req, res) => {
  const failures = await loadFailures(req);
  res.json({ failures, failureCount: failures.length });
});

router.post('/failures/:id/resolve', async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id || id.length > 100) throw bad('A valid notification failure id is required.');
  const params = [id];
  const visibility = notificationFailureVisibility(req.user, params, 'f');
  const result = await getPool().query(
    `UPDATE erp_notification_failures f
        SET status='resolved', resolved_at=now(), last_occurred_at=last_occurred_at
      WHERE f.id = $1 AND f.status <> 'resolved' AND ${visibility}
      RETURNING f.id`,
    params
  );
  if (!result.rowCount) throw notFound('Notification failure not found.');
  res.json({ resolved: true, id });
});

router.post('/read', async (req, res) => {
  const ids = readIds(req.body?.ids);
  const updated = await markRead(req, ids);
  res.json({ updated });
});

router.post('/:id/read', async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id || id.length > 100) throw bad('A valid notification id is required.');
  const updated = await markRead(req, [id]);
  if (!updated) throw notFound('Notification not found.');
  res.json({ updated: true });
});

export { mapNotification, mapFailure };
export default router;

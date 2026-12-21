import express from 'express';
import { getPool } from './database.js';
import { normalizeDepartment } from './departmentAccess.js';
import { bad, forbidden, notFound, requirePermissions, isAdmin } from './productionSupport.js';
import { reconcileDebitNoteNotifications } from './debitNoteNotifications.js';

const router = express.Router();
const STORE_DEPARTMENT = 'Store Department';
const PURCHASE_DEPARTMENT = 'Purchase Department';

const notificationAccess = (req) => {
  if (isAdmin(req)) return { allDepartments: true, department: '' };
  const department = normalizeDepartment(req.user?.activeDepartment || req.user?.department);
  if (department === STORE_DEPARTMENT) {
    requirePermissions(req, 'store.module');
    return { allDepartments: false, department };
  }
  if (department === PURCHASE_DEPARTMENT) {
    requirePermissions(req, 'purchase_request.view');
    return { allDepartments: false, department };
  }
  return department ? { allDepartments: false, department } : { allDepartments: false, department: '' };
};

const requireNotificationAccess = (req) => {
  const access = notificationAccess(req);
  if (!access.allDepartments && !access.department) {
    throw forbidden('Notification access is restricted to Admin, Store, and Purchase departments.');
  }
  return access;
};

const readIds = (value) => {
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw bad('Notification ids must be provided as a list.');
  const ids = [...new Set(value.map((id) => String(id || '').trim()).filter(Boolean))];
  if (ids.length > 200 || ids.some((id) => id.length > 100)) throw bad('The notification id list is invalid.');
  return ids;
};

const markRead = async (req, ids) => {
  const access = requireNotificationAccess(req);
  const userId = String(req.user?.id || '');
  if (!userId) throw forbidden('A signed-in user is required to update notification status.');
  if (ids && ids.length === 0) return 0;

  const conditions = [];
  const values = [userId];
  if (ids) {
    values.push(ids);
    conditions.push(`n.id = ANY($${values.length}::text[])`);
  }
  if (!access.allDepartments) {
    values.push(access.department);
    conditions.push(`n.target_department = $${values.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await getPool().query(
    `INSERT INTO erp_notification_reads(notification_id, user_id, read_at)
     SELECT n.id, $1, now()
     FROM erp_notifications n
     ${where}
     ON CONFLICT (notification_id, user_id)
     DO UPDATE SET read_at = COALESCE(erp_notification_reads.read_at, EXCLUDED.read_at)`,
    values
  );
  return result.rowCount;
};

router.get('/', async (req, res) => {
  const access = notificationAccess(req);
  if (!access.allDepartments && !access.department) return res.json({ records: [], unreadCount: 0 });
  if (access.allDepartments || access.department === STORE_DEPARTMENT) {
    await reconcileDebitNoteNotifications(getPool());
  }

  const values = [String(req.user?.id || '')];
  const filter = access.allDepartments ? '' : 'WHERE n.target_department = $2';
  if (!access.allDepartments) values.push(access.department);
  const result = await getPool().query(
    `SELECT n.id, n.notification_type, n.title, n.message, n.reference_id,
            n.target_department, n.navigation_path, n.created_at, n.resolved_at,
            (r.read_at IS NOT NULL) AS is_read,
            count(*) FILTER (WHERE r.read_at IS NULL) OVER () AS unread_count
     FROM erp_notifications n
     LEFT JOIN erp_notification_reads r
       ON r.notification_id = n.id AND r.user_id = $1
     ${filter}
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT 200`,
    values
  );
  const records = result.rows.map((row) => ({
    id: row.id,
    type: row.notification_type,
    title: row.title,
    message: row.message,
    reference: row.reference_id,
    targetDept: row.target_department,
    link: row.navigation_path,
    dateTime: new Date(row.created_at).toLocaleString(),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolved: Boolean(row.resolved_at),
    read: row.is_read
  }));
  res.json({ records, unreadCount: Number(result.rows[0]?.unread_count || 0) });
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

export default router;

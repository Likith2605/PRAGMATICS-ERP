import { useState, useMemo, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, FileText, AlertTriangle, ArrowRightLeft, CheckCircle2, Clock, ShieldAlert } from 'lucide-react';
import { getNotifications, markAllNotificationsRead } from '../utils/storeService.js';
import { getCurrentUserInfo, hasPermission, isAdmin, normalizeDepartment } from '../utils/permissions.js';
import { openWorkflowDocument } from '../utils/workflowFiles.js';
import {
  listPostgresNotifications,
  markPostgresNotificationsRead,
  markPostgresNotificationRead,
  resolveNotificationFailure
} from '../services/notificationApi.js';

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'requests', label: 'Requests' },
  { key: 'approvals', label: 'Approvals' },
  { key: 'transfers', label: 'Transfers' },
  { key: 'alerts', label: 'Alerts' }
];

const CATEGORY_LABELS = {
  requests: 'Request',
  approvals: 'Approval',
  transfers: 'Department Transfer',
  alerts: 'Alert',
  general: 'General'
};

const inferCategory = (notification = {}) => {
  if (notification.category) return notification.category;
  const source = `${notification.type || ''} ${notification.title || ''}`.toLowerCase();
  if (/low[_ -]?stock|stock[_ -]?alert/.test(source)) return 'alerts';
  if (/transfer|handover|dispatch|issued/.test(source)) return 'transfers';
  if (/approv|reject|decision|pending_approval/.test(source)) return 'approvals';
  if (/request|submit|enquiry|indent|requirement|receipt/.test(source)) return 'requests';
  return 'general';
};

const inferSeverity = (notification = {}) => {
  if (notification.severity) return notification.severity;
  const source = `${notification.type || ''} ${notification.title || ''} ${notification.message || ''}`.toLowerCase();
  if (/low[_ -]?stock|stock[_ -]?alert/.test(source)) {
    return /critical|out of stock/.test(source) ? 'critical' : 'danger';
  }
  if (/reject|fail/.test(source)) return 'danger';
  if (/approv|pending|awaiting/.test(source)) return 'warning';
  if (/issued|submitted|transfer/.test(source)) return 'info';
  return 'neutral';
};

const NotificationIcon = ({ notification }) => {
  const category = inferCategory(notification);
  const severity = inferSeverity(notification);
  if (notification.docId) return <FileText className="notification-doc-tag" size={14} strokeWidth={1.75} aria-hidden="true" />;
  if (severity === 'critical' || severity === 'danger') {
    return <AlertTriangle className="notification-type-icon" size={15} strokeWidth={2} aria-hidden="true" />;
  }
  if (category === 'transfers') return <ArrowRightLeft className="notification-type-icon" size={14} strokeWidth={1.75} aria-hidden="true" />;
  if (severity === 'success') return <CheckCircle2 className="notification-type-icon" size={14} strokeWidth={1.75} aria-hidden="true" />;
  if (severity === 'warning') return <Clock className="notification-type-icon" size={14} strokeWidth={1.75} aria-hidden="true" />;
  return null;
};

const NotificationsPanel = () => {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [activeFilter, setActiveFilter] = useState('all');
  const [localNotifications, setLocalNotifications] = useState(getNotifications());
  const [postgresNotifications, setPostgresNotifications] = useState([]);
  const [postgresUnreadCount, setPostgresUnreadCount] = useState(0);
  const [criticalUnreadCount, setCriticalUnreadCount] = useState(0);
  const [alertUnreadCount, setAlertUnreadCount] = useState(0);
  const [failures, setFailures] = useState([]);
  const [error, setError] = useState('');

  const userInfo = getCurrentUserInfo();
  const userDept = normalizeDepartment(userInfo.employee?.department || '');
  const userRole = userInfo.roleKey || '';
  const admin = isAdmin();
  const authToken = userInfo.auth?.token || '';

  const refresh = useCallback(async () => {
    setLocalNotifications(getNotifications());
    try {
      const result = await listPostgresNotifications(activeFilter === 'all' ? {} : { category: activeFilter });
      const records = Array.isArray(result.records) ? result.records : [];
      setPostgresNotifications(records.map((record) => ({ ...record, source: 'postgres' })));
      setPostgresUnreadCount(Number(result.unreadCount) || 0);
      setCriticalUnreadCount(Number(result.criticalUnreadCount) || 0);
      setAlertUnreadCount(Number(result.alertUnreadCount) || 0);
      setFailures(Array.isArray(result.failures) ? result.failures : []);
      setError('');
    } catch (requestError) {
      setError(requestError.message || 'PostgreSQL notifications could not be loaded.');
    }
  }, [activeFilter]);

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => { void refresh(); }, 30000);
    const handleDepartmentChange = () => { void refresh(); };
    window.addEventListener('focus', refresh);
    window.addEventListener('erp-notifications-updated', refresh);
    window.addEventListener('erp-department-changed', handleDepartmentChange);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('erp-notifications-updated', refresh);
      window.removeEventListener('erp-department-changed', handleDepartmentChange);
    };
  }, [refresh, userDept, userRole, admin, authToken]);

  const notifications = useMemo(() => {
    const matchesFilter = (notification) => activeFilter === 'all' || inferCategory(notification) === activeFilter;
    // PostgreSQL records are already scoped and filtered by the server's
    // recipient/permission predicate; only legacy local notifications need
    // client-side targeting.
    const local = localNotifications.map((notification) => ({
      ...notification,
      category: inferCategory(notification),
      severity: inferSeverity(notification)
    })).filter((notification) => {
      if (!notification.targetDept && !notification.targetRole) return matchesFilter(notification);
      if (admin) return matchesFilter(notification);
      if (notification.targetUserId === userInfo.auth?.userId ||
          notification.targetUserId === userInfo.auth?.id ||
          notification.targetRole === userRole) {
        return matchesFilter(notification);
      }
      const employeeId = userInfo.auth?.employeeId || userInfo.employee?.employeeId;
      if (notification.targetEmployeeId && notification.targetEmployeeId === employeeId) {
        return matchesFilter(notification);
      }
      if (notification.targetDept && normalizeDepartment(notification.targetDept) === userDept) {
        return matchesFilter(notification);
      }
      if (notification.targetRole && notification.targetRole === userRole) {
        return matchesFilter(notification);
      }
      return false;
    });
    return [...postgresNotifications, ...local];
  }, [postgresNotifications, localNotifications, userDept, userRole, admin, activeFilter, userInfo.auth?.userId, userInfo.auth?.id, userInfo.auth?.employeeId, userInfo.employee?.employeeId]);

  const unread = postgresUnreadCount + notifications
    .filter((n) => n.source !== 'postgres' && !n.read).length;
  const hasCriticalUnread = criticalUnreadCount > 0;

  const persistRead = useCallback(async (ids) => {
    try {
      if (ids && ids.length === 1) await markPostgresNotificationRead(ids[0]);
      else await markPostgresNotificationsRead(ids);
      await refresh();
    } catch (requestError) {
      setError(requestError.message || 'Notification read status could not be saved.');
    }
  }, [refresh]);

  const markAllVisibleRead = useCallback(async () => {
    markAllNotificationsRead();
    setLocalNotifications(getNotifications());
    const unreadIds = postgresNotifications.filter((n) => !n.read).map((n) => n.id);
    if (unreadIds.length) await persistRead(unreadIds);
    else await refresh();
  }, [postgresNotifications, persistRead, refresh]);

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      void markAllVisibleRead();
    }
  };

  const handleFilterChange = (filter, event) => {
    event?.stopPropagation?.();
    setActiveFilter(filter);
  };

  const dismissFailure = async (failureId, event) => {
    event?.stopPropagation?.();
    try {
      await resolveNotificationFailure(failureId);
      setFailures((current) => current.filter((failure) => failure.id !== failureId));
    } catch (requestError) {
      setError(requestError.message || 'Notification warning could not be dismissed.');
    }
  };

  /* A notification that carries a document (e.g. the PO PDF sent to Store)
     opens that file; anything else with a link navigates the app. */
  const activate = (n) => {
    setOpen(false);
    setShowAll(false);
    if (n.source === 'postgres' && !n.read) {
      void persistRead([n.id]);
    }
    if (n.docId) {
      openWorkflowDocument({ id: n.docId, name: n.docName, kind: n.docKind || '' });
      return;
    }
    if (n.link) navigate(n.link);
  };

  const markOneRead = async (n, event) => {
    event?.stopPropagation?.();
    if (n.source === 'postgres' && !n.read) {
      await persistRead([n.id]);
    }
  };

  const isClickable = (n) => Boolean(n.docId || n.link);
  const hasDebitNoteAction = (n) =>
    n.type === 'debit_note_eligibility' && Boolean(n.link) && hasPermission('debitnote.create');

  return (
    <div className="notifications-panel">
      <button type="button" className={`notification-bell ${open ? 'is-open' : ''}`} onClick={handleToggle} aria-expanded={open} aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}>
        <Bell className="notification-bell-icon" size={17} strokeWidth={1.75} aria-hidden="true" />
        {unread > 0 && <span className={`notification-badge${hasCriticalUnread ? ' is-critical' : ''}`}>{unread}</span>}
        <span className="notification-bell-label">Notifications</span>
      </button>
      {open && (
        <div className={`notification-dropdown${showAll ? ' is-all-view' : ''}`}>
          <div className="notification-dropdown-head">
            <div>
              <strong>{showAll || activeFilter !== 'all' ? (activeFilter === 'all' ? 'All Notifications' : `${CATEGORY_LABELS[activeFilter] || activeFilter} Notifications`) : 'Notifications'}</strong>
              <span className="notification-total">{notifications.length} total</span>
            </div>
            <div className="notification-head-actions">
              <button type="button" className="notification-link-btn" onClick={(event) => { event.stopPropagation(); void markAllVisibleRead(); }}>
                Mark All as Read
              </button>
              <button type="button" className="notification-link-btn" onClick={(event) => { event.stopPropagation(); setShowAll((value) => !value); }}>
                {showAll ? 'Compact View' : 'All Notifications'}
              </button>
            </div>
          </div>
          <div className="notification-filters" role="tablist" aria-label="Notification filters">
            {FILTERS.map((filter) => (
              <button
                key={filter.key}
                type="button"
                role="tab"
                aria-selected={activeFilter === filter.key}
                className={`notification-filter ${activeFilter === filter.key ? 'is-active' : ''}`}
                onClick={(event) => handleFilterChange(filter.key, event)}
              >
                {filter.label}
              </button>
            ))}
          </div>
          {failures.length > 0 && (
            <div className="notification-failure-list" role="alert">
              {failures.map((failure) => (
                <div key={failure.id} className="notification-failure-warning">
                  <ShieldAlert size={15} strokeWidth={2} aria-hidden="true" />
                  <div>
                    <strong>Notification could not be delivered</strong>
                    <div>
                      {failure.documentNumber || failure.eventKey}: {failure.errorMessage}
                    </div>
                    {failure.attempts > 1 && <small>Retried {failure.attempts} times</small>}
                  </div>
                  <button type="button" className="notification-link-btn" onClick={(event) => void dismissFailure(failure.id, event)}>
                    Dismiss
                  </button>
                </div>
              ))}
            </div>
          )}
          {error && <div className="notification-empty notification-error" role="alert">{error}</div>}
          {notifications.length === 0 ? (
            <div className="notification-empty">No notifications yet.</div>
          ) : (
            <div className="notification-list">
              {notifications.map((n) => {
                const actionable = hasDebitNoteAction(n);
                const clickable = isClickable(n) && !actionable;
                const category = inferCategory(n);
                const severity = inferSeverity(n);
                const metadata = n.metadata && typeof n.metadata === 'object' ? n.metadata : {};
                const stockAlert = category === 'alerts' && (metadata.availableQty !== undefined || metadata.reorderLevel !== undefined);
                return (
                <div
                  key={n.id}
                  className={`notification-item type-${n.type} category-${category} severity-${severity}${n.read ? ' is-read' : ' is-unread'}${isClickable(n) ? ' is-clickable' : ''}${n.docId ? ' has-document' : ''}`}
                  role={clickable ? 'button' : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  onClick={() => { if (clickable) activate(n); }}
                  onKeyDown={(e) => {
                    if (clickable && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      activate(n);
                    }
                  }}
                >
                  <div className="notification-item-top">
                    <span className={`notification-category-chip category-${category}`}>
                      {CATEGORY_LABELS[category] || 'General'}
                    </span>
                    <span className={`notification-read-state ${n.read ? 'is-read' : 'is-unread'}`}>
                      {n.read ? 'Read' : 'Unread'}
                    </span>
                  </div>
                  <div className="notification-item-title">
                    <NotificationIcon notification={n} />
                    {n.docId && <FileText className="notification-doc-tag" size={14} strokeWidth={1.75} aria-hidden="true" />}
                    {n.title}
                  </div>
                  <div className="notification-item-message">{n.message}</div>
                  {(n.sourceDepartment || n.documentNumber || n.actionRequired) && (
                    <div className="notification-item-meta">
                      {n.sourceDepartment && <span><strong>From:</strong> {n.sourceDepartment}</span>}
                      {n.targetDepartment || n.targetDept ? <span><strong>To:</strong> {n.targetDepartment || n.targetDept}</span> : null}
                      {n.documentType && <span><strong>Document:</strong> {n.documentType}{n.documentNumber ? ` ${n.documentNumber}` : ''}</span>}
                      {n.actionRequired && <span><strong>Action:</strong> {n.actionRequired}</span>}
                      {n.initiatorName && <span><strong>By:</strong> {n.initiatorName}</span>}
                    </div>
                  )}
                  {stockAlert && (
                    <div className="notification-item-stock">
                      <span>Available: {metadata.availableQty} {metadata.unit || ''}</span>
                      <span>Minimum: {metadata.minimumStock ?? metadata.reorderLevel ?? 0} {metadata.unit || ''}</span>
                      <span>Reorder: {metadata.reorderLevel ?? 0} {metadata.unit || ''}</span>
                      <span>Replenish: {metadata.requiredReplenishment ?? metadata.shortage ?? 0} {metadata.unit || ''}</span>
                    </div>
                  )}
                  <div className="notification-item-time">
                    {n.dateTime}
                    {n.resolved && <span className="notification-resolved-label">Resolved</span>}
                  </div>
                  <div className="notification-item-actions">
                    {n.source === 'postgres' && !n.read && (
                      <button type="button" className="button-small notification-action-btn" onClick={(event) => void markOneRead(n, event)}>
                        Mark as Read
                      </button>
                    )}
                    {isClickable(n) && !actionable && (
                      <button type="button" className="button-small notification-action-btn" onClick={(event) => { event.stopPropagation(); activate(n); }}>
                        Open Related Record
                      </button>
                    )}
                    {actionable && (
                      <button
                        type="button"
                        className="button-small button-primary"
                        onClick={() => activate(n)}
                      >
                        Create Debit Note
                      </button>
                    )}
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default NotificationsPanel;

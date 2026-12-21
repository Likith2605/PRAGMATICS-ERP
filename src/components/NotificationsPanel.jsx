import { useState, useMemo, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, FileText } from 'lucide-react';
import { getNotifications, markAllNotificationsRead } from '../utils/storeService.js';
import { getCurrentUserInfo, hasPermission, isAdmin, normalizeDepartment } from '../utils/permissions.js';
import { openWorkflowDocument } from '../utils/workflowFiles.js';
import { listPostgresNotifications, markPostgresNotificationsRead } from '../services/notificationApi.js';

const NotificationsPanel = () => {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [localNotifications, setLocalNotifications] = useState(getNotifications());
  const [postgresNotifications, setPostgresNotifications] = useState([]);
  const [postgresUnreadCount, setPostgresUnreadCount] = useState(0);
  const [error, setError] = useState('');

  const userInfo = getCurrentUserInfo();
  const userDept = normalizeDepartment(userInfo.employee?.department || '');
  const userRole = userInfo.roleKey || '';
  const admin = isAdmin();
  const authToken = userInfo.auth?.token || '';

  const refresh = useCallback(async () => {
    setLocalNotifications(getNotifications());
    try {
      const result = await listPostgresNotifications();
      const records = Array.isArray(result.records) ? result.records : [];
      setPostgresNotifications(records.map((record) => ({ ...record, source: 'postgres' })));
      setPostgresUnreadCount(Number(result.unreadCount) || 0);
      setError('');
    } catch (requestError) {
      setError(requestError.message || 'PostgreSQL notifications could not be loaded.');
    }
  }, []);

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => { void refresh(); }, 30000);
    window.addEventListener('focus', refresh);
    window.addEventListener('erp-notifications-updated', refresh);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('erp-notifications-updated', refresh);
    };
  }, [refresh, userDept, userRole, admin, authToken]);

  const notifications = useMemo(() => {
    return [...postgresNotifications, ...localNotifications].filter((n) => {
      if (!n.targetDept && !n.targetRole) return true;
      if (admin) return true;
      if (n.targetDept && normalizeDepartment(n.targetDept) === userDept) return true;
      if (n.targetRole && n.targetRole === userRole) return true;
      return false;
    });
  }, [postgresNotifications, localNotifications, userDept, userRole, admin]);

  const unread = postgresUnreadCount + notifications
    .filter((n) => n.source !== 'postgres' && !n.read).length;

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      markAllNotificationsRead();
      setLocalNotifications(getNotifications());
      const unreadIds = postgresNotifications.filter((n) => !n.read).map((n) => n.id);
      if (unreadIds.length) {
        markPostgresNotificationsRead(unreadIds).then(refresh).catch((requestError) => {
          setError(requestError.message || 'Notification read status could not be saved.');
        });
      } else {
        void refresh();
      }
    }
  };

  /* A notification that carries a document (e.g. the PO PDF sent to Store)
     opens that file; anything else with a link navigates the app. */
  const activate = (n) => {
    setOpen(false);
    if (n.source === 'postgres' && !n.read) {
      markPostgresNotificationsRead([n.id]).then(refresh).catch((requestError) => {
        setError(requestError.message || 'Notification read status could not be saved.');
      });
    }
    if (n.docId) {
      openWorkflowDocument({ id: n.docId, name: n.docName, kind: n.docKind || '' });
      return;
    }
    if (n.link) navigate(n.link);
  };

  const isClickable = (n) => Boolean(n.docId || n.link);
  const hasDebitNoteAction = (n) =>
    n.type === 'debit_note_eligibility' && Boolean(n.link) && hasPermission('debitnote.create');

  return (
    <div className="notifications-panel">
      <button type="button" className={`notification-bell ${open ? 'is-open' : ''}`} onClick={handleToggle} aria-expanded={open} aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}>
        <Bell className="notification-bell-icon" size={17} strokeWidth={1.75} aria-hidden="true" />
        {unread > 0 && <span className="notification-badge">{unread}</span>}
        <span className="notification-bell-label">Notifications</span>
      </button>
      {open && (
        <div className="notification-dropdown">
          <div className="notification-dropdown-head">
            <strong>Notifications</strong>
            <span className="muted-text">{notifications.length} total</span>
          </div>
          {error && <div className="notification-empty" role="alert">{error}</div>}
          {notifications.length === 0 ? (
            <div className="notification-empty">No notifications yet.</div>
          ) : (
            <div className="notification-list">
              {notifications.map((n) => {
                const actionable = hasDebitNoteAction(n);
                const clickable = isClickable(n) && !actionable;
                return (
                <div
                  key={n.id}
                  className={`notification-item type-${n.type}${isClickable(n) ? ' is-clickable' : ''}${n.docId ? ' has-document' : ''}`}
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
                  <div className="notification-item-title">
                    {n.docId && <FileText className="notification-doc-tag" size={14} strokeWidth={1.75} aria-hidden="true" />}
                    {n.title}
                  </div>
                  <div className="notification-item-message">{n.message}</div>
                  <div className="notification-item-time">
                    {n.dateTime}
                    {n.resolved && <span className="notification-resolved-label">Resolved</span>}
                  </div>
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

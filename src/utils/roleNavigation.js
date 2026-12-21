import { normalizeDepartment } from './permissions.js';

export const ADMIN_DASHBOARD_LINK = Object.freeze({ label: 'Dashboard', path: '/', perm: null, end: true });
export const SALES_DASHBOARD_LINK = Object.freeze({ label: 'Sales Dashboard', path: '/sales-dashboard', perm: null, end: true });
export const PURCHASE_DASHBOARD_LINK = Object.freeze({
  label: 'Purchase Dashboard',
  path: '/workflow',
  perm: 'purchase.order',
  end: true
});
export const STORE_DASHBOARD_LINK = Object.freeze({ label: 'Workflow Dashboard', path: '/workflow', perm: 'store.module', end: true });
export const PRODUCTION_DASHBOARD_LINK = Object.freeze({ label: 'Production Home', path: '/production', perm: 'production.view', end: true });

export const homePathFor = (authData) => {
  const department = normalizeDepartment(authData?.department || '');
  const roleKey = String(authData?.roleKey || '').toLowerCase();
  const role = String(authData?.role || '').toLowerCase();

  // Department-specific routing
  if (department === 'Production Department') return '/production';
  if (department === 'Store Department') return '/workflow';
  if (department === 'Sales Department') return '/sales-dashboard';
  if (department === 'Purchase Department') return '/workflow';
  if (department === 'Admin') return '/';

  // Admin routing: if no department and role indicates admin, go to root
  const isAdmin = roleKey === 'admin' || role === 'administrator';
  if (!department && isAdmin) return '/';

  // Fallback: access denied if we can't determine the dashboard
  return '/access-denied';
};

export const dashboardNavigationItemFor = (department) => {
  const normalized = normalizeDepartment(department || '');
  if (normalized === 'Sales Department') return SALES_DASHBOARD_LINK;
  if (normalized === 'Purchase Department') return PURCHASE_DASHBOARD_LINK;
  if (normalized === 'Production Department' || normalized === 'Store Department') return null;
  return ADMIN_DASHBOARD_LINK;
};

/** Remove malformed entries at the navigation boundary. Permission filtering
 *  receives only objects, and pathless groups remain available when they have
 *  at least one valid child. */
export const validateNavigationItems = (items) => {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const children = validateNavigationItems(item.children);
    const hasPath = typeof item.path === 'string' && item.path.trim().length > 0;
    if (!hasPath && !children.length) return [];
    return [{ ...item, ...(Array.isArray(item.children) ? { children } : {}) }];
  });
};

export const filterNavigationItems = (items, hasAnyPermission) =>
  validateNavigationItems(items).filter((item) =>
    (!item.perm || (typeof hasAnyPermission === 'function' && hasAnyPermission(item.perm))) &&
    (!item.children || filterNavigationItems(item.children, hasAnyPermission).length > 0 || Boolean(item.path))
  );

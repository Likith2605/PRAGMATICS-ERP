import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const memory = new Map();
globalThis.localStorage = {
  getItem: (key) => memory.get(String(key)) ?? null,
  setItem: (key, value) => memory.set(String(key), String(value)),
  removeItem: (key) => memory.delete(String(key)),
  clear: () => memory.clear()
};

const {
  ADMIN_DASHBOARD_LINK,
  SALES_DASHBOARD_LINK,
  PURCHASE_DASHBOARD_LINK,
  STORE_DASHBOARD_LINK,
  PRODUCTION_DASHBOARD_LINK,
  dashboardNavigationItemFor,
  filterNavigationItems,
  homePathFor
} = await import('../src/utils/roleNavigation.js');
const { getPermissionSet } = await import('../src/utils/permissions.js');
const sidebarSource = await readFile(new URL('../src/components/Sidebar.jsx', import.meta.url), 'utf8');
const appSource = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
const salesDashboardCss = await readFile(new URL('../src/pages/sales-dashboard.css', import.meta.url), 'utf8');

assert.doesNotMatch(sidebarSource, /Store Home/, 'Store Home is absent from sidebar labels and icon mapping');
for (const storeEntry of ['Dashboard', 'Inventory', 'Items to Review', 'Purchase Indents', 'Material Receipts', 'Vendor Supplier Record', 'Debit Notes', 'Store Issues', 'HT Outsource', 'Material Returns', 'Inventory Transactions', 'Shelf Life / Expiry']) {
  assert.ok(sidebarSource.includes(`label: '${storeEntry}'`), `Store submenu retains ${storeEntry}`);
}
assert.doesNotMatch(sidebarSource, /label:\s*'Workflow Dashboard'/, 'Workflow Dashboard is absent from Admin and Store sidebar entries');
assert.match(appSource, /<Route path="\/store" element=\{<Navigate to="\/inventory" replace \/>\} \/>/, 'legacy Store Home URL redirects to Inventory');
assert.match(appSource, /<Route path="\/store\/regular\/dashboard" element=\{<StoreTypeGuard perm="store\.module"><StoreDashboardPage \/><\/StoreTypeGuard>\} \/>/, 'Regular Store keeps its existing dashboard route');
assert.doesNotMatch(appSource, /import StorePage from '\.\/pages\/StorePage\.jsx'/, 'Store Home page is not routed directly');

const destinations = [
  [{ department: 'Admin', roleKey: 'admin' }, '/'],
  [{ department: 'Sales Department', roleKey: 'sales_employee' }, '/sales-dashboard'],
  [{ department: 'Purchase Department', roleKey: 'purchase_employee' }, '/workflow'],
  [{ department: 'Store Department', roleKey: 'store_employee' }, '/store/regular/dashboard'],
  [{ department: 'Store Department', roleKey: 'admin' }, '/'],
  [{ department: 'Production Department', roleKey: 'production_employee' }, '/production'],
  [{ department: 'Unassigned', roleKey: 'employee' }, '/access-denied']
];
for (const [auth, expected] of destinations) {
  assert.equal(homePathFor(auth), expected, `${auth.department} home destination`);
}

assert.deepEqual(dashboardNavigationItemFor('Purchase Department'), PURCHASE_DASHBOARD_LINK);
assert.equal(PURCHASE_DASHBOARD_LINK.label, 'Purchase Dashboard');
assert.equal(PURCHASE_DASHBOARD_LINK.path, '/workflow');
assert.equal(PURCHASE_DASHBOARD_LINK.perm, 'purchase.order');
assert.deepEqual(dashboardNavigationItemFor('Sales Department'), SALES_DASHBOARD_LINK);
assert.deepEqual(dashboardNavigationItemFor('Admin'), ADMIN_DASHBOARD_LINK);
assert.equal(STORE_DASHBOARD_LINK.path, '/store/regular/dashboard');
assert.equal(STORE_DASHBOARD_LINK.label, 'Dashboard');
const salesGroupStart = sidebarSource.indexOf("{ label: 'Sales',");
const storeGroupStart = sidebarSource.indexOf("{ label: 'Store',", salesGroupStart);
const salesGroupSource = sidebarSource.slice(salesGroupStart, storeGroupStart);
assert.match(salesGroupSource, /items:\s*\[\s*SALES_DASHBOARD_LINK,\s*\{\s*label: 'Enquiry'/,
  'Sales Dashboard is the first Sales submenu item');
assert.match(sidebarSource, /\.filter\(\(item\) => item\.path !== SALES_DASHBOARD_LINK\.path\)/,
  'Sales Dashboard standalone sidebar item is filtered out');
assert.match(sidebarSource, /onClick=\{onToggle\}/);
assert.match(sidebarSource, /aria-expanded=\{isOpen\}/,
  'Sales group retains its expand/collapse control');
assert.match(sidebarSource, /validateNavigationItems\(group\.items\)\.some\(\(item\) => location\.pathname === item\.path/,
  'an active Sales route initializes and expands its group after menu validation');
assert.match(sidebarSource, /<NavLink to=\{path\} end=\{end\} className=\{\(\{ isActive \}\)/,
  'active submenu links use exact NavLink matching');
assert.match(sidebarSource, /group\.label === 'Sales' && !isSalesDept && !userAdmin && item\.path === SALES_DASHBOARD_LINK\.path/,
  'Sales Dashboard submenu is available to Sales Department and Admin users only');
assert.match(sidebarSource, /isPurchaseDept && \['Store', 'Maintenance', 'HR', 'Utilities'\]\.includes\(group\.label\)/,
  'Purchase Department sidebar hides the Store, Maintenance, HR, and Utilities groups');
assert.match(sidebarSource, /const isPurchaseDept = info\.employee\?\.department === 'Purchase Department'/,
  'Purchase Department visibility uses the authenticated employee department');
assert.match(appSource, /<Route path="\/sales-dashboard" element=\{<Guard perm=\{\['sales\.enquiry', 'sales\.quotation', 'sales\.customer_order', 'sales_order\.view'\]\}><SalesDashboardPage \/><\/Guard>\} \/>/,
  'Sales Dashboard route continues to reuse its existing page and role guard');
for (const [roleKey, department] of [['admin', 'Admin'], ['sales_employee', 'Sales Department']]) {
  localStorage.setItem('erp_auth', JSON.stringify({ isLoggedIn: true, roleKey, department }));
  const permissions = getPermissionSet();
  assert.ok(
    ['sales.enquiry', 'sales.quotation', 'sales.customer_order', 'sales_order.view']
      .some((permission) => permissions.includes('*') || permissions.includes(permission)),
    `${roleKey} retains permission to open the Sales Dashboard`
  );
}
const summaryCardStyles = [
  ['1', '#eff6ff', '#d7e5f5'], ['2', '#fff9e9', '#efe3bd'],
  ['3', '#eff8f1', '#d8e9dc'], ['4', '#f6f1fb', '#e5dcf0'],
  ['5', '#fff5eb', '#f0dfcc'], ['6', '#fff1f4', '#efdce2']
];
for (const [position, background, border] of summaryCardStyles) {
  assert.ok(salesDashboardCss.includes(`sales-summary-item:nth-child(${position}) { background: ${background}; border-color: ${border};`),
    `summary card ${position} has its assigned pastel background and border`);
}
assert.match(salesDashboardCss, /@media \(max-width: 760px\)[\s\S]*sales-summary-grid/,
  'summary cards retain responsive layout rules');

const dashboardLinks = [
  ['admin', ADMIN_DASHBOARD_LINK],
  ['sales_employee', SALES_DASHBOARD_LINK],
  ['purchase_employee', PURCHASE_DASHBOARD_LINK],
  ['store_employee', STORE_DASHBOARD_LINK],
  ['production_employee', PRODUCTION_DASHBOARD_LINK]
];
for (const [roleKey, link] of dashboardLinks) {
  localStorage.setItem('erp_auth', JSON.stringify({ isLoggedIn: true, roleKey, department: {
    admin: 'Admin', sales_employee: 'Sales Department', purchase_employee: 'Purchase Department',
    store_employee: 'Store Department', production_employee: 'Production Department'
  }[roleKey] }));
  const permissions = getPermissionSet();
  const visible = filterNavigationItems([link], (permission) => permissions.includes('*') || permissions.includes(permission));
  assert.equal(visible.length, 1, `${roleKey} sees its dashboard navigation link`);
}

localStorage.setItem('erp_auth', JSON.stringify({ isLoggedIn: true, roleKey: 'sales_employee', department: 'Sales Department' }));
assert.equal(filterNavigationItems([PURCHASE_DASHBOARD_LINK], (permission) => getPermissionSet().includes(permission)).length, 0,
  'Sales cannot see the Purchase Dashboard link');

for (const roleKey of ['sales_manager', 'sales_employee']) {
  localStorage.setItem('erp_auth', JSON.stringify({ isLoggedIn: true, roleKey, department: 'Sales Department' }));
  assert.equal(getPermissionSet().includes('backup.view'), false, `${roleKey} cannot access backup and export`);
  assert.equal(getPermissionSet().includes('tally.export'), true, `${roleKey} can export to Tally`);
}

console.log('Dashboard routing and role-specific sidebar checks passed.');

import assert from 'node:assert/strict';
import { dashboardNavigationItemFor, filterNavigationItems, homePathFor, validateNavigationItems } from '../src/utils/roleNavigation.js';

const allowed = (permission) => ['sales.view', 'store.module'].includes(permission);
assert.deepEqual(validateNavigationItems([undefined, null, false, { label: 'broken' }, { label: 'valid', path: '/valid' }]), [
  { label: 'valid', path: '/valid' }
]);
assert.deepEqual(filterNavigationItems([undefined, { label: 'No route' }, { label: 'Sales', path: '/sales', perm: 'sales.view' }], allowed), [
  { label: 'Sales', path: '/sales', perm: 'sales.view' }
]);
const nested = filterNavigationItems([
  { label: 'Store group', children: [undefined, { label: 'Inventory', path: '/inventory', perm: 'store.module' }] },
  { label: 'Empty group', children: [null, { label: 'Denied', path: '/denied', perm: 'admin.only' }] }
], allowed);
assert.equal(nested.length, 1);
assert.equal(nested[0].children[0].path, '/inventory');
const multiDepartmentUser = { assignments: [{ department: 'Sales Department' }, { department: 'Store Department' }], activeDepartment: 'Store Department', department: 'Store Department' };
assert.equal(homePathFor(multiDepartmentUser), '/store/regular/dashboard');
assert.equal(homePathFor({ roleKey: 'admin', role: 'Administrator', department: 'Store Department' }), '/', 'Admin role always lands on the Admin dashboard');
assert.equal(dashboardNavigationItemFor('Admin').path, '/');
assert.equal(dashboardNavigationItemFor('Sales Department').path, '/sales-dashboard');
assert.equal(dashboardNavigationItemFor('Production Department'), null);
console.log('Sidebar malformed entries, missing paths, nested groups, multi-assignment routing and Admin navigation checks passed.');

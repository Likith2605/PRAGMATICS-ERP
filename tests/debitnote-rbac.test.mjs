import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const memory = new Map();
globalThis.localStorage = {
  getItem: (key) => memory.get(String(key)) ?? null,
  setItem: (key, value) => memory.set(String(key), String(value)),
  removeItem: (key) => memory.delete(String(key)),
  clear: () => memory.clear()
};

const { getPermissionSet } = await import('../src/utils/permissions.js');
const rolePermission = (roleKey, department, permission) => {
  localStorage.setItem('erp_auth', JSON.stringify({ isLoggedIn: true, roleKey, department }));
  const permissions = getPermissionSet();
  return permissions.includes('*') || permissions.includes(permission);
};

for (const role of [
  ['production_manager', 'Production Department'],
  ['production_employee', 'Production Department']
]) {
  assert.equal(rolePermission(...role, 'debitnote.view'), false, `${role[0]} cannot view Debit Notes`);
  assert.equal(rolePermission(...role, 'production.qc.view'), true, `${role[0]} retains QC access`);
}

for (const role of [
  ['purchase_manager', 'Purchase Department'],
  ['purchase_employee', 'Purchase Department'],
  ['store_manager', 'Store Department'],
  ['store_employee', 'Store Department']
]) {
  assert.equal(rolePermission(...role, 'debitnote.view'), true, `${role[0]} retains Debit Note viewing`);
}
assert.equal(rolePermission('purchase_manager', 'Purchase Department', 'debitnote.create'), true,
  'Purchase retains Debit Note creation');
assert.equal(rolePermission('purchase_manager', 'Purchase Department', 'production.qc.manage'), false,
  'Purchase does not need or receive Quality Check approval rights to create Debit Notes');
assert.equal(rolePermission('sales_employee', 'Sales Department', 'debitnote.create'), false,
  'Sales cannot create Debit Notes');
assert.equal(rolePermission('production_employee', 'Production Department', 'debitnote.create'), false,
  'Production cannot create Debit Notes');
assert.equal(rolePermission('store_manager', 'Store Department', 'receipt.create'), true,
  'Store retains its existing Material Receipt permission');
assert.equal(rolePermission('store_manager', 'Store Department', 'production.qc.manage'), false,
  'Store does not receive Quality Check approval rights');
assert.equal(rolePermission('administrator', 'Admin', 'debitnote.view'), true,
  'Admin retains full access');

const debitNotePage = readFileSync(new URL('../src/pages/DebitNotesPage.jsx', import.meta.url), 'utf8');
assert.match(debitNotePage, /createDebitNote,/);
assert.match(debitNotePage, /await createDebitNote\(payload, createToken\)/,
  'Debit Note form submits through its dedicated API service');
assert.doesNotMatch(debitNotePage, /saveQualityCheck|updateQualityCheck|approveQualityCheck/i,
  'Debit Note UI does not write or approve Quality Checks');
const debitNoteApi = readFileSync(new URL('../src/services/debitNoteApi.js', import.meta.url), 'utf8');
assert.match(debitNoteApi, /request\('\/debit-notes', \{ method: 'POST'/,
  'Debit Note create API posts only to the Debit Note endpoint');
assert.doesNotMatch(debitNoteApi, /qualityChecks|quality-checks|production\.qc\.manage/i,
  'Debit Note API service has no Quality Check write or permission dependency');
const debitNoteRoutes = readFileSync(new URL('../server/debitNoteRoutes.js', import.meta.url), 'utf8');
assert.match(debitNoteRoutes, /router\.post\('\/', requireWriteAccess[\s\S]*?authorize\(req, 'debitnote\.create'\)/,
  'Debit Note create route authorizes the Purchase permission');
assert.doesNotMatch(debitNoteRoutes, /production\.qc\.manage/,
  'Debit Note backend routes do not require Quality Check approval permission');
const syncStatusBar = readFileSync(new URL('../src/components/SyncStatusBar.jsx', import.meta.url), 'utf8');
assert.match(syncStatusBar, /Permission required\{permissionScope\}/,
  'Global sync errors identify Quality Check synchronization separately from page operations');

const sidebar = readFileSync(new URL('../src/components/Sidebar.jsx', import.meta.url), 'utf8');
const productionGroup = sidebar.match(/label: 'Production & QC'[\s\S]*?\n  \] },/);
assert.ok(productionGroup, 'Production & QC navigation group exists');
assert.ok(!productionGroup[0].includes("label: 'Debit Notes'"), 'Production navigation omits Debit Notes');
assert.match(sidebar, /label: 'Purchase'[\s\S]*?label: 'Debit Notes'/, 'Purchase navigation retains Debit Notes');
assert.match(sidebar, /label: 'Store'[\s\S]*?label: 'Debit Notes'/, 'Store navigation retains Debit Notes');

const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
assert.match(app, /const DebitNotesAccessDenied = \(\) =>/);
assert.match(app, /path="\/debit-notes"\s+element=\{hasAnyPermission\('debitnote\.view'\) \? <DebitNotesPage \/> : <DebitNotesAccessDenied \/>\}/,
  'direct Debit Notes URL renders an Access Denied page without view permission');

console.log('Debit Note RBAC checks passed for Production, Purchase, Store, Admin, sidebar, and direct route access.');

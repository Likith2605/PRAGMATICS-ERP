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
assert.equal(rolePermission('store_manager', 'Store Department', 'debitnote.create'), true,
  'Store Manager can create Debit Notes');
assert.equal(rolePermission('store_employee', 'Store Department', 'debitnote.create'), false,
  'Store Employee needs an explicit debitnote.create assignment');
assert.equal(rolePermission('store_manager', 'Store Department', 'receipt.create'), true,
  'Store retains its existing Material Receipt permission');
assert.equal(rolePermission('store_manager', 'Store Department', 'production.qc.manage'), false,
  'Store does not receive Quality Check approval rights');
assert.equal(rolePermission('administrator', 'Admin', 'debitnote.view'), true,
  'Admin retains full access');

const debitNotePage = readFileSync(new URL('../src/pages/DebitNotesPage.jsx', import.meta.url), 'utf8');
assert.match(debitNotePage, /createDebitNote,/);
const candidateTable = debitNotePage.match(/className="history-table debit-note-candidates-table"[\s\S]*?<\/table>/)?.[0];
assert.ok(candidateTable, 'Rejections Awaiting Debit Note has its own compact table');
assert.match(candidateTable, /<th>Rejected Qty<\/th>[\s\S]*?<th>Action<\/th>/);
assert.doesNotMatch(candidateTable, /Material \/ Lot|Previously Debited|Draft Reserved|<th>Available<\/th>|Eligibility/);
assert.match(candidateTable, /num\(line\.rejectedQty\)/, 'The table continues to show rejected quantity');
assert.match(candidateTable, /line\.remainingQty > 0/, 'Create action remains gated by available rejected quantity');
assert.match(debitNotePage, /await createDebitNote\(payload, createToken\)/,
  'Debit Note form submits through its dedicated API service');
assert.match(debitNotePage, /window\.prompt\(`Admin approval remarks for \$\{note\.debitNoteNumber\}/,
  'Admin approval captures remarks before recording the decision');
assert.match(debitNotePage, /confirmation && !window\.confirm\(confirmation\)/,
  'Admin approval and rejection require user confirmation');
assert.doesNotMatch(debitNotePage, /saveQualityCheck|updateQualityCheck|approveQualityCheck/i,
  'Debit Note UI does not write or approve Quality Checks');
const debitNoteApi = readFileSync(new URL('../src/services/debitNoteApi.js', import.meta.url), 'utf8');
assert.match(debitNoteApi, /request\('\/debit-notes', \{ method: 'POST'/,
  'Debit Note create API posts only to the Debit Note endpoint');
assert.match(debitNoteApi, /admin-approval-pending/,
  'Admin dashboard loads the dedicated PostgreSQL pending-approval endpoint');
assert.doesNotMatch(debitNoteApi, /qualityChecks|quality-checks|production\.qc\.manage/i,
  'Debit Note API service has no Quality Check write or permission dependency');
const dashboard = readFileSync(new URL('../src/pages/DashboardPage.jsx', import.meta.url), 'utf8');
assert.ok(dashboard.indexOf('Vendor Quotations Awaiting Approval') < dashboard.indexOf('Debit Notes Awaiting Approval'),
  'Debit Note approvals appear beneath Vendor Quotation approvals');
assert.match(dashboard, /getCurrentDepartment\(\) === 'Admin' && hasPermission\('debitnote\.admin_approve'\)/,
  'The dashboard section is limited to Admin users with Debit Note approval permission');
assert.match(dashboard, /listDebitNotesAwaitingAdminApproval\(\)/,
  'Pending Debit Notes are fetched dynamically from the backend');
assert.match(dashboard, /openDebitNote: note\.debitNoteNumber/,
  'The View Debit Note action opens the selected existing record');
const debitNoteRoutes = readFileSync(new URL('../server/debitNoteRoutes.js', import.meta.url), 'utf8');
assert.match(debitNoteRoutes, /router\.get\('\/admin-approval-pending', requireDebitNoteAdminApproval/);
assert.match(debitNoteRoutes, /status=\$1 ORDER BY debit_note_date DESC,debit_note_number DESC[\s\S]*DN_STATUS\.ADMIN_REVIEW/,
  'The pending endpoint reads only Admin Approval statuses from PostgreSQL');
assert.match(debitNoteRoutes, /permission: 'debitnote\.admin_approve'/,
  'Backend approval transitions require the Admin approval permission');
assert.match(debitNoteRoutes, /if \(action === 'REJECT' && current\.status === DN_STATUS\.ADMIN_REVIEW\) \{\s*authorizeAdminApproval\(req\)/,
  'Rejecting a Debit Note awaiting Admin approval is Admin-only');
assert.match(debitNoteRoutes, /Admin approval remarks are required/);
assert.match(debitNoteRoutes, /auditDebitNote\(client, req, number, transition\.action, current\.payload, note, approvalRemarks\)/,
  'Admin approval remarks are saved to the existing Debit Note audit history');
assert.match(debitNoteRoutes, /router\.post\('\/', requireWriteAccess[\s\S]*?authorize\(req, 'debitnote\.create'\)/,
  'Debit Note create route authorizes the Purchase permission');
assert.doesNotMatch(debitNoteRoutes, /production\.qc\.manage/,
  'Debit Note backend routes do not require Quality Check approval permission');
const syncStatusBar = readFileSync(new URL('../src/components/SyncStatusBar.jsx', import.meta.url), 'utf8');
assert.match(syncStatusBar, /Permission required\{permissionToast\.scope\}/,
  'Global sync errors identify Quality Check synchronization separately from page operations');

const sidebar = readFileSync(new URL('../src/components/Sidebar.jsx', import.meta.url), 'utf8');
const productionGroup = sidebar.match(/label: 'Production & QC'[\s\S]*?\n  \] },/);
assert.ok(productionGroup, 'Production & QC navigation group exists');
assert.ok(!productionGroup[0].includes("label: 'Debit Notes'"), 'Production navigation omits Debit Notes');
assert.match(sidebar, /label: 'Purchase'[\s\S]*?label: 'Debit Notes'/, 'Purchase navigation retains Debit Notes');
assert.match(sidebar, /label: 'Store'[\s\S]*?label: 'Debit Notes'/, 'Store navigation retains Debit Notes');

const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
assert.match(app, /const DebitNotesAccessDenied = \(\) =>/);
assert.match(app, /path="\/debit-notes"\s+element=\{hasAnyPermission\(\['debitnote\.view', 'debitnote\.admin_approve'\]\) \? <DebitNotesPage \/> : <DebitNotesAccessDenied \/>\}/,
  'direct Debit Notes URL requires view or Admin approval permission');

console.log('Debit Note RBAC checks passed for Production, Purchase, Store, Admin, sidebar, and direct route access.');

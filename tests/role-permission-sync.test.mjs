import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ALLOWED_PERMISSION_KEYS, hasPermissionForRole, normalizeEmployeeAssignments, permissionsForRole } from '../server/departmentAccess.js';
import { permissionAssignmentKey, stableDepartmentId, stableRoleId } from '../shared/roleIdentity.js';
import {
  STORE_MANAGER_PERMISSION_MATRIX,
  STORE_MANAGER_REQUIRED_READ_PERMISSIONS
} from '../shared/storeRolePermissions.js';

const departments = [{ id: 'dept-sales-v2', name: 'Sales Department' }, { id: 'dept-store-v2', name: 'Store Department' }];
const roles = [
  { id: 'role-sales-custom', departmentId: 'dept-sales-v2', department: 'Sales Department', roleKey: 'custom_operator', name: 'Sales Operator' },
  { id: 'role-store-custom', departmentId: 'dept-store-v2', department: 'Store Department', roleKey: 'custom_operator', name: 'Store Operator' }
];
const salesDeptId = stableDepartmentId('Sales Department', departments);
const storeDeptId = stableDepartmentId('Store Department', departments);
const salesRoleId = stableRoleId('Sales Department', 'custom_operator', roles, departments);
const storeRoleId = stableRoleId('Store Department', 'custom_operator', roles, departments);

assert.equal(salesDeptId, 'dept-sales-v2');
assert.equal(salesRoleId, 'role-sales-custom');
assert.notEqual(permissionAssignmentKey(salesDeptId, salesRoleId), permissionAssignmentKey(storeDeptId, storeRoleId), 'role permissions stay scoped to department IDs and role IDs');
assert.deepEqual(permissionsForRole('custom_operator'), [], 'unconfigured custom roles grant no permissions');
assert.equal(hasPermissionForRole('custom_operator', 'sales.quotation', ['sales.quotation']), true, 'saved custom permissions are enforced by the server helper');
assert.equal(hasPermissionForRole('custom_operator', 'inventory.adjust', ['sales.quotation']), false, 'custom permission overrides do not leak across modules');
assert.ok(ALLOWED_PERMISSION_KEYS.includes('sales.quotation'));
assert.ok(ALLOWED_PERMISSION_KEYS.includes('inventory.adjust'));
assert.ok(ALLOWED_PERMISSION_KEYS.includes('inventory.item.lookup'));
assert.equal(hasPermissionForRole('sales_employee', 'sales.quotation'), true, 'built-in permission defaults remain available');
for (const roleKey of ['sales_manager', 'sales_employee', 'sales_executive']) {
  assert.equal(hasPermissionForRole(roleKey, 'inventory.item.lookup'), true, `${roleKey} can perform the read-only item lookup`);
  assert.equal(hasPermissionForRole(roleKey, 'inventory.view'), false, `${roleKey} does not gain general Inventory access`);
}
for (const roleKey of ['production_manager', 'production_employee']) {
  assert.equal(hasPermissionForRole(roleKey, 'inventory.item.lookup'), true, `${roleKey} can perform the read-only item lookup`);
  assert.equal(hasPermissionForRole(roleKey, 'inventory.view'), false, `${roleKey} does not gain general Inventory access`);
  assert.equal(hasPermissionForRole(roleKey, 'production.requirement.manage'), true, `${roleKey} can manage Production Item Requirements`);
  for (const permission of ['material_request.view', 'material_request.create', 'material_request.edit', 'material_request.submit']) {
    assert.equal(hasPermissionForRole(roleKey, permission), true, `${roleKey} has ${permission} for the Production request workflow`);
  }
  assert.equal(hasPermissionForRole(roleKey, 'material_request.approve'), false, `${roleKey} cannot approve Store requests`);
}
assert.equal(hasPermissionForRole('production_manager', ['inventory.view', 'purchase_request.view', 'material_request.view']), true,
  'Production Manager may read UOMs through any matching master read permission');
assert.equal(hasPermissionForRole('sales_employee', ['inventory.view', 'purchase_request.view', 'material_request.view']), false,
  'Sales Employee remains outside the UOM master read permissions');
for (const roleKey of ['production_manager', 'production_employee']) {
  assert.equal(hasPermissionForRole(roleKey, 'receipt.view'), true, `${roleKey} can read Store receipts for Quality workflows`);
  assert.equal(hasPermissionForRole(roleKey, 'receipt.create'), false, `${roleKey} cannot create Store receipts`);
  assert.equal(hasPermissionForRole(roleKey, 'purchase.order.receipt.view'), false, `${roleKey} cannot read Store-scoped Purchase Order data`);
}
for (const roleKey of ['store_manager', 'store_incharge', 'store_employee']) {
  assert.equal(hasPermissionForRole(roleKey, 'delivery.sales_order.lookup'), true, `${roleKey} can read Sales Orders for Delivery Challans`);
  assert.equal(hasPermissionForRole(roleKey, 'delivery.invoice.lookup'), true, `${roleKey} can read Customer Invoices for Delivery Challans`);
  assert.equal(hasPermissionForRole(roleKey, 'sales_order.view'), false, `${roleKey} does not gain the general Sales Order page permission`);
  assert.equal(hasPermissionForRole(roleKey, 'invoice.view'), false, `${roleKey} does not gain the general Customer Invoice page permission`);
  assert.equal(hasPermissionForRole(roleKey, 'sales.customer_order'), false, `${roleKey} cannot create or edit Sales Orders`);
  assert.equal(hasPermissionForRole(roleKey, 'purchase.order.receipt.view'), true, `${roleKey} can read Purchase Orders needed for receipt tracking`);
  assert.equal(hasPermissionForRole(roleKey, 'purchase.order'), false, `${roleKey} cannot create or manage Purchase Orders`);
  assert.equal(hasPermissionForRole(roleKey, 'receipt.create'), true, `${roleKey} can create Store receipts and pending QC records`);
}
for (const permission of STORE_MANAGER_PERMISSION_MATRIX) {
  assert.equal(hasPermissionForRole('store_manager', permission, []), true, `Store Manager retains required Store permission ${permission} even with a sparse override`);
}
for (const roleKey of ['store_manager', 'store_incharge', 'store_employee']) {
  assert.equal(hasPermissionForRole(roleKey, 'material_request.submit'), true, `${roleKey} retains explicit request submission permission`);
}
assert.equal(hasPermissionForRole('store_manager', 'material_request.approve'), true, 'Store Manager may review Material Requests');
assert.equal(hasPermissionForRole('store_employee', 'material_request.approve'), false, 'Store Employee cannot approve Material Requests');
for (const permission of STORE_MANAGER_REQUIRED_READ_PERMISSIONS) {
  assert.ok(STORE_MANAGER_PERMISSION_MATRIX.includes(permission), `Store Manager matrix includes required read permission ${permission}`);
}
assert.equal(hasPermissionForRole('store_manager', 'delivery.sales_order.lookup', []), true, 'Store Manager can read Sales Orders required for Delivery Challans');
assert.equal(hasPermissionForRole('store_manager', 'sales.customer_order', []), false, 'Store Manager cannot create or edit Sales Orders');
assert.equal(hasPermissionForRole('store_manager', 'purchase.order', []), false, 'Store Manager does not inherit Purchase Order write access');
assert.equal(hasPermissionForRole('store_manager', 'purchase.supplier_invoice', []), false, 'Store Manager does not inherit Purchase invoice access');
assert.equal(hasPermissionForRole('store_manager', 'delivery.invoice.lookup', []), true, 'Store Manager can read Customer Invoices required for Delivery Challans');
assert.equal(hasPermissionForRole('store_manager', 'invoice.view', []), false, 'Store Manager does not gain the general Customer Invoice page permission');
assert.equal(hasPermissionForRole('store_manager', 'production.qc.manage', []), false, 'Store Manager does not inherit Quality approval access');
assert.equal(hasPermissionForRole('store_manager', 'production.requirement.manage', []), false, 'Store Manager does not inherit Production write access');
assert.equal(hasPermissionForRole('store_manager', 'job_card.create', []), false, 'Store Manager can read related Job Cards without creating them');
assert.equal(hasPermissionForRole('store_manager', 'job_card.view', []), true, 'Store Manager can read Job Cards needed by Store workflows');
assert.equal(hasPermissionForRole('store_manager', 'employee.manage', []), false, 'Store Manager does not inherit employee management');
assert.equal(hasPermissionForRole('store_manager', 'inventory.adjust', []), true, 'essential Store inventory operations survive sparse overrides');
assert.equal(hasPermissionForRole('store_manager', 'inventory.manage', []), true, 'Store Manager can manage Inventory Item Master records');
assert.equal(hasPermissionForRole('store_employee', 'inventory.manage'), false, 'Store Employee cannot delete Inventory Item Master records');
assert.equal(hasPermissionForRole('store_incharge', 'inventory.manage'), false, 'Store In-charge cannot delete Inventory Item Master records');
assert.equal(hasPermissionForRole('store_manager', 'inventory.adjust'), true, 'the existing built-in Store Manager inventory adjustment permission remains intact');
assert.equal(hasPermissionForRole('store_manager', 'material_request.create', []), true, 'Store Manager can create Store material requests');
assert.equal(hasPermissionForRole('store_manager', 'receipt.quality.manage', []), true, 'Store Manager can perform only the Store-assigned receipt quality workflow');

const staleStoreRole = normalizeEmployeeAssignments({
  departmentAssignments: [{ department: 'Store Department', role: 'Store Manager', roleKey: 'store-manager' }]
});
assert.equal(staleStoreRole[0]?.roleKey, 'store_manager', 'a stale role key is resolved from the valid selected department-role label');

const routes = await readFile(new URL('../server/departmentRoleCatalogRoutes.js', import.meta.url), 'utf8');
const auth = await readFile(new URL('../server/auth.js', import.meta.url), 'utf8');
const employeeMaster = await readFile(new URL('../src/pages/EmployeeMasterPage.jsx', import.meta.url), 'utf8');
const permissions = await readFile(new URL('../src/utils/permissions.js', import.meta.url), 'utf8');
const stateRoutes = await readFile(new URL('../server/erpStateRoutes.js', import.meta.url), 'utf8');
const masterRoutes = await readFile(new URL('../server/masterRoutes.js', import.meta.url), 'utf8');
const inventoryRoutes = await readFile(new URL('../server/inventoryRoutes.js', import.meta.url), 'utf8');
const storeRoutes = await readFile(new URL('../server/storeRoutes.js', import.meta.url), 'utf8');
const productionMaterialRequestsPage = await readFile(new URL('../src/pages/ProductionMaterialRequestsPage.jsx', import.meta.url), 'utf8');
const storeIssuesPage = await readFile(new URL('../src/pages/StoreIssuesPage.jsx', import.meta.url), 'utf8');
const productionRoutes = await readFile(new URL('../server/productionRoutes.js', import.meta.url), 'utf8');
const procurementRoutes = await readFile(new URL('../server/procurementIntakeRoutes.js', import.meta.url), 'utf8');
const app = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
const sidebar = await readFile(new URL('../src/components/Sidebar.jsx', import.meta.url), 'utf8');
const workflowDashboard = await readFile(new URL('../src/pages/WorkflowDashboardPage.jsx', import.meta.url), 'utf8');
const qualityCheckPage = await readFile(new URL('../src/pages/QualityCheckPage.jsx', import.meta.url), 'utf8');
const moduleRecordsRoutes = await readFile(new URL('../server/moduleRecordsRoutes.js', import.meta.url), 'utf8');
const recordsSync = await readFile(new URL('../src/services/recordsSync.js', import.meta.url), 'utf8');
const productionPermissionMigration = await readFile(new URL('../migrations/074_production_job_card_read_permissions.sql', import.meta.url), 'utf8');
const itemRequirementPermissionMigration = await readFile(new URL('../migrations/094_production_item_requirement_permissions.sql', import.meta.url), 'utf8');
const syncStatusBar = await readFile(new URL('../src/components/SyncStatusBar.jsx', import.meta.url), 'utf8');
const syncStatusCss = await readFile(new URL('../src/styles/sync-status.css', import.meta.url), 'utf8');
const productionPage = await readFile(new URL('../src/pages/ProductionPage.jsx', import.meta.url), 'utf8');
const workflowService = await readFile(new URL('../src/utils/workflowService.js', import.meta.url), 'utf8');
const commercialReturnRoutes = await readFile(new URL('../server/commercialReturnRoutes.js', import.meta.url), 'utf8');
const materialReturnsPage = await readFile(new URL('../src/pages/MaterialReturnsPage.jsx', import.meta.url), 'utf8');
assert.match(routes, /router\.put\('\/role-permissions\/:departmentId\/:roleId', route/);
assert.match(routes, /ALLOWED_PERMISSION_KEYS\.includes\(permission\)/, 'permission endpoint validates supported permission keys');
assert.match(routes, /module: 'rolePermissions'/, 'role permission updates are audited');
assert.match(auth, /readDepartmentRoleCatalogs\(\)/, 'authentication reloads the PostgreSQL-backed catalogs and permissions');
assert.match(auth, /rolePermissions: assignment\.permissions/, 'selected department assignment carries its saved permissions');
assert.match(masterRoutes, /readDepartmentRoleCatalogs\(\)/, 'master reference dropdowns use the authoritative catalog store');
assert.match(masterRoutes, /hasPermissionForRole\(req\.user\.roleKey,\s*permissions\.flat\(\),\s*req\.user\.rolePermissions\)/, 'master GET guards accept any listed permission while honoring overrides');
assert.match(masterRoutes, /return requireDepartmentPermission\(\.\.\.permissions\)\(req,\s*res,\s*next\)/, 'master write guards retain last-permission enforcement');
assert.doesNotMatch(masterRoutes, /SELECT data FROM erp_state WHERE storage_key='departmentCatalog'/, 'master references do not read stale generic department catalogs');
assert.ok(app.includes('if (error?.status === 403) return;'), 'permission-denied master loads do not raise the global error banner');
const departmentSwitchStart = app.indexOf('const handleDepartmentChange');
const departmentSwitchEnd = app.indexOf('const handleDepartmentSelect', departmentSwitchStart);
const departmentSwitch = app.slice(departmentSwitchStart, departmentSwitchEnd);
assert.match(departmentSwitch, /setMasterDataError\(''\)/, 'a successful department switch clears a stale master error');
assert.match(departmentSwitch, /setAuth\(nextAuth\);[\s\S]*if \(hasPermission\('inventory\.view'\)\)[\s\S]*await Promise\.all\(\[hydrateInventoryItemAuthority\(\), hydrateInventoryBatchAuthority\(\)\]\)[\s\S]*clearInventoryAuthorityCache\(\)[\s\S]*erp-department-changed/,
  'department switch hydrates Inventory for authorized roles and clears its cache otherwise before broadcasting the change');
assert.doesNotMatch(stateRoutes, /router\.(?:get|put|delete|use)\(['"]\/state\/rolePermissions\b/, 'legacy scoped permission endpoints are removed');
assert.match(stateRoutes, /Whole-catalog replacement is disabled\. Use the versioned \/api\/organization-catalogs record API\./, 'generic state sync cannot bypass the versioned catalog API');
assert.doesNotMatch(permissions, /localStorage\.getItem\('rolePermissions'\)/, 'client authorization does not fall back to stale localStorage permissions');
assert.match(employeeMaster, /saveRolePermissions\(/, 'Employee Master provides an Admin permission save flow');
assert.match(inventoryRoutes, /router\.get\('\/items', allowRead/, 'Inventory list reads use the same explicit read policy as other inventory APIs');
assert.match(inventoryRoutes, /router\.get\('\/availability', allowAvailabilityRead/, 'scoped inventory availability has its dedicated route');
assert.match(inventoryRoutes, /'inventory\.view', 'store\.module', 'material_request\.view', 'indent\.view', 'production\.requirement\.manage'/,
  'availability authorization accepts any of the listed role permissions');
assert.match(inventoryRoutes, /router\.get\('\/item-lookup', allowItemLookup/, 'cross-department item selection uses its narrow read-only permission');
assert.match(inventoryRoutes, /inventory\.item\.lookup/, 'Sales and Production lookup permission is checked by the Inventory API');
assert.match(inventoryRoutes, /router\.delete\('\/items\/:itemCode', requireInventoryManagement/, 'Store Manager item deletion requires the dedicated management permission');
assert.match(inventoryRoutes, /router\.get\('\/items\/:itemCode', allowRead/, 'Inventory details use the explicit read policy');
assert.match(inventoryRoutes, /router\.get\('\/valuation', allowRead/, 'Inventory valuation reads require Inventory permission');
assert.match(inventoryRoutes, /router\.get\('\/lots', allowRead/, 'Shelf-life and expiry reads require Inventory permission');
assert.doesNotMatch(inventoryRoutes, /rolePermissions\s*\|\|\s*\[\]/, 'missing scoped overrides fall back to built-in Inventory role permissions');
assert.doesNotMatch(storeRoutes, /rolePermissions\s*\|\|\s*\[\]/, 'missing scoped overrides fall back to built-in Store role permissions');
assert.match(storeRoutes, /router\.post\('\/requests\/:mrNumber\/submit', requirePermission\('material_request\.submit'\)/,
  'Material Request submission has its dedicated permission guard');
assert.match(storeRoutes, /router\.post\('\/requests\/:mrNumber\/approve', requirePermission\('material_request\.approve'\)/,
  'Material Request approval has its dedicated Store permission guard');
assert.match(storeRoutes, /router\.post\('\/requests\/:mrNumber\/reject', requirePermission\('material_issue\.confirm'\)/,
  'Material Request rejection uses the Store review permission');
assert.match(storeRoutes, /Production may edit only its own Draft Material Requests/,
  'Production edits are restricted to its own Draft requests');
assert.match(storeRoutes, /INSERT INTO erp_notifications[\s\S]*material-request-submit:/,
  'request submission creates a deduplicated Store notification in the transaction');
assert.match(productionMaterialRequestsPage, /createServerMaterialRequest\(\{ \.\.\.form, items: ready, status: 'Draft' \}\)/,
  'Production submit flow creates a Draft before invoking the submit transition');
assert.match(productionMaterialRequestsPage, /const canEditRequest = \(mr\)/,
  'Production edit controls are filtered to authorized request records');
assert.match(storeIssuesPage, /new URLSearchParams\(location\.search\)\.get\('tab'\) === 'pending'/,
  'Store submission notifications can open the Pending Requests tab directly');
assert.match(productionRoutes, /requirePermissions\(req, 'production\.requirement\.manage', 'production\.view', 'job_card\.view', 'store\.module'\)/, 'Store role can read Production Requirements without gaining write permissions');
assert.match(productionRoutes, /router\.get\('\/requirement-item-lookup'[\s\S]*requirePermissions\(req, 'production\.requirement\.manage'\)/, 'Item Requirements inventory search uses its scoped Production permission');
assert.match(procurementRoutes, /authorizePurchaseOrderRead[\s\S]*purchase\.order\.receipt\.view/, 'Store Purchase Order reads use a scoped read-only permission');
assert.match(procurementRoutes, /authorizePurchaseOrder = \(req\) => authorize\(req, \['purchase\.order'\]\)/, 'Purchase Order mutations retain the Purchase-only permission');
assert.match(app, /if \(hasPermission\('sales_order\.view'\)\)/, 'startup hydrates Sales Order authority only for roles allowed to read it');
assert.match(app, /hydrateAccessibleProductionAuthority/, 'login and refresh hydrate only permitted Production authority');
assert.doesNotMatch(app, /Promise\.all\(\[listJobCards\(\), listBoms\(\), listRequirements\(\)\]\)/, 'login does not request unauthorized Production endpoints');
assert.match(workflowDashboard, /loadDashboardSource\('Availability Checks', canRead\('sales_order\.view', 'store\.module'\)/, 'Dashboard skips availability checks for unrelated departments');
assert.match(workflowDashboard, /listProductionSalesOrderReferences/, 'Production Dashboard uses the scoped Sales Order reference API');
assert.match(productionRoutes, /router\.get\('\/inventory-availability'[\s\S]*requirePermissions\(req, 'production\.view'\)/, 'Production stock availability uses a read-only scoped API');
assert.match(productionRoutes, /router\.get\('\/sales-order-references'[\s\S]*requirePermissions\(req, 'production\.view'\)/, 'Production Sales Order lookups use a scoped endpoint');
assert.match(productionRoutes, /router\.get\('\/sales-order-references\/:number'[\s\S]*requirePermissions\(req, 'production\.requirement\.manage'\)/, 'Item Requirements Sales Order detail lookup requires its scoped manage permission');
assert.match(productionRoutes, /router\.get\('\/customer-order-references'[\s\S]*requirePermissions\(req, 'production\.view'\)/, 'Production Customer PO lookups use a scoped endpoint');
assert.match(app, /path="\/production\/item-requirements" element={<Guard perm={\['production\.requirement\.manage', 'production\.view'\]}>/, 'Production roles can open Item Requirements');
assert.match(sidebar, /label: 'Item Requirements', path: '\/production\/item-requirements', perm: \['production\.requirement\.manage', 'production\.view'\]/, 'Item Requirements navigation matches its read-only route access');
assert.doesNotMatch(productionRoutes, /productionSalesOrderView[\s\S]*unitPrice/, 'Production Sales Order references omit pricing fields');
assert.doesNotMatch(productionRoutes, /productionCustomerOrderView[\s\S]*unitPrice/, 'Production Customer PO references omit pricing fields');
assert.match(productionPage, /listProductionSalesOrderReferences\(\), listProductionCustomerOrderReferences\(\)/, 'Production Job Cards load only scoped Sales and Customer PO references');
assert.doesNotMatch(productionPage, /getCustomerPurchaseOrders/, 'Production Job Cards do not call the Sales-only Customer PO API');
assert.match(workflowDashboard, /data\.loadErrors\.join\('; '\)/, 'dashboard reports individual data-source errors without hiding successful datasets');
assert.match(workflowDashboard, /loadDashboardSource\('Production Requirements', canRead\('production\.view', 'job_card\.view', 'store\.module'\)/, 'Purchase Dashboard skips unauthorized Production requirements');
assert.match(workflowDashboard, /loadDashboardSource\('Store Issues', canRead\('store\.module', 'material_issue\.view', 'production\.view'\)/, 'Purchase Dashboard skips unrelated Store issues');
assert.match(workflowService, /storeReceiptInspection[\s\S]*isStore\(\) && hasPermission\('receipt\.quality\.manage'\)/, 'Store quality permission is limited to receipt inspections');
assert.match(qualityCheckPage, /const canManageProductionQuality = hasPermission\('production\.qc\.manage'\)/, 'QC editing and report generation require Production Quality permission');
assert.doesNotMatch(qualityCheckPage, /canManageReceiptQuality/, 'Store receipt visibility does not grant QC result editing');
assert.match(await readFile(new URL('../server/materialReceiptRoutes.js', import.meta.url), 'utf8'), /router\.put\('\/material-receipts\/:id\/quality-check', async \(req, res\) => \{\s*authorize\(req, 'production\.qc\.manage'\)/, 'PostgreSQL QC result updates require production.qc.manage');
assert.match(moduleRecordsRoutes, /hasProductionQcManage\(req\) \|\| hasReceiptCreate\(req\)/, 'Store receipt.create is accepted only as the pending-QC record permission');
assert.match(moduleRecordsRoutes, /assertPendingQualityCheckWrite\(currentQc\.rows\[0\]\?\.data \|\| null, entry\.data\)/, 'Server limits Store QC record writes to pending status and unchanged approval fields');
assert.match(recordsSync, /hasPermission\('production\.qc\.manage'\) \|\| hasPermission\('receipt\.create'\)/, 'Client sync uses the same Store pending-QC permission alternative');
assert.match(recordsSync, /accessSkipped:\s*true[\s\S]*permissionDenied:\s*false[\s\S]*lastError:\s*null/, 'roles without broad Inventory read skip that module without a permission alert');
assert.doesNotMatch(recordsSync, /Not synchronized for the selected department role/, 'expected role-based module skips are not surfaced as synchronization failures');
assert.match(recordsSync, /if \(!canWriteModule\(key\) \|\| permissionDeniedKeys\.has\(key\)\) continue/, 'Unload flush respects module write permissions and terminal denials');
assert.match(productionPermissionMigration, /role\.role_key IN \('production_manager', 'production_employee'\)/, 'the migration only repairs the two built-in Production roles');
assert.match(itemRequirementPermissionMigration, /role\.role_key IN \('production_manager', 'production_employee'\)/, 'the Item Requirements migration only updates built-in Production roles');
assert.match(itemRequirementPermissionMigration, /'production\.requirement\.manage'/, 'the Item Requirements migration grants the exact required permission');
assert.doesNotMatch(itemRequirementPermissionMigration, /'inventory\.view'|'inventory\.manage'|'settings\.view'|'admin\./, 'the Item Requirements migration grants no unrelated Inventory or Admin permissions');
for (const permission of ['production.view', 'job_card.view', 'material_request.view', 'material_issue.view', 'indent.view', 'inventory.item.lookup']) {
  assert.ok(productionPermissionMigration.includes(`'${permission}'`), `the migration restores scoped read permission ${permission}`);
}
assert.doesNotMatch(productionPermissionMigration, /'inventory\.view'|'inventory\.adjust'|'inventory\.manage'|'inventory\.transaction/, 'the migration does not grant broad Inventory or write permissions');
assert.match(syncStatusBar, /role="alert"[\s\S]*Permission required\{permissionToast\.scope\}:[\s\S]*permissionToast\.message/, 'Permission failures display a visible toast with the server permission message and sync scope');
assert.match(syncStatusBar, /window\.setTimeout\(\(\) => \{[\s\S]*setPermissionToast\(null\)[\s\S]*\}, 6500\)/, 'Permission toast dismisses itself after a short delay');
assert.match(syncStatusBar, /aria-label="Dismiss permission notification"/, 'Permission toast includes an accessible dismiss control');
assert.match(syncStatusCss, /\.sync-status__permission\s*\{[^}]*position:\s*fixed;[^}]*top:\s*16px;[^}]*pointer-events:\s*none;/,
  'Permission toast is positioned in the notification area and does not intercept outside clicks');
assert.match(syncStatusCss, /\.sync-status__permission-dismiss\s*\{[^}]*pointer-events:\s*auto;/,
  'Only the dismiss control accepts pointer events inside the toast');
assert.match(inventoryRoutes, /router\.get\('\/items', allowRead/, 'Production stock reads do not depend on broad Inventory access');
assert.match(commercialReturnRoutes, /returnScopePermission[\s\S]*invoice\.view[\s\S]*purchase\.supplier_invoice/, 'Sales and Purchase returns remain department-scoped');
assert.match(materialReturnsPage, /canViewSalesReturns \? listSalesReturns\(\) : Promise\.resolve\(\[\]\)/, 'Store Returns does not fetch unauthorized Sales records');
assert.match(materialReturnsPage, /canViewPurchaseReturns \? listPurchaseReturns\(\) : Promise\.resolve\(\[\]\)/, 'Store Returns does not fetch unauthorized Purchase records');

const storage = new Map([
  ['erp_auth', JSON.stringify({
    isLoggedIn: true,
    roleKey: 'custom_operator',
    role: 'Sales Operator',
    activeDepartment: 'Sales Department',
    assignments: [{ department: 'Sales Department', role: 'Sales Operator', roleKey: 'custom_operator' }]
  })],
  ['rolePermissions', JSON.stringify([{ departmentId: 'stale-dept', roleId: 'stale-role', permissions: ['inventory.adjust'] }])]
]);
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: (key) => storage.delete(key)
};
const { hasPermission: hasClientPermission, ROLE_PERMISSIONS: clientRolePermissions } = await import('../src/utils/permissions.js');
assert.deepEqual(clientRolePermissions.store_manager, STORE_MANAGER_PERMISSION_MATRIX, 'frontend and backend share one Store Manager permission matrix');
assert.equal(hasClientPermission('inventory.adjust'), false, 'stale localStorage permission records are ignored');
storage.set('erp_auth', JSON.stringify({
  isLoggedIn: true,
  roleKey: 'store_manager',
  role: 'Store Manager',
  department: 'Store Department',
  activeDepartment: 'Store Department',
  assignments: [{ department: 'Store Department', role: 'Store Manager', roleKey: 'store_manager', permissions: [] }]
}));
for (const permission of STORE_MANAGER_PERMISSION_MATRIX) {
  assert.equal(hasClientPermission(permission), true, `frontend recognizes Store Manager permission ${permission} with a sparse catalog override`);
}
assert.equal(hasClientPermission('delivery.sales_order.lookup'), true, 'frontend exposes scoped Sales Order lookup for Delivery Challans');
assert.equal(hasClientPermission('delivery.invoice.lookup'), true, 'frontend exposes scoped Customer Invoice lookup for Delivery Challans');
assert.equal(hasClientPermission('sales_order.view'), false, 'frontend keeps the general Sales Order page unavailable to Store Manager');
assert.equal(hasClientPermission('invoice.view'), false, 'frontend keeps the general Customer Invoice page unavailable to Store Manager');
assert.equal(hasClientPermission('sales.customer_order'), false, 'frontend does not expose Sales Order write access to Store Manager');
assert.equal(hasClientPermission('purchase.order'), false, 'frontend does not expose Purchase Order authority to Store Manager');
assert.equal(hasClientPermission('production.qc.manage'), false, 'frontend does not expose Production Quality approval to Store Manager');
assert.equal(hasClientPermission('inventory.adjust'), true, 'frontend recognizes Store Manager inventory operations');
assert.equal(hasClientPermission('inventory.manage'), true, 'frontend exposes Inventory item deletion only to Store Manager');
storage.set('erp_auth', JSON.stringify({
  isLoggedIn: true,
  roleKey: 'production_employee',
  role: 'Production Employee',
  department: 'Production Department',
  activeDepartment: 'Production Department',
  assignments: [{ department: 'Production Department', role: 'Production Employee', roleKey: 'production_employee' }]
}));
assert.equal(hasClientPermission('receipt.view'), true, 'frontend allows Production to read receipt status without receipt write permission');
assert.equal(hasClientPermission('receipt.create'), false, 'frontend keeps receipt creation Store-only');
assert.equal(hasClientPermission('inventory.view'), false, 'frontend does not expose Inventory management pages to Production');
assert.equal(hasClientPermission('inventory.item.lookup'), true, 'frontend permits Production item lookup without Inventory management');
assert.equal(hasClientPermission('production.requirement.manage'), true, 'frontend permits Production Employees to manage Item Requirements');
assert.equal(hasClientPermission('job_card.view'), true, 'frontend permits Production to read Job Card materials');
storage.set('erp_auth', JSON.stringify({
  isLoggedIn: true,
  roleKey: 'sales_employee',
  role: 'Sales Employee',
  department: 'Sales Department',
  activeDepartment: 'Sales Department',
  assignments: [{ department: 'Sales Department', role: 'Sales Employee', roleKey: 'sales_employee' }]
}));
assert.equal(hasClientPermission('inventory.item.lookup'), true, 'frontend permits Sales item lookup for quotations');
assert.equal(hasClientPermission('inventory.view'), false, 'frontend does not grant Sales general Inventory access');
for (const roleKey of ['sales_manager', 'sales_executive']) {
  storage.set('erp_auth', JSON.stringify({
    isLoggedIn: true,
    roleKey,
    department: 'Sales Department',
    activeDepartment: 'Sales Department',
    assignments: [{ department: 'Sales Department', role: roleKey, roleKey }]
  }));
  assert.equal(hasClientPermission('inventory.view'), false, `frontend does not grant ${roleKey} general Inventory access`);
  assert.equal(hasClientPermission('inventory.item.lookup'), true, `frontend preserves ${roleKey} item lookup access`);
}

storage.set('erp_auth', JSON.stringify({
  isLoggedIn: true,
  roleKey: 'production_employee',
  role: 'Production Employee',
  department: 'Production Department',
  activeDepartment: 'Production Department',
  assignments: [{ department: 'Production Department', role: 'Production Employee', roleKey: 'production_employee' }]
}));
globalThis.CustomEvent = class CustomEvent {
  constructor(type, options = {}) { this.type = type; this.detail = options.detail; }
};
const syncEvents = [];
globalThis.window = { dispatchEvent: (event) => { syncEvents.push(event); return true; } };
const { pullRecordsFromServer, getRecordsStatus } = await import('../src/services/recordsSync.js');
await pullRecordsFromServer(['inventoryItems']);
const inventorySyncStatus = getRecordsStatus('inventoryItems');
assert.equal(inventorySyncStatus.accessSkipped, true, 'Production intentionally skips unrestricted Inventory record synchronization');
assert.equal(inventorySyncStatus.permissionDenied, false, 'expected Inventory skip does not mark the role unauthorized');
assert.equal(inventorySyncStatus.lastError, null, 'expected Inventory skip does not leave a sync error');
assert.equal(syncEvents.some((event) => event.detail?.permissionDenied === true), false, 'expected Inventory skip emits no permission-denied event');

const vendorFollowupPermissions = [
  'purchase_request.view',
  'vendor_enquiry.create',
  'indent.view',
  'vendor_quotation.revision',
  'vendor_quotation.revision.request',
  'vendor_quotation.revision.submit',
  'vendor_enquiry.followup.create',
  'procurement.document.view',
  'procurement.document.upload'
];
for (const roleKey of ['purchase_manager', 'purchase_employee']) {
  for (const permission of vendorFollowupPermissions) {
    assert.ok(clientRolePermissions[roleKey].includes(permission), `${roleKey} defaults include ${permission}`);
  }
  assert.equal(clientRolePermissions[roleKey].includes('vendor_quotation.approve'), false, `${roleKey} defaults do not include Vendor Quotation approval`);
}

storage.set('erp_auth', JSON.stringify({
  isLoggedIn: true,
  roleKey: 'sales_employee',
  department: 'Sales Department',
  activeDepartment: 'Sales Department',
  assignments: [
    { department: 'Sales Department', role: 'Sales Employee', roleKey: 'sales_employee', permissions: ['sales.quotation'] },
    { department: 'Purchase Department', role: 'Purchase Employee', roleKey: 'purchase_employee', permissions: vendorFollowupPermissions }
  ]
}));
assert.equal(hasClientPermission('vendor_quotation.revision.request'), false, 'Sales selection does not inherit Purchase revision permission');
storage.set('erp_auth', JSON.stringify({
  isLoggedIn: true,
  roleKey: 'sales_employee',
  department: 'Sales Department',
  activeDepartment: 'Purchase Department',
  assignments: [
    { department: 'Sales Department', role: 'Sales Employee', roleKey: 'sales_employee', permissions: ['sales.quotation'] },
    { department: 'Purchase Department', role: 'Purchase Employee', roleKey: 'purchase_employee', permissions: vendorFollowupPermissions }
  ]
}));
assert.equal(hasClientPermission('vendor_quotation.revision.request'), true, 'Purchase selection applies the selected Purchase assignment permissions');
assert.equal(hasClientPermission('vendor_enquiry.followup.create'), true, 'Purchase selection permits alternate-vendor follow-up');
assert.equal(hasClientPermission('vendor_quotation.approve'), false, 'Purchase selection does not gain Vendor Quotation approval');

console.log('Department-scoped role permission synchronization checks passed.');

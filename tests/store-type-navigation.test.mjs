import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const [sidebar, app, regularDashboard, projectStore, consumablesDashboard, reports, api, server, devScript, projectApi, projectRoutes, projectMigration, purchaseOrderPage, workflowService, procurementRoutes, projectStoreCss, consumablesPage, consumablesCss] = await Promise.all([
  read('../src/components/Sidebar.jsx'),
  read('../src/App.jsx'),
  read('../src/pages/StoreDashboardPage.jsx'),
  read('../src/pages/ProjectStorePage.jsx'),
  read('../src/pages/ConsumablesStoreDashboardPage.jsx'),
  read('../src/pages/ConsumablesStoreReportsPage.jsx'),
  read('../src/services/consumablesApi.js'),
  read('../server.js'),
  read('../scripts/dev.js'),
  read('../src/services/projectStoreApi.js'),
  read('../server/projectStoreRoutes.js'),
  read('../migrations/111_project_store.sql'),
  read('../src/pages/PurchaseOrderPage.jsx'),
  read('../src/utils/workflowService.js'),
  read('../server/procurementIntakeRoutes.js'),
  read('../src/pages/project-store.css'),
  read('../src/pages/ConsumablesStorePage.jsx'),
  read('../src/pages/consumables-store.css')
]);

for (const storeType of ['Regular Store', 'Project Store', 'Consumables Store']) {
  assert.ok(sidebar.includes(`label: '${storeType}'`), `${storeType} has a separate sidebar group`);
}
assert.match(sidebar, /\{ label: 'Delivery Challan', path: '\/store\/delivery-challans', icon: Truck, perm: 'delivery\.view' \}/,
  'Delivery Challan remains a standalone Store-level link configuration');
assert.match(sidebar, /STORE_TYPES\.filter\(\(storeType\) => !Array\.isArray\(storeType\.items\)\)/,
  'Store-level links without child menus are kept separate from store types');
assert.match(sidebar, /\{standaloneStoreLinks\.map\(\(item\) => <MenuItem key=\{item\.path\} \{\.\.\.item\} sub \/>\)\}/,
  'Delivery Challan renders as a direct sibling of Regular, Project and Consumables Store');
assert.ok((sidebar.match(/label: 'Delivery Challan'/g) || []).length === 1,
  'only one Delivery Challan sidebar entry exists');
assert.match(app, /<Route path="\/store\/delivery-challans" element=\{<StoreTypeGuard perm="delivery\.view"><DeliveryChallanDepartmentGuard><DeliveryChallanPage \/><\/DeliveryChallanDepartmentGuard><\/StoreTypeGuard>\} \/>/,
  'the Store link reuses the existing guarded Delivery Challan page route');
for (const label of [
  'Dashboard', 'Inventory', 'Items to Review', 'Purchase Indents', 'Material Receipts',
  'Quality Inspection', 'Debit Notes', 'Store Issues', 'Material Returns',
  'Inventory Transactions', 'Stock Reports', 'Project-wise Inventory', 'Project Material Receipts',
  'Project Quality Inspection', 'Project Stock', 'Project Material Issues',
  'Project Stock Transactions', 'Project-wise Reports', 'Consumables Inventory',
  'Purchase Requests', 'Material Inward Register',
  'Material Outward Register', 'Stock Adjustment', 'Reorder Alerts', 'Stock Movement History', 'Reports'
]) {
  assert.ok(sidebar.includes(`label: '${label}'`), `sidebar retains the ${label} section`);
}
assert.match(sidebar, /nav-store-type-header[\s\S]*aria-expanded=\{typeIsOpen\}/,
  'each Store type can expand and collapse');
assert.match(sidebar, /storeType\.label === 'Regular Store' \|\| hasPermission\('store\.module'\)/,
  'Project and Consumables navigation requires the existing Store module permission');
assert.match(sidebar, /isPurchaseDept && \['Store', 'Maintenance', 'HR', 'Utilities'\]\.includes\(group\.label\)/,
  'Purchase Department visibility rules remain unchanged');
assert.match(sidebar, /filteredGroups\.filter\(\(group\) => \['Store', 'Utilities'\]\.includes\(group\.label\)\)/,
  'Store Department receives the nested Store menu');
assert.match(sidebar, /group\.label === 'Store' && isSalesDept\s*\?\s*LEGACY_SALES_STORE_ITEMS/,
  'Sales Department retains its existing flat Store links and legacy URLs');

for (const path of [
  '/store/regular/dashboard', '/store/regular/inventory', '/store/regular/stock-reports',
  '/store/project/:section', '/store/consumables/dashboard', '/store/consumables/reports',
  '/store/consumables/inventory', '/store/consumables/raise-request',
  '/store/consumables/requests', '/store/consumables/inward',
  '/store/consumables/inward/post',
  '/store/consumables/outward', '/store/consumables/adjustments',
  '/store/consumables/reorder-alerts', '/store/consumables/movements'
]) {
  assert.ok(app.includes(`path="${path}"`), `direct route exists for ${path}`);
}
assert.match(app, /<Route path="\/store" element=\{<Navigate to="\/inventory" replace \/>\} \/>/,
  'legacy Store route remains compatible');
assert.match(app, /<Route path="\/inventory\/consumables\/\*" element=\{<Guard perm="inventory\.view"><ConsumablesStorePage \/><\/Guard>\} \/>/,
  'legacy Consumables route remains compatible');
assert.match(app, /const ProjectStoreRoute = \(\) => \{[\s\S]*hasProductionIssueAccess = section === 'material-issues' && hasPermission\('material_issue\.view'\)/,
  'Project Store has dedicated Store and Production issue route permissions');
assert.match(sidebar, /path: '\/production\/project-material-issues', perm: 'material_issue\.view'/,
  'Production can navigate to project-linked issues with its existing read permission');
assert.match(sidebar, /path: '\/store\/project\/material-issues', perm: 'store\.module'/,
  'Project Store keeps its own material issues section');
assert.match(app, /<Route path="\/production\/project-material-issues" element=\{<Guard perm="material_issue\.view"><ProjectStorePage productionIssuesView \/>/,
  'Production & QC renders the project issues page in its restricted view');
assert.match(app, /if \(hasProjectStoreAccess \|\| hasProductionIssueAccess\) return <ProjectStorePage \/>/,
  'Project Store keeps the full material issuing and return interface');
assert.match(projectStore, /const canIssue = isStoreUser && hasPermission\('material_issue\.create'\) && !productionIssuesView/,
  'Production & QC cannot issue project material');
assert.match(projectStore, /const canReturn = isStoreUser && hasPermission\('material_return\.create'\) && !productionIssuesView/,
  'Production & QC cannot record project material returns');
assert.match(projectStore, /const canApproveRequests = isStoreUser && hasPermission\('material_issue\.confirm'\) && !productionIssuesView/,
  'Production & QC cannot approve and issue project material requests');
assert.match(projectStore, /<h2>Project Store Issue Register<\/h2>\{issueTable\(data\.issues \|\| \[\]\)\}/,
  'Project Store Issue Register remains available in both views');
assert.match(app, /const StoreTypeGuard = \(\{ perm, children \}\) => \{\s*if \(hasPermission\('store\.module'\) && hasAnyPermission\(perm\)\)/,
  'new Store type routes require module access and their feature permission');
assert.match(app, /<Route path="\/store\/regular\/inventory" element=\{<StoreTypeGuard perm="inventory\.view">/,
  'new Regular Store pages are gated by Store module access as well as inventory permission');

for (const api of ['listInventoryItems', 'listStockLedger', 'listMaterialReceiptsApi', 'listMaterialReceiptQualityChecksApi', 'listPurchaseOrders', 'getStoreIssues']) {
  assert.ok(regularDashboard.includes(api), `Regular Store dashboard loads ${api}`);
}
for (const apiMethod of [
  'getProjectStoreDashboard', 'listProjectStoreProjects', 'listProjectStorePurchaseOrders',
  'listProjectStoreBalances', 'listProjectStoreReceipts', 'createProjectStoreReceipt',
  'postProjectStoreReceiptQC', 'listProjectStoreIssues', 'createProjectStoreIssue',
  'getMyPendingProjectStoreIssues', 'acknowledgeProjectStoreIssue',
  'createProjectStoreReturn', 'createProjectStoreAdjustment',
  'listProjectStoreTransactions', 'getProjectStoreReports'
]) {
  assert.ok(projectStore.includes(apiMethod), `Project Store frontend uses ${apiMethod}`);
}
assert.match(projectStore, /Project ID[\s\S]*Project Name/,
  'Project Store displays actual project identifiers and names');
assert.match(projectStore, /ProjectIdAutocomplete/,
  'Project Store uses the existing searchable Project ID component');
assert.match(projectStore, /Project Stock Items/,
  'Project Store dashboard derives and displays project stock item count');
assert.match(projectStore, /Customer[\s\S]*Project Status[\s\S]*Action/,
  'Project Directory exposes Customer, Status and Action columns');
assert.match(projectStoreCss, /\.project-store-page \.form-grid/,
  'Project Store forms use scoped ERP-native grid styling');
assert.match(projectStoreCss, /\.project-store-page table th/,
  'Project Store tables use scoped ERP-native header styling');
assert.match(projectStore, /Project PO-wise Receipt Progress/,
  'Project Store exposes PO-wise receipt and QC progress');
assert.match(projectStore, /<th>Available<\/th><th>Issued<\/th><th>Returned<\/th>/,
  'Project Stock displays live available, issued and returned quantities');
assert.match(projectStore, /Project Material Issues[\s\S]*Job Card/,
  'Project Store issues are linked to Job Cards');
for (const apiMethod of [
  'getProjectStoreDashboard', 'listProjectStoreProjects', 'listProjectStorePurchaseOrders',
  'listProjectStoreBalances', 'listProjectStoreReceipts', 'createProjectStoreReceipt',
  'postProjectStoreReceiptQC', 'listProjectStoreIssues', 'listProjectStoreJobCards',
  'listProjectStoreEmployees', 'createProjectStoreIssue', 'getMyPendingProjectStoreIssues',
  'acknowledgeProjectStoreIssue', 'createProjectStoreReturn', 'createProjectStoreAdjustment',
  'listProjectStoreTransactions', 'getProjectStoreReports'
]) {
  assert.ok(projectApi.includes(`export const ${apiMethod}`), `Project Store API client exports ${apiMethod}`);
}
assert.match(projectRoutes, /router\.get\('\/material-requests', \(req,res,next\)[\s\S]*FROM store_material_requests WHERE store_type='PROJECT'/,
  'Project Store material requests are read from the live request table');
assert.doesNotMatch(projectRoutes, /project_store_material_requests/,
  'Project Store routes do not query a shadow request table');
assert.match(projectRoutes, /router\.post\('\/material-requests\/:requestNumber\/:action'/,
  'Project Store request actions use the request action route');
assert.match(projectRoutes, /router\.post\('\/receipts\/:receiptNumber\/rejections\/:lineNumber\/resolve'/,
  'Project Store rejection resolution uses the receipt route the frontend calls');
assert.match(projectRoutes, /router\.get\('\/employees', requireStorePermission\('material_issue\.create'\)/,
  'Project Store employee lookup is authenticated and permission-checked');
assert.match(server, /projectStore: hasGetRoute\(projectStoreRouter, '\/dashboard'\)[\s\S]*hasGetRoute\(projectStoreRouter, '\/employees'\)[\s\S]*hasPostRoute\(projectStoreRouter, '\/issues\/:issueNumber\/acknowledge'\)/,
  'backend health flags a stale process missing Project Store workflows');
assert.match(projectMigration, /CREATE TABLE IF NOT EXISTS project_store_balances[\s\S]*PRIMARY KEY\(project_id,item_code\)/,
  'Project Store maintains project-scoped stock balances');
assert.match(projectMigration, /FOREIGN KEY\(job_card_number,project_id\)[\s\S]*REFERENCES job_cards\(job_card_number,project_id\)/,
  'Project Store issue records enforce Job Card/project matching');
assert.match(purchaseOrderPage, /Store Destination \*/,
  'Purchase Order form exposes the mandatory Store Destination');
assert.match(purchaseOrderPage, /<option value="REGULAR_STORE">Regular Store<\/option>/,
  'Purchase Order Store Destination includes Regular Store');
assert.match(purchaseOrderPage, /<option value="PROJECT_STORE">Project Store<\/option>/,
  'Purchase Order Store Destination includes Project Store');
assert.match(workflowService, /storeDestination: overrides\.storeDestination/,
  'Purchase Order workflow preserves the selected Store Destination');
assert.match(procurementRoutes, /Store Destination must be Regular Store, Project Store or Consumables Store/,
  'Purchase Order backend validates the Store Destination');
assert.match(consumablesDashboard, /listConsumablesStock[\s\S]*listConsumablesRequests[\s\S]*listConsumablesMovements/,
  'Consumables dashboard uses the dedicated API client');
assert.match(api, /fetch\(`\/api\/consumables\/\$\{path\}`/,
  'Consumables pages call the PostgreSQL-backed API');
assert.match(reports, /getConsumablesInwardReport[\s\S]*getConsumablesOutwardDateReport/,
  'Consumables reports use existing inward and outward report endpoints');
assert.match(server, /consumablesStore: hasGetRoute\(consumablesRouter, '\/stock'\)[\s\S]*hasGetRoute\(consumablesRouter, '\/outward-reports\/:kind'\)/,
  'backend health reports whether the required Consumables routes are mounted');
assert.match(devScript, /'consumablesStore'/,
  'the ERP dev launcher rejects a stale backend missing Consumables routes');
assert.ok(app.includes('const ConsumablesStoreSectionRoute = () =>') &&
  app.includes("replace(/\\//g, '-')") &&
  app.includes('<ConsumablesStorePage section={activeSection} />'),
  'Consumables exact routes derive their own section and pass it to the existing component');
for (const section of ['inventory', 'raise-request', 'requests', 'inward-post', 'outward', 'adjustments', 'reorder-alerts', 'movements']) {
  assert.ok(consumablesPage.includes(`section === '${section}'`), `Consumables component renders the ${section} section`);
}
assert.match(consumablesPage, /section === 'inward'[\s\S]*renderInward/,
  'Consumables Inward route renders its own register');
assert.match(consumablesCss, /\.consumables-store-page \.consumables-form/,
  'Consumables forms use scoped ERP-native styling');
assert.match(consumablesCss, /\.consumables-store-page table th/,
  'Consumables tables use scoped ERP-native styling');

console.log('Store type navigation and routing tests passed.');

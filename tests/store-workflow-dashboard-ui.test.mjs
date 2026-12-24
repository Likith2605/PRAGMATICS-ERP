import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dashboard = readFileSync(path.join(root, 'src/pages/WorkflowDashboardPage.jsx'), 'utf8');
const purchaseRequestApi = readFileSync(path.join(root, 'src/services/vyavasthaPurchaseRequestApi.js'), 'utf8');
const app = readFileSync(path.join(root, 'src/App.jsx'), 'utf8');
const css = readFileSync(path.join(root, 'src/pages/store-dashboard.css'), 'utf8');

const storeStart = dashboard.indexOf('const StoreSummary');
const storeEnd = dashboard.indexOf('const EMPTY_WORKFLOW_DATA');
assert.ok(storeStart >= 0 && storeEnd > storeStart, 'Store dashboard render block must be present');
const storeSection = dashboard.slice(storeStart, storeEnd);

// A. The Store branch has no KPI cards, icon metrics, or two-column widget layout.
const removedPresentation = [
  'StoreMetric', 'store-metric', 'StorePanel', 'store-panel', 'store-dashboard-columns',
  'supplierRows', 'stockValue', 'reorderItems', 'stockedItems', 'recentReceipts',
  'recentIssues', 'recentTransactions'
];
removedPresentation.forEach((token) =>
  assert.ok(!storeSection.includes(token), `${token} must not remain in the Store dashboard`)
);

// B. No graphical analytics of any kind are introduced.
const graphical = /\b(chart|charts|graph|graphs|gauge|gauges|donut|progress|canvas|recharts|sparkline)\b|<svg|\b(bar|pie|line)\s+(chart|graph)\b/i;
assert.ok(!graphical.test(storeSection), 'Store dashboard must contain only plain tables and text');
assert.ok(!css.includes('store-metric'), 'Store CSS must not style metric cards');
assert.ok(!/\b(chart|graph|gauge|donut|progress|canvas)\b/i.test(css), 'Store CSS must not define graphical widgets');

// C. Compact plain-text summary with the required labels.
const summaryLabels = [
  'Pending Item Requirements',
  'Pending Purchase Indents',
  'Material Receipts',
  'Pending Quality Inspection',
  'Inventory Posting Pending',
  'Rejected Materials'
];
summaryLabels.forEach((label) =>
  assert.ok(storeSection.includes(`label: '${label}'`), `summary must include ${label}`)
);
assert.ok(storeSection.includes('items.map(({ label, value })'), 'summary must render label/value text only');

// D. The seven requested simple table sections.
const headings = [
  'A. Item Requirements',
  'B. Purchase Indents',
  'C. Material Receipts',
  'D. Quality Inspection',
  'E. Inventory Posting',
  'F. Rejected Materials and Replacements',
  'G. Store Operations'
];
headings.forEach((heading) =>
  assert.ok(storeSection.includes(`title="${heading}"`), `table section must be present: ${heading}`)
);
assert.ok(storeSection.includes('<StoreDataTable'), 'sections must use the shared plain table component');

// E. Existing PostgreSQL-backed sources and workflow counts remain wired in.
const dataSources = [
  'getWorkflowDashboard',
  'getRequirementsAwaitingStoreReview',
  'getRequirementSummary',
  'listProcurementRecords',
  'listPurchaseOrders',
  'listMaterialReceiptsApi',
  'listMaterialReceiptQualityChecksApi',
  'listInventoryItems',
  'listAllStockLedger',
  'getStoreIssues',
  'listModuleRecords',
  'listAvailabilityChecks',
  'listSalesOrders',
  'listRequirements'
];
dataSources.forEach((source) =>
  assert.ok(dashboard.includes(source), `existing data source must remain: ${source}`)
);
assert.ok(storeSection.includes('dash.store.indentsSubmitted'), 'pending indents use the existing Store count');
assert.ok(storeSection.includes('dash.store.receipts'), 'receipt count uses the existing Store total');
assert.ok(storeSection.includes('dash.store.pendingQC'), 'inspection count uses the existing Store total');
assert.ok(storeSection.includes('dash.store.acceptedAwaitingPosting'), 'posting count uses the existing Store total');
assert.ok(storeSection.includes('dash.store.rejectedMaterials'), 'rejection count uses the existing Store total');

// F. Navigation, deep-link state, and workflow actions are unchanged.
const actions = [
  "'/store/item-requirements'",
  "'/purchase-indents'",
  "'/material-receipts'",
  "'/quality-checks'",
  "'/store/issues'",
  'requirementNumber',
  'openIndent',
  'openReceipt',
  'rejectionNumber',
  'qcNumber',
  'viewIssue'
];
actions.forEach((action) =>
  assert.ok(storeSection.includes(action), `existing action must remain: ${action}`)
);
assert.ok(storeSection.includes("navigate(`/quality-checks?receipt=${encodeURIComponent(row.reference)}`)"),
  'receipt-to-QC deep link must remain');

// G. Other department dashboards are deliberately untouched.
assert.ok(dashboard.includes('const PurchaseDashboardContent'), 'Purchase dashboard branch must remain');
assert.ok(dashboard.includes('{isPurchaseDashboard && <PurchaseDashboardContent'), 'Purchase dashboard is shared by Purchase and Admin');
assert.match(dashboard, /import \{ listPurchaseRequests \} from '\.\.\/services\/vyavasthaPurchaseRequestApi\.js';/, 'dashboard imports the existing Purchase Request API');
assert.match(purchaseRequestApi, /export const listPurchaseRequests = \(\) => request\('\/vyavastha\/purchase-requests'\)/, 'shared Purchase Request API exports the loader used by the dashboard');
assert.match(dashboard, /loadDashboardSource\('Purchase Requests',[\s\S]*?listPurchaseRequests\(\)/, 'dashboard loads Purchase Requests using the imported API');
assert.match(app, /path="\/workflow"\s+element=\{<Guard perm=\{\['store\.module', 'purchase\.order', 'production\.view', 'sales_order\.view', 'indent\.view'\]\}>/, 'existing workflow route allows Purchase Department access through purchase.order');
const purchaseDashboard=dashboard.slice(dashboard.indexOf('const PurchaseDashboardContent'),dashboard.indexOf('\nconst StoreSummary'));
for(const metric of ['Purchase Requests','Pending Approval','Approved Requests','Rejected Requests','Purchase Orders','POs Partially Received','POs Fully Received','Pending Receipts','Pending QC','Accepted (QC)','Rejected (QC)','Replacement Orders']) assert.ok(purchaseDashboard.includes(metric),`Purchase dashboard count card remains: ${metric}`);
for(const period of ['month','lastMonth','year','all']) assert.ok(purchaseDashboard.includes(`value="${period}"`),`Purchase dashboard period filter supports ${period}`);
assert.ok(purchaseDashboard.includes('This Month')&&purchaseDashboard.includes('Last Month')&&purchaseDashboard.includes('This Year')&&purchaseDashboard.includes('All Time'),'period filter exposes the requested labels');
assert.ok(purchaseDashboard.includes('listPurchaseRequests')===false,'Purchase request data is supplied from the shared loader');
assert.ok(!purchaseDashboard.includes('Recent purchase transactions')&&!purchaseDashboard.includes('Purchase orders awaiting receipt'),'Purchase dashboard contains no detailed workflow tables');
assert.ok(dashboard.includes('{isProduction && ('), 'Production workflow render must remain');
assert.ok(dashboard.includes('{!isStore && !isPurchaseDashboard && ('), 'document chain stays available outside the Purchase Dashboard');
assert.ok(dashboard.includes('{!isPurchaseDashboard && <Section title="Recent workflow activity">'), 'Purchase Dashboard hides the recent activity table');
assert.ok(!dashboard.includes('localStorage'), 'dashboard must not add browser business storage');

console.log('Store workflow dashboard UI checks passed (plain tables; no KPI cards or graphical widgets).');

/**
 * Stage 4 source-inspection evidence: permanent option masters and browser
 * business keys must not be mirrored or used as live authorities.
 *
 * This suite reads source only; it performs no database writes and is safe to
 * run without ERP_TEST_DATABASE_URL. Run: node tests/stage4-storage-authority.test.mjs
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const sources = {};
for (const path of [
  'src/utils/addableMasters.js',
  'src/pages/BOMPage.jsx',
  'src/components/QuotationForm.jsx',
  'src/pages/AddProjectRequestPage.jsx',
  'src/pages/StorePage.jsx',
  'src/pages/InventoryPage.jsx',
  'src/components/AddableSelect.jsx',
  'src/services/erpStateSync.js',
  'server/erpStateRoutes.js',
  'shared/stateAccess.js',
  'src/utils/exportInvoiceService.js',
  'src/pages/ExportInvoicePage.jsx',
  'src/utils/storeService.js',
  'server/masterRoutes.js',
  'migrations/056_inventory_categories.sql',
  'src/pages/VendorMasterPage.jsx'
]) {
  sources[path] = await read(path);
}

let passed = 0;
const check = (condition, label) => {
  assert.ok(condition, label);
  passed += 1;
  console.log(`PASS ${label}`);
};
const has = (path, needle) => sources[path].includes(needle);
const lacks = (path, needle) => !sources[path].includes(needle);

console.log('\n== Stage 4: units and categories have one PostgreSQL authority');
check(has('src/utils/addableMasters.js', "createMaster('uoms'"), 'unit creation uses /api/masters/uoms');
check(has('src/utils/addableMasters.js', "createMaster('inventoryCategories'"), 'category creation uses the category master API');
check(lacks('src/utils/addableMasters.js', 'localStorage'), 'addable master helpers never read localStorage');
for (const path of ['src/pages/BOMPage.jsx', 'src/components/QuotationForm.jsx', 'src/pages/AddProjectRequestPage.jsx']) {
  check(lacks(path, 'getCustomUnits') && lacks(path, 'addCustomUnit'), `${path} no longer merges legacy customUnits`);
}
check(lacks('src/pages/StorePage.jsx', 'removeCustomUnit') && lacks('src/pages/StorePage.jsx', 'removeInventoryCategory'), 'StorePage no longer deletes from browser arrays');
check(has('src/pages/StorePage.jsx', "listMasters('inventoryCategories')"), 'StorePage loads categories from PostgreSQL');
check(has('src/pages/StorePage.jsx', 'masterType="inventoryCategory"'), 'StorePage category selector is master-backed');
check(has('src/pages/InventoryPage.jsx', 'masterType="inventoryCategory"'), 'InventoryPage category selector is master-backed');
check(has('src/components/AddableSelect.jsx', 'inventoryCategory: {'), 'AddableSelect recognises the inventory category master');
check(has('src/components/AddableSelect.jsx', "createMaster('inventoryCategories'"), 'AddableSelect saves categories through the API');
check(has('migrations/056_inventory_categories.sql', 'CREATE TABLE IF NOT EXISTS inventory_categories'), 'category master table migration is present');
check(has('server/masterRoutes.js', "table: 'inventory_categories'"), 'category master is exposed through /api/masters');
check(has('server/masterRoutes.js', 'SELECT 1 FROM inventory_items WHERE lower(category)'), 'category deletion checks normalized inventory items');

console.log('\n== Stage 4: legacy option arrays are excluded from generic sync');
for (const key of ['customUnits', 'deletedDefaultUnits', 'customInventoryCategories', 'deletedDefaultInventoryCategories']) {
  check(has('src/services/erpStateSync.js', `'${key}'`), `client excludes ${key}`);
  check(has('server/erpStateRoutes.js', `'${key}'`), `server excludes ${key}`);
  check(has('shared/stateAccess.js', key), `state access rules cover ${key}`);
}

console.log('\n== Stage 4: export invoice records are PostgreSQL-only');
for (const removedFn of ['requireMigrationMode', 'setLegacyExportMigrationMode', 'listExportInvoices', 'createExportInvoice']) {
  check(lacks('src/utils/exportInvoiceService.js', removedFn), `browser export helper ${removedFn} is removed`);
}
check(lacks('src/pages/ExportInvoicePage.jsx', 'createExportInvoice('), 'active page does not call browser LocalStorage CRUD');
check(has('src/pages/ExportInvoicePage.jsx', 'createExportInvoiceApi('), 'active page creates export invoices through PostgreSQL');
check(lacks('src/utils/storeService.js', "'exportInvoiceHistory',"), 'store bootstrap no longer seeds exportInvoiceHistory');

console.log('\n== Stage 4: vendor references and counts are PostgreSQL-backed');
check(has('server/masterRoutes.js', "SELECT 1 FROM ${table} WHERE to_jsonb(${table})::text ILIKE ANY($1::text[])"), 'vendor delete checks normalized PostgreSQL tables');
check(has('server/masterRoutes.js', "'supplier_invoices', 'vendor_enquiries', 'vendor_quotations'"), 'vendor reference check covers migrated procurement tables');
check(has('src/pages/VendorMasterPage.jsx', "listProcurementRecords('vendorEnquiry')"), 'vendor enquiry usage count uses the PostgreSQL API');
check(has('src/pages/VendorMasterPage.jsx', "listProcurementRecords('vendorQuotation')"), 'vendor quotation usage count uses the PostgreSQL API');
check(has('src/pages/VendorMasterPage.jsx', 'usageLoadError'), 'vendor count failures are visible');

console.log(`\nStage 4 storage authority source evidence: ${passed} checks passed.`);

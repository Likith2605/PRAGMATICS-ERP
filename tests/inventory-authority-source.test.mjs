import assert from 'node:assert/strict';
import fs from 'node:fs';

const selector = fs.readFileSync('src/components/MaterialNameSelector.jsx', 'utf8');
const quotationForm = fs.readFileSync('src/components/QuotationForm.jsx', 'utf8');
const production = fs.readFileSync('src/pages/ProductionItemRequirementsPage.jsx', 'utf8');
const storeRequirements = fs.readFileSync('src/pages/StoreItemRequirementsPage.jsx', 'utf8');
const requirementService = fs.readFileSync('src/utils/productionRequirementService.js', 'utf8');
const productionRequests = fs.readFileSync('src/pages/ProductionMaterialRequestsPage.jsx', 'utf8');
const inventoryPage = fs.readFileSync('src/pages/InventoryPage.jsx', 'utf8');
const inventoryApi = fs.readFileSync('src/services/inventoryApi.js', 'utf8');
const bomPage = fs.readFileSync('src/pages/BOMPage.jsx', 'utf8');
const purchaseIndents = fs.readFileSync('src/pages/PurchaseIndentsPage.jsx', 'utf8');
const purchaseOrders = fs.readFileSync('src/pages/PurchaseOrderPage.jsx', 'utf8');
const materialReceipts = fs.readFileSync('src/pages/MaterialReceiptsPage.jsx', 'utf8');

assert(!selector.includes('getInventoryItems'), 'Material selector must not read the localStorage-backed store helper');
assert(selector.includes("from '../services/inventoryApi.js'"), 'Material selector must use the Inventory API');
assert(selector.includes('listInventoryItemLookup'), 'Shared material selection uses the narrowly scoped PostgreSQL item lookup');
assert(quotationForm.includes('listInventoryItemLookup'), 'Quotation machine/equipment selection uses the shared Inventory Item Master lookup');
assert(quotationForm.includes('itemCode} — ${item.itemName}'), 'Quotation selector labels include canonical item code and name for search');
assert(quotationForm.includes('description, item.category, item.specification'), 'Quotation selector supports descriptive item search');
assert(!quotationForm.includes('getInventoryItems'), 'Quotation form does not use a local item-master cache');
assert(!/Inventory Item Master\s*\(\{matches\.length\}/.test(selector), 'The separate Inventory Item Master label must be removed');
assert(production.includes('items={inventoryRecords}') || production.includes('inventoryRecords'), 'Production Item Requirements must provide PostgreSQL inventory records');
assert(production.includes('hydrateInventoryItemAuthority') && /inventoryReady \? computeRequirementLines\(requirement\)/.test(production),
  'Production Item Requirements hydrates stock and does not compute shortage until hydration succeeds');
assert(storeRequirements.includes('hydrateInventoryItemAuthority') && /requirement && inventoryReady \? computeRequirementLines\(requirement\)/.test(storeRequirements),
  'Store Item Requirements hydrates stock and does not compute shortage until hydration succeeds');
assert(requirementService.includes('normalizeMaterialName') && /itemCode/.test(requirementService),
  'requirement inventory matching normalizes names after checking stable IDs and item codes');
assert(productionRequests.includes('items={inventory}'), 'Production Material Requests must use the shared PostgreSQL inventory records');
assert(inventoryPage.includes('listInventoryItems'), 'Inventory Management must use the PostgreSQL inventory API');
assert(inventoryApi.includes('export const listInventoryItems'), 'Inventory API must expose the authoritative item list');
assert(inventoryApi.includes('export const listInventoryItemLookup'), 'Inventory API must expose a read-only item lookup');
assert(inventoryApi.includes('/inventory/items'), 'Inventory API must target the inventory_items route');
assert(bomPage.includes('listProductionInventoryItems'), 'BOM material selection uses the scoped PostgreSQL Production item API');
assert(!bomPage.includes('getInventoryItems'), 'BOM material selection must not use the legacy inventory cache');
assert(purchaseIndents.includes('<MaterialNameSelector'), 'Purchase Indent material selection must use the shared Inventory selector');
assert(purchaseIndents.includes('materialCode: item.itemCode') && purchaseIndents.includes('unit: item.unit'), 'Purchase Indent selection must retain canonical code and master unit');
assert(purchaseOrders.includes("from '../services/inventoryApi.js'"), 'Purchase Order import validation must use PostgreSQL inventory records');
assert(!purchaseOrders.includes("readStoredList('inventoryItems')"), 'Purchase Order import must not use localStorage inventory fallback');
assert(!materialReceipts.includes("localStorage.getItem('inventoryItems')"), 'Material Receipt lookup must not use localStorage inventory fallback');
assert(productionRequests.includes('listProductionInventoryItems'), 'Production Material Requests use the scoped PostgreSQL item availability API');
assert(productionRequests.includes('listProductionSalesOrderReferences'), 'Production Material Requests use scoped Sales Order references');
assert(inventoryPage.includes('postOpeningStock({') && inventoryPage.includes('inventory-import-opening-'), 'Excel import must post initial quantities through the stock ledger');
assert(inventoryPage.includes("hasPermission('inventory.manage')"), 'Store Manager can access the authorized item deletion control');

console.log('Inventory authority source checks passed.');

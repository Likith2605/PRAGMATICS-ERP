/**
 * Regression coverage for the two Production > Item Requirements 404s.
 *
 * The browser failure was caused by a stale Express process, not by a wrong
 * frontend URL. This suite proves that a freshly started API exposes both
 * routes, that the dev orchestrator can detect a stale process, that the
 * frontend calls the canonical PostgreSQL-backed paths, and that Item
 * Requirements create/view/edit/delete still work end to end.
 *
 * Requires ERP_TEST_DATABASE_URL pointing to the isolated vyavastha_test
 * database. It never reads DATABASE_URL and refuses any other database.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { hasPermissionForRole } from '../server/departmentAccess.js';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, '')) !== 'vyavastha_test')
  throw new Error('Refusing endpoint regression tests outside vyavastha_test.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD)
  throw new Error('ERP Admin test credentials are required.');

const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing DB writes: current_database() is not exactly vyavastha_test.');
}

const port = await new Promise((resolve, reject) => {
  const listener = createServer();
  listener.once('error', reject);
  listener.listen(0, '127.0.0.1', () => {
    const { port: availablePort } = listener.address();
    listener.close((error) => error ? reject(error) : resolve(availablePort));
  });
});
const base = `http://127.0.0.1:${port}`;
let child;
let token = '';
let checks = 0;
const check = (ok, label, detail = '') => {
  assert.ok(ok, detail ? `${label}: ${detail}` : label);
  checks += 1;
  console.log(`PASS ${label}`);
};
const api = async (path, options = {}, auth = token) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${auth}`, 'X-ERP-Department': 'Admin' } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const json = (method, body) => ({ method, body: JSON.stringify(body) });
const source = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

const start = async () => {
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete childEnv.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      const capabilities = health?.capabilities || {};
      if (health.ready && capabilities.inventoryCategoriesMaster === true &&
          capabilities.productionInventoryAvailability === true &&
          capabilities.productionSalesOrderReferences === true)
        return;
    } catch { /* isolated server is still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Isolated endpoint-regression API did not publish the current router capabilities.');
};
const stop = async () => {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  child = null;
};

const suffix = randomUUID().slice(0, 8);
const emptyItemCode = `REQ-E-${suffix}`;
const reservedItemCode = `REQ-R-${suffix}`;
const itemCodes = [emptyItemCode, reservedItemCode];
const manualPartNos = [`MANUAL-PART-A-${suffix}`, `MANUAL-PART-B-${suffix}`];
const selectedPartNo = `REQ-PART-${suffix}`;
const categoryId = `REQ-CAT-${suffix}`;
const categoryName = `Regression Category ${suffix}`;
const salesOrderNumber = `REQ-SO-${suffix}`;
let requirementNumber = '';
let consumablesRequirementNumber = '';
let projectRequirementNumber = '';
let projectIndentNumber = '';
let projectEditedRequirementNumber = '';
let projectEditedIndentNumber = '';
let projectEnquiryNumber = '';
let regularSourceIndentNumber = '';
const subsetRequirementNumbers = [];
const subsetIndentNumbers = [];
const isolatedProjectRequirementNumbers = [];
const isolatedProjectIndentNumbers = [];
let sequenceBefore = new Map();

const captureSequences = async () => {
  const result = await pool.query(
    "SELECT sequence_key,last_number FROM production_sequences WHERE sequence_key=ANY($1::text[])",
    [['productionRequirement', 'purchaseIndent', 'vendorEnquiry']]
  );
  sequenceBefore = new Map(result.rows.map((row) => [row.sequence_key, Number(row.last_number)]));
};
const restoreSequences = async () => {
  for (const key of ['productionRequirement', 'purchaseIndent', 'vendorEnquiry']) {
    if (!sequenceBefore.has(key)) {
      await pool.query('DELETE FROM production_sequences WHERE sequence_key=$1', [key]);
    } else {
      await pool.query(
        'UPDATE production_sequences SET last_number=$1,updated_at=now() WHERE sequence_key=$2',
        [sequenceBefore.get(key), key]
      );
    }
  }
};

try {
  const serverSource = await source('server.js');
  const devSource = await source('scripts/dev.js');
  const masterRoutesSource = await source('server/masterRoutes.js');
  const productionRoutesSource = await source('server/productionRoutes.js');
  const masterApiSource = await source('src/services/masterApi.js');
  const productionApiSource = await source('src/services/productionApi.js');
  const addableMastersSource = await source('src/utils/addableMasters.js');
  const requirementPageSource = await source('src/pages/ProductionItemRequirementsPage.jsx');
  const requirementMigrationSource = await source('migrations/092_production_requirement_manual_parts.sql');
  const inventoryReferenceMigrationSource = await source('migrations/093_production_requirement_inventory_reference.sql');
  const salesOrderReferenceMigrationSource = await source('migrations/095_production_requirement_sales_order_sources.sql');
  const projectPurchaseMigrationSource = await source('migrations/096_production_requirement_purchase_types.sql');
  const projectHsnMigrationSource = await source('migrations/097_project_po_item_hsn_code.sql');
  const salesOrderRequirementMigrationSource = await source('migrations/098_production_requirement_sales_order_reference.sql');
  const procurementRoutesSource = await source('server/procurementIntakeRoutes.js');
  const purchaseIndentsPageSource = await source('src/pages/PurchaseIndentsPage.jsx');
  const projectPurchasePageSource = await source('src/pages/ProjectPurchaseRequirementsPage.jsx');
  const appSource = await source('src/App.jsx');
  const sidebarSource = await source('src/components/Sidebar.jsx');
  const frontendPermissionsSource = await source('src/utils/permissions.js');
  const requirementPartInputSource = await source('src/components/ProductionRequirementPartNumberInput.jsx');

  const authMount = serverSource.indexOf("app.use('/api', authenticateRequest)");
  const mastersMount = serverSource.indexOf("app.use('/api/masters', masterRouter)");
  const productionMount = serverSource.indexOf("app.use('/api/production', productionRouter)");
  const catchAll = serverSource.indexOf("app.use('/api', (req, res) => {");
  check(authMount > -1 && mastersMount > authMount && productionMount > authMount &&
        catchAll > mastersMount && catchAll > productionMount,
  'masters and production routers are mounted after auth and before the /api catch-all');

  check(serverSource.includes("hasGetRoute(masterRouter, '/inventoryCategories')") &&
        serverSource.includes("hasGetRoute(productionRouter, '/inventory-availability')") &&
        devSource.includes("'inventoryCategoriesMaster'") &&
        devSource.includes("'productionInventoryAvailability'"),
  'health capabilities and dev orchestrator detect a stale Express router table');

  check(masterRoutesSource.includes('inventoryCategories: {') &&
        masterRoutesSource.includes("table: 'inventory_categories'"),
  'inventoryCategories reuses the PostgreSQL master API and normalized table');
  check(productionRoutesSource.includes("router.get('/inventory-availability'") &&
        productionRoutesSource.includes("requirePermissions(req, 'production.view')") &&
        productionRoutesSource.includes('FROM inventory_items'),
  'inventory availability reuses the scoped PostgreSQL inventory source');
  check(productionRoutesSource.includes("new Set(['REGULAR_PO', 'PROJECT_PO'])") &&
        productionRoutesSource.includes('Select a valid Purchase Type: Regular PO or Project PO.') &&
        !productionRoutesSource.includes("new Set(['REGULAR_PO', 'PROJECT_PO', 'CONSUMABLES'])"),
  'Production Item Requirements backend accepts only Regular PO and Project PO');

  check(masterApiSource.includes('/masters${path}') &&
        addableMastersSource.includes("listMasters('uoms')") &&
        addableMastersSource.includes("listMasters('inventoryCategories')"),
  'frontend unit and category loading targets /api/masters exactly');
  check(productionApiSource.includes('/production${path}') &&
        productionApiSource.includes("request('/inventory-availability')") &&
        productionApiSource.includes('/requirement-item-lookup?search='),
  'frontend Item Requirements API client uses the Production inventory lookup route');
  check(requirementPageSource.includes('Item / Part No. *') &&
        requirementPageSource.includes('Material Description') &&
        requirementPageSource.includes('ProductionRequirementPartNumberInput') &&
        requirementPartInputSource.includes('onChange(next)') &&
        requirementPartInputSource.includes('onSelect({'),
  'Item Requirements combines manual part-number entry with selectable inventory suggestions');
  check(requirementPageSource.includes('<option value="REGULAR_PO">Regular PO</option>') &&
        requirementPageSource.includes('<option value="PROJECT_PO">Project PO</option>') &&
        !requirementPageSource.includes('<option value="CONSUMABLES">') &&
        !requirementPageSource.includes("['REGULAR_PO', 'PROJECT_PO', 'CONSUMABLES']"),
  'Production Item Requirements dropdown and frontend validation allow only Regular PO and Project PO');
  check(requirementMigrationSource.includes('item_part_no') &&
        requirementMigrationSource.includes('material_description') &&
        !/DROP\s+(TABLE|COLUMN)/i.test(requirementMigrationSource),
  'manual requirement fields use a non-destructive PostgreSQL migration');
  check(inventoryReferenceMigrationSource.includes('inventory_item_id text') &&
        inventoryReferenceMigrationSource.includes('ON DELETE SET NULL') &&
        requirementPartInputSource.includes('searchProductionRequirementItems'),
  'optional inventory references and the Item Requirements inventory search are configured');
  check(salesOrderReferenceMigrationSource.includes('source_sales_order_ref') &&
        salesOrderReferenceMigrationSource.includes('source_sales_order_line_id') &&
        !/DROP\s+(TABLE|COLUMN)/i.test(salesOrderReferenceMigrationSource) &&
        requirementPageSource.includes('onChange={(e) => void handleSOChange(e.target.value)}') &&
        requirementPageSource.includes('Fetching Sales Order items…') &&
        !requirementPageSource.includes('Fetch Sales Order Items') &&
        requirementPageSource.includes('window.confirm'),
  'Sales Order selection automatically fetches items, shows loading state, and protects manual rows');
  check(projectPurchaseMigrationSource.includes('purchase_type') &&
        projectPurchaseMigrationSource.includes('source_production_requirement_number') &&
        !/DROP\s+(TABLE|COLUMN)/i.test(projectPurchaseMigrationSource) &&
        procurementRoutesSource.includes('CREATE_FROM_PROJECT_REQUIREMENT') &&
        procurementRoutesSource.includes('Admin-approved before Vendor Enquiry') &&
        procurementRoutesSource.includes('Project PO Purchase Indents are handled by Purchase, not Store.'),
  'Project PO routing adds safe relational persistence and preserves the Admin approval gate');
  check(salesOrderRequirementMigrationSource.includes('FOREIGN KEY (so_number)') &&
        salesOrderRequirementMigrationSource.includes('REFERENCES sales_orders(so_number)') &&
        salesOrderRequirementMigrationSource.includes('NOT VALID') &&
        !/DROP\s+(TABLE|COLUMN)/i.test(salesOrderRequirementMigrationSource),
  'Sales Order references have a non-destructive PostgreSQL foreign key');
  check((projectPurchasePageSource.includes('Create Purchase Indent &amp; Send for Admin Approval') ||
        projectPurchasePageSource.includes('Create Purchase Indent & Send for Admin Approval')) &&
        projectPurchasePageSource.includes('project_requirement.indent.create') === false &&
        appSource.includes('/purchase/project-requirements') &&
        sidebarSource.includes('project_requirement.view') &&
        frontendPermissionsSource.includes("'project_requirement.view'") &&
        frontendPermissionsSource.includes("'project_requirement.indent.create'"),
  'Purchase has a dedicated Project PO requirement review screen and permission-guarded route');
  check(requirementPageSource.includes("form.purchaseType === 'PROJECT_PO'") &&
        requirementPageSource.includes('HSN Code') &&
        requirementPageSource.includes("setLine(idx, 'hsnCode'") &&
        projectHsnMigrationSource.includes('hsn_code') &&
        !/DROP\s+(TABLE|COLUMN)/i.test(projectHsnMigrationSource) &&
        procurementRoutesSource.includes('source.hsn_code') &&
        projectPurchasePageSource.includes('item.hsnCode'),
  'Project PO HSN input is conditional, safely persisted, and exposed to Purchase');
  check(hasPermissionForRole('production_employee', 'production.requirement.manage') &&
        hasPermissionForRole('production_manager', 'production.requirement.manage') &&
        hasPermissionForRole('purchase_employee', 'project_requirement.view') &&
        hasPermissionForRole('purchase_employee', 'project_requirement.indent.create') &&
        !hasPermissionForRole('store_employee', 'project_requirement.view'),
  'Production and Purchase default roles have scoped Project PO access while Store does not');
  check(projectPurchasePageSource.includes('loadFailed') &&
        projectPurchasePageSource.includes('Requirements are unavailable because loading failed.') &&
        projectPurchasePageSource.indexOf('loadFailed ?') < projectPurchasePageSource.indexOf('filtered.length === 0'),
  'Purchase Project PO page does not show an empty state when its API request fails');
  check(purchaseIndentsPageSource.includes('<th>Item / Part No.</th>') &&
        purchaseIndentsPageSource.includes('it.itemPartNo || it.itemCode || it.materialCode') &&
        purchaseIndentsPageSource.includes('it.materialDescription || it.description || it.materialName'),
  'Purchase Indent Materials table displays the part number with its description as secondary text');
  check(projectPurchasePageSource.includes('<th>Project Stock</th>') &&
        projectPurchasePageSource.includes('<th>Pending Supply</th>') &&
        projectPurchasePageSource.includes('item.purchaseQty ?? item.quantity'),
    'Purchase Project PO review displays Project Store stock, pending supply and calculated purchase quantity');
  check(requirementPageSource.includes("? 'any' : '1'") &&
        !requirementPageSource.includes('disabled={form.items.length === 1}') &&
        productionRoutesSource.includes('requiredQty <= 0'),
    'Requirement item quantity accepts decimals, rows can be removed, and the backend requires positive quantities');

  await start();
  const health = await api('/api/health', {}, '');
  check(health.status === 200 && health.body.capabilities?.customerPurchaseOrders === true &&
        health.body.capabilities?.inventoryCategoriesMaster === true &&
        health.body.capabilities?.productionInventoryAvailability === true &&
        health.body.capabilities?.productionSalesOrderReferences === true,
  'fresh API health publishes all four required router capabilities', JSON.stringify(health.body.capabilities));

  const login = await api('/api/auth/login', json('POST', {
    email: process.env.ERP_ADMIN_EMAIL,
    password: process.env.ERP_ADMIN_PASSWORD,
    portal: 'admin'
  }), '');
  token = login.body.token || '';
  check(login.status === 200 && Boolean(token), 'Admin session authenticates');

  const salesOrderPayload = {
    soDetails: {
      soNumber: salesOrderNumber,
      soDate: new Date().toISOString().slice(0, 10),
      projectId: `REQ-SO-PROJECT-${suffix}`,
      enquiryRef: `ENQ-${suffix}`,
      deliveryDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      orderStatus: 'Confirmed',
      currency: 'INR'
    },
    customerDetails: { customerName: 'Item Requirements Regression Customer', companyName: 'Item Requirements Regression Customer' },
    items: [{
      lineId: `SO-LINE-1-${suffix}`,
      itemCode: reservedItemCode,
      partNumber: selectedPartNo,
      itemName: `Sales Order description ${suffix}`,
      quantity: 2,
      unit: 'Set',
      specification: 'SO-EN8',
      size: '25mm',
      purpose: 'Sales Order purpose',
      unitPrice: 1,
      amount: 2
    }, {
      lineId: `SO-LINE-2-${suffix}`,
      partNumber: '',
      drawingNo: `DRAWING-ONLY-${suffix}`,
      itemName: `Drawing only description ${suffix}`,
      quantity: 3,
      unit: 'Nos',
      unitPrice: 1,
      amount: 3
    }, ...Array.from({ length: 6 }, (_, index) => ({
      lineId: `SO-LINE-${index + 3}-${suffix}`,
      itemCode: `SO-ITEM-${index + 3}-${suffix}`,
      partNumber: `SO-PART-${index + 3}-${suffix}`,
      itemName: `Additional Sales Order material ${index + 3} ${suffix}`,
      quantity: index + 1,
      unit: index % 2 ? 'Set' : 'Nos',
      specification: `SO-SPEC-${index + 3}`,
      unitPrice: 10,
      amount: 10 * (index + 1)
    }))],
    totals: { grandTotal: 5 }
  };
  const salesOrderCreate = await api('/api/sales-orders', json('POST', {
    data: salesOrderPayload,
    createToken: `sales-order-${suffix}`
  }));
  check(salesOrderCreate.status === 201, 'Sales Order fixture is created through its existing API', JSON.stringify(salesOrderCreate.body));
  const productionSalesOrder = await api(`/api/production/sales-order-references/${encodeURIComponent(salesOrderNumber)}`);
  check(productionSalesOrder.status === 200 &&
        productionSalesOrder.body.record?.payload?.items?.[0]?.itemPartNo === selectedPartNo &&
        productionSalesOrder.body.record.payload.soDetails.quotationRef === `ENQ-${suffix}` &&
        productionSalesOrder.body.record.payload.items[0].itemName === `Sales Order description ${suffix}` &&
        productionSalesOrder.body.record.payload.items[0].quantity === 2 &&
        productionSalesOrder.body.record.payload.items[0].unit === 'Set' &&
        productionSalesOrder.body.record.payload.items[1].itemPartNo === '',
  'Production Sales Order lookup returns actual part numbers and descriptions without substituting a Drawing No');
  await pool.query(
    `UPDATE sales_order_items SET payload=payload-'partNumber' WHERE so_number=$1 AND line_number=1`,
    [salesOrderNumber]
  );
  const legacyProductionSalesOrder = await api(`/api/production/sales-order-references/${encodeURIComponent(salesOrderNumber)}`);
  check(legacyProductionSalesOrder.status === 200 &&
        legacyProductionSalesOrder.body.record?.payload?.items?.[0]?.itemPartNo === selectedPartNo &&
        legacyProductionSalesOrder.body.record.payload.items[1].itemPartNo === '',
  'Production Sales Order lookup falls back to the original order payload and never uses Drawing No. as Item / Part No.');
  const invalidSalesOrderRequirement = await api('/api/production/requirements', json('POST', {
    data: {
      projectId: `REQ-PROJECT-${suffix}`,
      soNumber: '',
      partName: `Invalid SO ${suffix}`,
      requiredQty: 1,
      items: [{
        itemPartNo: manualPartNos[0],
        sourceSalesOrderRef: `MISSING-SO-${suffix}`,
        sourceSalesOrderLineId: '1',
        quantity: 1,
        unit: 'Nos'
      }]
    },
    createToken: `missing-so-${suffix}`
  }));
  check(invalidSalesOrderRequirement.status === 400,
    'Item Requirements rejects references to unavailable Sales Orders', JSON.stringify(invalidSalesOrderRequirement.body));
  const invalidUnitRequirement = await api('/api/production/requirements', json('POST', {
    data: {
      projectId: `REQ-PROJECT-${suffix}`,
      soNumber: '',
      partName: `Invalid unit ${suffix}`,
      requiredQty: 1,
      purchaseType: 'REGULAR_PO',
      items: [{
        itemPartNo: manualPartNos[0],
        quantity: 1,
        unit: ''
      }]
    },
    createToken: `missing-unit-${suffix}`
  }));
  check(invalidUnitRequirement.status === 400,
    'Item Requirements rejects rows with a missing unit', JSON.stringify(invalidUnitRequirement.body));
  const zeroItemQuantity = await api('/api/production/requirements', json('POST', {
    data: {
      projectId: `REQ-PROJECT-${suffix}`,
      soNumber: '',
      partName: `Invalid zero quantity ${suffix}`,
      requiredQty: 1,
      purchaseType: 'REGULAR_PO',
      items: [{ itemPartNo: manualPartNos[0], quantity: 0, unit: 'Nos' }]
    },
    createToken: `zero-item-quantity-${suffix}`
  }));
  check(zeroItemQuantity.status === 400 && /quantity must be greater than zero/i.test(zeroItemQuantity.body.error || ''),
    'Item Requirements backend rejects zero quantities', JSON.stringify(zeroItemQuantity.body));
  const fractionalDiscreteQuantity = await api('/api/production/requirements', json('POST', {
    data: {
      projectId: `REQ-PROJECT-${suffix}`,
      soNumber: '',
      partName: `Invalid fractional discrete quantity ${suffix}`,
      requiredQty: 1,
      purchaseType: 'PROJECT_PO',
      items: [{ itemPartNo: manualPartNos[0], quantity: 1.5, unit: 'Nos' }]
    },
    createToken: `fractional-discrete-quantity-${suffix}`
  }));
  check(fractionalDiscreteQuantity.status === 400 && /whole number/i.test(fractionalDiscreteQuantity.body.error || ''),
    'Item Requirements backend rejects fractional quantities for discrete units', JSON.stringify(fractionalDiscreteQuantity.body));
  const categoryList = await api('/api/masters/inventoryCategories');
  check(categoryList.status === 200 && Array.isArray(categoryList.body.records),
    'GET /api/masters/inventoryCategories returns the frontend records structure',
    JSON.stringify(categoryList.body).slice(0, 300));
  const categoryCreate = await api('/api/masters/inventoryCategories', json('POST', {
    data: { id: categoryId, name: categoryName },
    createToken: `${categoryId}-create`
  }));
  check([200, 201].includes(categoryCreate.status), 'inventory category is created through the same master API',
    JSON.stringify(categoryCreate.body));
  const categoryAfterCreate = await api('/api/masters/inventoryCategories');
  check(categoryAfterCreate.body.records?.some((record) => record.id === categoryId),
    'created inventory category is returned by the category GET endpoint');
  const uoms = await api('/api/masters/uoms');
  check(uoms.status === 200 && Array.isArray(uoms.body.records),
    'GET /api/masters/uoms returns the records array used for unit loading');

  check((await api('/api/production/inventory-availability', {}, '')).status === 401,
    'unauthenticated availability reads are rejected before the route handler');
  const missingSearch = await api('/api/production/inventory-availability');
  check(missingSearch.status === 200 && Array.isArray(missingSearch.body.records),
    'availability GET accepts a missing optional search parameter');
  const emptySearch = await api(
    `/api/production/inventory-availability?search=${encodeURIComponent(`NO-SUCH-${suffix}`)}`
  );
  check(emptySearch.status === 200 && emptySearch.body.records.length === 0 &&
        Number(emptySearch.body.count) === 0,
  'empty inventory search returns a clean zero-count PostgreSQL result');

  for (const itemCode of itemCodes) {
    const created = await api('/api/inventory/items', json('POST', {
      data: {
        itemCode,
        materialName: `Endpoint regression ${itemCode}`,
        category: 'Raw Material',
        unit: 'Nos'
      }
    }));
    check([200, 201].includes(created.status), `inventory fixture ${itemCode} is created in PostgreSQL`,
      JSON.stringify(created.body));
  }
  await pool.query(
    `UPDATE inventory_items
        SET current_qty=$1,
            payload=jsonb_set(COALESCE(payload, '{}'::jsonb), '{reservedQty}', to_jsonb($2::numeric))
      WHERE item_code=$3`,
    [10, 5, reservedItemCode]
  );
  await pool.query(
    `UPDATE inventory_items
        SET payload=jsonb_set(COALESCE(payload, '{}'::jsonb), '{partNumber}', to_jsonb($1::text))
      WHERE item_code=$2`,
    [selectedPartNo, reservedItemCode]
  );
  const inventoryLookup = await api(
    `/api/production/requirement-item-lookup?search=${encodeURIComponent(selectedPartNo)}`
  );
  const lookupRecord = inventoryLookup.body.records?.find((row) => row.itemCode === reservedItemCode);
  check(inventoryLookup.status === 200 && lookupRecord?.partNumber === selectedPartNo,
    'Item Requirements inventory lookup searches by Item Master part number');

  const emptyItem = await api(
    `/api/production/inventory-availability?search=${encodeURIComponent(emptyItemCode)}`
  );
  const emptyRecord = emptyItem.body.records?.find((row) => row.item_code === emptyItemCode);
  check(emptyItem.status === 200 && Number(emptyRecord?.current_qty) === 0 &&
        Number(emptyRecord?.availableQty) === 0,
  'zero-stock item is returned with zero available quantity');

  const reservedItem = await api(
    `/api/production/inventory-availability?search=${encodeURIComponent(reservedItemCode)}`
  );
  const reservedRecord = reservedItem.body.records?.find((row) => row.item_code === reservedItemCode);
  check(reservedItem.status === 200 && Number(reservedRecord?.current_qty) === 10 &&
        Number(reservedRecord?.reservedQty) === 5 && Number(reservedRecord?.availableQty) === 5,
  'availability subtracts reserved PostgreSQL stock from the current quantity');

  const duplicateSearch = await api('/api/production/inventory-availability?search=a&search=b');
  check(duplicateSearch.status === 400, 'duplicate search parameters are rejected',
    JSON.stringify(duplicateSearch.body));
  const oversizedSearch = await api(
    `/api/production/inventory-availability?search=${encodeURIComponent('x'.repeat(101))}`
  );
  check(oversizedSearch.status === 400, 'oversized search parameters are rejected',
    JSON.stringify(oversizedSearch.body));
  const dbFailure = await api('/api/production/inventory-availability?search=abc%00def');
  check(dbFailure.status === 500 && dbFailure.body.error === 'Internal server error' &&
        !/syntax|postgres|invalid byte|utf8/i.test(JSON.stringify(dbFailure.body)),
  'PostgreSQL query failures are converted to a generic JSON 500 without SQL disclosure',
    JSON.stringify(dbFailure.body));

  await captureSequences();
  const requirementData = {
    requirementDate: new Date().toISOString().slice(0, 10),
    projectId: salesOrderPayload.soDetails.projectId,
    soNumber: salesOrderNumber,
    customer: 'Endpoint Regression Customer',
    partName: `Endpoint Regression Part ${suffix}`,
    purchaseType: 'REGULAR_PO',
    drawingNo: '',
    qty: 10,
    items: [{
      itemId: reservedItemCode,
      inventoryItemId: reservedItemCode,
      itemCode: reservedItemCode,
      itemPartNo: selectedPartNo,
      materialDescription: `Sales Order description ${suffix}`,
      sourceSalesOrderRef: salesOrderNumber,
      sourceSalesOrderLineId: `SO-LINE-1-${suffix}`,
      quantity: 2,
      unit: 'Set',
      specification: 'SO-EN8',
      size: '25mm',
      purpose: 'Sales Order purpose'
    }, {
      itemId: '',
      inventoryItemId: '',
      itemCode: manualPartNos[1],
      itemPartNo: manualPartNos[1],
      materialDescription: `Second manually entered component ${suffix}`,
      quantity: 3,
      unit: 'Set',
      specification: 'EN8',
      size: '25mm dia',
      purpose: 'Fixture'
    }]
  };
  const invalidHeaderSalesOrder = await api('/api/production/requirements', json('POST', {
    data: { ...requirementData, soNumber: `MISSING-SO-${suffix}` },
    createToken: `missing-header-so-${suffix}`
  }));
  check(invalidHeaderSalesOrder.status === 400,
    'Item Requirements rejects an unavailable header Sales Order', JSON.stringify(invalidHeaderSalesOrder.body));
  const mismatchedProject = await api('/api/production/requirements', json('POST', {
    data: { ...requirementData, projectId: `MISMATCH-${suffix}` },
    createToken: `mismatched-project-${suffix}`
  }));
  check(mismatchedProject.status === 400,
    'Item Requirements rejects a Project ID that does not match the selected Sales Order', JSON.stringify(mismatchedProject.body));
  const salesOrderReferenceFk = await pool.query(
    `SELECT pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conname='production_requirements_sales_order_fk'
        AND conrelid='production_requirements'::regclass`
  );
  check(salesOrderReferenceFk.rows[0]?.definition.includes('FOREIGN KEY (so_number) REFERENCES sales_orders(so_number)'),
    'PostgreSQL enforces the optional Sales Order reference on new requirement writes');
  const requirementCreate = await api('/api/production/requirements', json('POST', {
    data: requirementData,
    createToken: `requirement-${suffix}`
  }));
  requirementNumber = requirementCreate.body.record?.requirementNumber || '';
  check(requirementCreate.status === 201 && /^PR-\d{6}$/.test(requirementNumber),
    'Item Requirements create persists a PostgreSQL-confirmed record', JSON.stringify(requirementCreate.body));

  const requirementView = await api(`/api/production/requirements/${requirementNumber}`);
  check(requirementView.status === 200 && requirementView.body.record?.requirementNumber === requirementNumber &&
        requirementView.body.record?.items?.length === 2 &&
        requirementView.body.record.items[0].itemPartNo === selectedPartNo &&
        requirementView.body.record.items[0].itemCode === reservedItemCode &&
        requirementView.body.record.items[0].inventoryItemId === reservedItemCode &&
        requirementView.body.record.items[0].materialDescription === `Sales Order description ${suffix}` &&
        requirementView.body.record.items[0].sourceSalesOrderRef === salesOrderNumber &&
        requirementView.body.record.items[0].sourceSalesOrderLineId === `SO-LINE-1-${suffix}` &&
        requirementView.body.record.items[1].itemPartNo === manualPartNos[1] &&
        !requirementView.body.record.items[1].inventoryItemId &&
        requirementView.body.record.items[1].purpose === 'Fixture',
  'Item Requirements view reloads inventory-linked and manual rows from PostgreSQL');

  const persistedManualItems = await pool.query(
    `SELECT item_part_no,material_description,inventory_item_id,material_code,source_sales_order_ref,source_sales_order_line_id
       FROM production_requirement_items
      WHERE requirement_number=$1 ORDER BY line_number`,
    [requirementNumber]
  );
  check(persistedManualItems.rows.length === 2 &&
        persistedManualItems.rows[0].item_part_no === selectedPartNo &&
        persistedManualItems.rows[0].inventory_item_id === reservedItemCode &&
        persistedManualItems.rows[0].material_code === reservedItemCode &&
        persistedManualItems.rows[0].material_description === `Sales Order description ${suffix}` &&
        persistedManualItems.rows[0].source_sales_order_ref === salesOrderNumber &&
        persistedManualItems.rows[0].source_sales_order_line_id === `SO-LINE-1-${suffix}` &&
        persistedManualItems.rows[1].item_part_no === manualPartNos[1] &&
        persistedManualItems.rows[1].inventory_item_id === null &&
        persistedManualItems.rows[1].material_code === manualPartNos[1],
  'PostgreSQL stores part numbers, descriptions, selected item code and optional inventory references independently');
  const noAutoCreatedInventory = await pool.query(
    'SELECT 1 FROM inventory_items WHERE item_code = ANY($1::text[])',
    [manualPartNos]
  );
  check(noAutoCreatedInventory.rowCount === 0,
    'manual requirement values do not create Inventory Item Master records');
  const selectedInventoryCount = await pool.query(
    'SELECT count(*)::int AS count FROM inventory_items WHERE item_code=$1',
    [reservedItemCode]
  );
  check(selectedInventoryCount.rows[0]?.count === 1,
    'selecting an inventory item does not create a duplicate Item Master record');

  const editedData = {
    ...requirementData,
    partName: `Edited Regression Part ${suffix}`,
    items: requirementData.items.map((item, index) => ({
      ...item,
      materialDescription: `Updated manual description ${index + 1} ${suffix}`,
      ...(index === 1 ? {
        itemPartNo: `UPDATED-${manualPartNos[index]}`,
        itemCode: `UPDATED-${manualPartNos[index]}`
      } : {})
    }))
  };
  const requirementEdit = await api(`/api/production/requirements/${requirementNumber}`, json('PUT', {
    data: editedData,
    version: requirementView.body.record.version
  }));
  check(requirementEdit.status === 200 && Number(requirementEdit.body.record?.version) === 2,
    'Item Requirements edit commits a new authoritative version', JSON.stringify(requirementEdit.body));
  const editedView = await api(`/api/production/requirements/${requirementNumber}`);
  check(editedView.body.record?.partName === editedData.partName &&
        editedView.body.record.items?.[0].itemPartNo === editedData.items[0].itemPartNo &&
        editedView.body.record.items?.[0].inventoryItemId === reservedItemCode &&
        editedView.body.record.items?.[0].materialDescription === editedData.items[0].materialDescription &&
        editedView.body.record.items?.[1].itemPartNo === editedData.items[1].itemPartNo &&
        !editedView.body.record.items?.[1].inventoryItemId,
  'Item Requirements edit preserves selected inventory links and updates manual values');
  const sourceSalesOrderAfterEdit = await pool.query(
    'SELECT version,payload FROM sales_orders WHERE so_number=$1',
    [salesOrderNumber]
  );
  check(sourceSalesOrderAfterEdit.rows[0]?.version === 1 &&
        sourceSalesOrderAfterEdit.rows[0]?.payload?.items?.[0]?.partNumber === selectedPartNo,
  'editing fetched Item Requirements leaves the original Sales Order unchanged');
  const regularSubmit = await api(
    `/api/production/requirements/${requirementNumber}/submit`,
    json('POST', { version: editedView.body.record.version })
  );
  check(regularSubmit.status === 200,
    'Regular PO still submits successfully through the Store workflow', JSON.stringify(regularSubmit.body));
  const regularNotification = await pool.query(
    `SELECT target_department,notification_type,navigation_path
       FROM erp_notifications WHERE reference_id=$1 AND notification_type='item_requirement_submitted'`,
    [requirementNumber]
  );
  check(regularNotification.rows[0]?.target_department === 'Store Department' &&
        regularNotification.rows[0]?.navigation_path?.startsWith('/store/item-requirements'),
  'Regular PO notification remains routed to Store');

  const createShortageRequirementAndIndent = async ({ label, sourceIndexes, requestedQty, availableQty }) => {
    const items = sourceIndexes.map((sourceIndex, index) => {
      const sourceItem = salesOrderPayload.items[sourceIndex];
      return {
        lineId: `subset-${label}-${index + 1}-${suffix}`,
        itemPartNo: sourceItem.partNumber || `SO-PART-${sourceIndex + 1}-${suffix}`,
        itemCode: sourceItem.itemCode || sourceItem.partNumber || `SO-PART-${sourceIndex + 1}-${suffix}`,
        inventoryItemId: sourceIndex === 0 ? reservedItemCode : '',
        materialDescription: sourceItem.itemName,
        specification: `Spec ${label}-${index + 1}`,
        size: `Size ${label}-${index + 1}`,
        purpose: `Purpose ${label}-${index + 1}`,
        sourceSalesOrderRef: salesOrderNumber,
        sourceSalesOrderLineId: sourceItem.lineId,
        quantity: requestedQty,
        unit: sourceItem.unit || 'Nos'
      };
    });
    const created = await api('/api/production/requirements', json('POST', {
      createToken: `subset-req-${label}-${suffix}`,
      data: {
        projectId: salesOrderPayload.soDetails.projectId,
        soNumber: salesOrderNumber,
        partName: `Subset Requirement ${label} ${suffix}`,
        requiredQty: requestedQty * items.length,
        purchaseType: 'REGULAR_PO',
        items
      }
    }));
    const number = created.body.record?.requirementNumber;
    subsetRequirementNumbers.push(number);
    check(created.status === 201 && created.body.record?.items?.length === sourceIndexes.length,
      `Production Requirement ${label} stores only its selected ${sourceIndexes.length} of 8 Sales Order lines`);
    const submitted = await api(`/api/production/requirements/${number}/submit`, json('POST', {
      version: created.body.record?.version
    }));
    const reviewLines = Object.fromEntries(items.map((item, index) => [item.lineId, {
      availableQty: availableQty[index],
      shortageQty: Math.max(0, requestedQty - availableQty[index]),
      status: requestedQty > availableQty[index] ? 'Shortage' : 'Available'
    }]));
    const reviewed = await api(`/api/production/requirements/${number}/review`, json('POST', {
      version: submitted.body.record?.version,
      status: 'Shortage Identified',
      storeReview: { lines: reviewLines }
    }));
    check(reviewed.status === 200, `Store review saves stock and shortage for subset ${label}`,
      JSON.stringify(reviewed.body));
    const indentNumber = `IND-SUBSET-${label}-${suffix}`;
    const requestedItems = items.map((item, index) => ({
      lineId: item.lineId,
      itemPartNo: `UNTRUSTED-PART-${index}`,
      itemCode: `UNTRUSTED-CODE-${index}`,
      materialCode: `UNTRUSTED-CODE-${index}`,
      materialName: `Untrusted material ${index}`,
      materialDescription: 'Untrusted description',
      unit: 'Wrong Unit',
      requiredQty: 999,
      orderedQty: 999,
      availableQty: 999,
      shortageQty: 999,
      purchaseQty: requestedQty - availableQty[index]
    }));
    const indentCreate = await api('/api/procurement/purchaseIndent', json('POST', {
      createToken: `subset-indent-${label}-${suffix}`,
      data: {
        indentNumber,
        purchaseType: 'REGULAR_PO',
        sourceType: 'productionRequirement',
        requirementNumber: number,
        soNumber: salesOrderNumber,
        projectId: salesOrderPayload.soDetails.projectId,
        status: 'Draft',
        items: requestedItems
      }
    }));
    subsetIndentNumbers.push(indentNumber);
    check(indentCreate.status === 201 && indentCreate.body.record?.items?.length === sourceIndexes.length &&
          indentCreate.body.record.items.every((item, index) =>
            item.itemPartNo === items[index].itemPartNo &&
            item.materialDescription === items[index].materialDescription &&
            item.sourceRequirementLineId === items[index].lineId &&
            item.sourceRequirementNumber === number &&
            item.specification === items[index].specification &&
            item.size === items[index].size &&
            item.purpose === items[index].purpose &&
            item.unit === items[index].unit && item.requiredQty === requestedQty &&
            item.availableQty === availableQty[index] &&
            item.shortageQty === requestedQty - availableQty[index] &&
            item.purchaseQty === requestedQty - availableQty[index]),
    `Regular Purchase Indent ${label} uses only authoritative requirement part numbers, descriptions, units and shortages`,
    JSON.stringify(indentCreate.body));
    const reopened = await api(`/api/procurement/purchaseIndent/${indentNumber}`);
    const extraLineEdit = await api(`/api/procurement/purchaseIndent/${indentNumber}`, json('PUT', {
      version: reopened.body.record?.version,
      data: { items: [...reopened.body.record.items, {
        lineId: `sales-order-extra-${label}`,
        itemPartNo: `UNRELATED-SO-PART-${label}`,
        materialName: 'Unrelated Sales Order line',
        unit: 'Nos', purchaseQty: 1
      }] }
    }));
    check(extraLineEdit.status === 409,
      `Purchase Indent ${label} rejects an extra Sales Order line during edit`, JSON.stringify(extraLineEdit.body));
    const edited = await api(`/api/procurement/purchaseIndent/${indentNumber}`, json('PUT', {
      version: reopened.body.record?.version,
      data: { purchaseRemarks: `Edited subset ${label}` }
    }));
    const savedAgain = await api(`/api/procurement/purchaseIndent/${indentNumber}`);
    check(edited.status === 200 && savedAgain.body.record?.items?.length === sourceIndexes.length &&
          savedAgain.body.record.items.every((item, index) =>
            item.itemPartNo === items[index].itemPartNo &&
            item.sourceRequirementLineId === items[index].lineId),
      `Purchase Indent ${label} retains the same selected lines after reopen and edit`);
    const submittedIndent = await api(`/api/procurement/purchaseIndent/${indentNumber}`, json('PUT', {
      version: savedAgain.body.record?.version,
      data: { status: 'Submitted' }
    }));
    const afterSubmit = await api(`/api/procurement/purchaseIndent/${indentNumber}`);
    check(submittedIndent.status === 200 && afterSubmit.body.record?.items?.length === sourceIndexes.length &&
          afterSubmit.body.record.items.every((item, index) =>
            item.itemPartNo === items[index].itemPartNo && item.sourceRequirementLineId === items[index].lineId),
      `Purchase Indent ${label} keeps the source selection after draft submission`);
  };
  await createShortageRequirementAndIndent({
    label: 'one', sourceIndexes: [0], requestedQty: 8, availableQty: [5]
  });
  await createShortageRequirementAndIndent({
    label: 'four', sourceIndexes: [2, 3, 4, 5], requestedQty: 2, availableQty: [0, 0, 0, 0]
  });

  regularSourceIndentNumber = `IND-REGULAR-SOURCE-${suffix}`;
  await pool.query(
    `INSERT INTO purchase_indents(
       indent_number,so_number,project_id,status,purchase_type,
       source_production_requirement_number,payload,create_token,created_by,updated_by
     ) VALUES($1,$2,$3,'Draft','REGULAR_PO',$4,$5::jsonb,$6,'endpoint-test','endpoint-test')`,
    [
      regularSourceIndentNumber,
      salesOrderNumber,
      salesOrderPayload.soDetails.projectId,
      requirementNumber,
      JSON.stringify({
        indentNumber: regularSourceIndentNumber,
        indentDate: new Date().toISOString().slice(0, 10),
        status: 'Draft',
        purchaseType: 'REGULAR_PO',
        sourceType: 'productionRequirement',
        projectId: salesOrderPayload.soDetails.projectId,
        soNumber: salesOrderNumber,
        items: [{
          lineId: requirementCreate.body.record.items[0].lineId,
          sourceRequirementLineId: requirementCreate.body.record.items[0].lineId,
          sourceRequirementNumber: requirementNumber,
          materialName: `Regular source item ${suffix}`,
          itemPartNo: selectedPartNo,
          materialCode: selectedPartNo,
          unit: 'Nos',
          purchaseQty: 1
        }]
      }),
      `regular-source-indent-${suffix}`
    ]
  );
  const regularSourceDetail = await api(`/api/procurement/purchaseIndent/${regularSourceIndentNumber}`);
  const regularSourceEdit = await api(`/api/procurement/purchaseIndent/${regularSourceIndentNumber}`, json('PUT', {
    version: regularSourceDetail.body.record?.version,
    data: { purchaseRemarks: 'Regular PO source references are not project-source locked' }
  }));
  check(regularSourceEdit.status === 200 &&
        regularSourceEdit.body.record?.purchaseType === 'REGULAR_PO' &&
        regularSourceEdit.body.record?.purchaseRemarks === 'Regular PO source references are not project-source locked',
  'Regular PO edits do not receive the Project PO source-lock warning');

  const consumablesData = {
    ...requirementData,
    partName: `Rejected Consumables Regression Part ${suffix}`,
    purchaseType: 'CONSUMABLES'
  };
  const consumablesCreate = await api('/api/production/requirements', json('POST', {
    data: consumablesData,
    createToken: `consumables-rejected-${suffix}`
  }));
  check(consumablesCreate.status === 400 &&
        /Regular PO or Project PO/i.test(String(consumablesCreate.body.error || '')),
    'Production Item Requirements reject Consumables at backend validation',
    JSON.stringify(consumablesCreate.body));

  const projectRequirementData = {
    ...requirementData,
    projectId: salesOrderPayload.soDetails.projectId,
    partName: `Project PO Regression Part ${suffix}`,
    purchaseType: 'PROJECT_PO',
    attachments: [{ id: `project-po-file-${suffix}`, name: `project-po-${suffix}.pdf` }],
    items: requirementData.items.map((item, index) => ({
      ...item,
      hsnCode: index === 0 ? '73181500' : '82055900'
    }))
  };
  const projectRequirementCreate = await api('/api/production/requirements', json('POST', {
    data: projectRequirementData,
    createToken: `project-requirement-${suffix}`
  }));
  projectRequirementNumber = projectRequirementCreate.body.record?.requirementNumber || '';
  check(projectRequirementCreate.status === 201 && projectRequirementCreate.body.record?.purchaseType === 'PROJECT_PO',
    'Project PO requirement type is persisted independently', JSON.stringify(projectRequirementCreate.body));
  const invalidHsnEdit = await api(`/api/production/requirements/${projectRequirementNumber}`, json('PUT', {
    version: projectRequirementCreate.body.record?.version,
    data: {
      ...projectRequirementData,
      items: projectRequirementData.items.map((item, index) => ({
        ...item,
        hsnCode: index === 0 ? 'X'.repeat(33) : item.hsnCode
      }))
    }
  }));
  check(invalidHsnEdit.status === 400,
    'Project PO HSN values exceeding the supported length are rejected');
  const projectRequirementEditData = {
    ...projectRequirementData,
    items: projectRequirementData.items.map((item, index) => ({
      ...item,
      hsnCode: index === 0 ? '73181590' : item.hsnCode
    }))
  };
  const projectRequirementEdit = await api(`/api/production/requirements/${projectRequirementNumber}`, json('PUT', {
    version: projectRequirementCreate.body.record?.version,
    data: projectRequirementEditData
  }));
  check(projectRequirementEdit.status === 200,
    'Project PO HSN Code can be edited before submission', JSON.stringify(projectRequirementEdit.body));
  const savedProjectRequirement = await api(`/api/production/requirements/${projectRequirementNumber}`);
  check(savedProjectRequirement.status === 200 &&
        savedProjectRequirement.body.record?.items?.[0]?.hsnCode === '73181590' &&
        savedProjectRequirement.body.record?.items?.[1]?.hsnCode === '82055900',
  'Project PO HSN Codes persist and are returned when the requirement is reopened');
  const storedProjectHsn = await pool.query(
    'SELECT hsn_code FROM production_requirement_items WHERE requirement_number=$1 ORDER BY line_number',
    [projectRequirementNumber]
  );
  check(storedProjectHsn.rows.map((row) => row.hsn_code).join(',') === '73181590,82055900',
    'PostgreSQL stores the edited HSN Code in its dedicated detail column');
  const projectRequirementSubmit = await api(
    `/api/production/requirements/${projectRequirementNumber}/submit`,
    json('POST', { version: savedProjectRequirement.body.record.version })
  );
  check(projectRequirementSubmit.status === 200,
    'submitted Project PO requirement follows Production submission workflow', JSON.stringify(projectRequirementSubmit.body));
  const projectSubmitNotification = await pool.query(
    `SELECT target_department,notification_type,navigation_path
       FROM erp_notifications WHERE reference_id=$1 AND notification_type='project_purchase_requirement_submitted'`,
    [projectRequirementNumber]
  );
  check(projectSubmitNotification.rows[0]?.target_department === 'Purchase Department' &&
        projectSubmitNotification.rows[0]?.navigation_path?.startsWith('/purchase/project-requirements'),
  'Project PO notification is routed to Purchase and never to Store');
  const projectStoreNotification = await pool.query(
    `SELECT 1 FROM erp_notifications WHERE reference_id=$1 AND target_department='Store Department'`,
    [projectRequirementNumber]
  );
  check(projectStoreNotification.rowCount === 0,
    'Store receives no notification for Project PO submission');
  const projectRequirements = await api('/api/production/project-purchase-requirements');
  check(projectRequirements.status === 200 &&
        projectRequirements.body.records?.some((record) =>
          record.requirementNumber === projectRequirementNumber && record.items?.[0]?.hsnCode === '73181590'
        ),
  'Purchase Project PO queue returns the submitted requirement and HSN Code');

  const queuedProjectRequirement = projectRequirements.body.records?.find((record) =>
    record.requirementNumber === projectRequirementNumber);
  const projectIndentRequest = {
    items: queuedProjectRequirement.items.map((item, index) => ({
      sourceRequirementLineId: String(item.id),
      sourceRequirementStableLineId: item.lineId,
      purchaseQty: index === 0 ? 2 : 3
    })),
    createToken: `project-indent-${suffix}`
  };
  const mismatchedProjectLine = await api(
    `/api/procurement/purchase-indents/from-project-requirement/${projectRequirementNumber}`,
    json('POST', {
      createToken: `project-indent-bad-line-${suffix}`,
      items: [{
        sourceRequirementLineId: String(queuedProjectRequirement.items[0].id),
        sourceRequirementStableLineId: 'line-from-another-requirement',
        purchaseQty: 1
      }]
    })
  );
  check(mismatchedProjectLine.status === 400,
    'Project PO Indent rejects a database line ID paired with another requirement line identity');
  const projectIndentCreate = await api(
    `/api/procurement/purchase-indents/from-project-requirement/${projectRequirementNumber}`,
    json('POST', projectIndentRequest)
  );
  projectIndentNumber = projectIndentCreate.body.record?.indentNumber || '';
  check(projectIndentCreate.status === 201 && projectIndentCreate.body.record?.status === 'Submitted' &&
        projectIndentCreate.body.record?.purchaseType === 'PROJECT_PO',
  'Purchase creates a Project PO Indent already submitted for Admin approval', JSON.stringify(projectIndentCreate.body));

  const originalProjectRequirementSnapshot = (await api(`/api/production/requirements/${projectRequirementNumber}`))
    .body.record.items.map((item) => ({ lineId: item.lineId, quantity: item.quantity }));
  const initialProjectRows = salesOrderPayload.items.map((sourceItem, index) => ({
    lineId: `project-edit-${index + 1}-${suffix}`,
    itemPartNo: `PROJECT-EDIT-PART-${index + 1}-${suffix}`,
    itemCode: `PROJECT-EDIT-CODE-${index + 1}-${suffix}`,
    materialDescription: `Project edited source material ${index + 1}`,
    sourceSalesOrderRef: salesOrderNumber,
    sourceSalesOrderLineId: sourceItem.lineId,
    quantity: 1,
    unit: index === 0 ? 'Kg' : 'Nos',
    hsnCode: '73181500',
    size: `Size ${index + 1}`,
    purpose: `Purpose ${index + 1}`
  }));
  const editableProjectRequirement = await api('/api/production/requirements', json('POST', {
    createToken: `project-edit-eight-${suffix}`,
    data: {
      ...projectRequirementData,
      partName: `Project PO Editable Eight Lines ${suffix}`,
      requiredQty: 8,
      items: initialProjectRows
    }
  }));
  projectEditedRequirementNumber = editableProjectRequirement.body.record?.requirementNumber || '';
  check(editableProjectRequirement.status === 201 && editableProjectRequirement.body.record?.items.length === 8,
    'Project PO draft starts with exactly 8 saved requirement rows');
  const latestProjectRows = [
    { ...initialProjectRows[0], quantity: 2.5 },
    ...initialProjectRows.slice(4),
    {
      lineId: `project-added-manual-${suffix}`,
      itemPartNo: `PROJECT-ADDED-PART-${suffix}`,
      itemCode: `PROJECT-ADDED-CODE-${suffix}`,
      materialDescription: 'New manual Project PO material',
      quantity: 0.25,
      unit: 'Kg',
      hsnCode: '82055900',
      size: '25 mm',
      purpose: 'Replacement material'
    }
  ];
  const updatedProjectDraft = await api(`/api/production/requirements/${projectEditedRequirementNumber}`, json('PUT', {
    version: editableProjectRequirement.body.record?.version,
    data: { ...projectRequirementData, partName: `Project PO Editable Eight Lines ${suffix}`, requiredQty: 6.75, items: latestProjectRows }
  }));
  check(updatedProjectDraft.status === 200 && updatedProjectDraft.body.record?.items.length === 6,
    'Project PO draft saves 5 retained rows plus 1 added row after deleting 3');
  const reopenedProjectDraft = await api(`/api/production/requirements/${projectEditedRequirementNumber}`);
  check(reopenedProjectDraft.status === 200 && reopenedProjectDraft.body.record?.items.length === 6 &&
        reopenedProjectDraft.body.record?.qty === 6.75 &&
        reopenedProjectDraft.body.record.items[0].quantity === 2.5 &&
        reopenedProjectDraft.body.record.items[5].quantity === 0.25 &&
        reopenedProjectDraft.body.record.items[5].sourceSalesOrderLineId === '',
    'Reopened Project PO draft retains the edited decimals and does not restore deleted Sales Order rows');
  const editedProjectDbRows = await pool.query(
    'SELECT id,line_number,required_qty,item_part_no,material_description,unit,hsn_code,source_sales_order_line_id,payload FROM production_requirement_items WHERE requirement_number=$1 ORDER BY line_number',
    [projectEditedRequirementNumber]
  );
  check(editedProjectDbRows.rows.length === 6 &&
        Number(editedProjectDbRows.rows[0].required_qty) === 2.5 &&
        Number(editedProjectDbRows.rows[5].required_qty) === 0.25 &&
        editedProjectDbRows.rows[5].item_part_no === `PROJECT-ADDED-PART-${suffix}` &&
        editedProjectDbRows.rows[5].hsn_code === '82055900',
    'PostgreSQL detail rows persist the exact edited Project PO item list and quantities');
  const untouchedProjectRequirement = await api(`/api/production/requirements/${projectRequirementNumber}`);
  check(untouchedProjectRequirement.body.record?.items.map((item) => ({ lineId: item.lineId, quantity: item.quantity }))
    .every((item, index) => item.lineId === originalProjectRequirementSnapshot[index]?.lineId &&
      item.quantity === originalProjectRequirementSnapshot[index]?.quantity) &&
      untouchedProjectRequirement.body.record.items.length === originalProjectRequirementSnapshot.length,
    'Editing another requirement for the same Sales Order leaves its original Project PO lines unchanged');
  const editableProjectSubmit = await api(
    `/api/production/requirements/${projectEditedRequirementNumber}/submit`,
    json('POST', { version: reopenedProjectDraft.body.record.version })
  );
  check(editableProjectSubmit.status === 200 && editableProjectSubmit.body.record?.items.length === 6 &&
        editableProjectSubmit.body.record.items[0].quantity === 2.5,
    'Submit to Purchase submits only the latest 6 saved Project PO rows');
  const savedProjectQueue = await api('/api/production/project-purchase-requirements');
  const queuedEditableRequirement = savedProjectQueue.body.records?.find((item) =>
    item.requirementNumber === projectEditedRequirementNumber);
  check(queuedEditableRequirement?.items.length === 6 && queuedEditableRequirement.items[0].quantity === 2.5,
    'Project PO Requirements queue reads the six saved detail rows with updated quantities');
  const editedProjectIndent = await api(
    `/api/procurement/purchase-indents/from-project-requirement/${projectEditedRequirementNumber}`,
    json('POST', {
      createToken: `project-edit-indent-${suffix}`,
      items: queuedEditableRequirement.items.map((item, index) => ({
        sourceRequirementLineId: String(item.id),
        sourceRequirementStableLineId: item.lineId,
        purchaseQty: item.purchaseQty
      }))
    })
  );
  projectEditedIndentNumber = editedProjectIndent.body.record?.indentNumber || '';
  check(editedProjectIndent.status === 201 && editedProjectIndent.body.record.items.length === 6 &&
        editedProjectIndent.body.record.items.every((item, index) =>
          item.itemPartNo === latestProjectRows[index].itemPartNo &&
          item.materialDescription === latestProjectRows[index].materialDescription &&
          item.requiredQty === latestProjectRows[index].quantity &&
          item.unit === latestProjectRows[index].unit &&
          item.hsnCode === latestProjectRows[index].hsnCode &&
          item.size === latestProjectRows[index].size &&
          item.purpose === latestProjectRows[index].purpose &&
          item.sourceRequirementLineId === String(editedProjectDbRows.rows[index].id) &&
          item.sourceRequirementStableLineId === latestProjectRows[index].lineId &&
          item.sourceRequirementNumber === projectEditedRequirementNumber),
    'Project PO Indent contains exactly the 6 authoritative requirement lines and latest item fields',
    JSON.stringify(editedProjectIndent.body));
  const reopenedEditedProjectIndent = await api(`/api/procurement/purchaseIndent/${projectEditedIndentNumber}`);
  const savedProjectIndentEdit = await api(`/api/procurement/purchaseIndent/${projectEditedIndentNumber}`, json('PUT', {
    version: reopenedEditedProjectIndent.body.record?.version,
    data: { purchaseRemarks: 'Saved from exact Project PO requirement rows' }
  }));
  const finalProjectIndent = await api(`/api/procurement/purchaseIndent/${projectEditedIndentNumber}`);
  check(savedProjectIndentEdit.status === 200 && finalProjectIndent.body.record?.items.length === 6 &&
        finalProjectIndent.body.record.items[0].requiredQty === 2.5 &&
        finalProjectIndent.body.record.items[5].itemPartNo === `PROJECT-ADDED-PART-${suffix}`,
    'Editing and reopening the generated Project PO Indent preserves its exact six selected items');

  const createOneItemProjectRequirementAndIndent = async (label, sourceIndex) => {
    const sourceItem = productionSalesOrder.body.record.payload.items[sourceIndex];
    const partNo = sourceItem.itemPartNo || `SO-PART-${sourceIndex + 1}-${suffix}`;
    const line = {
      lineId: `project-isolation-${label}-${suffix}`,
      itemPartNo: partNo,
      itemCode: sourceItem.itemCode || partNo,
      materialDescription: sourceItem.description || sourceItem.itemName,
      sourceSalesOrderRef: salesOrderNumber,
      sourceSalesOrderLineId: sourceItem.lineId,
      quantity: 10,
      unit: sourceItem.unit || 'Nos',
      hsnCode: '73181590',
      size: sourceItem.size || '',
      purpose: sourceItem.purpose || ''
    };
    const created = await api('/api/production/requirements', json('POST', {
      createToken: `project-isolation-${label}-${suffix}`,
      data: {
        ...projectRequirementData,
        partName: `Isolated Project PO ${label} ${suffix}`,
        requiredQty: 10,
        qty: 10,
        items: [line]
      }
    }));
    const number = created.body.record?.requirementNumber || '';
    isolatedProjectRequirementNumbers.push(number);
    check(created.status === 201 && created.body.record?.items?.length === 1 &&
          created.body.record.items[0].itemPartNo === partNo,
      `Project PO ${label} saves exactly Sales Order item ${sourceIndex + 1}`);
    const reopenedRequirement = await api(`/api/production/requirements/${number}`);
    check(reopenedRequirement.body.record?.items?.length === 1 &&
          reopenedRequirement.body.record.items[0].itemPartNo === partNo &&
          reopenedRequirement.body.record.items[0].sourceSalesOrderLineId === sourceItem.lineId,
      `Project PO ${label} reopens with its one exact saved Sales Order line`);
    const submitted = await api(`/api/production/requirements/${number}/submit`, json('POST', {
      version: reopenedRequirement.body.record.version
    }));
    check(submitted.status === 200 && submitted.body.record?.items?.length === 1,
      `Project PO ${label} submits exactly one saved line`);
    const queue = await api('/api/production/project-purchase-requirements');
    const queued = queue.body.records?.find((record) => record.requirementNumber === number);
    check(queued?.items?.length === 1 && queued.items[0].itemPartNo === partNo,
      `Purchase queue returns only Project PO ${label}'s exact line`);
    const createdIndent = await api(
      `/api/procurement/purchase-indents/from-project-requirement/${number}`,
      json('POST', {
        createToken: `project-isolation-indent-${label}-${suffix}`,
        items: queued.items.map((item) => ({
          sourceRequirementLineId: String(item.id),
          sourceRequirementStableLineId: item.lineId,
          purchaseQty: item.purchaseQty
        }))
      })
    );
    const indentNumber = createdIndent.body.record?.indentNumber || '';
    isolatedProjectIndentNumbers.push(indentNumber);
    check(createdIndent.status === 201 && createdIndent.body.record?.items?.length === 1 &&
          createdIndent.body.record.items[0].itemPartNo === partNo &&
          createdIndent.body.record.items[0].sourceRequirementNumber === number &&
          createdIndent.body.record.items[0].sourceRequirementLineId === String(queued.items[0].id) &&
          createdIndent.body.record.items[0].sourceRequirementStableLineId === line.lineId,
      `Project PO ${label} creates a one-line indent with the exact source identities`,
      JSON.stringify(createdIndent.body));
    const reopenedIndent = await api(`/api/procurement/purchaseIndent/${indentNumber}`);
    const editedIndent = await api(`/api/procurement/purchaseIndent/${indentNumber}`, json('PUT', {
      version: reopenedIndent.body.record?.version,
      data: { purchaseRemarks: `Isolation test ${label}` }
    }));
    const savedIndent = await api(`/api/procurement/purchaseIndent/${indentNumber}`);
    check(editedIndent.status === 200 && savedIndent.body.record?.items?.length === 1 &&
          savedIndent.body.record.items[0].itemPartNo === partNo &&
          savedIndent.body.record.items[0].sourceRequirementNumber === number &&
          savedIndent.body.record.items[0].sourceRequirementLineId === String(queued.items[0].id),
      `Project PO ${label} indent edit and reopen retain its one source line`);
    return { number, partNo, indentNumber };
  };
  const isolatedProjectA = await createOneItemProjectRequirementAndIndent('A', 0);
  const isolatedProjectB = await createOneItemProjectRequirementAndIndent('B', 2);
  check(isolatedProjectA.number !== isolatedProjectB.number &&
        isolatedProjectA.indentNumber !== isolatedProjectB.indentNumber &&
        isolatedProjectA.partNo !== isolatedProjectB.partNo,
    'Two Project PO requirements for the same Sales Order retain separate source items and indents');

  const extraEditedProjectIndentLine = await api(`/api/procurement/purchaseIndent/${projectEditedIndentNumber}`, json('PUT', {
    version: finalProjectIndent.body.record.version,
    data: { items: [...finalProjectIndent.body.record.items, { lineId: `extra-${suffix}`, purchaseQty: 1 }] }
  }));
  check(extraEditedProjectIndentLine.status === 409,
    'Project PO Indent edit rejects items that are not in its source requirement');

  const projectIndentRetry = await api(
    `/api/procurement/purchase-indents/from-project-requirement/${projectRequirementNumber}`,
    json('POST', projectIndentRequest)
  );
  check(projectIndentRetry.status === 200 && projectIndentRetry.body.duplicate === true,
    'Project Indent creation is safely idempotent on a matching retry');
  const duplicateProjectIndent = await api(
    `/api/procurement/purchase-indents/from-project-requirement/${projectRequirementNumber}`,
    json('POST', { ...projectIndentRequest, createToken: `project-indent-again-${suffix}` })
  );
  check(duplicateProjectIndent.status === 409,
    'a Project PO requirement cannot create a second Purchase Indent');

  const linkedRequirementBeforeAdminEdit = await api(`/api/production/requirements/${projectRequirementNumber}`);
  const reopenedLinkedRequirement = await api(
    `/api/production/requirements/${projectRequirementNumber}/cancel`,
    json('POST', { version: linkedRequirementBeforeAdminEdit.body.record?.version, reason: 'Admin edit regression setup' })
  );
  check(reopenedLinkedRequirement.status === 200 && reopenedLinkedRequirement.body.record?.status === 'Cancelled',
    'Admin can reopen a submitted linked Project PO requirement for editing');
  const adminLinkedRequirementEdit = await api(`/api/production/requirements/${projectRequirementNumber}`, json('PUT', {
    version: reopenedLinkedRequirement.body.record?.version,
    data: {
      ...projectRequirementEditData,
      partName: `${projectRequirementEditData.partName} Admin correction`
    }
  }));
  const adminEditedLinkedRequirement = await api(`/api/production/requirements/${projectRequirementNumber}`);
  check(adminLinkedRequirementEdit.status === 200 &&
        adminLinkedRequirementEdit.body.record?.projectPurchaseWorkflow?.indentNumber === projectIndentNumber &&
        adminLinkedRequirementEdit.body.record?.indentNumbers?.includes(projectIndentNumber) &&
        adminEditedLinkedRequirement.body.record?.partName.endsWith('Admin correction'),
  'Admin can edit a Project PO requirement after an Indent is linked without losing workflow traceability',
  JSON.stringify(adminLinkedRequirementEdit.body));

  const projectIndentRow = await pool.query(
    `SELECT purchase_type,source_production_requirement_number,status,payload
       FROM purchase_indents WHERE indent_number=$1`,
    [projectIndentNumber]
  );
  const projectIndentItems = await pool.query(
    `SELECT payload FROM purchase_indent_items WHERE indent_number=$1 ORDER BY line_number`,
    [projectIndentNumber]
  );
  check(projectIndentRow.rows[0]?.purchase_type === 'PROJECT_PO' &&
        projectIndentRow.rows[0]?.source_production_requirement_number === projectRequirementNumber &&
        projectIndentRow.rows[0]?.status === 'Submitted' &&
        projectIndentRow.rows[0]?.payload?.projectId === projectRequirementData.projectId &&
        projectIndentRow.rows[0]?.payload?.attachments?.[0]?.id === `project-po-file-${suffix}` &&
        projectIndentItems.rows.length === 2 &&
        projectIndentItems.rows[0]?.payload?.itemPartNo === selectedPartNo &&
        projectIndentItems.rows[0]?.payload?.hsnCode === '73181590' &&
        projectIndentItems.rows[0]?.payload?.materialDescription === `Sales Order description ${suffix}` &&
        projectIndentItems.rows[0]?.payload?.sourceSalesOrderRef === salesOrderNumber,
  'PostgreSQL preserves Project, Sales Order, item, attachment, and source requirement details on the Indent');
  const adminNotification = await pool.query(
    `SELECT 1 FROM erp_notifications
      WHERE target_department='Admin' AND reference_id=$1
        AND event_key=$2`,
    [projectRequirementNumber, `project-purchase-indent-submitted:${projectRequirementNumber}`]
  );
  check(adminNotification.rowCount === 1,
    'Project Indent creation sends a durable Admin approval notification');

  const vendorAllocation = {
    data: {
      indentNumber: projectIndentNumber,
      groups: [{
        vendor: { name: `Project PO test vendor ${suffix}`, vendorId: `PROJECT-VENDOR-${suffix}` },
        allocations: [{ sourceLineNumber: 1, allocatedQty: 1 }]
      }]
    },
    createToken: `project-enquiry-${suffix}`
  };
  const blockedVendorEnquiry = await api('/api/procurement/vendor-enquiries/from-indent', json('POST', vendorAllocation));
  check(blockedVendorEnquiry.status === 409 && /Admin-approved/i.test(blockedVendorEnquiry.body.error || ''),
    'Vendor Enquiry is blocked until the Project Indent receives Admin approval');
  const projectIndentDetail = await api(`/api/procurement/purchaseIndent/${projectIndentNumber}`);
  const projectSourceLockEdit = await api(`/api/procurement/purchaseIndent/${projectIndentNumber}`, json('PUT', {
    version: projectIndentDetail.body.record?.version,
    data: {
      ...projectIndentDetail.body.record,
      sourceProductionRequirementNumber: `CHANGED-${projectRequirementNumber}`,
      projectId: `CHANGED-${salesOrderPayload.soDetails.projectId}`,
      soNumber: `CHANGED-${salesOrderNumber}`
    }
  }));
  check(projectSourceLockEdit.status === 409 &&
        projectSourceLockEdit.body.error === 'Project PO Purchase Indent source, Project, Sales Order, and Purchase Type cannot be changed.',
  'Project PO edits retain the source, Project, Sales Order and Purchase Type lock',
  JSON.stringify(projectSourceLockEdit.body));
  const projectPurchaseTypeLockEdit = await api(`/api/procurement/purchaseIndent/${projectIndentNumber}`, json('PUT', {
    version: projectIndentDetail.body.record?.version,
    data: {
      ...projectIndentDetail.body.record,
      purchaseType: 'REGULAR_PO'
    }
  }));
  check(projectPurchaseTypeLockEdit.status === 409 &&
        /Purchase Type cannot be changed/i.test(projectPurchaseTypeLockEdit.body.error || ''),
  'Project PO Purchase Type cannot be changed after creation',
  JSON.stringify(projectPurchaseTypeLockEdit.body));
  const approvalNotificationKey = `project-po-purchase-indent-approved:${projectIndentNumber}`;
  const beforeApprovalNotification = await pool.query(
    'SELECT 1 FROM erp_notifications WHERE event_key=$1',
    [approvalNotificationKey]
  );
  check(beforeApprovalNotification.rowCount === 0,
    'Project PO approval notification is not created before Admin approval');
  const approval = await api(`/api/procurement/purchaseIndent/${projectIndentNumber}`, json('PUT', {
    version: projectIndentDetail.body.record?.version,
    data: {
      ...projectIndentDetail.body.record,
      adminApprovedAt: new Date().toISOString(),
      adminApprovedBy: 'Endpoint Regression Admin',
      adminApprovedByEmpId: 'ADMIN-REGRESSION',
      adminApprovedRemarks: 'Project PO approval gate regression test'
    }
  }));
  check(approval.status === 200 && Boolean(approval.body.record?.adminApprovedAt),
    'Admin approval uses the existing Purchase Indent approval update');
  const approvalNotification = await pool.query(
    `SELECT target_department,notification_type,title,message,reference_id,navigation_path
       FROM erp_notifications WHERE event_key=$1`,
    [approvalNotificationKey]
  );
  const approvalNote = approvalNotification.rows[0] || {};
  check(approvalNotification.rowCount === 1 &&
        approvalNote.target_department === 'Purchase Department' &&
        approvalNote.notification_type === 'project_po_purchase_indent_approved' &&
        approvalNote.title === 'Project PO Purchase Indent Approved – Vendor Enquiry Required' &&
        approvalNote.reference_id === projectIndentNumber &&
        approvalNote.navigation_path === `/store/project/purchase-indents?indent=${encodeURIComponent(projectIndentNumber)}`,
  'Admin approval creates the Project PO Purchase Indent notification for Purchase on the Project Store indent route',
  JSON.stringify(approvalNote));
  check(approvalNote.message?.includes(
    `Project Purchase Indent ${projectIndentNumber} for Project ${projectRequirementData.projectId} has been approved by Admin. You can now proceed with Vendor Enquiry.`
  ) &&
        approvalNote.message?.includes(`Sales Order: ${salesOrderNumber}.`) &&
        approvalNote.message?.includes(`Customer: ${projectRequirementData.customer}.`) &&
        approvalNote.message?.includes('Approval Status: Approved by Admin.') &&
        approvalNote.message?.includes(`Approval Date: ${approval.body.record?.adminApprovedAt}.`),
  'Project PO approval notification contains indent, project, Sales Order, customer, approval status and approval date',
  JSON.stringify(approvalNote.message));
  const repeatedApproval = await api(`/api/procurement/purchaseIndent/${projectIndentNumber}`, json('PUT', {
    version: approval.body.record?.version,
    data: approval.body.record
  }));
  const approvalNotificationCount = await pool.query(
    'SELECT count(*)::int AS count FROM erp_notifications WHERE event_key=$1',
    [approvalNotificationKey]
  );
  check(repeatedApproval.status === 200 && approvalNotificationCount.rows[0]?.count === 1,
    'Repeated Project PO approval updates do not create duplicate notifications',
    JSON.stringify({ repeatedStatus: repeatedApproval.status, count: approvalNotificationCount.rows[0]?.count, error: repeatedApproval.body?.error }));
  const notificationsBeforeRead = await api('/api/notifications');
  const apiApprovalNotification = notificationsBeforeRead.body.records?.find((notification) =>
    notification.reference === projectIndentNumber &&
    notification.type === 'project_po_purchase_indent_approved'
  );
  check(notificationsBeforeRead.status === 200 &&
        apiApprovalNotification?.read === false &&
        apiApprovalNotification?.targetDept === 'Purchase Department' &&
        apiApprovalNotification?.link === `/store/project/purchase-indents?indent=${encodeURIComponent(projectIndentNumber)}` &&
        Number(notificationsBeforeRead.body.unreadCount) > 0,
  'The approval notification is served by the existing Notifications API as unread with the exact Project Store indent link',
  JSON.stringify(apiApprovalNotification));
  const unreadBeforeMarkRead = Number(notificationsBeforeRead.body.unreadCount);
  const approvalNotificationRead = await api('/api/notifications/read', json('POST', {
    ids: [apiApprovalNotification?.id]
  }));
  const notificationsAfterRead = await api('/api/notifications');
  check(approvalNotificationRead.status === 200 &&
        notificationsAfterRead.body.records?.find((notification) => notification.id === apiApprovalNotification?.id)?.read === true &&
        Number(notificationsAfterRead.body.unreadCount) === Math.max(0, unreadBeforeMarkRead - 1),
  'Marking the approval notification read persists its status and updates the unread count',
  JSON.stringify({ before: unreadBeforeMarkRead, after: notificationsAfterRead.body.unreadCount }));
  const regularApproval = await api(`/api/procurement/purchaseIndent/${regularSourceIndentNumber}`, json('PUT', {
    version: regularSourceEdit.body.record?.version,
    data: {
      ...regularSourceEdit.body.record,
      adminApprovedAt: new Date().toISOString(),
      adminApprovedBy: 'Endpoint Regression Admin',
      adminApprovedByEmpId: 'ADMIN-REGRESSION',
      adminApprovedRemarks: 'Regular Purchase Indent approval regression test'
    }
  }));
  const regularProjectNotification = await pool.query(
    'SELECT 1 FROM erp_notifications WHERE event_key=$1',
    [`project-po-purchase-indent-approved:${regularSourceIndentNumber}`]
  );
  check(regularApproval.status === 200 &&
        regularApproval.body.record?.purchaseType === 'REGULAR_PO' &&
        regularProjectNotification.rowCount === 0,
  'Regular Purchase Indent approval does not create a Project PO notification',
  JSON.stringify({ status: regularApproval.status, error: regularApproval.body?.error, count: regularProjectNotification.rowCount }));
  const allowedVendorEnquiry = await api('/api/procurement/vendor-enquiries/from-indent', json('POST', vendorAllocation));
  projectEnquiryNumber = allowedVendorEnquiry.body.records?.[0]?.enquiryNumber || '';
  check(allowedVendorEnquiry.status === 201 &&
        allowedVendorEnquiry.body.records?.[0]?.purchaseType === 'PROJECT_PO' &&
        allowedVendorEnquiry.body.records?.[0]?.productionRequirementNumber === projectRequirementNumber &&
        allowedVendorEnquiry.body.records?.[0]?.items?.[0]?.hsnCode === '73181590',
  'approved Project PO Indents continue through Vendor Enquiry with source/type retained',
  JSON.stringify(allowedVendorEnquiry.body));

  const cancelled = await api(`/api/production/requirements/${requirementNumber}/cancel`, json('POST', {
    version: regularSubmit.body.record.version,
    reason: 'endpoint regression cleanup'
  }));
  check(cancelled.status === 200 && cancelled.body.record?.status === 'Cancelled',
    'Item Requirements cancel records the cleanup transition');
  const deleted = await api(`/api/production/requirements/${requirementNumber}`, json('DELETE', {
    version: cancelled.body.record.version,
    reason: 'endpoint regression cleanup'
  }));
  check(deleted.status === 200, 'Item Requirements delete soft-deletes the record', JSON.stringify(deleted.body));
  const afterDelete = await api('/api/production/requirements');
  check(!afterDelete.body.records?.some((row) => row.requirementNumber === requirementNumber),
    'deleted Item Requirement is absent from the authoritative list');

  await pool.query('DELETE FROM sales_order_items WHERE so_number=$1', [salesOrderNumber]);
  const payloadOnlySalesOrder = await api(`/api/production/sales-order-references/${encodeURIComponent(salesOrderNumber)}`);
  check(payloadOnlySalesOrder.status === 200 &&
        payloadOnlySalesOrder.body.record?.payload?.items?.length === 8 &&
        payloadOnlySalesOrder.body.record.payload.items[0].itemPartNo === selectedPartNo &&
        payloadOnlySalesOrder.body.record.payload.items[1].itemPartNo === '',
  'Production Sales Order lookup can retrieve payload-only legacy lines without using Drawing No. as Item / Part No.');

  console.log(`Production Item Requirements endpoint regression: ${checks} checks passed.`);
} catch (error) {
  console.error(`Endpoint regression failed after ${checks} checks: ${error.stack || error.message}`);
  process.exitCode = 1;
} finally {
  try {
    await restoreSequences();
    for (const indentNumber of subsetIndentNumbers) {
      await pool.query('DELETE FROM purchase_indent_items WHERE indent_number=$1', [indentNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='purchaseIndent' AND record_id=$1", [indentNumber]);
      await pool.query('DELETE FROM purchase_indents WHERE indent_number=$1', [indentNumber]);
    }
    for (const number of subsetRequirementNumbers) {
      await pool.query('DELETE FROM erp_notifications WHERE reference_id=$1', [number]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=$1", [number]);
      await pool.query('DELETE FROM production_requirement_items WHERE requirement_number=$1', [number]);
      await pool.query('DELETE FROM production_requirements WHERE requirement_number=$1', [number]);
    }
    for (const indentNumber of isolatedProjectIndentNumbers) {
      await pool.query('DELETE FROM purchase_indent_items WHERE indent_number=$1', [indentNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='purchaseIndent' AND record_id=$1", [indentNumber]);
      await pool.query('DELETE FROM purchase_indents WHERE indent_number=$1', [indentNumber]);
    }
    for (const number of isolatedProjectRequirementNumbers) {
      await pool.query('DELETE FROM erp_notifications WHERE reference_id=$1', [number]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=$1", [number]);
      await pool.query('DELETE FROM production_requirement_items WHERE requirement_number=$1', [number]);
      await pool.query('DELETE FROM production_requirements WHERE requirement_number=$1', [number]);
    }
    if (projectIndentNumber) {
      await pool.query(
        'DELETE FROM erp_notifications WHERE reference_id=ANY($1::text[])',
        [[projectRequirementNumber, projectIndentNumber, projectEnquiryNumber].filter(Boolean)]
      );
      await pool.query('DELETE FROM vendor_enquiry_items WHERE indent_number=$1', [projectIndentNumber]);
      await pool.query(
        `DELETE FROM vendor_enquiry_batch_records
          WHERE batch_token IN (SELECT batch_token FROM vendor_enquiry_batches WHERE indent_number=$1)`,
        [projectIndentNumber]
      );
      await pool.query('DELETE FROM vendor_enquiry_batches WHERE indent_number=$1', [projectIndentNumber]);
      await pool.query('DELETE FROM vendor_enquiries WHERE indent_number=$1', [projectIndentNumber]);
      await pool.query('DELETE FROM purchase_indent_items WHERE indent_number=$1', [projectIndentNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='purchaseIndent' AND record_id=$1", [projectIndentNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='vendorEnquiry' AND record_id=$1", [projectEnquiryNumber]);
      await pool.query('DELETE FROM purchase_indents WHERE indent_number=$1', [projectIndentNumber]);
    }
    if (projectEditedIndentNumber) {
      await pool.query('DELETE FROM erp_notifications WHERE reference_id=$1', [projectEditedRequirementNumber]);
      await pool.query('DELETE FROM purchase_indent_items WHERE indent_number=$1', [projectEditedIndentNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='purchaseIndent' AND record_id=$1", [projectEditedIndentNumber]);
      await pool.query('DELETE FROM purchase_indents WHERE indent_number=$1', [projectEditedIndentNumber]);
    }
        if (regularSourceIndentNumber) {
          await pool.query('DELETE FROM purchase_indent_items WHERE indent_number=$1', [regularSourceIndentNumber]);
          await pool.query("DELETE FROM erp_audit_log WHERE module='purchaseIndent' AND record_id=$1", [regularSourceIndentNumber]);
          await pool.query('DELETE FROM purchase_indents WHERE indent_number=$1', [regularSourceIndentNumber]);
        }
    if (projectRequirementNumber) {
      await pool.query('DELETE FROM erp_notifications WHERE reference_id=$1', [projectRequirementNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=$1", [projectRequirementNumber]);
      await pool.query('DELETE FROM production_requirement_items WHERE requirement_number=$1', [projectRequirementNumber]);
      await pool.query('DELETE FROM production_requirements WHERE requirement_number=$1', [projectRequirementNumber]);
    }
    if (projectEditedRequirementNumber) {
      await pool.query('DELETE FROM erp_notifications WHERE reference_id=$1', [projectEditedRequirementNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=$1", [projectEditedRequirementNumber]);
      await pool.query('DELETE FROM production_requirement_items WHERE requirement_number=$1', [projectEditedRequirementNumber]);
      await pool.query('DELETE FROM production_requirements WHERE requirement_number=$1', [projectEditedRequirementNumber]);
    }
    if (requirementNumber) {
      await pool.query('DELETE FROM erp_notifications WHERE reference_id=$1', [requirementNumber]);
      await pool.query('DELETE FROM production_requirement_items WHERE requirement_number=$1', [requirementNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=$1", [requirementNumber]);
      await pool.query('DELETE FROM production_requirements WHERE requirement_number=$1', [requirementNumber]);
    }
    if (consumablesRequirementNumber) {
      await pool.query('DELETE FROM erp_notifications WHERE reference_id=$1', [consumablesRequirementNumber]);
      await pool.query('DELETE FROM production_requirement_items WHERE requirement_number=$1', [consumablesRequirementNumber]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='production_requirements' AND record_id=$1", [consumablesRequirementNumber]);
      await pool.query('DELETE FROM production_requirements WHERE requirement_number=$1', [consumablesRequirementNumber]);
    }
    await pool.query('DELETE FROM sales_order_items WHERE so_number=$1', [salesOrderNumber]);
    await pool.query("DELETE FROM erp_audit_log WHERE module='salesOrders' AND record_id=$1", [salesOrderNumber]);
    await pool.query('DELETE FROM sales_orders WHERE so_number=$1', [salesOrderNumber]);
    await pool.query('DELETE FROM stock_ledger_entries WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query('DELETE FROM inventory_location_batch_balances WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query('DELETE FROM inventory_location_balances WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query('DELETE FROM inventory_batches WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id = ANY($1::text[])", [itemCodes]);
    await pool.query('DELETE FROM inventory_items WHERE item_code = ANY($1::text[])', [itemCodes]);
    await pool.query("DELETE FROM erp_audit_log WHERE module='Master Data: Inventory Categories' AND record_id=$1", [categoryId]);
    await pool.query('DELETE FROM inventory_categories WHERE id=$1', [categoryId]);
  } catch (cleanupError) {
    console.error(`Endpoint regression fixture cleanup warning: ${cleanupError.message}`);
    process.exitCode = 1;
  }
  await stop();
  await pool.end();
}

/** Isolated PostgreSQL integration test for quotations. */
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { hasPermissionForRole } from '../server/departmentAccess.js';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required in the test process environment.');
const parsed = new URL(databaseUrl);
if (decodeURIComponent(parsed.pathname.replace(/^\//, '')) !== 'vyavastha_test') throw new Error('Refusing to run quotation tests outside vyavastha_test.');
const pg = (await import('pg')).default;
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing quotation test writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_QUOTATION_TEST_PORT || 3381);
const base = `http://127.0.0.1:${port}`;
let child;
let token;
let assertions = 0;
let machineItemCode = '';
let storeDeleteItemCode = '';
let salesEmployeeId = '';
let salesEmployeeEmail = '';
let salesSessionHash = '';
let storeManagerEmployeeId = '';
let storeManagerSessionHash = '';
const quotationTemplateIds = [];
const quantityQuotationNumbers = [];
const optionalItemQuotationNumbers = [];
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
  assertions += 1;
  console.log(`PASS ${message}`);
};
const api = async (path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}`, 'X-ERP-Department': 'Admin' } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const start = async () => {
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, ERP_RUN_STARTUP_MIGRATIONS: '1', ERP_SKIP_STARTUP_MIGRATIONS: '0', PORT: String(port) };
  delete childEnv.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: 'ignore' });
  for (let i = 0; i < 100; i += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((item) => item.version === '089_quotation_templates_and_tiers')) return;
    } catch { /* server starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Isolated quotation test server did not become ready.');
};
const stop = async () => {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  child = null;
};

try {
  await start();
  const login = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' }) });
  assert(login.status === 200 && login.body.token, 'Admin authentication succeeds on isolated test server');
  token = login.body.token;

  const validUntilColumn = await pool.query(
    "SELECT data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='quotations' AND column_name='valid_until'"
  );
  assert(validUntilColumn.rowCount === 1 && validUntilColumn.rows[0].data_type === 'date' && validUntilColumn.rows[0].is_nullable === 'YES',
    'PostgreSQL stores Valid Until as an optional DATE column');

  const templateList = await api('/api/quotations/templates');
  assert(templateList.status === 200 &&
    templateList.body.templates.some((template) => template.id === 'standard_part') &&
    templateList.body.templates.some((template) => template.id === 'quantity_based_pricing'),
  'Quotation templates are loaded from the database, including Standard and Quantity-Based formats');
  const standardTemplateDetail = await api('/api/quotations/templates/standard_part');
  assert(standardTemplateDetail.status === 200 &&
    standardTemplateDetail.body.template.id === 'standard_part' &&
    Array.isArray(standardTemplateDetail.body.template.config.columns),
  'Template details are retrieved by template ID rather than the quotation-number route');
  const missingTemplateDetail = await api('/api/quotations/templates/not-a-template');
  assert(missingTemplateDetail.status === 404 && missingTemplateDetail.body.error === 'Quotation template not found.',
    'Missing template details report a template-specific 404');
  const createdCustomTemplate = await api('/api/quotations/templates', {
    method: 'POST',
    body: JSON.stringify({
      name: `Saved Template ${randomUUID().slice(0, 8)}`,
      description: 'Template CRUD persistence test',
      templateType: 'standard',
      config: standardTemplateDetail.body.template.config
    })
  });
  assert(createdCustomTemplate.status === 201 && createdCustomTemplate.body.template.active,
    'Administrator can create and save a new database-backed quotation template');
  quotationTemplateIds.push(createdCustomTemplate.body.template.id);
  const refreshedTemplates = await api('/api/quotations/templates');
  assert(refreshedTemplates.status === 200 &&
    refreshedTemplates.body.templates.some((template) => template.id === createdCustomTemplate.body.template.id),
  'A newly created template remains available after reloading the PostgreSQL template catalog');

  const copiedQuantityTemplate = await api('/api/quotations/templates/quantity_based_pricing/duplicate', {
    method: 'POST',
    body: JSON.stringify({ name: `Quantity Tier Test ${randomUUID().slice(0, 8)}` })
  });
  assert(copiedQuantityTemplate.status === 201 && copiedQuantityTemplate.body.template.active === false,
    'Administrator can duplicate a quantity-based quotation template as an inactive template');
  const quantityTemplate = copiedQuantityTemplate.body.template;
  quotationTemplateIds.push(quantityTemplate.id);
  const configuredTiers = [
    ...quantityTemplate.config.quantityTiers,
    { id: 'tier-5000', threshold: 5000, label: '5,000 pcs' },
    { id: 'tier-10000', threshold: 10000, label: '10,000 pcs' },
    { id: 'tier-50000', threshold: 50000, label: '50,000 pcs' }
  ];
  const configuredTemplate = await api(`/api/quotations/templates/${encodeURIComponent(quantityTemplate.id)}`, {
    method: 'PUT',
    body: JSON.stringify({
      name: quantityTemplate.name,
      description: quantityTemplate.description,
      templateType: quantityTemplate.templateType,
      config: { ...quantityTemplate.config, quantityTiers: configuredTiers },
      version: quantityTemplate.version
    })
  });
  assert(configuredTemplate.status === 200 && configuredTemplate.body.template.config.quantityTiers.length === 6,
    'Template configuration persists an unbounded quantity-tier list in ascending order');
  const activeQuantityTemplate = configuredTemplate.body.template;
  const activatedTemplate = await api(`/api/quotations/templates/${encodeURIComponent(activeQuantityTemplate.id)}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ active: true, version: activeQuantityTemplate.version })
  });
  assert(activatedTemplate.status === 200 && activatedTemplate.body.template.active,
    'Administrator can activate a saved custom quotation template');
  const inactiveCustomTemplate = await api(`/api/quotations/templates/${encodeURIComponent(createdCustomTemplate.body.template.id)}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ active: false, version: createdCustomTemplate.body.template.version })
  });
  assert(inactiveCustomTemplate.status === 200 && inactiveCustomTemplate.body.template.active === false,
    'Administrator can deactivate a saved custom quotation template');

  await stop();
  await start();
  const restartLogin = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
  });
  assert(restartLogin.status === 200 && restartLogin.body.token,
    'Admin authentication succeeds after a complete quotation API restart');
  token = restartLogin.body.token;
  const afterRestartTemplates = await api('/api/quotations/templates');
  const restartedActiveTemplate = afterRestartTemplates.body.templates?.find((template) =>
    template.id === activatedTemplate.body.template.id
  );
  const restartedInactiveTemplate = afterRestartTemplates.body.templates?.find((template) =>
    template.id === createdCustomTemplate.body.template.id
  );
  assert(afterRestartTemplates.status === 200 &&
    restartedActiveTemplate?.active === true &&
    restartedInactiveTemplate?.active === false,
  'Quotation template activation and inactivity persist across a backend restart');
  const restartTemplateCounts = await pool.query(
    `SELECT id,count(*)::int AS count FROM quotation_templates
      WHERE id=ANY($1::text[]) GROUP BY id`,
    [[activatedTemplate.body.template.id, createdCustomTemplate.body.template.id]]
  );
  assert(restartTemplateCounts.rows.every((row) => row.count === 1),
    'Repeated template initialization does not create duplicate template records');

  const invalidTemplateConfig = await api(`/api/quotations/templates/${encodeURIComponent(activatedTemplate.body.template.id)}`, {
    method: 'PUT',
    body: JSON.stringify({
      name: activeQuantityTemplate.name,
      description: activeQuantityTemplate.description,
      templateType: activeQuantityTemplate.templateType,
      config: {
        ...activeQuantityTemplate.config,
        quantityTiers: [
          ...activeQuantityTemplate.config.quantityTiers,
          { id: 'tier-duplicate', threshold: 5000, label: 'Duplicate threshold' }
        ]
      },
      version: activatedTemplate.body.template.version
    })
  });
  assert(invalidTemplateConfig.status === 400,
    'Template API rejects duplicate quantity thresholds instead of saving invalid pricing rules');

  const salesTemplateList = await api('/api/quotations/templates', {
    headers: { Authorization: `Bearer ${`quotation-sales-${randomUUID()}`}`, 'X-ERP-Department': 'Sales Department' }
  });
  assert(salesTemplateList.status === 401, 'Quotation template configuration remains protected by authentication');

  machineItemCode = `QMP-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  await pool.query(
    `INSERT INTO inventory_items(item_code,material_name,category,unit,hsn_code,payload)
     VALUES($1,$2,'Machine Sub-Part','Nos','8479',$3::jsonb)`,
    [machineItemCode, 'Quotation Machine Fixture', JSON.stringify({
      description: 'Quotation sub-part searchable description',
      specification: 'SS304 test spec'
    })]
  );
  salesEmployeeId = `QMP-EMP-${randomUUID().slice(0, 12)}`;
  salesEmployeeEmail = `${salesEmployeeId.toLowerCase()}@example.test`;
  await pool.query(
    `INSERT INTO employees(id,employee_id,name,email,password_hash,active,department,role,role_key,department_assignments,payload,created_by,updated_by)
     VALUES($1,$1,'Quotation Sales Permission Test',$2,'',true,'Sales Department','Sales Employee','sales_employee',$3::jsonb,'{}'::jsonb,'quotation-test','quotation-test')`,
    [salesEmployeeId, salesEmployeeEmail, JSON.stringify([{ department: 'Sales Department', role: 'Sales Employee', roleKey: 'sales_employee' }])]
  );
  const salesToken = `quotation-sales-${randomUUID()}`;
  salesSessionHash = createHash('sha256').update(salesToken).digest('hex');
  await pool.query(
    `INSERT INTO erp_sessions(token_hash,user_id,email,display_name,role,role_key,department,employee_id,expires_at)
     VALUES($1,$2,$3,'Quotation Sales Permission Test','Sales Employee','sales_employee','Sales Department',$2,now()+interval '1 hour')`,
    [salesSessionHash, salesEmployeeId, salesEmployeeEmail]
  );
  const salesHeaders = { Authorization: `Bearer ${salesToken}`, 'X-ERP-Department': 'Sales Department' };
  const salesTemplates = await api('/api/quotations/templates', { headers: salesHeaders });
  assert(salesTemplates.status === 200 &&
    salesTemplates.body.templates.some((template) => template.id === 'standard_part') &&
    !salesTemplates.body.templates.some((template) => template.active === false),
  'Sales users can select active database templates without access to inactive administrator drafts');
  const salesQuotationPageData = await api('/api/quotations', { headers: salesHeaders });
  assert(salesQuotationPageData.status === 200, 'Sales Employee can load quotation data for the quotation creation page');
  const machineItemByName = await api('/api/inventory/item-lookup?search=Quotation%20Machine%20Fixture', { headers: salesHeaders });
  assert(machineItemByName.status === 200 && machineItemByName.body.records.some((row) => row.itemCode === machineItemCode), 'Sales Employee can read Inventory Item Master lookup results by item name');
  const machineItemByCode = await api(`/api/inventory/item-lookup?search=${encodeURIComponent(machineItemCode)}`, { headers: salesHeaders });
  assert(machineItemByCode.status === 200 && machineItemByCode.body.records.length === 1, 'quotation item search supports item code');
  const machineItemByDescription = await api('/api/inventory/item-lookup?search=searchable%20description', { headers: salesHeaders });
  assert(machineItemByDescription.status === 200 && machineItemByDescription.body.records.some((row) => row.itemCode === machineItemCode), 'quotation item search supports Inventory Item Master descriptions');
  const selectedItem = machineItemByName.body.records.find((row) => row.itemCode === machineItemCode);
  assert(selectedItem.description === 'Quotation sub-part searchable description' && selectedItem.hsnSac === '8479' && selectedItem.specification === 'SS304 test spec' && !('currentQty' in selectedItem) && !('unitCost' in selectedItem), 'quotation item lookup returns only descriptive item fields, never stock quantities or inventory cost');
  const generalInventoryRead = await api('/api/inventory/items', { headers: salesHeaders });
  assert(generalInventoryRead.status === 403, 'Sales Employee still cannot use the general Inventory Item Master API');
  const inventoryWrites = await Promise.all([
    api('/api/inventory/items', { method: 'POST', headers: salesHeaders, body: JSON.stringify({ data: { itemCode: machineItemCode, materialName: 'Blocked' } }) }),
    api(`/api/inventory/items/${encodeURIComponent(machineItemCode)}`, { method: 'DELETE', headers: salesHeaders, body: JSON.stringify({ reason: 'Blocked' }) }),
    api('/api/inventory/opening-stock', { method: 'POST', headers: salesHeaders, body: '{}' }),
    api('/api/inventory/adjustments', { method: 'POST', headers: salesHeaders, body: '{}' }),
    api('/api/inventory/transfers', { method: 'POST', headers: salesHeaders, body: '{}' })
  ]);
  assert(inventoryWrites.every((result) => result.status === 403), 'Sales Employee is denied inventory add, delete, receive/opening-stock, adjust, and transfer operations');
  assert(hasPermissionForRole('sales_employee', 'inventory.item.lookup') &&
    !hasPermissionForRole('sales_employee', 'inventory.view') &&
    !hasPermissionForRole('sales_employee', 'inventory.manage') &&
    !hasPermissionForRole('sales_employee', 'inventory.adjust') &&
    hasPermissionForRole('store_manager', 'inventory.view') && hasPermissionForRole('store_manager', 'inventory.adjust'),
  'quotation-only read scope does not grant Sales general Inventory permissions and preserves Store Manager permissions');
  const adminInventoryRead = await api('/api/inventory/items');
  assert(adminInventoryRead.status === 200, 'Admin retains the existing general Inventory Item Master access');
  storeManagerEmployeeId = `QMP-STORE-${randomUUID().slice(0, 12)}`;
  const storeManagerEmail = `${storeManagerEmployeeId.toLowerCase()}@example.test`;
  await pool.query(
    `INSERT INTO employees(id,employee_id,name,email,password_hash,active,department,role,role_key,department_assignments,payload,created_by,updated_by)
     VALUES($1,$1,'Inventory Store Manager Test',$2,'',true,'Store Department','Store Manager','store_manager',$3::jsonb,'{}'::jsonb,'quotation-test','quotation-test')`,
    [storeManagerEmployeeId, storeManagerEmail, JSON.stringify([{ department: 'Store Department', role: 'Store Manager', roleKey: 'store_manager' }])]
  );
  const storeManagerToken = `quotation-store-manager-${randomUUID()}`;
  storeManagerSessionHash = createHash('sha256').update(storeManagerToken).digest('hex');
  await pool.query(
    `INSERT INTO erp_sessions(token_hash,user_id,email,display_name,role,role_key,department,employee_id,expires_at)
     VALUES($1,$2,$3,'Inventory Store Manager Test','Store Manager','store_manager','Store Department',$2,now()+interval '1 hour')`,
    [storeManagerSessionHash, storeManagerEmployeeId, storeManagerEmail]
  );
  const storeManagerInventoryRead = await api('/api/inventory/items', {
    headers: { Authorization: `Bearer ${storeManagerToken}`, 'X-ERP-Department': 'Store Department' }
  });
  assert(storeManagerInventoryRead.status === 200, 'Store Manager retains general Inventory Item Master reads');
  storeDeleteItemCode = `QMP-D-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const storeDeleteCreated = await api('/api/inventory/items', {
    method: 'POST',
    headers: { Authorization: `Bearer ${storeManagerToken}`, 'X-ERP-Department': 'Store Department' },
    body: JSON.stringify({ data: { itemCode: storeDeleteItemCode, materialName: 'Store deletion test item', unit: 'Nos' }, version: 0 })
  });
  assert(storeDeleteCreated.status === 201, 'Store Manager can create an Inventory Item Master record');
  const storeDeleteResult = await api(`/api/inventory/items/${encodeURIComponent(storeDeleteItemCode)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${storeManagerToken}`, 'X-ERP-Department': 'Store Department' },
    body: JSON.stringify({ version: 1, reason: 'Isolated Store Manager item deletion test' })
  });
  assert(storeDeleteResult.status === 200 && storeDeleteResult.body.record.deleted_at, 'Store Manager can soft-delete an unused zero-stock item with a reason');

  const number = await api('/api/quotations/next-number', { method: 'POST', body: '{}' });
  assert(number.status === 200 && /^QT\d{6,}$/.test(number.body.quotationNumber), 'Database reserves a quotation number in the existing QTYYYY sequence format');
  const quotationNumber = number.body.quotationNumber;
  const stockBeforeQuotation = await pool.query('SELECT current_qty FROM inventory_items WHERE item_code=$1', [machineItemCode]);
  const createToken = randomUUID();
  const payload = {
    companyDetails: { companyName: 'Test Company' },
    customerDetails: {
      customerName: 'Mr. Rohan Shetty', companyName: 'Aarav Precision Components',
      address: '12 Industrial Estate, Peenya, Bengaluru, Karnataka 560058',
      contactNumber: '9000000001', gstNumber: '29AABCA1001A1Z1', state: 'Karnataka'
    },
    quotationDetails: { quotationNumber, quotationDate: new Date().toISOString().slice(0, 10), currency: 'INR', exchangeRate: 1, projectId: 'QTEST' },
    items: [{
      partNumber: 'QUOTE-PART-001', itemName: 'Test item', quantity: 2, unitPrice: 10, amount: 20,
      subParts: [
        {
          inventoryItemCode: machineItemCode,
          inventoryItemName: 'Quotation Machine Fixture',
          description: 'Quotation sub-part searchable description',
          quantity: 2,
          unit: 'Nos',
          hsnSac: '8479',
          category: 'Machine Sub-Part',
          specification: 'SS304 test spec',
          inventoryItemSnapshot: selectedItem
        },
        {
          inventoryItemCode: 'SECOND-QMP-FIXTURE',
          inventoryItemName: 'Second quotation sub-part',
          description: 'Second quotation sub-part',
          quantity: 1,
          unit: 'Each'
        },
        {
          entryMode: 'manual',
          isManual: true,
          inventoryItemCode: '',
          inventoryItemId: null,
          subPartName: 'Handmade bracket',
          partNumber: 'HB-7',
          description: 'Cut and drilled to drawing',
          quantity: 3,
          unit: 'Nos'
        }
      ]
    }],
    totals: { grandTotal: 20 }
  };
  const created = await api('/api/quotations', { method: 'POST', body: JSON.stringify({ data: payload, createToken }) });
  assert(created.status === 201 && created.body.record.version === 1, `Create returns database-confirmed quotation version 1 (${created.status})`);
  const stockAfterQuotation = await pool.query('SELECT current_qty FROM inventory_items WHERE item_code=$1', [machineItemCode]);
  assert(Number(stockAfterQuotation.rows[0]?.current_qty) === Number(stockBeforeQuotation.rows[0]?.current_qty), 'saving a quotation with an inventory-linked sub-part does not change inventory quantity');
  const duplicate = await api('/api/quotations', { method: 'POST', body: JSON.stringify({ data: payload, createToken }) });
  assert(duplicate.status === 200 && duplicate.body.duplicate, 'Retry with the same idempotency token returns the existing quotation');

  const list = await api('/api/quotations');
  assert(list.status === 200 && list.body.records.some((item) => item.reference === quotationNumber), 'List and refresh read the quotation from PostgreSQL');
  const detail = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`);
  assert(detail.status === 200 && detail.body.record.payload.items[0].itemName === 'Test item' &&
    detail.body.record.payload.customerDetails.customerName === 'Mr. Rohan Shetty' &&
    detail.body.record.payload.customerDetails.companyName === 'Aarav Precision Components' &&
    detail.body.record.payload.customerDetails.address === '12 Industrial Estate, Peenya, Bengaluru, Karnataka 560058' &&
    detail.body.record.payload.customerDetails.contactNumber === '9000000001' &&
    detail.body.record.payload.customerDetails.gstNumber === '29AABCA1001A1Z1' &&
    detail.body.record.payload.customerDetails.state === 'Karnataka' &&
    detail.body.record.payload.items[0].partNumber === 'QUOTE-PART-001' &&
    detail.body.record.payload.items[0].subParts[0].inventoryItemCode === machineItemCode &&
    detail.body.record.payload.items[0].subParts[0].inventoryItemSnapshot.specification === 'SS304 test spec' &&
    detail.body.record.payload.items[0].subParts[1].inventoryItemCode === 'SECOND-QMP-FIXTURE' &&
    detail.body.record.payload.items[0].subParts[2].entryMode === 'manual' &&
    detail.body.record.payload.items[0].subParts[2].subPartName === 'Handmade bracket' &&
    detail.body.record.payload.items[0].subParts[2].inventoryItemCode === '',
  'Detail read restores inventory-linked and manual sub-parts with their respective references and snapshots');
  const optionalItemCases = [
    { label: 'complete item with GST', validUntil: '2027-01-15', item: { itemName: 'GST item', quantity: '2', unitPrice: '10', amount: 20, gstAmount: 3.6 }, total: 23.6 },
    { label: 'blank Item Description', item: { itemName: '', quantity: '2', unitPrice: '10', amount: 20, gstAmount: 3.6 }, total: 23.6 },
    { label: 'blank Qty', item: { itemName: 'Qty omitted', quantity: '', unitPrice: '10', amount: 0, gstAmount: 0 }, total: 0 },
    { label: 'blank Price', item: { itemName: 'Price omitted', quantity: '2', unitPrice: '', amount: 0, gstAmount: 0 }, total: 0 },
    { label: 'multiple optional fields blank', item: { itemName: '', quantity: '', unitPrice: '', amount: 0, gstAmount: 0 }, total: 0 }
  ];
  for (const [index, scenario] of optionalItemCases.entries()) {
    const nextNumber = await api('/api/quotations/next-number', { method: 'POST', body: '{}' });
    const optionalNumber = nextNumber.body.quotationNumber;
    const optionalPayload = {
      companyDetails: { companyName: 'Optional Fields Test Company' },
      customerDetails: { customerName: 'Optional Fields Test Customer', companyName: 'Optional Fields Test Company' },
      quotationDetails: {
        quotationNumber: optionalNumber,
        quotationDate: new Date().toISOString().slice(0, 10),
        validUntil: scenario.validUntil || '',
        quotationTemplate: 'standard_part',
        templateVersion: standardTemplateDetail.body.template.version,
        templateSnapshot: standardTemplateDetail.body.template.config,
        currency: 'INR', projectId: `OPT${index}`
      },
      items: [{ partNumber: `OPT-${index}`, hsnSac: '', unit: 'Nos', gst: '18', ...scenario.item }],
      totals: { subtotal: scenario.item.amount, totalGST: scenario.item.gstAmount, cgst: scenario.item.gstAmount / 2, sgst: scenario.item.gstAmount / 2, grandTotal: scenario.total }
    };
    const optionalCreate = await api('/api/quotations', {
      method: 'POST', body: JSON.stringify({ data: optionalPayload, createToken: randomUUID() })
    });
    assert(optionalCreate.status === 201, `Quotation saves with ${scenario.label} (${optionalCreate.status})`);
    optionalItemQuotationNumbers.push(optionalNumber);
    const optionalRead = await api(`/api/quotations/${encodeURIComponent(optionalNumber)}`);
    const savedOptionalItem = optionalRead.body.record?.payload?.items?.[0];
    assert(optionalRead.status === 200 && savedOptionalItem?.itemName === scenario.item.itemName &&
      savedOptionalItem?.quantity === scenario.item.quantity && savedOptionalItem?.unitPrice === scenario.item.unitPrice &&
      savedOptionalItem?.amount === scenario.item.amount && optionalRead.body.record.payload.totals.grandTotal === scenario.total,
    `PostgreSQL reopens the ${scenario.label} quotation without inventing an amount`);
  }
  const expiryQuotationNumber = optionalItemQuotationNumbers[0];
  const expiryRecord = await api(`/api/quotations/${encodeURIComponent(expiryQuotationNumber)}`);
  assert(expiryRecord.body.record.payload.quotationDetails.validUntil === '2027-01-15',
    'Quotation retrieval returns the saved Valid Until value');
  const editedExpiryPayload = {
    ...expiryRecord.body.record.payload,
    quotationDetails: { ...expiryRecord.body.record.payload.quotationDetails, validUntil: '2027-02-01' }
  };
  const expiryEdit = await api(`/api/quotations/${encodeURIComponent(expiryQuotationNumber)}`, {
    method: 'PUT', body: JSON.stringify({ data: editedExpiryPayload, version: expiryRecord.body.record.version })
  });
  assert(expiryEdit.status === 200 && expiryEdit.body.record.payload.quotationDetails.validUntil === '2027-02-01',
    'Quotation edit persists a changed Valid Until date');
  const expiryColumnValue = await pool.query('SELECT valid_until::text AS valid_until FROM quotations WHERE quotation_number=$1', [expiryQuotationNumber]);
  assert(expiryColumnValue.rows[0]?.valid_until === '2027-02-01',
    'Edited Valid Until value is stored in the PostgreSQL DATE column');
  const dateBeforeQuotation = new Date(`${editedExpiryPayload.quotationDetails.quotationDate}T00:00:00.000Z`);
  dateBeforeQuotation.setUTCDate(dateBeforeQuotation.getUTCDate() - 1);
  const invalidExpiry = await api(`/api/quotations/${encodeURIComponent(expiryQuotationNumber)}`, {
    method: 'PUT', body: JSON.stringify({
      data: { ...editedExpiryPayload, quotationDetails: { ...editedExpiryPayload.quotationDetails, validUntil: dateBeforeQuotation.toISOString().slice(0, 10) } },
      version: expiryEdit.body.record.version
    })
  });
  assert(invalidExpiry.status === 400 && /cannot be earlier/i.test(invalidExpiry.body.error),
    'Backend rejects a Valid Until date earlier than the Quotation Date');
  const savedQuotationItem = await pool.query(
    'SELECT item_part_number FROM quotation_items WHERE quotation_number=$1 AND line_number=1',
    [quotationNumber]
  );
  assert(savedQuotationItem.rows[0]?.item_part_number === 'QUOTE-PART-001', 'Quotation item part number is stored in its quotation-specific relational column');

  const quantityNumberResult = await api('/api/quotations/next-number', { method: 'POST', body: '{}' });
  const quantityQuotationNumber = quantityNumberResult.body.quotationNumber;
  quantityQuotationNumbers.push(quantityQuotationNumber);
  const tierPrices = {
    'tier-500': '15',
    'tier-1000': '14',
    'tier-2000': '13',
    'tier-5000': '12',
    'tier-10000': '7.5',
    'tier-50000': '6.5',
    'tier-75000': '5.5'
  };
  const quantityPayload = {
    companyDetails: { companyName: 'Test Company' },
    customerDetails: { customerName: 'Quantity Tier Test Customer', companyName: 'Test Company' },
    quotationDetails: {
      quotationNumber: quantityQuotationNumber,
      quotationDate: new Date().toISOString().slice(0, 10),
      quotationTemplate: activatedTemplate.body.template.id,
      templateVersion: activatedTemplate.body.template.version,
      templateSnapshot: activatedTemplate.body.template.config,
      currency: 'USD',
      exchangeRate: 83.45,
      taxMode: 'inter',
      projectId: 'QTIER'
    },
    items: [
        { partNumber: 'TIER-PART-A', itemName: 'First tier item', unit: 'Nos', gst: 18, tierPrices },
        { partNumber: 'TIER-PART-B', itemName: '', unit: 'Each', gst: 18, tierPrices: { ...tierPrices, 'tier-10000': '8' } }
    ]
  };
  const quantityCreated = await api('/api/quotations', {
    method: 'POST',
    body: JSON.stringify({ data: quantityPayload, createToken: randomUUID() })
  });
  assert(quantityCreated.status === 201 &&
    quantityCreated.body.record.payload.items[0].tierPrices['tier-10000'] === '7.5' &&
    quantityCreated.body.record.payload.items[1].itemName === '' &&
    quantityCreated.body.record.payload.items[0].amount === 0 &&
    quantityCreated.body.record.payload.totals.grandTotal === 0,
  'USD quantity quotation stores all tier prices without calculating an amount or total');
  const quantityStored = await pool.query(
    `SELECT q.template_id,q.template_version,q.template_snapshot,
            qi.tier_prices,qi.item_part_number
     FROM quotations q JOIN quotation_items qi ON qi.quotation_number=q.quotation_number
     WHERE q.quotation_number=$1 ORDER BY qi.line_number`,
    [quantityQuotationNumber]
  );
  assert(quantityStored.rowCount === 2 &&
    quantityStored.rows[0].template_id === activatedTemplate.body.template.id &&
    quantityStored.rows[0].template_snapshot.quantityTiers.length === 6 &&
    quantityStored.rows[0].tier_prices['tier-10000'] === '7.5' &&
    quantityStored.rows[0].item_part_number === 'TIER-PART-A',
  'PostgreSQL stores the selected template snapshot, unlimited tier configuration, per-item prices, and part numbers');

  const quantityWithDuplicateTier = await api(`/api/quotations/templates/${encodeURIComponent(activatedTemplate.body.template.id)}`, {
    method: 'PUT',
    body: JSON.stringify({
      name: activatedTemplate.body.template.name,
      description: activatedTemplate.body.template.description,
      templateType: activatedTemplate.body.template.templateType,
      config: {
        ...activatedTemplate.body.template.config,
        quantityTiers: [
          ...activatedTemplate.body.template.config.quantityTiers,
          { id: 'tier-duplicate', threshold: 50000, label: 'Duplicate 50,000 pcs' }
        ]
      },
      version: activatedTemplate.body.template.version
    })
  });
  assert(quantityWithDuplicateTier.status === 400,
    'Server rejects duplicate quantity tier thresholds');

  const expandedTemplate = await api(`/api/quotations/templates/${encodeURIComponent(activatedTemplate.body.template.id)}`, {
    method: 'PUT',
    body: JSON.stringify({
      name: activatedTemplate.body.template.name,
      description: activatedTemplate.body.template.description,
      templateType: activatedTemplate.body.template.templateType,
      config: {
        ...activatedTemplate.body.template.config,
        quantityTiers: [
          ...activatedTemplate.body.template.config.quantityTiers,
          { id: 'tier-75000', threshold: 75000, label: '75,000 pcs' }
        ]
      },
      version: activatedTemplate.body.template.version
    })
  });
  assert(expandedTemplate.status === 200, 'Administrator can add another quantity tier after quotations exist');
  const historicalQuantity = await api(`/api/quotations/${encodeURIComponent(quantityQuotationNumber)}`);
  assert(historicalQuantity.status === 200 &&
    historicalQuantity.body.record.payload.quotationDetails.templateSnapshot.quantityTiers.length === 6,
  'Editing a template does not alter a saved quotation template snapshot');
  const editedQuantityPayload = historicalQuantity.body.record.payload;
  editedQuantityPayload.items[0].tierPrices['tier-10000'] = '7.25';
  const quantityUpdated = await api(`/api/quotations/${encodeURIComponent(quantityQuotationNumber)}`, {
    method: 'PUT',
    body: JSON.stringify({ data: editedQuantityPayload, version: historicalQuantity.body.record.version })
  });
  assert(quantityUpdated.status === 200 &&
    quantityUpdated.body.record.payload.items[0].tierPrices['tier-10000'] === '7.25' &&
    quantityUpdated.body.record.payload.items[0].amount === 0 &&
    quantityUpdated.body.record.payload.quotationDetails.templateSnapshot.quantityTiers.length === 6,
  'Editing a saved quantity quotation restores tier prices without recalculating totals');
  const salesQuantityEditPayload = historicalQuantity.body.record.payload;
  salesQuantityEditPayload.items[0].tierPrices['tier-5000'] = '11.75';
  const salesQuantityUpdated = await api(`/api/quotations/${encodeURIComponent(quantityQuotationNumber)}`, {
    method: 'PUT',
    headers: salesHeaders,
    body: JSON.stringify({ data: salesQuantityEditPayload, version: quantityUpdated.body.record.version })
  });
  assert(salesQuantityUpdated.status === 200 &&
    salesQuantityUpdated.body.record.payload.items[0].tierPrices['tier-5000'] === '11.75',
  'Sales can edit and persist custom PCS tier prices for a Quantity-Based quotation');
  const updatedTierPrice = await pool.query(
    `SELECT tier_prices->>'tier-10000' AS tier_price
     FROM quotation_items WHERE quotation_number=$1 AND line_number=1`,
    [quantityQuotationNumber]
  );
  assert(updatedTierPrice.rows[0]?.tier_price === '7.25',
    'Editing and saving persists the changed per-item tier price to PostgreSQL');

  const inrQuantityNumberResult = await api('/api/quotations/next-number', { method: 'POST', body: '{}' });
  const inrQuantityNumber = inrQuantityNumberResult.body.quotationNumber;
  quantityQuotationNumbers.push(inrQuantityNumber);
  const inrQuantityPayload = {
    ...quantityPayload,
    quotationDetails: {
      ...quantityPayload.quotationDetails,
      quotationNumber: inrQuantityNumber,
      currency: 'INR',
      exchangeRate: 1
    },
    items: [{ ...quantityPayload.items[0] }]
  };
  const inrQuantityCreated = await api('/api/quotations', {
    method: 'POST',
    body: JSON.stringify({ data: inrQuantityPayload, createToken: randomUUID() })
  });
  assert(inrQuantityCreated.status === 201 &&
    inrQuantityCreated.body.record.payload.quotationDetails.currency === 'INR' &&
    inrQuantityCreated.body.record.payload.items[0].tierPrices['tier-500'] === '15',
  'Quantity-based quotations preserve entered INR prices without converting them');

  const updateA = { ...payload, items: [{ ...payload.items[0], partNumber: 'QUOTE-PART-A' }], quotationDetails: { ...payload.quotationDetails, notes: 'Concurrent A' } };
  const updateB = { ...payload, items: [{ ...payload.items[0], partNumber: 'QUOTE-PART-B' }], quotationDetails: { ...payload.quotationDetails, notes: 'Concurrent B' } };
  const concurrent = await Promise.all([
    api(`/api/quotations/${encodeURIComponent(quotationNumber)}`, { method: 'PUT', body: JSON.stringify({ data: updateA, version: 1 }) }),
    api(`/api/quotations/${encodeURIComponent(quotationNumber)}`, { method: 'PUT', body: JSON.stringify({ data: updateB, version: 1 }) })
  ]);
  assert(concurrent.filter((item) => item.status === 200).length === 1 && concurrent.filter((item) => item.status === 409).length === 1, 'Concurrent edits allow one versioned update and reject the stale update');
  const concurrentWinner = concurrent.find((item) => item.status === 200);
  const updatedDetail = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`);
  assert(updatedDetail.body.record.payload.items[0].partNumber === concurrentWinner.body.record.payload.items[0].partNumber,
    'Quotation item part-number edits are returned after saving and reopening');
  const updatedQuotationItem = await pool.query(
    'SELECT item_part_number FROM quotation_items WHERE quotation_number=$1 AND line_number=1',
    [quotationNumber]
  );
  assert(updatedQuotationItem.rows[0]?.item_part_number === concurrentWinner.body.record.payload.items[0].partNumber,
    'Editing the quotation updates the relational item/part-number value');
  const stale = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`, { method: 'PUT', body: JSON.stringify({ data: payload, version: 1 }) });
  assert(stale.status === 409, 'Stale-version update is rejected');

  const persisted = await pool.query('SELECT version,deleted_at,payload FROM quotations WHERE quotation_number=$1', [quotationNumber]);
  assert(persisted.rowCount === 1 && Number(persisted.rows[0].version) === 2 && persisted.rows[0].payload.quotationDetails.notes?.startsWith('Concurrent'), 'Actual PostgreSQL row contains the winning concurrent edit');
  const deleted = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`, { method: 'DELETE', body: JSON.stringify({ version: 2, reason: 'Automated isolated API test' }) });
  assert(deleted.status === 200, 'Admin deletion is confirmed by the API');
  const tombstone = await pool.query('SELECT deleted_at,deleted_by,delete_reason FROM quotations WHERE quotation_number=$1', [quotationNumber]);
  assert(tombstone.rowCount === 1 && tombstone.rows[0].deleted_at && tombstone.rows[0].deleted_by, 'Delete is durable soft deletion with actor and reason in PostgreSQL');
  const audits = await pool.query("SELECT action FROM erp_audit_log WHERE module='quotations' AND record_id=$1 ORDER BY id", [quotationNumber]);
  assert(audits.rows.some((row) => row.action === 'CREATE') && audits.rows.some((row) => row.action === 'UPDATE') && audits.rows.some((row) => row.action === 'SOFT_DELETE'), 'Create, update, and deletion audit rows are preserved');
  assert((await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`)).status === 404, 'Deleted quotation is absent from authoritative active detail reads');

  await stop();
  await start();
  const afterRestart = await api(`/api/quotations/${encodeURIComponent(quotationNumber)}`);
  assert(afterRestart.status === 404, 'Deleted state remains authoritative after server restart');
  const reused = await api('/api/quotations', { method: 'POST', body: JSON.stringify({ data: payload, createToken: randomUUID() }) });
  assert(reused.status === 409, 'Deleted quotation number cannot be recreated after restart');
  const optionalAfterRestart = await api(`/api/quotations/${encodeURIComponent(optionalItemQuotationNumbers.at(-1))}`);
  assert(optionalAfterRestart.status === 200 && optionalAfterRestart.body.record.payload.items[0].itemName === '' &&
    optionalAfterRestart.body.record.payload.items[0].quantity === '' && optionalAfterRestart.body.record.payload.items[0].unitPrice === '',
  'Quotation with blank optional fields remains available after backend restart');
  const expiryAfterRestart = await api(`/api/quotations/${encodeURIComponent(expiryQuotationNumber)}`);
  assert(expiryAfterRestart.status === 200 && expiryAfterRestart.body.record.payload.quotationDetails.validUntil === '2027-02-01',
    'Saved Valid Until date remains available after backend restart');
  console.log(`Quotation PostgreSQL integration: ${assertions} passed, 0 failed.`);
} catch (error) {
  console.error(`Quotation PostgreSQL integration failed after ${assertions} assertions: ${error.stack || error.message}`);
  process.exitCode = 1;
} finally {
  await stop();
  if (quantityQuotationNumbers.length) {
    await pool.query(
      `UPDATE quotations SET deleted_at=COALESCE(deleted_at,now()),deleted_by=COALESCE(deleted_by,'quotation-test'),
       delete_reason=COALESCE(delete_reason,'Isolated quotation-template integration test')
       WHERE quotation_number=ANY($1::text[])`,
      [quantityQuotationNumbers]
    ).catch(() => {});
  }
  if (optionalItemQuotationNumbers.length) {
    await pool.query(
      `UPDATE quotations SET deleted_at=COALESCE(deleted_at,now()),deleted_by=COALESCE(deleted_by,'quotation-test'),
       delete_reason=COALESCE(delete_reason,'Optional quotation item integration test')
       WHERE quotation_number=ANY($1::text[])`,
      [optionalItemQuotationNumbers]
    ).catch(() => {});
  }
  if (quotationTemplateIds.length) {
    await pool.query('DELETE FROM quotation_templates WHERE id=ANY($1::text[])', [quotationTemplateIds]).catch(() => {});
  }
  if (storeManagerSessionHash) await pool.query('DELETE FROM erp_sessions WHERE token_hash=$1', [storeManagerSessionHash]).catch(() => {});
  if (storeManagerEmployeeId) await pool.query('DELETE FROM employees WHERE id=$1', [storeManagerEmployeeId]).catch(() => {});
  if (storeDeleteItemCode) await pool.query('DELETE FROM inventory_items WHERE item_code=$1', [storeDeleteItemCode]).catch(() => {});
  if (salesSessionHash) await pool.query('DELETE FROM erp_sessions WHERE token_hash=$1', [salesSessionHash]).catch(() => {});
  if (salesEmployeeId) await pool.query('DELETE FROM employees WHERE id=$1', [salesEmployeeId]).catch(() => {});
  if (machineItemCode) await pool.query('DELETE FROM inventory_items WHERE item_code=$1', [machineItemCode]).catch(() => {});
  await pool.end();
}

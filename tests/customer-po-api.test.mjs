import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { calculateGSTAmount, calculateLineAmount, calculateTotals } from '../src/utils/calculations.js';
import { calculateTierPricedItem } from '../src/utils/quotationPricing.js';
import { mapQuotationItemsToCustomerPO } from '../src/utils/customerPOItems.js';

const testDatabaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) {
  throw new Error('ERP_ADMIN_EMAIL / ERP_ADMIN_PASSWORD are required for the isolated integration test.');
}
const parsedTestUrl = new URL(testDatabaseUrl);
const testDatabaseName = decodeURIComponent(parsedTestUrl.pathname.replace(/^\//, ''));
if (testDatabaseName !== 'vyavastha_test') throw new Error('Refusing Customer PO test unless ERP_TEST_DATABASE_URL names exactly vyavastha_test.');
const safetyPool = new pg.Pool({ connectionString: testDatabaseUrl });
const identity = await safetyPool.query('SELECT current_database() AS name');
await safetyPool.end();
if (identity.rows[0]?.name !== 'vyavastha_test') throw new Error('Refusing Customer PO test writes: current_database() is not exactly vyavastha_test.');
process.env.ERP_TEST_MODE = '1';
const { getPool, closeDatabase } = await import('../server/database.js');

const port = 3347;
const vitePort = 5174;
const base = `http://127.0.0.1:${port}`;
const viteBase = `http://127.0.0.1:${vitePort}`;
const prefix = `TEST-CUSTOMER-ISSUED-${Date.now()}-`;
const projectId = `PE-CPO-${Date.now()}`;
const projectCustomerId = `CUSTOMER-CPO-${Date.now()}`;
const quotationNumber = `QT-${prefix}PRICE`;
const quantityQuotationNumber = `QT-${prefix}TIER-PRICE`;
const quotationPoNumber = `TEST-CUSTOMER-QUOTE-FLOW-${Date.now()}-PO`;
const quantityQuotationPoNumber = `${prefix}TIER-PO`;
let server;
let vite;
let adminToken = '';
let secondClientToken = '';
let passed = 0;
const check = (condition, message) => { assert.ok(condition, message); passed += 1; console.log(`PASS: ${message}`); };
const request = async (path, { token = adminToken, ...options } = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const proxyRequest = async (path, { token = adminToken, ...options } = {}) => {
  const response = await fetch(`${viteBase}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const uploadAttachment = async (poNumber, fileName, mimeType, bytes, token = adminToken) => {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mimeType }), fileName);
  const response = await fetch(`${base}/api/customer-purchase-orders/${encodeURIComponent(poNumber)}/attachments`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const login = async () => {
  const response = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
  });
  return response.json();
};
const item = (description, quantity, deliveredQuantity, unitPrice, amount, serialNumber) => ({
  serialNumber, description, quantity, deliveredQuantity, balanceQuantity: quantity - deliveredQuantity,
  unitPrice, amount, poBalanceQuantityPrice: amount / 2
});
const historical = (number, items, values = {}) => ({
  poNumber: `${prefix}${number}`, poDate: values.poDate ?? '2022-08-15',
  customerName: values.customerName ?? 'Fixture Customer', poBalanceValue: 123.5, items
});
const cleanup = async () => {
  const customerPoRows = await getPool().query(
    'SELECT id FROM customer_purchase_orders WHERE po_number=$1 OR po_number LIKE $2',
    [quotationPoNumber, `${prefix}%`]
  );
  const customerPoIds = customerPoRows.rows.map((row) => row.id);
  const attachmentTable = await getPool().query("SELECT to_regclass('public.customer_purchase_order_attachments') AS table_name");
  if (customerPoIds.length && attachmentTable.rows[0]?.table_name) {
    const storedFiles = await getPool().query(
      'SELECT file_id FROM customer_purchase_order_attachments WHERE customer_po_id=ANY($1::bigint[])',
      [customerPoIds]
    );
    await getPool().query(
      'DELETE FROM customer_purchase_order_attachments WHERE customer_po_id=ANY($1::bigint[])',
      [customerPoIds]
    );
    if (storedFiles.rowCount) {
      await getPool().query('DELETE FROM file_blobs WHERE id=ANY($1::text[])', [storedFiles.rows.map((row) => row.file_id)]);
    }
  }
  await getPool().query('DELETE FROM customer_purchase_orders WHERE po_number=$1', [quotationPoNumber]);
  await getPool().query("DELETE FROM erp_audit_log WHERE module='Customer Purchase Orders' AND record_id=$1", [quotationPoNumber]);
  await getPool().query('DELETE FROM customer_purchase_orders WHERE po_number LIKE $1', [`${prefix}%`]);
  await getPool().query("DELETE FROM erp_audit_log WHERE module='Customer Purchase Orders' AND record_id LIKE $1", [`${prefix}%`]);
  await getPool().query('DELETE FROM quotation_items WHERE quotation_number=$1', [quotationNumber]);
  await getPool().query('DELETE FROM quotation_items WHERE quotation_number=$1', [quantityQuotationNumber]);
  await getPool().query('DELETE FROM quotations WHERE quotation_number=$1', [quotationNumber]);
  await getPool().query('DELETE FROM quotations WHERE quotation_number=$1', [quantityQuotationNumber]);
  await getPool().query(
    "DELETE FROM erp_audit_log WHERE module='quotations' AND record_id=ANY($1::text[])",
    [[quotationNumber, quantityQuotationNumber]]
  );
  await getPool().query("DELETE FROM module_records WHERE storage_key='projectRequests' AND record_id=$1", [projectId]);
};

try {
  const serverEnv = {
    ...process.env,
    ERP_TEST_MODE: '1',
    ERP_TEST_DATABASE_URL: testDatabaseUrl,
    ERP_RUN_STARTUP_MIGRATIONS: '1',
    PORT: String(port),
    MAX_FILE_BYTES: '128'
  };
  delete serverEnv.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  let healthy = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      const health = await response.json();
      if (health.ready && health.database?.migrations?.some((item) => item.version === '087_customer_po_attachments')) { healthy = true; break; }
    } catch { /* server is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(healthy, 'PostgreSQL API server starts with migrations available');

  vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(vitePort), '--strictPort'], {
    env: serverEnv, stdio: ['ignore', 'pipe', 'pipe']
  });
  vite.stdout.on('data', () => {});
  vite.stderr.on('data', () => {});
  let proxyReady = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${viteBase}/`);
      if (response.ok) { proxyReady = true; break; }
    } catch { /* Vite is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(proxyReady, 'Vite starts with proxy targeting the isolated Express API');

  const anonymous = await request('/api/customer-purchase-orders', { token: '' });
  check(anonymous.status === 401, 'Customer PO API requires authentication');
  adminToken = (await login()).token;
  secondClientToken = (await login()).token;
  check(Boolean(adminToken && secondClientToken && adminToken !== secondClientToken), 'two independent client sessions can authenticate');
  const legacyMirror = await request('/api/state/customerPOHistory', { method: 'PUT', body: JSON.stringify({ data: [] }) });
  check(legacyMirror.status === 400, 'generic ERP state API rejects Customer PO transaction history after conversion');

  const quoteItem = {
    itemName: 'Quotation-priced rotor',
    partNumber: 'PART-ROTOR-01',
    hsnSac: '8483',
    quantity: 2,
    unit: 'Nos',
    unitPrice: 125.55,
    gst: '18',
    deliveryDate: '2026-07-15'
  };
  quoteItem.amount = calculateLineAmount(quoteItem.quantity, quoteItem.unitPrice);
  quoteItem.gstAmount = calculateGSTAmount(quoteItem.amount, quoteItem.gst);
  const quoteTotals = calculateTotals([quoteItem], 10, 'intra');
  await getPool().query(
    `INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by,create_token)
     VALUES('projectRequests',$1,$2::jsonb,1,now(),'customer-po-api-test',$3)`,
    [projectId, JSON.stringify({
      customerId: projectCustomerId,
      customerName: 'Quotation PO Fixture Customer',
      companyName: 'Quotation PO Fixture Ltd'
    }), `${prefix}PROJECT`]
  );
  const quotationPayload = {
    customerDetails: {
      customerId: projectCustomerId,
      customerName: 'Quotation PO Fixture Customer',
      companyName: 'Quotation PO Fixture Ltd'
    },
    companyDetails: {},
    quotationDetails: {
      quotationNumber,
      projectId,
      quotationDate: '2026-06-01',
      currency: 'INR',
      discount: 10,
      taxMode: 'intra',
      exchangeRate: ''
    },
    items: [quoteItem],
    totals: quoteTotals,
    balanceStatus: 'Pending'
  };
  const createdQuotation = await request('/api/quotations', {
    method: 'POST',
    body: JSON.stringify({ data: quotationPayload, createToken: `${prefix}QUOTE-CREATE` })
  });
  check(createdQuotation.status === 201, 'Sales Quotation with agreed pricing is saved through the PostgreSQL API');

  const quotationItemsInDatabase = await getPool().query(
    'SELECT quantity,unit_price,line_amount,payload FROM quotation_items WHERE quotation_number=$1',
    [quotationNumber]
  );
  check(
    quotationItemsInDatabase.rowCount === 1 &&
      Number(quotationItemsInDatabase.rows[0].quantity) === 2 &&
      Number(quotationItemsInDatabase.rows[0].unit_price) === 125.55 &&
      Number(quotationItemsInDatabase.rows[0].line_amount) === 251.1 &&
      quotationItemsInDatabase.rows[0].payload.gst === '18' &&
      quotationItemsInDatabase.rows[0].payload.partNumber === 'PART-ROTOR-01',
    'Quotation PostgreSQL item row retains part number, quantity, unit price, line amount, and GST'
  );

  const quotationListResponse = await request('/api/quotations');
  const savedQuotation = quotationListResponse.body.records.find((record) => record.reference === quotationNumber);
  check(
    savedQuotation?.payload?.items?.[0]?.unitPrice === 125.55 &&
      savedQuotation.payload.items[0].amount === 251.1 &&
      savedQuotation.payload.items[0].gst === '18' &&
      savedQuotation.payload.items[0].partNumber === 'PART-ROTOR-01',
    'Existing quotation list API returns the persisted part number and priced line items'
  );

  const quantityTemplate = (await request('/api/quotations/templates')).body.templates
    .find((template) => template.id === 'quantity_based_pricing');
  check(Boolean(quantityTemplate?.config?.quantityTiers?.length), 'Quantity-based quotation template is available from PostgreSQL');
  const tierPrices = Object.fromEntries(quantityTemplate.config.quantityTiers.map((tier, index) => [tier.id, String(20 - index)]));
  const quantityQuotationPayload = {
    customerDetails: quotationPayload.customerDetails,
    companyDetails: quotationPayload.companyDetails,
    quotationDetails: {
      quotationNumber: quantityQuotationNumber,
      projectId,
      quotationDate: '2026-06-03',
      quotationTemplate: quantityTemplate.id,
      templateVersion: quantityTemplate.version,
      templateSnapshot: quantityTemplate.config,
      currency: 'INR',
      taxMode: 'intra'
    },
    items: [
      { itemName: 'Tier-priced Rotor', partNumber: 'TIER-ROTOR-01', unit: 'Nos', gst: '18', tierPrices },
      { itemName: 'Tier-priced Bracket', partNumber: 'TIER-BRACKET-01', unit: 'Each', gst: '18', tierPrices }
    ],
    balanceStatus: 'Pending'
  };
  const createdQuantityQuotation = await request('/api/quotations', {
    method: 'POST',
    body: JSON.stringify({ data: quantityQuotationPayload, createToken: `${prefix}TIER-QUOTE-CREATE` })
  });
  check(
    createdQuantityQuotation.status === 201 &&
      createdQuantityQuotation.body.record.payload.items[0].quantity === '' &&
      createdQuantityQuotation.body.record.payload.items[0].unitPrice === '' &&
      createdQuantityQuotation.body.record.payload.items[0].tierPrices[quantityTemplate.config.quantityTiers[0].id] ===
        tierPrices[quantityTemplate.config.quantityTiers[0].id],
    'Quantity-based quotation persists tier prices without inventing a quantity or unit price'
  );
  const mappedQuantityItems = mapQuotationItemsToCustomerPO(createdQuantityQuotation.body.record);
  const pricedQuantityItems = mappedQuantityItems.map((item) => calculateTierPricedItem(
    { ...item, quantity: 750 },
    {
      quantityTiers: item.quantityPricing.quantityTiers,
      pricing: { tierRule: item.quantityPricing.tierRule }
    }
  ));
  const quantityPoTotals = calculateTotals(pricedQuantityItems, 0, 'intra');
  const quantityPoPayload = {
    poDetails: {
      customerPoNumber: quantityQuotationPoNumber,
      customerPoDate: '2026-06-04',
      projectId,
      quotationRef: quantityQuotationNumber,
      currency: 'INR',
      taxMode: 'intra'
    },
    customerDetails: quotationPayload.customerDetails,
    companyDetails: quotationPayload.companyDetails,
    items: pricedQuantityItems,
    totals: quantityPoTotals,
    currency: 'INR'
  };
  const createdQuantityPO = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `${prefix}TIER-PO-CREATE`,
      record: {
        reference: quantityQuotationPoNumber,
        date: '2026-06-04',
        company: quotationPayload.customerDetails.companyName,
        payload: quantityPoPayload
      }
    })
  });
  check(
    createdQuantityPO.status === 201 &&
      createdQuantityPO.body.record.payload.items.length === 2 &&
      createdQuantityPO.body.record.payload.items[0].unitPrice === pricedQuantityItems[0].unitPrice &&
      createdQuantityPO.body.record.payload.items[0].amount === pricedQuantityItems[0].amount &&
      createdQuantityPO.body.record.payload.totals.grandTotal === quantityPoTotals.grandTotal &&
      createdQuantityPO.body.record.payload.items[0].tierPrices[quantityTemplate.config.quantityTiers[0].id] ===
        tierPrices[quantityTemplate.config.quantityTiers[0].id],
    'Customer PO stores quantity-tier unit prices and multiple quotation lines'
  );
  const reopenedQuantityPO = await request(`/api/customer-purchase-orders/${encodeURIComponent(quantityQuotationPoNumber)}`);
  check(
    reopenedQuantityPO.status === 200 &&
      reopenedQuantityPO.body.record.payload.poDetails.quotationRef === quantityQuotationNumber &&
      reopenedQuantityPO.body.record.payload.items.length === 2 &&
      reopenedQuantityPO.body.record.payload.items[0].unitPrice === pricedQuantityItems[0].unitPrice &&
      reopenedQuantityPO.body.record.payload.items[0].amount === pricedQuantityItems[0].amount &&
      reopenedQuantityPO.body.record.payload.totals.grandTotal === quantityPoTotals.grandTotal,
    'Reopened Customer PO retains quantity-tier prices and calculated totals'
  );

  const quotedPoPayload = {
    poDetails: {
      customerPoNumber: quotationPoNumber,
      customerPoDate: '2026-06-02',
      projectId,
      quotationRef: quotationNumber,
      discount: quotationPayload.quotationDetails.discount,
      currency: quotationPayload.quotationDetails.currency,
      taxMode: quotationPayload.quotationDetails.taxMode
    },
    customerDetails: quotationPayload.customerDetails,
    companyDetails: quotationPayload.companyDetails,
    items: mapQuotationItemsToCustomerPO(savedQuotation),
    totals: savedQuotation.payload.totals,
    amountInWords: 'fixture',
    currency: savedQuotation.payload.quotationDetails.currency
  };
  const mismatchedCustomerPayload = structuredClone(quotedPoPayload);
  mismatchedCustomerPayload.customerDetails.customerId = `${projectCustomerId}-OTHER`;
  const mismatchedCustomerPO = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `${prefix}QUOTE-PO-MISMATCH-CUSTOMER`,
      record: {
        reference: `${quotationPoNumber}-MISMATCH`,
        date: '2026-06-02',
        company: quotationPayload.customerDetails.companyName,
        payload: mismatchedCustomerPayload
      }
    })
  });
  check(
    mismatchedCustomerPO.status === 400 &&
      /does not match Project ID/.test(mismatchedCustomerPO.body.error || ''),
    'Customer PO API rejects a customer ID that differs from the selected project'
  );
  const mismatchedProjectPayload = structuredClone(quotedPoPayload);
  mismatchedProjectPayload.poDetails.projectId = `${projectId}-OTHER`;
  const mismatchedProjectPO = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `${prefix}QUOTE-PO-MISMATCH-PROJECT`,
      record: {
        reference: `${quotationPoNumber}-MISMATCH-PROJECT`,
        date: '2026-06-02',
        company: quotationPayload.customerDetails.companyName,
        payload: mismatchedProjectPayload
      }
    })
  });
  check(
    mismatchedProjectPO.status === 400 &&
      /not linked to Project ID/.test(mismatchedProjectPO.body.error || ''),
    'Customer PO API rejects a quotation linked to a different project'
  );
  const createdQuotedPO = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `${prefix}QUOTE-PO-CREATE`,
      record: {
        reference: quotationPoNumber,
        date: '2026-06-02',
        company: quotationPayload.customerDetails.companyName,
        payload: quotedPoPayload
      }
    })
  });
  check(
    createdQuotedPO.status === 201 &&
      createdQuotedPO.body.record.payload.items[0].partNumber === 'PART-ROTOR-01' &&
    createdQuotedPO.body.record.payload.items[0].dueDate === '2026-07-15' &&
      createdQuotedPO.body.record.payload.items[0].unitPrice === 125.55 &&
      createdQuotedPO.body.record.payload.items[0].amount === 251.1,
    'Customer PO save preserves quotation part number, unit price, and line amount'
  );

  const poPricingInDatabase = await getPool().query(
    `SELECT item.unit_price,item.amount,item.item_data,header.header_data
       FROM customer_purchase_order_items item
       JOIN customer_purchase_orders header ON header.id=item.customer_po_id
      WHERE header.po_number=$1`,
    [quotationPoNumber]
  );
  check(
    poPricingInDatabase.rowCount === 1 &&
      Number(poPricingInDatabase.rows[0].unit_price) === 125.55 &&
      Number(poPricingInDatabase.rows[0].amount) === 251.1 &&
      poPricingInDatabase.rows[0].item_data.partNumber === 'PART-ROTOR-01' &&
      poPricingInDatabase.rows[0].item_data.dueDate === '2026-07-15' &&
      poPricingInDatabase.rows[0].item_data.gst === '18' &&
      Number(poPricingInDatabase.rows[0].header_data.totals.subtotal) === quoteTotals.subtotal &&
      Number(poPricingInDatabase.rows[0].header_data.totals.taxableAmount) === quoteTotals.taxableAmount &&
      Number(poPricingInDatabase.rows[0].header_data.totals.totalGST) === quoteTotals.totalGST &&
      Number(poPricingInDatabase.rows[0].header_data.totals.grandTotal) === quoteTotals.grandTotal,
    'Customer PO PostgreSQL rows retain quotation part number, prices, GST, discount, and totals'
  );
  const reopenedQuotedPO = await request(`/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}`);
  check(
    reopenedQuotedPO.status === 200 &&
      reopenedQuotedPO.body.record.payload.items[0].unitPrice === 125.55 &&
      reopenedQuotedPO.body.record.payload.items[0].amount === 251.1 &&
      reopenedQuotedPO.body.record.payload.items[0].partNumber === 'PART-ROTOR-01' &&
      reopenedQuotedPO.body.record.payload.items[0].dueDate === '2026-07-15' &&
      reopenedQuotedPO.body.record.payload.items[0].gst === '18' &&
      reopenedQuotedPO.body.record.payload.totals.totalGST === quoteTotals.totalGST &&
      reopenedQuotedPO.body.record.payload.totals.grandTotal === quoteTotals.grandTotal,
    'Reopening Customer PO retrieves the saved quotation part number, pricing, and totals from PostgreSQL'
  );
  const invalidDueDatePayload = structuredClone(quotedPoPayload);
  invalidDueDatePayload.items[0].dueDate = '2026-02-30';
  const invalidDueDatePO = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `${prefix}INVALID-DUE-DATE`,
      record: {
        reference: `${quotationPoNumber}-INVALID-DUE-DATE`,
        date: '2026-06-02',
        company: quotationPayload.customerDetails.companyName,
        payload: invalidDueDatePayload
      }
    })
  });
  check(
    invalidDueDatePO.status === 400 &&
      /Item 1: Due Date must be a valid YYYY-MM-DD date/.test(invalidDueDatePO.body.error || ''),
    'Customer PO API rejects impossible item due dates'
  );
  const perItemDueDatePoNumber = `${prefix}PER-ITEM-DATES-PO`;
  const perItemDueDatePayload = structuredClone(quotedPoPayload);
  perItemDueDatePayload.poDetails.customerPoNumber = perItemDueDatePoNumber;
  perItemDueDatePayload.poDetails.quotationRef = '';
  const secondDatedItem = {
    ...perItemDueDatePayload.items[0],
    itemId: 'internal-item-2',
    itemCode: 'INTERNAL-PART-02',
    itemName: 'Second dated part',
    partNumber: 'PART-ROTOR-02',
    dueDate: '2026-07-22',
    quantity: 2,
    unitPrice: 42
  };
  secondDatedItem.amount = calculateLineAmount(secondDatedItem.quantity, secondDatedItem.unitPrice);
  secondDatedItem.gstAmount = calculateGSTAmount(secondDatedItem.amount, secondDatedItem.gst);
  perItemDueDatePayload.items = [
    { ...perItemDueDatePayload.items[0], itemId: 'internal-item-1', itemCode: 'INTERNAL-PART-01', dueDate: '2026-07-15' },
    secondDatedItem
  ];
  perItemDueDatePayload.totals = calculateTotals(perItemDueDatePayload.items, perItemDueDatePayload.poDetails.discount, 'intra');
  const createdPerItemDueDatePO = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `${prefix}PER-ITEM-DATES-CREATE`,
      record: {
        reference: perItemDueDatePoNumber,
        date: '2026-06-05',
        company: quotationPayload.customerDetails.companyName,
        payload: perItemDueDatePayload
      }
    })
  });
  const reopenedPerItemDueDatePO = await request(`/api/customer-purchase-orders/${encodeURIComponent(perItemDueDatePoNumber)}`);
  check(
    createdPerItemDueDatePO.status === 201 &&
      reopenedPerItemDueDatePO.status === 200 &&
      reopenedPerItemDueDatePO.body.record.payload.items.map((item) => item.dueDate).join(',') === '2026-07-15,2026-07-22' &&
      reopenedPerItemDueDatePO.body.record.payload.items.map((item) => item.itemId).join(',') === 'internal-item-1,internal-item-2',
    'Customer PO saves and reloads independent item due dates without losing internal item IDs'
  );
  const allFieldsPoNumber = `${prefix}ALL-EDITABLE-FIELDS-PO`;
  const allFieldsPayload = structuredClone(quotedPoPayload);
  allFieldsPayload.poDetails.customerPoNumber = allFieldsPoNumber;
  const manuallyEditedItem = {
    ...allFieldsPayload.items[0],
    itemId: 'internal-item-edited',
    itemCode: 'INTERNAL-PART-EDITED',
    itemName: 'Manually edited description',
    partNumber: 'MANUALLY-EDITED-PART',
    hsnSac: '730890',
    quantity: 3,
    unit: 'kg',
    unitPrice: 12.5,
    gst: '5',
    dueDate: '2026-07-18',
    amount: 35.25,
    amountManual: true,
    unitPriceManual: false
  };
  manuallyEditedItem.gstAmount = calculateGSTAmount(manuallyEditedItem.amount, manuallyEditedItem.gst);
  allFieldsPayload.items = [manuallyEditedItem];
  allFieldsPayload.totals = calculateTotals([manuallyEditedItem], allFieldsPayload.poDetails.discount, 'intra');
  const createdAllFieldsPO = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `${prefix}ALL-FIELDS-CREATE`,
      record: {
        reference: allFieldsPoNumber,
        date: '2026-06-06',
        company: quotationPayload.customerDetails.companyName,
        payload: allFieldsPayload
      }
    })
  });
  const reopenedAllFieldsPO = await request(`/api/customer-purchase-orders/${encodeURIComponent(allFieldsPoNumber)}`);
  const persistedEditedItem = reopenedAllFieldsPO.body.record?.payload?.items?.[0];
  check(
    createdAllFieldsPO.status === 201 &&
      reopenedAllFieldsPO.status === 200 &&
      persistedEditedItem.itemName === 'Manually edited description' &&
      persistedEditedItem.partNumber === 'MANUALLY-EDITED-PART' &&
      persistedEditedItem.hsnSac === '730890' &&
      persistedEditedItem.quantity === 3 &&
      persistedEditedItem.unit === 'kg' &&
      persistedEditedItem.unitPrice === 12.5 &&
      persistedEditedItem.gst === '5' &&
      persistedEditedItem.dueDate === '2026-07-18' &&
      persistedEditedItem.amount === 35.25 &&
      persistedEditedItem.amountManual === true &&
      reopenedAllFieldsPO.body.record.payload.poDetails.quotationRef === quotationNumber,
    'Customer PO reopens all nine manually edited item fields, manual amount, and quotation linkage'
  );
  check(
    Array.isArray(reopenedQuotedPO.body.record.attachments) &&
      reopenedQuotedPO.body.record.attachments.length === 0,
    'Existing Customer POs open successfully with no attached documents'
  );
  const unauthenticatedAttachmentList = await request(
    `/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}/attachments`,
    { token: '' }
  );
  check(unauthenticatedAttachmentList.status === 401, 'Unauthenticated users cannot list Customer PO attachments');

  const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]);
  const uploadedPdf = await uploadAttachment(quotationPoNumber, 'customer-signed-po.pdf', 'application/pdf', validPdf);
  const uploadedJpeg = await uploadAttachment(quotationPoNumber, 'customer-stamp.jpg', 'image/jpeg', validJpeg);
  check(uploadedPdf.status === 201 && uploadedJpeg.status === 201, 'Multiple Customer PO documents upload successfully');
  const quotedPoAttachments = await request(`/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}/attachments`);
  check(
    quotedPoAttachments.status === 200 &&
      quotedPoAttachments.body.attachments.length === 2 &&
      quotedPoAttachments.body.attachments.some((attachment) => attachment.fileName === 'customer-signed-po.pdf' && attachment.mimeType === 'application/pdf' && attachment.sizeBytes === validPdf.length) &&
      quotedPoAttachments.body.attachments.some((attachment) => attachment.fileName === 'customer-stamp.jpg' && attachment.mimeType === 'image/jpeg' && attachment.sizeBytes === validJpeg.length) &&
      quotedPoAttachments.body.attachments.every((attachment) => !Object.hasOwn(attachment, 'fileId')),
    'Attachment metadata lists safe file names, MIME types, sizes, and no internal storage reference'
  );
  const reopenedWithAttachments = await request(`/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}`);
  check(
    reopenedWithAttachments.body.record.attachments.length === 2,
    'Reopening the Customer PO returns both linked documents'
  );
  const pdfContentResponse = await fetch(
    `${base}/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}/attachments/${encodeURIComponent(uploadedPdf.body.attachment.id)}/content`,
    { headers: { Authorization: `Bearer ${adminToken}` } }
  );
  const downloadedPdf = Buffer.from(await pdfContentResponse.arrayBuffer());
  check(
    pdfContentResponse.ok &&
      pdfContentResponse.headers.get('content-disposition')?.startsWith('inline;') &&
      downloadedPdf.equals(validPdf),
    'PDF preview/download endpoint returns the original bytes inline'
  );
  const jpegContentResponse = await fetch(
    `${base}/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}/attachments/${encodeURIComponent(uploadedJpeg.body.attachment.id)}/content`,
    { headers: { Authorization: `Bearer ${adminToken}` } }
  );
  check(
    jpegContentResponse.ok &&
      Buffer.from(await jpegContentResponse.arrayBuffer()).equals(validJpeg),
    'Image attachment content is available for preview or download'
  );
  const unauthenticatedAttachmentContent = await fetch(
    `${base}/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}/attachments/${encodeURIComponent(uploadedPdf.body.attachment.id)}/content`
  );
  check(unauthenticatedAttachmentContent.status === 401, 'Unauthenticated users cannot retrieve attachment content');

  const attachmentStorage = await getPool().query(
    `SELECT attachment.file_id,file.scope
     FROM customer_purchase_order_attachments attachment
     JOIN file_blobs file ON file.id=attachment.file_id
     WHERE attachment.id=$1`,
    [uploadedPdf.body.attachment.id]
  );
  const directFileRead = await request(`/api/files/${encodeURIComponent(attachmentStorage.rows[0].file_id)}`);
  const directFileDelete = await request(`/api/files/${encodeURIComponent(attachmentStorage.rows[0].file_id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ reason: 'Must use Customer PO attachment API' })
  });
  check(
    attachmentStorage.rows[0].scope === 'customer-po' &&
      directFileRead.status === 404 &&
      directFileDelete.status === 403,
    'Generic file APIs cannot bypass Customer PO attachment authorization or retention'
  );
  const unsupportedAttachment = await uploadAttachment(quotationPoNumber, 'not-a-po.exe', 'application/octet-stream', Buffer.from('not a document'));
  const mismatchedAttachment = await uploadAttachment(quotationPoNumber, 'wrong-type.pdf', 'image/jpeg', validPdf);
  const oversizedAttachment = await uploadAttachment(
    quotationPoNumber,
    'too-large.pdf',
    'application/pdf',
    Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(140, 0x20), Buffer.from('\n%%EOF\n')])
  );
  check(
    unsupportedAttachment.status === 400 &&
      mismatchedAttachment.status === 400 &&
      oversizedAttachment.status === 413,
    'Unsupported types, MIME mismatches, and oversized files are rejected'
  );

  const quotedPoRecord = reopenedWithAttachments.body.record;
  const editedQuotedPO = await request(`/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}`, {
    method: 'PUT',
    body: JSON.stringify({
      version: quotedPoRecord.version,
      record: {
        reference: quotationPoNumber,
        date: quotedPoRecord.date,
        company: quotedPoRecord.company,
        payload: {
          ...quotedPoRecord.payload,
          poDetails: { ...quotedPoRecord.payload.poDetails, notes: 'Updated with documents retained' }
        }
      }
    })
  });
  check(
    editedQuotedPO.status === 200 &&
      editedQuotedPO.body.record.attachments.length === 2,
    'Editing Customer PO details preserves linked documents'
  );
  const deletedAttachment = await request(
    `/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}/attachments/${encodeURIComponent(uploadedPdf.body.attachment.id)}`,
    { method: 'DELETE', body: JSON.stringify({}) }
  );
  const afterAttachmentRemoval = await request(`/api/customer-purchase-orders/${encodeURIComponent(quotationPoNumber)}/attachments`);
  const retainedBlob = await getPool().query(
    'SELECT id FROM file_blobs WHERE id=$1 AND scope=$2',
    [attachmentStorage.rows[0].file_id, 'customer-po']
  );
  check(
    deletedAttachment.status === 200 &&
      afterAttachmentRemoval.body.attachments.length === 1 &&
      retainedBlob.rowCount === 1,
    'Removing an attachment hides it from the PO but retains its stored file for records'
  );

  const one = historical('SINGLE', [item('Single item', 3, 1, 50, 150, '01')]);
  const multiple = historical('MULTI', [item('Part A', 2, 1, 10, 20, '001'), item('Part B', 5, 2, 12.5, 62.5, '002')]);
  const secondPO = historical('SECOND', [item('Second PO item', 1, 0, 44, 44, '1')], { poDate: '2024-04-01' });
  const imported = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [one, multiple, secondPO] }) });
  check(imported.status === 200 && imported.body.imported === 3, 'one item, multiple items, and multiple PO headers import successfully');
  check(imported.body.outcomes.every((outcome) => outcome.status === 'imported'), 'each imported PO returns a successful transaction outcome');

  const appended = historical('SINGLE', [item('Single item', 3, 1, 50, 150, '01'), item('MS Sheet', 4, 1, 20, 80, '02')]);
  const appendResult = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [appended] }) });
  check(appendResult.body.newHeaders === 0 && appendResult.body.existingHeaders === 1 && appendResult.body.newItems === 1 && appendResult.body.skippedItems === 1, `an existing PO adds a different description and skips an identical item line: ${JSON.stringify(appendResult.body)}`);
  check(appendResult.body.outcomes[0].status === 'existing_updated', 'matching existing header is retained while new item is appended');

  const identicalResult = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('SINGLE', [item('MS Sheet', 4, 1, 20, 80, '98')])] }) });
  check(identicalResult.body.newItems === 0 && identicalResult.body.skippedItems === 1 && identicalResult.body.outcomes[0].status === 'existing_unchanged', 'an identical item line is skipped on repeated import');

  const multiNewResult = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('SINGLE', [item('Copper Sheet', 2, 0, 30, 60, '03'), item('Aluminium Sheet', 5, 1, 40, 200, '04')])] }) });
  check(multiNewResult.body.existingHeaders === 1 && multiNewResult.body.newItems === 2 && multiNewResult.body.skippedItems === 0, 'multiple new descriptions append under one existing header');

  const customerConflict = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('SINGLE', [item('Must not save', 1, 0, 1, 1, '05')], { customerName: 'Different Customer' })] }) });
  check(customerConflict.body.conflicts === 1 && customerConflict.body.outcomes[0].status === 'review' && customerConflict.body.outcomes[0].errors[0].includes('Customer Name'), 'conflicting customer name is flagged for review without overwrite');
  const dateConflict = await proxyRequest('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('SINGLE', [item('Must not save either', 1, 0, 1, 1, '06')], { poDate: '2022-08-16' })] }) });
  check(dateConflict.body.conflicts === 1 && dateConflict.body.outcomes[0].errors[0].includes('PO Date'), 'conflicting PO date is flagged for review without overwrite');
  const singleDetail = await request(`/api/customer-purchase-orders/${encodeURIComponent(`${prefix}SINGLE`)}`);
  check(singleDetail.body.record.payload.items.length === 4, 'conflicted records are not saved and the existing PO has one header with four distinct item rows');

  const listFromOtherClient = await proxyRequest('/api/customer-purchase-orders', { token: secondClientToken });
  const testRecords = listFromOtherClient.body.records.filter(
    (record) => record.reference.startsWith(prefix) && record.recordType === 'Historical'
  );
  check(testRecords.length === 3, 'a second client retrieves the imported POs from PostgreSQL');
  check(testRecords.every((record) => record.recordType === 'Historical' && record.status === 'Archived (Pre-ERP)' && record.dataSource === 'Excel Import'), 'historical classification and data source are persisted');
  check(testRecords.find((record) => record.reference.endsWith('MULTI')).payload.items.length === 2, 'list response preserves both item rows on a grouped PO');
  check(testRecords.find((record) => record.reference.endsWith('SINGLE')).fyLabel === 'FY 2022-23', 'financial year follows the PO date using April-to-March rules');

  const multiDetail = await request(`/api/customer-purchase-orders/${encodeURIComponent(`${prefix}MULTI`)}`, { token: secondClientToken });
  check(multiDetail.status === 200 && multiDetail.body.record.payload.items[1].itemName === 'Part B', 'individual detail endpoint returns associated item data for View / Print');
  check(multiDetail.body.record.payload.items[0].serialNumber === '001', 'serial text including leading zeros is retained');
  check(multiDetail.body.record.payload.items[0].balanceQty === 1 && multiDetail.body.record.payload.poDetails.poBalanceValue === 123.5, 'balance quantities and PO balance value are retained');
  check(multiDetail.body.record.payload.items[0].gst === null && multiDetail.body.record.payload.totals.totalGST === null, 'unprovided GST remains unprovided');

  const livePoNumber = `${prefix}ACME/PO-2026-01`;
  const livePayload = {
    poDetails: { customerPoNumber: livePoNumber, customerPoDate: '2024-06-01', poStatus: 'Received' },
    customerDetails: { customerName: 'Live Fixture Customer', companyName: 'Live Fixture Customer' },
    items: [{ itemName: 'Live created item', partNumber: 'LIVE-PART-01', quantity: 2, deliveredQty: 0, unitPrice: 8, amount: 16, gst: '18', unit: 'Nos' }],
    totals: { subtotal: 16, grandTotal: 18.88, totalGST: 2.88 }, amountInWords: 'fixture', currency: 'INR'
  };
  const createdLive = await request('/api/customer-purchase-orders', { method: 'POST', body: JSON.stringify({ createToken: prefix + 'TOKEN-LIVE', record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: livePayload } }) });
  check(createdLive.status === 201 && createdLive.body.record.recordType === 'Live' && createdLive.body.record.reference === livePoNumber, 'manually supplied customer PO number is saved unchanged in PostgreSQL');
  const retriedLive = await request('/api/customer-purchase-orders', { method: 'POST', body: JSON.stringify({ createToken: prefix + 'TOKEN-LIVE', record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: livePayload } }) });
  check(retriedLive.status === 200 && retriedLive.body.duplicate === true, 'retry with the same idempotency token returns the existing Customer PO');
  const duplicateLive = await request('/api/customer-purchase-orders', { method: 'POST', body: JSON.stringify({ createToken: prefix + 'TOKEN-OTHER', record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: livePayload } }) });
  check(duplicateLive.status === 409 && duplicateLive.body.error === `Customer PO ${livePoNumber} already exists.`, 'a duplicate manually supplied customer PO number returns the explicit 409 message');
  const editedPayload = {
    ...livePayload,
    poDetails: { ...livePayload.poDetails, notes: 'Version 2' },
    items: [{ ...livePayload.items[0], partNumber: 'LIVE-PART-02' }]
  };
  const editedLive = await request(`/api/customer-purchase-orders/${encodeURIComponent(livePoNumber)}`, { method: 'PUT', body: JSON.stringify({ version: createdLive.body.record.version, record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: editedPayload } }) });
  check(editedLive.status === 200 && editedLive.body.record.version === 2 && editedLive.body.record.payload.items[0].partNumber === 'LIVE-PART-02', 'editing Item / Part No. is committed in PostgreSQL and increments the version');
  const staleEdit = await request(`/api/customer-purchase-orders/${encodeURIComponent(livePoNumber)}`, { method: 'PUT', body: JSON.stringify({ version: createdLive.body.record.version, record: { reference: livePoNumber, date: '2024-06-01', company: 'Live Fixture Customer', payload: livePayload } }) });
  check(staleEdit.status === 409, 'stale Customer PO edit is rejected');

  const blankDescriptionNumber = `${prefix}BLANK-DESCRIPTION`;
  const blankDescriptionPayload = {
    ...livePayload,
    poDetails: { ...livePayload.poDetails, customerPoNumber: blankDescriptionNumber },
    customerDetails: {
      customerName: 'Saved Contact Person', companyName: 'Saved Customer Company',
      address: 'Saved PO address', contactNumber: '9000000000', gstNumber: '29ABCDE1234F1Z5', state: 'Karnataka'
    },
    items: Array.from({ length: 8 }, (_, index) => ({
      itemName: index < 6 ? `Description ${index + 1}` : '',
      partNumber: `PART-EMPTY-${String(index + 1).padStart(2, '0')}`,
      hsnSac: `847${index + 1}`, quantity: index + 1, deliveredQty: 0, unit: 'Nos',
      unitPrice: 8, gst: '18', amount: (index + 1) * 8
    })),
    totals: { subtotal: 288, grandTotal: 339.84, totalGST: 51.84 }
  };
  const blankDescriptionCreate = await request('/api/customer-purchase-orders', {
    method: 'POST',
    body: JSON.stringify({ createToken: `${prefix}TOKEN-BLANK-DESCRIPTION`, record: {
      reference: blankDescriptionNumber, date: '2024-06-01', company: 'Saved Customer Company', payload: blankDescriptionPayload
    } })
  });
  check(blankDescriptionCreate.status === 201, 'Customer PO with multiple blank item descriptions saves to PostgreSQL');
  const blankDescriptionReopen = await request(`/api/customer-purchase-orders/${encodeURIComponent(blankDescriptionNumber)}`);
  const blankDescriptionDbRows = await getPool().query(
    "SELECT description,item_data->>'partNumber' AS part_number,item_data->>'hsnSac' AS hsn_sac,quantity,item_data->>'unit' AS unit,unit_price,amount FROM customer_purchase_order_items WHERE customer_po_id=$1 ORDER BY line_number",
    [blankDescriptionReopen.body.record.id]
  );
  check(
    blankDescriptionReopen.status === 200 && blankDescriptionReopen.body.record.payload.items.length === 8 &&
      blankDescriptionReopen.body.record.payload.items.slice(0, 6).every((savedItem, index) => savedItem.itemName === `Description ${index + 1}`) &&
      blankDescriptionReopen.body.record.payload.items.slice(6).every((savedItem) => savedItem.itemName === '') &&
      blankDescriptionDbRows.rowCount === 8 && blankDescriptionDbRows.rows.slice(6).every((row) => row.description === ''),
    'eight-item PO reopens with descriptions in rows 1–6 and empty strings in rows 7–8 in PostgreSQL'
  );
  check(
      blankDescriptionReopen.body.record.payload.items[6].partNumber === 'PART-EMPTY-07' &&
      blankDescriptionReopen.body.record.payload.items[7].hsnSac === '8478' &&
      Number(blankDescriptionReopen.body.record.payload.items[7].quantity) === 8 &&
      Number(blankDescriptionReopen.body.record.payload.items[7].unitPrice) === 8 &&
      Number(blankDescriptionReopen.body.record.payload.items[7].amount) === 64 &&
      blankDescriptionReopen.body.record.payload.customerDetails.customerName === 'Saved Contact Person' &&
      blankDescriptionReopen.body.record.payload.customerDetails.companyName === 'Saved Customer Company',
    'eight-item PO retains non-description item fields and the saved customer contact/company snapshot'
  );
  const updatedBlankDescription = await request(`/api/customer-purchase-orders/${encodeURIComponent(blankDescriptionNumber)}`, {
    method: 'PUT',
    body: JSON.stringify({ version: blankDescriptionReopen.body.record.version, record: {
      reference: blankDescriptionNumber, date: '2024-06-01', company: 'Saved Customer Company',
      payload: { ...blankDescriptionReopen.body.record.payload, poDetails: { ...blankDescriptionReopen.body.record.payload.poDetails, notes: 'Reopened and edited with blank descriptions' } }
    } })
  });
  const blankDescriptionAfterEdit = await request(`/api/customer-purchase-orders/${encodeURIComponent(blankDescriptionNumber)}`);
  check(
    updatedBlankDescription.status === 200 && blankDescriptionAfterEdit.status === 200 &&
      blankDescriptionAfterEdit.body.record.payload.items.slice(0, 6).every((savedItem, index) => savedItem.itemName === `Description ${index + 1}`) &&
      blankDescriptionAfterEdit.body.record.payload.items.slice(6).every((savedItem) => savedItem.itemName === ''),
    'editing and reopening a Customer PO continues to accept blank descriptions'
  );
  const deletedLive = await request(`/api/customer-purchase-orders/${encodeURIComponent(livePoNumber)}`, { method: 'DELETE', body: JSON.stringify({ version: editedLive.body.record.version, reason: 'isolated integration test' }) });
  check(deletedLive.status === 200, 'Admin soft-delete of Customer PO is confirmed');
  const deletedRow = await getPool().query('SELECT deleted_at,deleted_by,version FROM customer_purchase_orders WHERE po_number=$1', [livePoNumber]);
  check(deletedRow.rowCount === 1 && deletedRow.rows[0].deleted_at && deletedRow.rows[0].deleted_by, 'Customer PO deletion metadata persists in PostgreSQL');
  check((await request(`/api/customer-purchase-orders/${encodeURIComponent(livePoNumber)}`)).status === 404, 'soft-deleted Customer PO is absent from active reads');
  const deletedImport = await request('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [historical('ACME/PO-2026-01', [item('Should not restore', 1, 0, 1, 1, 'X')])] }) });
  check(deletedImport.body.outcomes[0]?.status === 'review', 'legacy import cannot restore a soft-deleted Customer PO number');

  const repeated = await request('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [one, multiple, secondPO] }) });
  check(repeated.body.imported === 0 && repeated.body.duplicates === 0 && repeated.body.skippedItems === 4, 'repeated upload skips all four identical item lines without creating duplicate headers');

  const invalidRecords = [
    historical('BAD-DATE', [item('Bad date', 1, 0, 2, 2, '1')], { poDate: '2024-02-30' }),
    historical('BAD-QTY', [item('Bad quantity', 0, 0, 2, 0, '1')]),
    historical('BAD-PRICE', [item('Bad price', 1, 0, -2, 2, '1')]),
    historical('MISSING-CUSTOMER', [item('Missing customer', 1, 0, 2, 2, '1')], { customerName: '' })
  ];
  const invalidResult = await request('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: invalidRecords }) });
  check(invalidResult.body.failed === 4 && invalidResult.body.outcomes.every((outcome) => outcome.status === 'invalid'), 'invalid dates, quantities, prices, and required fields are rejected');

  const rollbackRecord = historical('ROLLBACK', [item('Valid leading item', 1, 0, 1, 1, '1'), item('Database overflow item', 1, 0, 1e20, 1e20, '2')]);
  const rollbackResult = await request('/api/customer-purchase-orders/import', { method: 'POST', body: JSON.stringify({ records: [rollbackRecord] }) });
  check(rollbackResult.body.failed === 1 && rollbackResult.body.outcomes[0].status === 'failed', 'a database item-save failure is reported');
  const rollbackRows = await getPool().query('SELECT count(*)::int AS headers FROM customer_purchase_orders WHERE lower(po_number)=lower($1)', [rollbackRecord.poNumber]);
  check(rollbackRows.rows[0].headers === 0, 'header and earlier item rows roll back together when a later item cannot save');

  const finalRead = await proxyRequest('/api/customer-purchase-orders');
  check(finalRead.body.records.some((record) => record.reference === `${prefix}SINGLE`), 'dashboard refresh query returns committed records');
  const audit = await getPool().query("SELECT count(*)::int AS count FROM erp_audit_log WHERE module='Customer Purchase Orders' AND record_id LIKE $1 AND action IN ('CUSTOMER PURCHASE ORDER HISTORICAL EXCEL IMPORTED','CUSTOMER PURCHASE ORDER ITEMS ADDED BY HISTORICAL EXCEL IMPORT')", [`${prefix}%`]);
  check(audit.rows[0].count === 5, 'new PO headers and appended items have audit entries while skipped/conflicted rows do not');

  console.log(`PASS: ${passed} Customer PO PostgreSQL API checks.`);
} finally {
  if (server) server.kill();
  if (vite) vite.kill();
  try { await cleanup(); } finally { await closeDatabase(); }
}

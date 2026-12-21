/** Isolated PostgreSQL API integration test for Delivery Challans. */
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') throw new Error('Refusing Delivery Challan tests outside vyavastha_test.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required.');
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') { await pool.end(); throw new Error('Refusing DB writes: current_database() is not exactly vyavastha_test.'); }

const port = Number(process.env.ERP_DELIVERY_CHALLAN_TEST_PORT || 3383);
const base = `http://127.0.0.1:${port}`; let child; let token = ''; let secondToken = ''; let assertions = 0;
const assert = (ok, label, detail = '') => { if (!ok) throw new Error(detail ? `${label}: ${detail}` : label); assertions += 1; console.log(`PASS ${label}`); };
const api = async (path, options = {}, auth = token) => {
  const response = await fetch(`${base}${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}`, 'X-ERP-Department': 'Admin' } : {}), ...(options.headers || {}) } });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const start = async () => {
  const env = { ...process.env, ERP_TEST_MODE: '1', ERP_RUN_STARTUP_MIGRATIONS: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) }; delete env.DATABASE_URL;
  child = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
  for (let n = 0; n < 100; n += 1) {
    try { const health = await (await fetch(`${base}/api/health`)).json(); if (health.ready && health.database?.migrations?.some((m) => m.version === '019_delivery_challans') && health.database?.migrations?.some((m) => m.version === '104_delivery_challan_partial_dispatch')) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Isolated Delivery Challan server did not become ready.');
};
const stop = async () => { if (!child) return; child.kill(); await new Promise((resolve) => child.once('exit', resolve)); child = null; };
const login = async () => (await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' }) }, '')).body.token;

let number = '';
let invoiceNumber = '';
let invoiceDcNumber = '';
let inventoryId = '';
let requestId = '';
let requestNumber = '';
let finalRequestNumber = '';
let itemCode = '';
let itemName = '';
let salesOrderNumber = '';
let jobCardNumber = '';
let unrelatedSalesOrderNumber = '';
let materialRequestNumber = '';
try {
  await start(); token = await login(); secondToken = await login();
  assert(token && secondToken, 'Admin sessions authenticate');
  number = `DCT-${Date.now()}`;
  inventoryId = `DCTINV-${randomUUID()}`;
  /* Unique item identity prevents a previous isolated run's fixture from being
   * selected by the Delivery Challan stock lookup. */
  itemCode = `DCT-${randomUUID().slice(0, 8)}`;
  itemName = `Test component ${itemCode}`;
  salesOrderNumber = `DCT-SO-${randomUUID().slice(0, 8)}`;
  const salesOrderPayload = {
    soDetails: { soNumber: salesOrderNumber, soDate: new Date().toISOString().slice(0, 10), projectId: 'DCT-PROJ', customerPoNumber: 'CPO-DCT-001' },
    customerDetails: { customerName: 'Isolated Test Customer', companyName: 'Isolated Test Customer' },
    items: [{ itemPartNo: itemCode, itemCode, itemName, description: `Description ${itemName}`, drawingNo: 'DCT-DWG-1', hsnSac: '7308', quantity: 20, unit: 'Nos', unitPrice: 15 }]
  };
  await pool.query(
    `INSERT INTO sales_orders(so_number,so_date,customer_name,project_id,customer_po_number,status,currency,grand_total,amount_inr,payload,created_by,updated_by)
     VALUES($1,$2,$3,$4,$5,'Confirmed','INR',300,300,$6::jsonb,'integration-test','integration-test')`,
    [salesOrderNumber, salesOrderPayload.soDetails.soDate, 'Isolated Test Customer', 'DCT-PROJ', 'CPO-DCT-001', JSON.stringify(salesOrderPayload)]
  );
  await pool.query(
    `INSERT INTO sales_order_items(so_number,line_number,item_name,quantity,unit_price,line_amount,payload)
     VALUES($1,1,$2,20,15,300,$3::jsonb)`, [salesOrderNumber, itemName, JSON.stringify(salesOrderPayload.items[0])]
  );
  jobCardNumber = `DCT-JC-${randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO job_cards(job_card_number,job_card_date,project_id,so_number,customer_name,part_code,part_name,order_quantity,status,payload,created_by,updated_by)
     VALUES($1,CURRENT_DATE,'DCT-PROJ',$2,'Isolated Test Customer',$3,$4,20,'Completed',$5::jsonb,'integration-test','integration-test')`,
    [jobCardNumber, salesOrderNumber, itemCode, itemName, JSON.stringify({ qualityControl: { finalQC: { disposition: 'PASS', acceptedQty: 5 } } })]
  );
  unrelatedSalesOrderNumber = `${salesOrderNumber}-OTHER`;
  const unrelatedPayload = { ...salesOrderPayload, soDetails: { ...salesOrderPayload.soDetails, soNumber: unrelatedSalesOrderNumber, projectId: 'OTHER-PROJECT', customerPoNumber: 'CPO-DCT-OTHER' } };
  await pool.query(
    `INSERT INTO sales_orders(so_number,so_date,customer_name,project_id,customer_po_number,status,currency,grand_total,amount_inr,payload,created_by,updated_by)
     VALUES($1,$2,$3,$4,$5,'Confirmed','INR',300,300,$6::jsonb,'integration-test','integration-test')`,
    [unrelatedSalesOrderNumber, salesOrderPayload.soDetails.soDate, 'Isolated Test Customer', 'OTHER-PROJECT', 'CPO-DCT-OTHER', JSON.stringify(unrelatedPayload)]
  );
  await pool.query(
    `INSERT INTO sales_order_items(so_number,line_number,item_name,quantity,unit_price,line_amount,payload)
     VALUES($1,1,$2,20,15,300,$3::jsonb)`, [unrelatedSalesOrderNumber, itemName, JSON.stringify(salesOrderPayload.items[0])]
  );
  materialRequestNumber = `DCT-MR-${randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO material_requests(mr_number,mr_date,department,requested_by,status,sales_order_ref,project_id,customer,payload)
     VALUES($1,$2,'Store','integration-test','Pending Store',$3,'DCT-PROJ','Isolated Test Customer',$4::jsonb)`,
    [materialRequestNumber, salesOrderPayload.soDetails.soDate, salesOrderNumber, JSON.stringify({ mrNumber: materialRequestNumber })]
  );
  const materialRequestLookup = await api('/api/store/requests');
  assert(materialRequestLookup.body.records.find((request) => request.mrNumber === materialRequestNumber)?.salesOrderCustomerPoNumber === 'CPO-DCT-001', 'Store Issue request resolves Customer PO through its exact Sales Order, not a same-customer order');
  await pool.query("INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by) VALUES('inventoryItems',$1,$2::jsonb,1,now(),'integration-test')", [inventoryId, JSON.stringify({ id: inventoryId, itemCode, itemName, currentQty: 8, reservedQty: 0 })]);
  /* Stock is authoritative in inventory_items; the module_records row above is
   * only the legacy compatibility copy that must be updated in the same transaction. */
  await pool.query("INSERT INTO inventory_items(item_code,material_name,category,unit,current_qty,unit_price,payload) VALUES($1,$2,'Raw Material','Nos',8,15,$3::jsonb)", [itemCode, itemName, JSON.stringify({ integrationFixture: true })]);
  const payload = { dcDetails: { dcNumber: number, dcDate: new Date().toISOString().slice(0, 10), dispatchDate: new Date().toISOString().slice(0, 10), salesOrderRef: salesOrderNumber, projectId: 'DCT-PROJ', challanStatus: 'Dispatched', currency: 'INR' }, customerDetails: { customerName: 'Isolated Test Customer' }, companyDetails: {}, items: [{ itemPartNo: itemCode, itemCode, itemName, description: `Description ${itemName}`, drawingNo: 'DCT-DWG-1', hsnSac: '7308', salesOrderLineNumber: 1, quantity: 2, unit: 'Nos', unitPrice: 15 }], totals: { grandTotal: 30 }, currency: 'INR', amountINR: 30 };
  const createToken = randomUUID();
  const created = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: payload, createToken }) });
  assert(created.status === 201 && created.body.record.version === 1, 'Create returns PostgreSQL-confirmed Delivery Challan version 1', JSON.stringify(created));
  assert(created.body.record.payload.items[0].itemPartNo === itemCode && created.body.record.payload.items[0].salesOrderLineNumber === 1, 'Sales Order part number and line relationship persist in Delivery Challan');
  const lookup = await api(`/api/store/sales-orders/lookup?projectId=DCT-PROJ&salesOrderNo=${encodeURIComponent(salesOrderNumber)}`);
  const lookupItem = lookup.body.records?.[0]?.payload?.items?.[0];
  assert(lookup.status === 200 && lookupItem?.itemPartNo === itemCode && lookupItem?.description === `Description ${itemName}` && lookupItem?.eligibleQuantity === 18, 'Store lookup returns the linked Sales Order item and PostgreSQL remaining dispatch balance');
  assert(lookupItem?.productionStatus === 'Completed' && lookupItem?.qcStatus === 'PASS' && lookupItem?.productionDispatchStatus === 'Not Requested', 'Store lookup includes the matching Job Card, QC and dispatch status');
  assert(lookup.body.records[0].payload.soDetails.customerPoNumber === 'CPO-DCT-001', 'Store lookup returns the Customer PO linked to the exact Sales Order');
  const overQuantity = { ...payload, dcDetails: { ...payload.dcDetails, dcNumber: `${number}-OVER` }, items: [{ ...payload.items[0], quantity: 19 }] };
  const overQuantityResponse = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: overQuantity, createToken: randomUUID() }) });
  assert(overQuantityResponse.status === 409, 'Backend rejects dispatch above the remaining Sales Order line quantity');
  const retry = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: payload, createToken }) });
  assert(retry.status === 200 && retry.body.duplicate, 'Create retry is idempotent');
  const stockAfterRetry = await pool.query("SELECT data FROM module_records WHERE storage_key='inventoryItems' AND record_id=$1", [inventoryId]);
  const stockLedger = await pool.query("SELECT record_id FROM module_records WHERE storage_key='stockTransactions' AND record_id LIKE $1", [`delivery-${number}-%`]);
  assert(Number(stockAfterRetry.rows[0].data.currentQty) === 6 && stockLedger.rowCount === 1, 'Challan and stock ledger commit atomically, with no duplicate deduction on retry');
  const list = await api('/api/delivery-challans');
  assert(list.body.records.some((r) => r.reference === number), 'Refresh/list reads persisted records');
  const secondRead = await api(`/api/delivery-challans/${number}`, {}, secondToken);
  assert(secondRead.status === 200 && secondRead.body.record.payload.items[0].itemName === itemName, 'Second authenticated client reads the same PostgreSQL record');
  invoiceNumber = `DCT-INV-${randomUUID().slice(0, 8)}`;
  invoiceDcNumber = `DCT-DC-${randomUUID().slice(0, 8)}`;
  const invoiceItem = { lineNumber: 1, itemCode: `DCT-INV-PART-${randomUUID().slice(0, 6)}`, itemPartNo: 'DCT-INV-PART-1', itemName: 'Invoice linked test item', itemDescription: 'Invoice linked test item description', drawingNo: 'DCT-INV-DWG', hsnSac: '7308', quantity: 5, unit: 'Nos', unitPrice: 12, gst: 18 };
  const invoicePayload = { invoiceDetails: { invoiceNumber, invoiceDate: new Date().toISOString().slice(0, 10) }, customerDetails: { customerName: 'Isolated Invoice Customer', companyName: 'Isolated Invoice Customer' }, shipTo: { address: 'Isolated Ship To' }, items: [invoiceItem], totals: { grandTotal: 70.8 } };
  await pool.query(
    `INSERT INTO customer_invoices(invoice_number,invoice_date,customer_name,payload,created_by,updated_by)
     VALUES($1,$2,$3,$4::jsonb,'integration-test','integration-test')`,
    [invoiceNumber, invoicePayload.invoiceDetails.invoiceDate, 'Isolated Invoice Customer', JSON.stringify(invoicePayload)]
  );
  await pool.query(
    `INSERT INTO customer_invoice_items(invoice_number,line_number,item_name,quantity,unit_price,line_amount,payload)
     VALUES($1,1,$2,5,12,60,$3::jsonb)`,
    [invoiceNumber, invoiceItem.itemName, JSON.stringify(invoiceItem)]
  );
  const invoiceItemsResponse = await api(`/api/delivery-challans/invoice/${encodeURIComponent(invoiceNumber)}`);
  assert(invoiceItemsResponse.status === 200 && invoiceItemsResponse.body.items?.[0]?.lineNumber === 1, 'Customer Invoice fetch returns its persisted item line');
  const invoiceDcPayload = {
    dcDetails: { dcNumber: invoiceDcNumber, dcDate: new Date().toISOString().slice(0, 10), dispatchDate: new Date().toISOString().slice(0, 10), modeOfTransport: 'Road', vehicleNumber: 'DCT-TEST', invoiceRef: invoiceNumber, invoiceNumberManual: invoiceNumber, termsAndConditions: 'Test terms', notes: 'Test dispatch' },
    customerDetails: { customerName: 'Isolated Invoice Customer', companyName: 'Isolated Invoice Customer', address: 'Isolated Ship To' },
    items: [{ ...invoiceItem, invoiceLineId: 1, invoiceQuantity: 5, prevDeliveredQty: 0, remainingQty: 5, quantity: 3, amount: 36, gstAmount: 6.48 }],
    totals: { subtotal: 36, totalGST: 6.48, grandTotal: 42.48 }, currency: 'INR', amountINR: 42.48, invoiceRef: invoiceNumber, invoiceNumberManual: invoiceNumber, storeType: 'consumables'
  };
  const invoiceCreateToken = randomUUID();
  const invoiceCreated = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: invoiceDcPayload, createToken: invoiceCreateToken }) });
  assert(invoiceCreated.status === 201 && invoiceCreated.body.record.payload.invoiceNumberManual === invoiceNumber, 'Form create endpoint saves the Customer Invoice reference');
  const invoiceGet = await api(`/api/delivery-challans/${invoiceDcNumber}`);
  assert(invoiceGet.status === 200 && invoiceGet.body.record.payload.items[0].lineNumber === 1 && invoiceGet.body.record.payload.items[0].quantity === 3, 'GET confirms invoice line and dispatch quantity persisted');
  const invoiceDb = await pool.query('SELECT dc_number,payload FROM delivery_challans WHERE dc_number=$1', [invoiceDcNumber]);
  assert(invoiceDb.rowCount === 1 && invoiceDb.rows[0].payload.customerDetails.address === 'Isolated Ship To' && invoiceDb.rows[0].payload.dcDetails.vehicleNumber === 'DCT-TEST' && invoiceDb.rows[0].payload.storeType === 'consumables', 'Database stores ship-to, transportation and store type data');
  const invoiceDuplicate = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: invoiceDcPayload, createToken: invoiceCreateToken }) });
  assert(invoiceDuplicate.status === 200 && invoiceDuplicate.body.duplicate, 'Duplicate invoice submission returns the original challan');
  const invoiceOverDispatch = { ...invoiceDcPayload, dcDetails: { ...invoiceDcPayload.dcDetails, dcNumber: `${invoiceDcNumber}-OVER` }, items: [{ ...invoiceDcPayload.items[0], quantity: 3 }] };
  const invoiceOverResponse = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: invoiceOverDispatch, createToken: randomUUID() }) });
  assert(invoiceOverResponse.status === 400 && /exceeds remaining invoice quantity/i.test(invoiceOverResponse.body.error), 'Invoice dispatch cannot exceed the server-calculated remaining quantity');
  assert((await api(`/api/delivery-challans/${invoiceDcNumber}-OVER`)).status === 404, 'Rejected over-dispatch does not create a challan');
  const edits = await Promise.all(['A', 'B'].map((v) => api(`/api/delivery-challans/${number}`, { method: 'PUT', body: JSON.stringify({ data: { ...payload, dcDetails: { ...payload.dcDetails, notes: v } }, version: 1 }) })));
  assert(edits.filter((r) => r.status === 200).length === 1 && edits.filter((r) => r.status === 409).length === 1, 'Concurrent edits reject the stale version');
  const row = await pool.query('SELECT version,payload FROM delivery_challans WHERE dc_number=$1', [number]);
  assert(row.rowCount === 1 && Number(row.rows[0].version) === 2, 'PostgreSQL contains exactly one winning update');
  assert((await api('/api/state/deliveryChallanHistory', { method: 'PUT', body: JSON.stringify({ data: [] }) })).status === 400, 'Generic erp_state API rejects Delivery Challan history writes');
  const deleted = await api(`/api/delivery-challans/${number}`, { method: 'DELETE', body: JSON.stringify({ version: 2, reason: 'isolated test' }) });
  assert(deleted.status === 200, 'Admin soft-delete is confirmed');
  const deletedRow = await pool.query('SELECT deleted_at,deleted_by,delete_reason FROM delivery_challans WHERE dc_number=$1', [number]);
  assert(deletedRow.rows[0].deleted_at && deletedRow.rows[0].deleted_by && deletedRow.rows[0].delete_reason, 'Deletion metadata remains in PostgreSQL');
  assert((await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: payload, createToken: randomUUID() }) })).status === 409, 'Deleted Delivery Challan ID cannot be recreated');
  const audits = await pool.query('SELECT action FROM delivery_challan_audit WHERE dc_number=$1', [number]);
  assert(audits.rows.some((r) => r.action === 'CREATE') && audits.rows.some((r) => r.action === 'UPDATE') && audits.rows.some((r) => r.action === 'SOFT_DELETE'), 'Create, edit and delete audit records are retained');
  requestId = `DCTREQ-${randomUUID()}`; requestNumber = `DCT-R-${Date.now()}`; finalRequestNumber = `${requestNumber}-FINAL`;
  await pool.query("INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by) VALUES('productionDispatchRequests',$1,$2::jsonb,1,now(),'integration-test')", [requestId, JSON.stringify({ id: requestId, jobCardNumber, status: 'Pending', eligibleQuantity: 5, salesOrderNo: salesOrderNumber, projectId: 'DCT-PROJ', customerName: 'Isolated Test Customer', partCode: itemCode, partName: payload.items[0].itemName, audit: [] })]);
  const source = await api(`/api/delivery-challans/dispatch-requests/${requestId}/source`);
  assert(source.status === 200 && source.body.salesOrderLineNumber === 1 && source.body.salesOrder.payload.items[0].itemPartNo === itemCode, 'Store source endpoint resolves the request to its actual Sales Order item', JSON.stringify(source));
  assert(source.body.requestRemaining === 5 && source.body.salesOrderRemaining === 18, 'Source endpoint reports current request and Sales Order balances');
  const requestPayload = { ...payload, dcDetails: { ...payload.dcDetails, dcNumber: requestNumber, projectId: 'DCT-PROJ', challanStatus: 'Challan Created', dispatchRequestId: requestId }, dispatchRequestId: requestId };
  const linked = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: requestPayload, createToken: randomUUID() }) });
  assert(linked.status === 201, 'Dispatch-request challan reserves request in the create transaction');
  const requestRow = await pool.query("SELECT data FROM module_records WHERE storage_key='productionDispatchRequests' AND record_id=$1", [requestId]);
  assert(requestRow.rows[0].data.status === 'Challan Created' && requestRow.rows[0].data.currentChallanNumber === requestNumber, 'PostgreSQL dispatch request reflects the reserved challan');
  const duplicateRequestDC = { ...requestPayload, dcDetails: { ...requestPayload.dcDetails, dcNumber: `${requestNumber}-DUP` } };
  const duplicateRequestResponse = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: duplicateRequestDC, createToken: randomUUID() }) });
  assert(duplicateRequestResponse.status === 409, 'Concurrent request reservation prevents a duplicate active challan', JSON.stringify(duplicateRequestResponse));
  const confirmed = await api(`/api/delivery-challans/${requestNumber}/confirm-dispatch`, { method: 'POST', body: JSON.stringify({ version: 1 }) });
  assert(confirmed.status === 200 && confirmed.body.record.status === 'Dispatched', 'Dispatch confirmation commits through the backend');
  let finalRequest = await pool.query("SELECT data FROM module_records WHERE storage_key='productionDispatchRequests' AND record_id=$1", [requestId]);
  assert(finalRequest.rows[0].data.status === 'Partially Dispatched' && finalRequest.rows[0].data.remainingQuantity === 3, 'Partial dispatch preserves the remaining Production request quantity');
  const secondRequestDC = { ...requestPayload, dcDetails: { ...requestPayload.dcDetails, dcNumber: finalRequestNumber }, items: [{ ...requestPayload.items[0], quantity: 3 }] };
  const secondLinked = await api('/api/delivery-challans', { method: 'POST', body: JSON.stringify({ data: secondRequestDC, createToken: randomUUID() }) });
  assert(secondLinked.status === 201, 'A partial request can create a second Delivery Challan');
  const secondConfirmed = await api(`/api/delivery-challans/${finalRequestNumber}/confirm-dispatch`, { method: 'POST', body: JSON.stringify({ version: 1 }) });
  assert(secondConfirmed.status === 200, 'The final partial Delivery Challan can be confirmed');
  finalRequest = await pool.query("SELECT data FROM module_records WHERE storage_key='productionDispatchRequests' AND record_id=$1", [requestId]);
  const finalStock = await pool.query("SELECT data FROM module_records WHERE storage_key='inventoryItems' AND record_id=$1", [inventoryId]);
  assert(finalRequest.rows[0].data.status === 'Dispatched' && finalRequest.rows[0].data.remainingQuantity === 0 && Number(finalStock.rows[0].data.currentQty) === 1, 'Full request completion and both stock deductions commit exactly once');
  await stop(); await start();
  assert((await api(`/api/delivery-challans/${number}`)).status === 404, 'Deleted record remains absent after Express restart');
  const invoiceAfterRestart = await api(`/api/delivery-challans/${invoiceDcNumber}`);
  assert(invoiceAfterRestart.status === 200 && invoiceAfterRestart.body.record.payload.invoiceNumberManual === invoiceNumber && invoiceAfterRestart.body.record.payload.items[0].quantity === 3, 'Invoice-linked challan and dispatch quantities remain after server refresh');
  console.log(`Delivery Challan PostgreSQL integration: ${assertions} passed, 0 failed.`);
} catch (error) { console.error(`Delivery Challan integration failed after ${assertions}: ${error.stack || error.message}`); process.exitCode = 1; }
finally {
  /* Remove only fixtures created by this isolated run; legacy data is never
   * deleted automatically. */
  if (inventoryId) await pool.query("DELETE FROM module_records WHERE (storage_key='inventoryItems' AND record_id=$1) OR (storage_key='stockTransactions' AND record_id LIKE $2)", [inventoryId, `%${number}-%`]);
  if (itemCode) {
    await pool.query("DELETE FROM stock_ledger_entries WHERE id LIKE $1", [`delivery-${number}-%`]);
    await pool.query("DELETE FROM erp_audit_log WHERE module='inventoryItems' AND record_id=$1 AND action='STOCK_OUT'", [itemCode]);
    await pool.query("DELETE FROM inventory_items WHERE item_code=$1", [itemCode]);
  }
  for (const dcNumber of [number, requestNumber, finalRequestNumber]) {
    if (!dcNumber) continue;
    await pool.query("DELETE FROM delivery_challan_items WHERE dc_number=$1", [dcNumber]);
    await pool.query("DELETE FROM delivery_challan_audit WHERE dc_number=$1", [dcNumber]);
    await pool.query("DELETE FROM delivery_challans WHERE dc_number=$1", [dcNumber]);
  }
  if (invoiceDcNumber) {
    await pool.query('DELETE FROM delivery_challan_items WHERE dc_number=$1', [invoiceDcNumber]);
    await pool.query('DELETE FROM delivery_challan_audit WHERE dc_number=$1', [invoiceDcNumber]);
    await pool.query('DELETE FROM delivery_challans WHERE dc_number=$1', [invoiceDcNumber]);
    await pool.query('DELETE FROM delivery_challan_items WHERE dc_number=$1', [`${invoiceDcNumber}-OVER`]);
    await pool.query('DELETE FROM delivery_challan_audit WHERE dc_number=$1', [`${invoiceDcNumber}-OVER`]);
    await pool.query('DELETE FROM delivery_challans WHERE dc_number=$1', [`${invoiceDcNumber}-OVER`]);
  }
  if (invoiceNumber) {
    await pool.query('DELETE FROM customer_invoice_items WHERE invoice_number=$1', [invoiceNumber]);
    await pool.query('DELETE FROM customer_invoice_audit WHERE invoice_number=$1', [invoiceNumber]);
    await pool.query('DELETE FROM customer_invoices WHERE invoice_number=$1', [invoiceNumber]);
  }
  if (requestId) await pool.query("DELETE FROM module_records WHERE storage_key='productionDispatchRequests' AND record_id=$1", [requestId]);
  if (jobCardNumber) await pool.query('DELETE FROM job_cards WHERE job_card_number=$1', [jobCardNumber]);
  if (salesOrderNumber) {
    await pool.query('DELETE FROM sales_order_items WHERE so_number=$1', [salesOrderNumber]);
    await pool.query('DELETE FROM sales_orders WHERE so_number=$1', [salesOrderNumber]);
  }
  if (materialRequestNumber) await pool.query('DELETE FROM material_requests WHERE mr_number=$1', [materialRequestNumber]);
  if (unrelatedSalesOrderNumber) {
    await pool.query('DELETE FROM sales_order_items WHERE so_number=$1', [unrelatedSalesOrderNumber]);
    await pool.query('DELETE FROM sales_orders WHERE so_number=$1', [unrelatedSalesOrderNumber]);
  }
  await stop(); await pool.end();
}

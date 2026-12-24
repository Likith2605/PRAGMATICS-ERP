import express from 'express';
import { getPool } from './database.js';
import { requireAdmin, safeAuditValues } from './auth.js';
import { postStockMovement } from './stockLedger.js';
import { deliveryQuantityRow, normalizeDeliveryQuantity, validateDispatchQuantity } from '../src/utils/deliveryChallanInvoice.js';
import { notifyEvent } from './notificationService.js';

const router = express.Router();
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const conflict = (message, current = null) => Object.assign(new Error(message), { status: 409, current });
const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const customerNameOf = (payload) => [payload?.customerDetails?.customerName, payload?.customerDetails?.companyName]
  .map((value) => String(value || '').trim()).find(Boolean) || '';
const validate = (payload) => {
  if (!payload || typeof payload !== 'object') throw bad('Delivery Challan data is required.');
  const details = payload.dcDetails || {};
  const number = String(details.dcNumber || '').trim();
  if (!/^[A-Za-z0-9._/-]{1,80}$/.test(number)) throw bad('A valid Delivery Challan number is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(details.dcDate || ''))) throw bad('Delivery Challan date must use YYYY-MM-DD format.');
  if (!customerNameOf(payload)) throw bad('Customer name is required.');
  if (!Array.isArray(payload.items) || payload.items.length === 0) throw bad('At least one Delivery Challan item is required.');
  if (payload.items.some((item) => !validateDispatchQuantity(deliveryQuantityRow(item).dispatchQty, 0, false).valid)) {
    throw bad('Each Delivery Challan item must have a dispatch quantity greater than zero.');
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > 8 * 1024 * 1024) throw Object.assign(new Error('Delivery Challan exceeds the record size limit.'), { status: 413 });
  return number;
};
const itemPartNumber = (item = {}) => String(item.itemPartNo || item.item_part_no || item.partNumber || item.part_number ||
  item.partNo || item.part_no || item.itemCode || item.item_code || item.materialCode || item.materialId || '').trim();
const itemName = (item = {}) => String(item.itemName || item.item_name || item.description || '').trim();
const itemDrawingNumber = (item = {}) => String(item.drawingNo || item.drawingNumber || item.drawing_no || '').trim();
const invoiceLineNumber = (item = {}) => {
  for (const value of [item.lineNumber, item.line_number, item.invoiceLineId, item.invoice_line_id]) {
    if (value === null || value === undefined || String(value).trim() === '') continue;
    const numeric = Number(value);
    if (Number.isSafeInteger(numeric) && numeric > 0) return numeric;
  }
  return null;
};

// NEW: Validate Delivery Challan items against a Customer Invoice
const validateInvoiceLines = async (client, payload, invoiceNumber, currentDcNumber = "") => {
  invoiceNumber = String(invoiceNumber || '').trim();
  if (!invoiceNumber) throw bad("An Invoice number is required for invoice-based Delivery Challan creation.");

  // Fetch the invoice and its items
  const invoiceResult = await client.query("SELECT * FROM customer_invoices WHERE invoice_number=$1 AND deleted_at IS NULL FOR UPDATE", [invoiceNumber]);
  if (!invoiceResult.rowCount) throw bad("Customer Invoice " + invoiceNumber + " is not available in PostgreSQL.");
  // Build a map of line_number -> { quantity: number, itemName, itemPartNo, hsnSac, unit }
  const itemRows = await client.query("SELECT line_number, item_name, quantity, unit_price, line_amount, payload FROM customer_invoice_items WHERE invoice_number=$1 ORDER BY line_number", [invoiceNumber]);
  if (!itemRows.rowCount) throw bad("Customer Invoice " + invoiceNumber + " has no item lines available.");

  // Count each prior challan once. Older versions of this validator queried
  // dispatched challans again and double-counted them against invoice balance.
  const previousChallans = await client.query("SELECT DISTINCT dc.dc_number, dc.payload FROM delivery_challans dc WHERE dc.deleted_at IS NULL AND lower(dc.status) IN ('dispatched','in transit','delivered') AND dc.dc_number <> $1", [currentDcNumber || '']);
  const alreadyDispatched = new Map();
  for (const prev of previousChallans.rows) {
    const saved = prev.payload || {};
    const savedInvoiceNumber = String(saved.invoiceNumberManual || saved.invoiceDetails?.invoiceNumber || saved.dcDetails?.invoiceNumberManual || saved.invoiceRef || saved.dcDetails?.invoiceRef || '').trim().toLowerCase();
    if (savedInvoiceNumber !== invoiceNumber.toLowerCase()) continue;
    for (const item of saved.items || []) {
      const lineNumber = invoiceLineNumber(item);
      if (lineNumber !== null) alreadyDispatched.set(lineNumber, normalizeDeliveryQuantity((alreadyDispatched.get(lineNumber) || 0) + deliveryQuantityRow(item).dispatchQty));
    }
  }

  // Build a map of submitted items by line number
  const submittedByLine = new Map();
  for (const item of payload.items) {
    const lineNumber = invoiceLineNumber(item);
    if (lineNumber === null) throw bad("Delivery Challan item " + itemName(item) + " must have a valid invoice line number.");
    if (submittedByLine.has(lineNumber)) throw bad(`Invoice ${invoiceNumber} line ${lineNumber} appears more than once in the Delivery Challan.`);
    submittedByLine.set(lineNumber, item);
  }

  // Validate each invoice item line
  const lineItems = itemRows.rows;
  for (const line of lineItems) {
    const lineNum = Number(line.line_number);
    const submittedItem = submittedByLine.get(lineNum);
    const alreadyDisp = alreadyDispatched.get(lineNum) || 0;
    const invoiceQuantity = normalizeDeliveryQuantity(line.quantity);
    const remaining = normalizeDeliveryQuantity(invoiceQuantity - alreadyDisp);

    if (!submittedItem) {
      // No items submitted for this line - continue (optional: could show warning)
      continue;
    }

    const dispatchQty = deliveryQuantityRow(submittedItem).dispatchQty;
    const validation = validateDispatchQuantity(dispatchQty, remaining, true);
    if (validation.reason === 'positive') throw bad("Dispatch quantity for Invoice " + invoiceNumber + " line " + lineNum + " must be positive.");
    if (validation.reason === 'remaining') throw bad("Dispatch quantity for Invoice " + invoiceNumber + " line " + lineNum + " (" + dispatchQty + ") exceeds remaining invoice quantity (" + remaining + ").");

    // Store line number on the item for later use
    submittedItem.lineNumber = lineNum;
  }

  // Validate that all submitted items correspond to valid invoice lines
  const submittedLineNumbers = Array.from(submittedByLine.keys());
  for (const ln of submittedLineNumbers) {
    const lineItem = lineItems.find((li) => Number(li.line_number) === ln);
    if (!lineItem) throw bad("Invoice " + invoiceNumber + " has no item at line " + ln + ".");
  }
};

const validateSalesOrderLines = async (client, payload, currentDcNumber = '') => {
  const salesOrderNumber = String(payload?.dcDetails?.salesOrderRef || '').trim();
  if (!salesOrderNumber) return;
  const order = await client.query('SELECT so_number FROM sales_orders WHERE lower(so_number)=lower($1) AND deleted_at IS NULL FOR UPDATE', [salesOrderNumber]);
  if (!order.rowCount) throw conflict(`Sales Order ${salesOrderNumber} is not available in PostgreSQL.`);
  const lines = await client.query('SELECT line_number,item_name,quantity,payload FROM sales_order_items WHERE so_number=$1 ORDER BY line_number', [order.rows[0].so_number]);
  const prior = await client.query("SELECT dc.payload FROM delivery_challans dc WHERE dc.deleted_at IS NULL AND lower(dc.sales_order_ref)=lower($1) AND lower(dc.status) NOT IN ('cancelled','canceled') AND dc.dc_number<>$2", [salesOrderNumber, currentDcNumber || '']);
  const previousQty = new Map();
  for (const challan of prior.rows) {
    for (const item of challan.payload?.items || []) {
      const lineNumber = Number(item.salesOrderLineNumber || item.sales_order_line_number || item.lineNumber || item.line_number || 0);
      if (lineNumber) previousQty.set(lineNumber, (previousQty.get(lineNumber) || 0) + numeric(item.quantity));
    }
  }
  for (const item of payload.items || []) {
    let lineNumber = Number(item.salesOrderLineNumber || item.sales_order_line_number || 0);
    let line = lineNumber ? lines.rows.find((row) => Number(row.line_number) === lineNumber) : null;
    if (!line) {
      const code = itemPartNumber(item).toLowerCase();
      const name = itemName(item).toLowerCase();
      const matches = lines.rows.filter((row) => {
        const source = row.payload || {};
        const sourceCode = itemPartNumber(source).toLowerCase();
        const sourceName = String(source.itemName || source.item_name || source.description || row.item_name || '').trim().toLowerCase();
        return (code && sourceCode === code) || (!code && name && sourceName === name);
      });
      if (matches.length === 1) { line = matches[0]; lineNumber = Number(line.line_number); }
    }
    if (!line) {
      const requestedLine = Number(item.lineNumber || item.line_number || 0);
      const candidate = lines.rows.find((row) => Number(row.line_number) === requestedLine);
      const sourceCode = itemPartNumber(candidate?.payload || {}).toLowerCase();
      const sourceName = String(candidate?.payload?.itemName || candidate?.item_name || '').trim().toLowerCase();
      const requestedCode = itemPartNumber(item).toLowerCase();
      const requestedName = itemName(item).toLowerCase();
      if (candidate && ((!requestedCode && !requestedName) || (requestedCode && requestedCode === sourceCode) || (!requestedCode && requestedName === sourceName))) {
        line = candidate;
        lineNumber = requestedLine;
      }
    }
    if (!line) throw bad(`Delivery Challan item ${itemName(item) || 'item'} does not match a line in Sales Order ${salesOrderNumber}.`);
    const remaining = Number(line.quantity || 0) - (previousQty.get(lineNumber) || 0);
    if (validateDispatchQuantity(deliveryQuantityRow(item).dispatchQty, remaining, true).reason === 'remaining') throw conflict(`Dispatch quantity for Sales Order ${salesOrderNumber} line ${lineNumber} exceeds the remaining quantity (${remaining}).`);
    item.salesOrderLineNumber = lineNumber;
  }
};

// NEW: Fetch invoice items for Delivery Challan creation
const getInvoiceItems = async (client, invoiceNumber) => {
  const result = await client.query("SELECT line_number, item_name, quantity, unit_price, line_amount, payload FROM customer_invoice_items WHERE invoice_number=$1 ORDER BY line_number", [invoiceNumber]);
  if (!result.rowCount) return [];
  return result.rows.map((row) => ({
    lineNumber: Number(row.line_number),
    itemName: String(row.item_name || ""),
    description: String(row.item_name || ""),
    quantity: Number(row.quantity || 0),
    unitPrice: Number(row.unit_price || 0),
    lineAmount: Number(row.line_amount || 0),
    payload: row.payload || {},
    hsnSac: String(row.payload?.hsnSac || row.payload?.hsnCode || row.payload?.hsn || row.payload?.sac || ""),
    unit: String(row.payload?.unit || "Nos"),
    drawingNo: String(row.payload?.drawingNo || row.payload?.drawingNumber || row.payload?.drawing_no || ""),
    lotNumber: String(row.payload?.lotNumber || row.payload?.lot_number || ""),
  }));
};

const resolveDispatchInvoiceLine = (request, rows) => {
  const requestedLine = Number(request.lineNumber || request.line_number || 0);
  if (requestedLine) return rows.find((row) => Number(row.line_number) === requestedLine) || null;

  const requestedCode = String(request.partCode || "").trim().toLowerCase();
  const codeMatches = requestedCode ? rows.filter((row) => {
    const item = row.payload || {};
    return [itemPartNumber(item), itemDrawingNumber(item)].some((value) => value.toLowerCase() === requestedCode);
  }) : [];
  if (codeMatches.length === 1) return codeMatches[0];
  if (codeMatches.length > 1) return null;

  const requestedName = String(request.partName || "").trim().toLowerCase();
  const nameMatches = requestedName ? rows.filter((row) =>
    String(row.item_name || row.payload?.itemName || row.payload?.item_name || row.payload?.name || "").trim().toLowerCase() === requestedName
  ) : [];
  return nameMatches.length === 1 ? nameMatches[0] : null;
};

const view = (row) => ({ date: String(row.dc_date).slice(0, 10), reference: row.dc_number, salesOrderRef: row.sales_order_ref || '-', company: row.customer_name, vehicle: row.payload.dcDetails?.vehicleNumber ? `${row.payload.dcDetails.vehicleNumber} (${row.payload.dcDetails.transporterName || 'Self'})` : row.payload.dcDetails?.transporterName || '-', totalQty: `${(row.payload.items || []).reduce((n, item) => n + (Number(item.quantity) || 0), 0)} Units`, total: row.payload.totals?.grandTotal ?? 0, currency: row.payload.currency || 'INR', status: row.status, version: Number(row.version), payload: row.payload });
const audit = (client, req, number, action, before, after, reason = '') => client.query(
  `INSERT INTO delivery_challan_audit(dc_number,user_id,email,role,action,reason,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
  [number, req.user.id, req.user.email, req.user.role, action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))]
);
const insertItems = async (client, number, items) => {
  for (const [i, item] of items.entries()) await client.query(
    'INSERT INTO delivery_challan_items(dc_number,line_number,item_name,quantity,payload) VALUES($1,$2,$3,$4,$5::jsonb)',
    [number, i + 1, String(item?.itemName || ''), Number(item?.quantity) || 0, JSON.stringify(item)]
  );
};
const stockMove = async (client, req, payload, number) => {
  for (const [index, item] of (payload.items || []).entries()) {
    const quantity = Number(item?.quantity) || 0;
    if (quantity <= 0) continue;
    const inventory = await client.query(
      `SELECT record_id,data,version FROM module_records WHERE storage_key='inventoryItems'
       AND (data->>'itemCode'=$1 OR lower(data->>'itemName')=lower($2)) ORDER BY record_id LIMIT 1 FOR UPDATE`,
      [String(item.itemCode || ''), String(item.itemName || '')]
    );
    // Preserve the established rule: untracked items do not change stock.
    if (!inventory.rowCount) continue;
    const stockId = `delivery-${number}-${index + 1}`;
    const exists = await client.query("SELECT 1 FROM module_records WHERE storage_key='stockTransactions' AND record_id=$1", [stockId]);
    if (exists.rowCount) continue;
    const data = inventory.rows[0].data || {};
    const balanceAfter = Math.max(0, (Number(data.currentQty) || 0) - quantity);
    const updatedInventory = { ...data, currentQty: balanceAfter };
    await client.query("UPDATE module_records SET data=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE storage_key='inventoryItems' AND record_id=$1 AND version=$2", [inventory.rows[0].record_id, inventory.rows[0].version, JSON.stringify(updatedInventory), req.user.email]);
    const transaction = { id: stockId, date: payload.dcDetails.dispatchDate || payload.dcDetails.dcDate, itemCode: item.itemCode || data.itemCode, itemName: item.itemName, unit: item.unit || 'Nos', type: 'OUT', quantity, balanceAfter, reason: 'Customer Dispatch (Delivery Challan)', reference: number };
    await client.query("INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by) VALUES('stockTransactions',$1,$2::jsonb,1,now(),$3) ON CONFLICT(storage_key,record_id) DO NOTHING", [stockId, JSON.stringify(transaction), req.user.email]);
    await postStockMovement(client, req, {
      ledgerId: stockId,
      itemCode: item.itemCode || data.itemCode,
      materialName: item.itemName || data.itemName,
      movementType: 'OUT',
      quantity,
      unit: item.unit || data.unit || 'Nos',
      unitCost: Number(data.unitPrice || data.rate || 0),
      entryDate: payload.dcDetails.dispatchDate || payload.dcDetails.dcDate,
      sourceDocType: 'Delivery Challan',
      sourceDocRef: number,
      batchNo: item.batchNo || '',
      lotNumber: item.lotNumber || '',
      reason: 'Customer Dispatch (Delivery Challan)',
      payload: transaction
    });
  }
};
const reserveDispatchRequest = async (client, req, payload, number) => {
  const requestId = String(payload.dispatchRequestId || payload.dcDetails?.dispatchRequestId || '');
  if (!requestId) return;
  const result = await client.query("SELECT data,version FROM module_records WHERE storage_key='productionDispatchRequests' AND record_id=$1 FOR UPDATE", [requestId]);
  if (!result.rowCount) throw conflict('Production dispatch request is no longer available. Refresh and retry.');
  const current = result.rows[0].data || {};
  const linked = await client.query("SELECT dc_number FROM delivery_challans WHERE deleted_at IS NULL AND dc_number<>$2 AND (payload->>'dispatchRequestId'=$1 OR payload->'dcDetails'->>'dispatchRequestId'=$1) LIMIT 1", [requestId, number]);
  const repeat = payload.dispatchRequestRepeat === true;
  const hasLinkedChallan = linked.rowCount > 0 || Boolean(current.linkedChallanNumber || current.challanNumber || current.lastChallanNumber);
  if ((hasLinkedChallan && !repeat) || !['Pending', 'Partially Dispatched', 'Dispatched'].includes(current.status) || current.currentChallanNumber || current.status === 'Challan Created') throw conflict(`Production dispatch request already has Delivery Challan ${current.currentChallanNumber || current.linkedChallanNumber || current.challanNumber || linked.rows[0]?.dc_number || ''}. Open it or explicitly create another challan.`);
  if (repeat && !hasLinkedChallan) throw conflict('There is no existing linked Delivery Challan to create another challan from.');
  const quantity = normalizeDeliveryQuantity((payload.items || []).reduce((total, item) => total + deliveryQuantityRow(item).dispatchQty, 0));
  const at = new Date().toISOString();
  const linkedNumbers = [...new Set([...(current.linkedChallanNumbers || []), ...linked.rows.map((row) => row.dc_number), number])];
  const next = { ...current, status: 'Challan Created', challanNumber: number, currentChallanNumber: number, linkedChallanNumber: number, linkedChallanNumbers: linkedNumbers, audit: [...(current.audit || []), { action: repeat ? 'Additional Delivery Challan created' : 'Delivery Challan created', user: req.user.email, at, reference: number, itemCount: (payload.items || []).length, dispatchQuantity: quantity }] };
  await client.query("UPDATE module_records SET data=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE storage_key='productionDispatchRequests' AND record_id=$1 AND version=$2", [requestId, result.rows[0].version, JSON.stringify(next), req.user.email]);
};
const confirmDispatchRequest = async (client, req, payload, number) => {
  const requestId = String(payload.dispatchRequestId || payload.dcDetails?.dispatchRequestId || '');
  if (!requestId) return;
  const result = await client.query("SELECT data,version FROM module_records WHERE storage_key='productionDispatchRequests' AND record_id=$1 FOR UPDATE", [requestId]);
  if (!result.rowCount) throw conflict('Production dispatch request is missing; dispatch was not confirmed.');
  const current = result.rows[0].data || {};
  if (current.status !== 'Challan Created' || String(current.currentChallanNumber || current.challanNumber) !== number) throw conflict('The dispatch request is not in a confirmable state for this challan.');
  const at = new Date().toISOString();
  const next = { ...current, status: 'Dispatched', lastChallanNumber: number, currentChallanNumber: '', challanNumber: number, linkedChallanNumber: number, dispatchedAt: at, dispatchedBy: req.user.email, audit: [...(current.audit || []), { action: 'Dispatch confirmed', user: req.user.email, at, reference: number }] };
  await client.query("UPDATE module_records SET data=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE storage_key='productionDispatchRequests' AND record_id=$1 AND version=$2", [requestId, result.rows[0].version, JSON.stringify(next), req.user.email]);
  await stockMove(client, req, payload, number);
};
const recalculateDispatchRequest = async (client, req, requestId, action) => {
  if (!requestId) return;
  const requestResult = await client.query("SELECT data,version FROM module_records WHERE storage_key='productionDispatchRequests' AND record_id=$1 FOR UPDATE", [requestId]);
  if (!requestResult.rowCount) return;
  const request = requestResult.rows[0].data || {};
  const challans = await client.query("SELECT dc_number,status,payload FROM delivery_challans WHERE deleted_at IS NULL AND (payload->>'dispatchRequestId'=$1 OR payload->'dcDetails'->>'dispatchRequestId'=$1) ORDER BY dc_date,dc_number", [requestId]);
  let activeChallan = null;
  let dispatchedChallan = null;
  for (const challan of challans.rows) {
    const quantity = normalizeDeliveryQuantity((challan.payload?.items || []).reduce((total, item) => total + deliveryQuantityRow(item).dispatchQty, 0));
    if (challan.status === 'Dispatched') dispatchedChallan = { number: challan.dc_number, quantity };
    else if (challan.status === 'Challan Created' && !activeChallan) activeChallan = { number: challan.dc_number, quantity };
  }
  const status = activeChallan ? 'Challan Created' : dispatchedChallan ? 'Dispatched' : 'Pending';
  const at = new Date().toISOString();
  const next = {
    ...request,
    status,
    challanNumber: activeChallan?.number || dispatchedChallan?.number || '',
    currentChallanNumber: activeChallan?.number || '',
    challanQuantity: activeChallan?.quantity || dispatchedChallan?.quantity || 0,
    linkedChallanNumber: activeChallan?.number || dispatchedChallan?.number || '',
    linkedChallanNumbers: challans.rows.map((row) => row.dc_number),
    lastChallanNumber: challans.rows.at(-1)?.dc_number || request.lastChallanNumber || '',
    audit: [...(request.audit || []), { action, user: req.user.email, at, reference: activeChallan?.number || dispatchedChallan?.number || '' }]
  };
  await client.query("UPDATE module_records SET data=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE storage_key='productionDispatchRequests' AND record_id=$1 AND version=$2", [requestId, requestResult.rows[0].version, JSON.stringify(next), req.user.email]);
};

router.get('/dispatch-requests/:id/source', async (req, res) => {
  const requestResult = await getPool().query("SELECT data FROM module_records WHERE storage_key='productionDispatchRequests' AND record_id=$1", [String(req.params.id || '').trim()]);
  if (!requestResult.rowCount) return res.status(404).json({ error: 'Production dispatch request not found.' });
  const request = requestResult.rows[0].data || {};
  const orderResult = await getPool().query('SELECT * FROM sales_orders WHERE lower(so_number)=lower($1) AND deleted_at IS NULL', [String(request.salesOrderNo || '').trim()]);
  if (!orderResult.rowCount) return res.status(404).json({ error: 'Linked Sales Order is not available in PostgreSQL.' });
  const order = orderResult.rows[0];
  const itemResult = await getPool().query('SELECT line_number,item_name,quantity,unit_price,line_amount,payload FROM sales_order_items WHERE so_number=$1 ORDER BY line_number', [order.so_number]);
  const line = resolveDispatchInvoiceLine(request, itemResult.rows);
  if (!line) return res.status(409).json({ error: 'Production dispatch request does not resolve to one Sales Order line.' });
  const previous = await getPool().query("SELECT payload FROM delivery_challans WHERE deleted_at IS NULL AND lower(sales_order_ref)=lower($1) AND lower(status) NOT IN ('cancelled','canceled')", [order.so_number]);
  let alreadyDispatched = 0;
  for (const challan of previous.rows) {
    for (const item of challan.payload?.items || []) {
      const lineNumber = Number(item.salesOrderLineNumber || item.sales_order_line_number || item.lineNumber || item.line_number || 0);
      if (lineNumber === Number(line.line_number)) alreadyDispatched += numeric(item.quantity);
    }
  }
  const salesOrder = {
    reference: order.so_number,
    payload: {
      ...(order.payload || {}),
      items: itemResult.rows.map((row) => ({ ...(row.payload || {}), lineNumber: Number(row.line_number), itemName: row.item_name || row.payload?.itemName || '', quantity: Number(row.quantity || 0), unitPrice: Number(row.unit_price || 0), lineAmount: Number(row.line_amount || 0) })),
    },
  };
  const salesOrderRemaining = Math.max(0, Number(line.quantity || 0) - alreadyDispatched);
  res.json({ request, salesOrder, salesOrderLineNumber: Number(line.line_number), requestRemaining: Number(request.remainingQuantity ?? request.eligibleQuantity ?? 0), salesOrderRemaining });
});

router.get('/', async (_req, res) => {
  const result = await getPool().query('SELECT * FROM delivery_challans WHERE deleted_at IS NULL ORDER BY dc_date DESC,dc_number DESC');
  res.json({ records: result.rows.map(view) });
});
router.get('/:number', async (req, res) => {
  const result = await getPool().query('SELECT * FROM delivery_challans WHERE dc_number=$1 AND deleted_at IS NULL', [req.params.number]);
  if (!result.rowCount) return res.status(404).json({ error: 'Delivery Challan not found.' });
  res.json({ record: view(result.rows[0]) });
});
router.post('/', async (req, res) => {
  const payload = req.body?.data; const number = validate(payload); const token = String(req.body?.createToken || '');
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(token)) throw bad('A valid idempotency token is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN'); const prior = await client.query('SELECT * FROM delivery_challans WHERE create_token=$1 FOR UPDATE', [token]);
    if (prior.rowCount) { if (prior.rows[0].deleted_at) throw conflict('Deleted Delivery Challan cannot be recreated by retry.'); await client.query('COMMIT'); return res.json({ record: view(prior.rows[0]), duplicate: true }); }
    const invoiceNumber = String(payload.invoiceNumberManual || payload.invoiceDetails?.invoiceNumber || payload.dcDetails?.invoiceNumberManual || '').trim();
    if (invoiceNumber) await validateInvoiceLines(client, payload, invoiceNumber);
    await validateSalesOrderLines(client, payload);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('delivery-challan:' || $1))", [number]);
    const exists = await client.query('SELECT deleted_at FROM delivery_challans WHERE dc_number=$1 FOR UPDATE', [number]);
    if (exists.rowCount) throw conflict('Delivery Challan number already exists or is protected by a deletion.');
    const result = await client.query('INSERT INTO delivery_challans(dc_number,dc_date,sales_order_ref,customer_name,status,payload,create_token,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$8) RETURNING *', [number, payload.dcDetails.dcDate, payload.dcDetails.salesOrderRef || '', customerNameOf(payload), payload.dcDetails.challanStatus || 'Dispatched', JSON.stringify(payload), token, req.user.email]);
    await insertItems(client, number, payload.items); await reserveDispatchRequest(client, req, payload, number);
    if (payload.dispatchRequestId || payload.dcDetails?.dispatchRequestId) {
      if (payload.dcDetails?.challanStatus === 'Dispatched') await confirmDispatchRequest(client, req, payload, number);
    } else await stockMove(client, req, payload, number);
    await audit(client, req, number, 'CREATE', null, payload); await client.query('COMMIT'); res.status(201).json({ record: view(result.rows[0]), duplicate: false });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
});
router.put('/:number', async (req, res) => {
  const number = String(req.params.number); const payload = req.body?.data; if (validate(payload) !== number) throw bad('Delivery Challan number cannot change.');
  const version = Number(req.body?.version); if (!Number.isInteger(version) || version < 1) throw bad('The PostgreSQL version last read is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN'); const current = await client.query('SELECT * FROM delivery_challans WHERE dc_number=$1 AND deleted_at IS NULL FOR UPDATE', [number]);
    if (!current.rowCount) throw Object.assign(new Error('Delivery Challan not found.'), { status: 404 });
    if (Number(current.rows[0].version) !== version) throw conflict('Delivery Challan changed on the server. Reload before editing.', view(current.rows[0]));
    const invoiceNumber = String(payload.invoiceNumberManual || payload.invoiceDetails?.invoiceNumber || payload.dcDetails?.invoiceNumberManual || '').trim();
    if (invoiceNumber) await validateInvoiceLines(client, payload, invoiceNumber, number);
    await validateSalesOrderLines(client, payload, number);
    const result = await client.query('UPDATE delivery_challans SET dc_date=$2,sales_order_ref=$3,customer_name=$4,status=$5,payload=$6::jsonb,version=version+1,updated_at=now(),updated_by=$7 WHERE dc_number=$1 RETURNING *', [number, payload.dcDetails.dcDate, payload.dcDetails.salesOrderRef || '', customerNameOf(payload), payload.dcDetails.challanStatus || 'Dispatched', JSON.stringify(payload), req.user.email]);
    await client.query('DELETE FROM delivery_challan_items WHERE dc_number=$1', [number]); await insertItems(client, number, payload.items); await audit(client, req, number, 'UPDATE', current.rows[0].payload, payload);
    for (const requestId of new Set([current.rows[0].payload?.dispatchRequestId || current.rows[0].payload?.dcDetails?.dispatchRequestId, payload.dispatchRequestId || payload.dcDetails?.dispatchRequestId].filter(Boolean))) await recalculateDispatchRequest(client, req, requestId, 'Linked Delivery Challan edited');
    await client.query('COMMIT'); res.json({ record: view(result.rows[0]) });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
});
router.post('/:number/confirm-dispatch', async (req, res) => {
  const number = String(req.params.number); const version = Number(req.body?.version);
  if (!Number.isInteger(version) || version < 1) throw bad('The PostgreSQL version last read is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN'); const current = await client.query('SELECT * FROM delivery_challans WHERE dc_number=$1 AND deleted_at IS NULL FOR UPDATE', [number]);
    if (!current.rowCount) throw Object.assign(new Error('Delivery Challan not found.'), { status: 404 });
    if (Number(current.rows[0].version) !== version) throw conflict('Delivery Challan changed on the server. Reload before dispatch.', view(current.rows[0]));
    if (current.rows[0].status !== 'Challan Created') throw conflict('Only a challan awaiting dispatch can be confirmed.');
    const payload = { ...current.rows[0].payload, dcDetails: { ...current.rows[0].payload.dcDetails, challanStatus: 'Dispatched' } };
    await confirmDispatchRequest(client, req, payload, number);
    const saved = await client.query("UPDATE delivery_challans SET status='Dispatched',payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE dc_number=$1 RETURNING *", [number, JSON.stringify(payload), req.user.email]);
    await audit(client, req, number, 'DISPATCH', current.rows[0].payload, payload);
    await notifyEvent(client, req, {
      eventKey: `delivery-challan-dispatched:${number}`,
      targetDepartment: 'Store Department',
      targetPermission: 'delivery.view',
      sourceDepartment: 'Sales Department',
      type: 'delivery_challan_dispatched',
      category: 'transfers',
      severity: 'info',
      title: 'Delivery Challan Dispatched',
      message: `Delivery Challan ${number} for ${customerNameOf(payload) || 'the customer'} has been dispatched.`,
      referenceId: number,
      documentType: 'Delivery Challan',
      documentNumber: number,
      action: 'Track dispatch and update records',
      actionRequired: '',
      navigationPath: `/store/regular/delivery-challans?dc=${encodeURIComponent(number)}`,
      metadata: { dcNumber: number, customer: customerNameOf(payload), itemCount: (payload.items || []).length }
    });
    await client.query('COMMIT'); res.json({ record: view(saved.rows[0]) });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
});
router.delete('/:number', requireAdmin, async (req, res) => {
  const number = String(req.params.number); const version = Number(req.body?.version); if (!Number.isInteger(version) || version < 1) throw bad('The PostgreSQL version last read is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN'); const current = await client.query('SELECT * FROM delivery_challans WHERE dc_number=$1 AND deleted_at IS NULL FOR UPDATE', [number]);
    if (!current.rowCount) throw Object.assign(new Error('Delivery Challan not found.'), { status: 404 });
    if (Number(current.rows[0].version) !== version) throw conflict('Delivery Challan changed on the server. Reload before deleting.');
    const [customerInvoices, exportInvoices] = await Promise.all([
      client.query('SELECT 1 FROM customer_invoices WHERE lower(delivery_challan_ref)=lower($1) AND deleted_at IS NULL LIMIT 1', [number]),
      client.query('SELECT 1 FROM export_invoices WHERE payload::text LIKE $1 AND deleted_at IS NULL LIMIT 1', [`%${number}%`])
    ]);
    if (customerInvoices.rowCount || exportInvoices.rowCount) throw conflict('Delivery Challan is referenced by an invoice and cannot be moved to the Recycle Bin.');
    const reason = String(req.body?.reason || '').trim(); await client.query('UPDATE delivery_challans SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_by=$2,updated_at=now() WHERE dc_number=$1', [number, req.user.email, reason]);
    await recalculateDispatchRequest(client, req, current.rows[0].payload?.dispatchRequestId || current.rows[0].payload?.dcDetails?.dispatchRequestId, 'Linked Delivery Challan cancelled');
    await audit(client, req, number, 'SOFT_DELETE', current.rows[0].payload, null, reason); await client.query('COMMIT'); res.json({ deleted: number });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
});

// NEW: GET /api/delivery-challans/invoice/:invoiceNumber - Get invoice items for DC creation
router.get('/invoice/:invoiceNumber', async (req, res) => {
  try {
    const invoiceNumber = String(req.params.invoiceNumber || '').trim();
    if (!invoiceNumber) return res.status(400).json({ error: 'Invoice number is required.' });
    
    const pool = await getPool();
    const result = await pool.query(
      "SELECT line_number, item_name, quantity, unit_price, line_amount, payload FROM customer_invoice_items WHERE invoice_number=$1 ORDER BY line_number",
      [invoiceNumber]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Customer Invoice ' + invoiceNumber + ' has no item lines.' });
    
    const items = result.rows.map((row) => ({
      ...(row.payload && typeof row.payload === 'object' ? row.payload : {}),
      id: [row.payload?.id, row.payload?.lineId, row.payload?.line_id].find((value) => value !== null && value !== undefined && String(value).trim() !== '') ?? Number(row.line_number),
      lineNumber: Number(row.line_number),
      itemCode: String(row.payload?.itemCode || row.payload?.item_code || row.payload?.code || row.payload?.partNumber || row.payload?.itemPartNo || ""),
      itemPartNo: String(row.payload?.itemPartNo || row.payload?.item_part_no || row.payload?.partNumber || row.payload?.partNo || row.payload?.itemCode || ""),
      itemName: String(row.payload?.itemName || row.payload?.item_name || row.payload?.description || row.item_name || ""),
      itemDescription: String(row.payload?.itemDescription || row.payload?.description || row.item_name || ""),
      description: String(row.payload?.description || row.item_name || ""),
      quantity: Number(row.quantity || 0),
      unitPrice: Number(row.unit_price || 0),
      lineAmount: Number(row.line_amount || 0),
      gst: row.payload?.gst ?? row.payload?.gstPercent ?? row.payload?.gst_percentage ?? row.payload?.taxPercent ?? '0',
      hsnSac: String(row.payload?.hsnSac || row.payload?.hsnSacNo || row.payload?.hsn_sac || row.payload?.hsnCode || row.payload?.hsn || row.payload?.sac || ""),
      unit: String(row.payload?.unit || row.payload?.uom || "Nos"),
      drawingNo: String(row.payload?.drawingNo || row.payload?.drawingNumber || row.payload?.drawing_no || ""),
      lotNumber: String(row.payload?.lotNumber || row.payload?.lot_number || ""),
    }));
    
    res.json({ invoiceNumber, items });
  } catch (error) {
    console.error('Error fetching invoice items:', error);
    res.status(500).json({ error: error.message });
  }
});

// NEW: POST /api/delivery-challans/invoice - Create Delivery Challan from Customer Invoice
router.post('/invoice', async (req, res) => {
  try {
    const payload = req.body?.data;
    const invoiceNumber = String(payload?.invoiceDetails?.invoiceNumber || '').trim();
    
    if (!invoiceNumber) throw bad('An Invoice number is required for invoice-based Delivery Challan creation.');
    
    const createToken = String(req.body?.createToken || '');
    if (!/^[A-Za-z0-9._:-]{8,120}$/.test(createToken)) throw bad('A valid idempotency token is required.');
    
    const pool = await getPool();
    await pool.query('BEGIN');
    
    // Check for duplicate creation token
    const prior = await pool.query('SELECT * FROM delivery_challans WHERE create_token=$1 FOR UPDATE', [createToken]);
    if (prior.rowCount) {
      if (prior.rows[0].deleted_at) throw conflict('Deleted Delivery Challan cannot be recreated by retry.');
      await pool.query('COMMIT');
      return res.json({ record: view(prior.rows[0]), duplicate: true });
    }
    
    // Validate the invoice exists
    const invoiceResult = await pool.query('SELECT * FROM customer_invoices WHERE invoice_number=$1 AND deleted_at IS NULL FOR UPDATE', [invoiceNumber]);
    if (!invoiceResult.rowCount) throw bad("Customer Invoice " + invoiceNumber + " is not available in PostgreSQL.");
    const invoice = invoiceResult.rows[0];
    const payloadData = invoice.payload || {};
    const details = payloadData.invoiceDetails || {};
    
    // Validate invoice details
    const number = String(details.invoiceNumber || '').trim();
    if (!/^[A-Za-z0-9._/-]{1,80}$/.test(number)) throw bad('A valid Invoice number is required.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(details.invoiceDate || ''))) throw bad('Invoice date must use YYYY-MM-DD format.');
    if (!String(payload?.customerDetails?.customerName || payload?.customerDetails?.companyName || '').trim()) throw bad('Customer name is required.');
    if (!Array.isArray(payload?.items) || !payload.items.length) throw bad('At least one Delivery Challan item is required.');
    
    // Validate invoice lines against dispatched quantities
    await validateInvoiceLines(pool, payload, invoiceNumber);
    
    // Check idempotency - if DC number already exists
    const exists = await pool.query('SELECT deleted_at FROM delivery_challans WHERE dc_number=$1 FOR UPDATE', [payload.dcDetails.dcNumber]);
    if (exists.rowCount) throw conflict('Delivery Challan number already exists or is protected by a deletion.');
    
    // Lock for this invoice number
    await pool.query("SELECT pg_advisory_xact_lock(hashtext('delivery-challan-invoice:' || $1))", [invoiceNumber]);
    
    // Get customer details from invoice
    const customerName = String(details.customerName || details.customerName || invoice.customer_name || '').trim();
    const companyName = String(details.companyName || details.companyName || invoice.customer_name || '').trim();
    const address = String(details.address || details.deliveryAddress || invoice.payload?.deliveryAddress || details.deliveryLocation || '').trim();
    const gstNumber = String(details.gstNumber || details.gstNumber || invoice.payload?.gstNumber || '').trim();
    
    // Populate customer details
    const customerDetails = {
      customerName,
      companyName,
      address,
      gstNumber,
    };
    
    // Generate DC number if not provided
    const dcNumber = payload.dcDetails?.dcNumber || "DC-" + details.invoiceDate.slice(2, 4) + "-" + details.invoiceDate.slice(0, 2) + "-" + String(Math.floor(100 + Math.random() * 900)).padStart(3, '0');
    
    // Insert the Delivery Challan
    const result = await pool.query(
      "INSERT INTO delivery_challans(dc_number,dc_date,sales_order_ref,customer_name,status,payload,create_token,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$8) RETURNING *",
      [dcNumber, payload.dcDetails.dcDate || new Date().toISOString().slice(0, 10), "", customerName, "Dispatched", JSON.stringify(payload), createToken, req.user.email]
    );
    
    const savedDC = result.rows[0];
    
    // Insert challan items
    await insertItems(pool, dcNumber, payload.items);
    
    // Set status to Dispatched since this is a direct dispatch from invoice
    await pool.query(
      "UPDATE delivery_challans SET status='Dispatched',payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE dc_number=$1 RETURNING *",
      [dcNumber, JSON.stringify(payload), req.user.email]
    );
    
    // Audit
    await audit(pool, req, dcNumber, 'CREATE', null, payload);
    
    // Stock movement
    await stockMove(pool, req, payload, dcNumber);
    
    await pool.query('COMMIT');
    
    const finalResult = await pool.query('SELECT * FROM delivery_challans WHERE dc_number=$1 AND deleted_at IS NULL', [dcNumber]);
    res.status(201).json({ record: view(finalResult.rows[0]), duplicate: false });
  } catch (error) {
    await pool.query('ROLLBACK');
    console.error('Failed to create Delivery Challan from Invoice:', error);
    res.status(500).json({ error: error.message });
  }
});

function getFinancialYearInfo(dateString) {
  const date = new Date(dateString);
  const year = date.getFullYear();
  const fyShort = year.toString().slice(-2);
  const fyCompact = fyShort + "-" + (year + 1).toString().slice(-2);
  return { fyShort, fyCompact };
}

export default router;

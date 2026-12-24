import express from 'express';
import { getPool } from './database.js';
import { requireAdmin, safeAuditValues } from './auth.js';
import { getFinancialYearInfo } from '../src/utils/financialYear.js';
import { notifyEvent } from './notificationService.js';

const router = express.Router();
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const conflict = (message, current = null) => Object.assign(new Error(message), { status: 409, current });
const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const cleanInvoicePayload = (source = {}) => {
  const payload = { ...source };
  const details = { ...(payload.invoiceDetails || {}) };
  delete details.amountReceived;
  delete details.projectName;
  delete payload.receivedINR;
  delete payload.projectName;
  if (Array.isArray(payload.items)) {
    payload.items = payload.items.map((item = {}) => {
      const itemPartNo = String(
        item.itemPartNo ?? item.item_part_no ?? item.partNumber ?? item.part_number ??
        item.partNo ?? item.part_no ?? ''
      ).trim();
      return { ...item, itemPartNo };
    });
  }
  payload.invoiceDetails = details;
  return payload;
};

const validate = (payload) => {
  const details = payload?.invoiceDetails || {};
  const number = String(details.invoiceNumber || '').trim();
  if (!/^[A-Za-z0-9._/-]{1,80}$/.test(number)) throw bad('A valid Customer Invoice number is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(details.invoiceDate || ''))) throw bad('Invoice date must use YYYY-MM-DD format.');
  if (!String(payload?.billTo?.name || payload?.customerDetails?.customerName || payload?.customerDetails?.companyName || '').trim()) throw bad('Customer name is required.');
  if (!Array.isArray(payload?.items) || !payload.items.length) throw bad('At least one invoice line is required.');
  if (Buffer.byteLength(JSON.stringify(payload)) > 8 * 1024 * 1024) throw Object.assign(new Error('Invoice exceeds the record size limit.'), { status: 413 });
  return number;
};

const validateProjectSalesOrderLink = async (client, payload) => {
  const details = payload?.invoiceDetails || {};
  const projectId = String(details.projectId || '').trim();
  const salesOrderRef = String(details.salesOrderRef || '').trim();
  if (!projectId || !salesOrderRef || /^(DC|Job Card):/i.test(salesOrderRef)) return;
  const result = await client.query(
    `SELECT project_id FROM sales_orders
     WHERE lower(so_number)=lower($1) AND deleted_at IS NULL LIMIT 1`,
    [salesOrderRef]
  );
  const linkedProjectId = String(result.rows[0]?.project_id || '').trim();
  if (linkedProjectId && linkedProjectId.toLowerCase() !== projectId.toLowerCase()) {
    throw bad('The selected Project ID does not match the linked Sales Order.');
  }
};

const columns = (payload) => {
  const details = payload.invoiceDetails || {};
  const customer = payload.customerDetails || {};
  const name = payload.billTo?.name || customer.companyName || customer.customerName;
  return [
    details.invoiceDate,
    details.dueDate || null,
    name,
    details.quotationRef || '',
    details.salesOrderRef || '',
    details.dcRef || '',
    details.projectId || '',
    details.customerPoNumber || '',
    details.paymentStatus || 'Pending',
    payload.currency || details.currency || 'INR',
    numeric(payload.totals?.grandTotal),
    numeric(details.balanceDue),
    numeric(payload.amountINR),
    numeric(payload.balanceINR)
  ];
};

const settledPayload = (source, advanceAdjusted = 0, advanceAdjustedINR = 0) => {
  const payload = cleanInvoicePayload(source);
  const details = payload.invoiceDetails;
  const total = numeric(payload.totals?.grandTotal);
  const balanceDue = Math.max(0, total - advanceAdjusted);
  const totalINR = numeric(payload.amountINR || total);
  const balanceINR = Math.max(0, totalINR - advanceAdjustedINR);
  const paymentStatus = balanceDue <= 0.00005 ? 'Paid' : advanceAdjusted > 0 ? 'Partial' : 'Pending';
  return {
    ...payload,
    invoiceDetails: { ...details, advanceAdjusted, advanceAdjustedINR, balanceDue, paymentStatus },
    advanceAdjustedINR,
    balanceINR
  };
};

const invoiceBalance = (row) => {
  const total = numeric(row.grand_total);
  const advanceAdjusted = numeric(row.advance_adjusted);
  const balanceDue = Math.max(0, total - advanceAdjusted);
  const totalINR = numeric(row.amount_inr || total);
  const advanceAdjustedINR = numeric(row.advance_adjusted_inr);
  const balanceINR = Math.max(0, totalINR - advanceAdjustedINR);
  const paymentStatus = balanceDue <= 0.00005 ? 'Paid' : advanceAdjusted > 0 ? 'Partial' : 'Pending';
  const payload = cleanInvoicePayload(row.payload || {});
  payload.invoiceDetails = {
    ...payload.invoiceDetails,
    customerPoNumber: row.customer_po_number || payload.invoiceDetails.customerPoNumber || '',
    advanceAdjusted,
    advanceAdjustedINR,
    balanceDue,
    paymentStatus
  };
  payload.advanceAdjustedINR = advanceAdjustedINR;
  payload.balanceINR = balanceINR;
  return { balanceDue, balanceINR, paymentStatus, payload };
};

const view = (row) => {
  const settlement = invoiceBalance(row);
  const currency = row.currency;
  return {
    date: String(row.invoice_date).slice(0, 10),
    reference: row.invoice_number,
    customerPoNumber: row.customer_po_number || settlement.payload.invoiceDetails.customerPoNumber || '',
    company: row.customer_name,
    total: currency === 'INR'
      ? numeric(row.grand_total).toLocaleString('en-IN', { maximumFractionDigits: 2 })
      : `${currency} ${numeric(row.grand_total).toFixed(2)}`,
    advanceAdjusted: numeric(row.advance_adjusted),
    advanceAdjustedINR: numeric(row.advance_adjusted_inr),
    balanceDue: currency === 'INR'
      ? settlement.balanceDue.toLocaleString('en-IN', { maximumFractionDigits: 2 })
      : `${currency} ${settlement.balanceDue.toFixed(2)}`,
    amountINR: numeric(row.amount_inr),
    balanceINR: settlement.balanceINR,
    currency,
    status: settlement.paymentStatus,
    version: Number(row.version),
    payload: settlement.payload
  };
};

const audit = (client, req, number, action, before, after, reason = '') => client.query(
  `INSERT INTO customer_invoice_audit(invoice_number,user_id,email,role,action,reason,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
  [number, req.user.id, req.user.email, req.user.role, action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)),
    after == null ? null : JSON.stringify(safeAuditValues(after))]
);

const items = async (client, number, rows) => {
  for (const [index, item] of rows.entries()) {
    await client.query(
      'INSERT INTO customer_invoice_items(invoice_number,line_number,item_name,quantity,unit_price,line_amount,payload) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',
      [number, index + 1, String(item?.itemName || ''), numeric(item?.quantity), numeric(item?.unitPrice), numeric(item?.amount), JSON.stringify(item)]
    );
  }
};

const insert = async (client, req, payload, token = null) => {
  const number = validate(payload);
  await validateProjectSalesOrderLink(client, payload);
  const savedPayload = settledPayload(payload);
  const values = columns(savedPayload);
  const result = await client.query(
    `INSERT INTO customer_invoices
      (invoice_number,invoice_date,due_date,customer_name,quotation_ref,sales_order_ref,delivery_challan_ref,
       project_id,customer_po_number,payment_status,currency,grand_total,balance_due,amount_inr,balance_inr,
       payload,create_token,created_by,updated_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$18) RETURNING *`,
    [number, ...values, JSON.stringify(savedPayload), token, req.user.email]
  );
  await items(client, number, savedPayload.items);
  await audit(client, req, number, 'CREATE', null, savedPayload);
  return result.rows[0];
};

router.get('/', async (_req, res) => {
  const result = await getPool().query('SELECT * FROM customer_invoices WHERE deleted_at IS NULL ORDER BY invoice_date DESC,invoice_number DESC');
  res.json({ records: result.rows.map(view) });
});

router.post('/next-number', async (req, res) => {
  const date = String(req.body?.date || new Date().toISOString().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad('Invoice sequence date must use YYYY-MM-DD format.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('customer-invoice-sequence'))");
    const [stored, maximum] = await Promise.all([
      client.query('SELECT last_number FROM customer_invoice_sequences WHERE sequence_id=1 FOR UPDATE'),
      client.query("SELECT COALESCE(max((regexp_match(invoice_number,'([0-9]+)$'))[1]::bigint),0) AS n FROM customer_invoices")
    ]);
    let max = Number(stored.rows[0]?.last_number || 0);
    max = Math.max(max, Number(maximum.rows[0]?.n || 0));
    const next = max + 1;
    await client.query('INSERT INTO customer_invoice_sequences(sequence_id,last_number,updated_at) VALUES(1,$1,now()) ON CONFLICT(sequence_id) DO UPDATE SET last_number=EXCLUDED.last_number,updated_at=now()', [next]);
    await client.query('COMMIT');
    res.json({ invoiceNumber: `INV-${getFinancialYearInfo(date).fyCompact}-${String(next).padStart(4, '0')}` });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

router.get('/:number', async (req, res) => {
  const result = await getPool().query('SELECT * FROM customer_invoices WHERE invoice_number=$1 AND deleted_at IS NULL', [req.params.number]);
  if (!result.rowCount) return res.status(404).json({ error: 'Customer Invoice not found.' });
  res.json({ record: view(result.rows[0]) });
});

router.post('/', async (req, res) => {
  const payload = req.body?.data;
  const number = validate(payload);
  const token = String(req.body?.createToken || '');
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(token)) throw bad('A valid idempotency token is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const prior = await client.query('SELECT * FROM customer_invoices WHERE create_token=$1 FOR UPDATE', [token]);
    if (prior.rowCount) {
      if (prior.rows[0].deleted_at) throw conflict('Deleted invoice cannot be restored by retry.');
      await client.query('COMMIT');
      return res.json({ record: view(prior.rows[0]), duplicate: true });
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtext('customer-invoice:'||$1))", [number]);
    const exists = await client.query('SELECT deleted_at FROM customer_invoices WHERE invoice_number=$1 FOR UPDATE', [number]);
    if (exists.rowCount) throw conflict('Invoice number already exists or is protected by deletion.');
    const row = await insert(client, req, payload, token);
    await notifyEvent(client, req, {
      eventKey: `customer-invoice-created:${number}`,
      targetDepartment: 'Sales Department',
      targetPermission: 'invoice.view',
      sourceDepartment: 'Sales Department',
      type: 'customer_invoice_created',
      category: 'requests',
      severity: 'info',
      title: 'Customer Invoice Created',
      message: `Customer Invoice ${number} for ${payload?.customerDetails?.customerName || payload?.customer?.customerName || 'the customer'} was created.`,
      referenceId: number,
      documentType: 'Customer Invoice',
      documentNumber: number,
      action: 'Track invoice dispatch and payment',
      actionRequired: '',
      navigationPath: '/customer-invoice',
      metadata: { invoiceNumber: number, customer: payload?.customerDetails?.customerName || '', grandTotal: payload?.totals?.grandTotal ?? null, currency: payload?.currency || 'INR' }
    });
    await client.query('COMMIT');
    res.status(201).json({ record: view(row), duplicate: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

router.put('/:number', async (req, res) => {
  const number = String(req.params.number);
  const payload = req.body?.data;
  if (validate(payload) !== number) throw bad('Invoice number cannot change during edit.');
  const version = Number(req.body?.version);
  if (!Number.isInteger(version) || version < 1) throw bad('The PostgreSQL version last read is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM customer_invoices WHERE invoice_number=$1 AND deleted_at IS NULL FOR UPDATE', [number]);
    if (!current.rowCount) throw Object.assign(new Error('Customer Invoice not found.'), { status: 404 });
    const existing = current.rows[0];
    if (Number(existing.version) !== version) throw conflict('Invoice changed on the server. Reload before editing.', view(existing));
    await validateProjectSalesOrderLink(client, payload);
    const allocations = await client.query('SELECT 1 FROM customer_advance_adjustments WHERE invoice_number=$1 AND voided_at IS NULL LIMIT 1', [number]);
    const submitted = columns(payload);
    if (allocations.rowCount && (
      String(submitted[2]).trim().toLowerCase() !== String(existing.customer_name).trim().toLowerCase() ||
      String(submitted[9]).toUpperCase() !== String(existing.currency).toUpperCase()
    )) throw conflict('Customer and currency cannot change while an advance is applied to this invoice.');

    const savedPayload = settledPayload(payload, numeric(existing.advance_adjusted), numeric(existing.advance_adjusted_inr));
    const values = columns(savedPayload);
    const result = await client.query(
      `UPDATE customer_invoices SET invoice_date=$2,due_date=$3,customer_name=$4,quotation_ref=$5,
        sales_order_ref=$6,delivery_challan_ref=$7,project_id=$8,customer_po_number=$9,payment_status=$10,
        currency=$11,grand_total=$12,balance_due=$13,amount_inr=$14,balance_inr=$15,payload=$16::jsonb,
        version=version+1,updated_at=now(),updated_by=$17 WHERE invoice_number=$1 RETURNING *`,
      [number, ...values, JSON.stringify(savedPayload), req.user.email]
    );
    await client.query('DELETE FROM customer_invoice_items WHERE invoice_number=$1', [number]);
    await items(client, number, savedPayload.items);
    await audit(client, req, number, 'UPDATE', existing.payload, savedPayload);
    await client.query('COMMIT');
    res.json({ record: view(result.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

router.delete('/:number', requireAdmin, async (req, res) => {
  const number = String(req.params.number);
  const version = Number(req.body?.version);
  if (!Number.isInteger(version) || version < 1) throw bad('The PostgreSQL version last read is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM customer_invoices WHERE invoice_number=$1 AND deleted_at IS NULL FOR UPDATE', [number]);
    if (!result.rowCount) throw Object.assign(new Error('Customer Invoice not found.'), { status: 404 });
    if (Number(result.rows[0].version) !== version) throw conflict('Invoice changed on the server. Reload before deleting.');
    const allocation = await client.query('SELECT 1 FROM customer_advance_adjustments WHERE invoice_number=$1 AND voided_at IS NULL LIMIT 1', [number]);
    if (allocation.rowCount) throw conflict('Reverse active advance adjustments before deleting this invoice.');
    const reason = String(req.body?.reason || '').trim();
    await client.query('UPDATE customer_invoices SET deleted_at=now(),deleted_by=$2,delete_reason=$3,updated_at=now(),updated_by=$2,version=version+1 WHERE invoice_number=$1', [number, req.user.email, reason]);
    await audit(client, req, number, 'SOFT_DELETE', result.rows[0].payload, null, reason);
    await client.query('COMMIT');
    res.json({ deleted: number });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

export default router;

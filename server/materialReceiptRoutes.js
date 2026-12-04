import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { hasPermissionForRole } from './departmentAccess.js';
import { safeAuditValues } from './auth.js';
import { measurePurchaseOrder, reconcilePurchaseOrderProgress } from './purchaseOrderReconciliation.js';
import { postStockMovement } from './stockLedger.js';

const router = express.Router();
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const conflict = (message, current = null) => Object.assign(new Error(message), { status: 409, current });
const forbidden = (message) => Object.assign(new Error(message), { status: 403 });
const admin = (req) => req.user?.roleKey === 'admin' || req.user?.role === 'Administrator';
const authorize = (req, permission) => {
  if (!admin(req) && !hasPermissionForRole(req.user?.roleKey, [permission], req.user?.rolePermissions)) {
    throw forbidden(`Requires permission: ${permission}.`);
  }
};
const authorizeAny = (req, permissions) => {
  if (!admin(req) && !hasPermissionForRole(req.user?.roleKey, permissions, req.user?.rolePermissions)) {
    throw forbidden(`Requires one of these permissions: ${permissions.join(', ')}.`);
  }
};
const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    : JSON.stringify(value);
const view = (row) => ({ ...row.payload, version: Number(row.version), recordVersion: Number(row.version), updatedAt: row.updated_at?.toISOString?.() || row.payload.updatedAt });
const comparable = (record) => {
  if (!record || typeof record !== 'object') return record;
  const copy = { ...record };
  delete copy.version; delete copy.recordVersion;
  return copy;
};
/**
 * Content signature of a receipt inspection. An idempotent retry may only be
 * answered with `duplicate` when the incoming payload is byte-for-byte the
 * business content that is already stored; a changed payload arriving with a
 * stale version must fall through to the optimistic-concurrency conflict.
 */
const inspectionSignature = (value) => {
  if (!value || typeof value !== 'object') return '';
  const copy = { ...value };
  delete copy.version; delete copy.recordVersion; delete copy.updatedAt;
  return canonical(comparable(copy));
};
const addHistory = (record, action, details, req) => ({
  ...record,
  history: [...(record.history || []), { action, details, at: new Date().toISOString(), by: req.user?.name || req.user?.email || 'ERP user' }],
  updatedAt: new Date().toISOString()
});
const audit = (client, req, id, action, before, after, reason = '') => client.query(
  `INSERT INTO material_receipt_audit(receipt_number,actor_id,actor_email,actor_role,action,reason,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
  [id, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))]
);
const persistReceiptItems = async (client, receiptNumber, items) => {
  await client.query('DELETE FROM material_receipt_items WHERE receipt_number=$1', [receiptNumber]);
  for (const [index, item] of items.entries()) {
    await client.query(
      `INSERT INTO material_receipt_items(receipt_number,line_number,material_code,material_name,unit,ordered_qty,received_qty,accepted_qty,rejected_qty,batch_number,internal_batch_id,lot_number,mfg_date,expiry_date,payload)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)`,
      [receiptNumber, index + 1, String(item.materialCode || item.itemCode || ''), String(item.materialName || item.itemName || ''), String(item.unit || 'Nos'), Number(item.orderedQty || 0), Number(item.receivedQty), Number(item.acceptedQty || 0), Number(item.rejectedQty || 0), String(item.batchNumber || ''), String(item.internalBatchId || ''), String(item.lotNumber || ''), String(item.mfgDate || ''), String(item.expiryDate || ''), JSON.stringify(item)]
    );
  }
};
const inspectionView = (row) => ({ ...row.payload, version: Number(row.version), recordVersion: Number(row.version), postedToInventory: Boolean(row.posted_at), postedAt: row.posted_at?.toISOString?.() || row.payload.postedAt || '', postedBy: row.posted_by || row.payload.postedBy || '', inventoryPostedQty: Number(row.posted_qty || 0) });
const inspectionAudit = (client, req, qc, receipt, action, before, after, reason = '') => client.query(
  `INSERT INTO material_receipt_inspection_audit(qc_number,receipt_number,actor_id,actor_email,actor_role,action,reason,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
  [qc, receipt, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))]
);
/**
 * Linked Quality Checks and Rejection Reports are authoritative per-record rows
 * in module_records. Browser snapshots are not consulted for live validation.
 */
const readLinkedRecord = async (client, key, idField, id, column = 'record_id') => {
  const authoritative = await client.query(
    `SELECT record_id,data,version FROM module_records WHERE storage_key=$1 AND ${column}=$2 FOR UPDATE`, [key, id]
  );
  if (!authoritative.rowCount) return null;
  const row = authoritative.rows[0];
  return { recordId: row.record_id, data: row.data, version: Number(row.version) };
};
const writeLinkedRecord = async (client, req, key, recordId, version, before, after) => {
  if (!version) throw conflict(`${key} ${recordId} is not available in PostgreSQL and cannot be linked to a receipt.`);
  const saved = await client.query(
    'UPDATE module_records SET data=$1::jsonb,version=version+1,updated_at=now(),updated_by=$2 WHERE storage_key=$3 AND record_id=$4 AND version=$5 RETURNING version',
    [JSON.stringify(after), req.user?.email || 'System', key, recordId, version]
  );
  if (!saved.rowCount) throw conflict(`${key} ${recordId} changed on the server. Reload before retrying.`);
  return Number(saved.rows[0].version);
};
const auditLinkedRecord = (client, req, key, recordId, receipt, action, before, after) => {
  const values = [recordId, action, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '',
    '', before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))];
  if (key === 'qualityChecks') return inspectionAudit(client, req, recordId, receipt, action, before, after);
  return client.query(
    `INSERT INTO erp_audit_log(record_id,module,action,user_id,email,role,reason,before_values,after_values)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
    [recordId, key, action, ...values.slice(2)]
  );
};
const applyReplacementReceipt = async (client, req, record, previousItems = [], action = 'Replacement receipt received in Store') => {
  if (!record?.isReplacement || !record.rejectionNumber) return;
  const linked = await readLinkedRecord(client, 'rejectionReports', 'rejectionNumber', record.rejectionNumber);
  if (!linked || String(linked.data?.poNumber) !== String(record.poNumber)) throw conflict(`Replacement receipt no longer matches PostgreSQL Rejection Report ${record.rejectionNumber}.`);
  const before = linked.data;
  const report = { ...before };
  const key = (line) => lineKey(line);
  const oldByKey = new Map((previousItems || []).map((line) => [key(line), Number(line.receivedQty || 0)]));
  const newByKey = new Map((record.items || []).map((line) => [key(line), Number(line.receivedQty || 0)]));
  report.items = (report.items || []).map((line) => {
    const delta = (newByKey.get(key(line)) || 0) - (oldByKey.get(key(line)) || 0);
    if (!delta) return line;
    const replacementQty = Math.max(0, Number(line.replacementQty || 0) + delta);
    return { ...line, replacementQty, pendingReplacementQty: Math.max(0, Number(line.rejectedQty || 0) - replacementQty) };
  });
  report.replacementQty = report.items.reduce((sum, line) => sum + Number(line.replacementQty || 0), 0);
  report.pendingReplacementQty = report.items.reduce((sum, line) => sum + Math.max(0, Number(line.rejectedQty || 0) - Number(line.replacementQty || 0)), 0);
  report.replacementReceiptNumber = record.receiptNumber;
  report.replacementArrivedAt = new Date().toISOString();
  report.history = [...(report.history || []), { action, details: `${record.receiptNumber} | ${record.items?.length || 0} line(s)`, at: new Date().toISOString(), by: req.user?.name || req.user?.email || 'ERP user' }];
  await writeLinkedRecord(client, req, 'rejectionReports', linked.recordId, linked.version, before, report);
  await auditLinkedRecord(client, req, 'rejectionReports', linked.recordId, record.receiptNumber, 'REPLACEMENT_RECEIPT', before, report);
};
const ref = (value) => { const s = String(value || '').trim(); return ['', '-', '—'].includes(s) ? '' : s; };
const vendorDeliverySignature = (record) => canonical({
  poNumber: ref(record?.poNumber),
  invoiceNumber: ref(record?.invoiceNumber).toLowerCase(),
  invoiceDate: String(record?.invoiceDate || '').trim(),
  dcNumber: String(record?.dcNumber || '').trim(),
  dcDate: String(record?.dcDate || '').trim(),
  vehicleNumber: String(record?.vehicleNumber || '').trim(),
  deliveredBy: String(record?.deliveredBy || '').trim(),
  contactNumber: String(record?.contactNumber || '').trim(),
  transporter: String(record?.transporter || '').trim(),
  remarks: String(record?.remarks || '').trim(),
  documents: (Array.isArray(record?.documents) ? record.documents : []).map((document) => ({
    id: String(document?.id || ''),
    name: String(document?.name || ''),
    type: String(document?.type || '').toLowerCase(),
    size: Number(document?.size) || 0,
    kind: String(document?.kind || ''),
    uploadedAt: String(document?.uploadedAt || '')
  }))
});
const lineKey = (line) => String(line?.materialCode || line?.itemCode || line?.materialName || line?.itemName || '').trim().toLowerCase();
const validateReceipt = (record) => {
  const id = ref(record?.receiptNumber); const po = ref(record?.poNumber); const invoice = ref(record?.invoiceNumber);
  if (!record || typeof record !== 'object' || !id || !/^[A-Za-z0-9._/-]{1,100}$/.test(id)) throw bad('A valid receipt number is required.');
  if (!po || !invoice || !String(record.invoiceDate || '').trim()) throw bad('Purchase Order, supplier invoice number and invoice date are required.');
  if (!Array.isArray(record.items) || !record.items.length) throw bad('A Material Receipt must contain at least one material line.');
  if (record.items.some((line) => !lineKey(line) || !(Number(line.receivedQty) > 0) || !Number.isFinite(Number(line.receivedQty)))) throw bad('Each receipt line needs a material and a positive received quantity.');
  if (record.items.some((line) => Number(line.acceptedQty || 0) < 0 || Number(line.rejectedQty || 0) < 0 || Number(line.acceptedQty || 0) + Number(line.rejectedQty || 0) > Number(line.receivedQty))) throw bad('Accepted and rejected quantities cannot be negative or exceed the received quantity.');
  if (Buffer.byteLength(JSON.stringify(record)) > 8 * 1024 * 1024) throw Object.assign(new Error('Receipt exceeds the 8 MB limit.'), { status: 413 });
  return { id, po, invoice };
};
const getPurchaseOrder = async (client, poNumber) => {
  const db = await client.query('SELECT payload,status FROM purchase_orders WHERE po_number=$1 AND deleted_at IS NULL FOR UPDATE', [poNumber]);
  return db.rowCount ? { record: db.rows[0].payload, status: db.rows[0].status, database: true } : null;
};
const receiptRows = async (client, poNumber, excludeId = '') => {
  const db = await client.query(
    "SELECT payload FROM material_receipts WHERE po_number=$1 AND deleted_at IS NULL AND receipt_number<>$2",
    [poNumber, excludeId]
  );
  return db.rows.map((row) => row.payload);
};
const validateQuantities = async (client, poNumber, record, excludeId = '') => {
  const po = await getPurchaseOrder(client, poNumber);
  if (!po) throw conflict(`Purchase Order ${poNumber} is not present in PostgreSQL.`);
  if (String(po.status || '').toLowerCase() === 'cancelled') throw conflict(`Purchase Order ${poNumber} is cancelled.`);
  const poItems = po.record?.payload?.items || po.record?.items || [];
  if (!Array.isArray(poItems) || !poItems.length) throw conflict(`Purchase Order ${poNumber} has no readable material lines.`);
  const previous = await receiptRows(client, poNumber, excludeId);
  const totals = new Map();
  for (const receipt of previous) {
    if (receipt.isReplacement) continue;
    for (const line of receipt.items || []) totals.set(lineKey(line), (totals.get(lineKey(line)) || 0) + Number(line.receivedQty || 0));
  }
  const submitted = new Map();
  for (const line of record.items) {
    const key = lineKey(line);
    submitted.set(key, (submitted.get(key) || 0) + Number(line.receivedQty));
  }
  for (const [key, received] of submitted) {
    const line = record.items.find((item) => lineKey(item) === key);
    const ordered = poItems.find((item) => lineKey(item) === key);
    if (!ordered) throw conflict(`Material '${line.materialName || line.itemName || line.materialCode}' is not on PO ${poNumber}.`);
    const orderedQty = Number(ordered.quantity ?? ordered.orderedQty ?? ordered.qty ?? 0);
    const before = totals.get(key) || 0;
    if (record.isReplacement) {
      const linkedReport = await readLinkedRecord(client, 'rejectionReports', 'rejectionNumber', record.rejectionNumber);
      const report = linkedReport?.data;
      if (!report || String(report.poNumber) !== poNumber) throw conflict(`Replacement receipt must reference an open Rejection Report for PO ${poNumber}.`);
      const rejectedLine = (report.items || []).find((entry) => lineKey(entry) === key);
      if (!rejectedLine) throw conflict(`Replacement material ${line.materialName || line.materialCode} is not part of Rejection Report ${record.rejectionNumber}.`);
      const pending = Math.max(0, Number(rejectedLine.rejectedQty || 0) - Number(rejectedLine.replacementQty || 0));
      let own = 0;
      if (excludeId) {
        const oldReceipt = await client.query('SELECT payload FROM material_receipts WHERE receipt_number=$1', [excludeId]);
        own = (oldReceipt.rows[0]?.payload?.items || []).filter((item) => lineKey(item) === key).reduce((sum, item) => sum + Number(item.receivedQty || 0), 0);
      }
      if (received > pending + own + 1e-9) throw conflict(`Replacement quantity ${received} exceeds the outstanding rejected quantity ${pending + own} for ${line.materialName || line.materialCode}.`);
      continue;
    }
    if (!(orderedQty > 0) || before + received > orderedQty + 1e-9) throw conflict(`Received quantity ${before + received} exceeds ordered quantity ${orderedQty} for ${line.materialName || line.itemName || line.materialCode}.`);
    const qcNumber = ref(record.qcNumber);
    if (qcNumber) {
      const linkedQC = await readLinkedRecord(client, 'qualityChecks', 'qcNumber', qcNumber);
      const qc = linkedQC?.data;
      const qcLine = (qc?.items || []).find((item) => lineKey(item) === key);
      if (!qc || !['Approved', 'Partially Approved', 'Rejected'].includes(qc.status) || !qcLine) throw conflict(`Quality Check ${qcNumber} is missing or does not cover this PO line.`);
      if (received > Number(qcLine.acceptedQty || 0)) throw conflict(`Invoiced/received quantity cannot exceed QC accepted quantity for ${line.materialName || line.itemName || key}.`);
    }
  }
};

router.get('/material-receipts/sequences/next', async (req, res) => {
  authorize(req, 'receipt.create');
  const replacement = String(req.query.replacement || '') === 'true';
  const key = replacement ? 'replacementReceipt' : 'materialReceipt';
  const prefix = replacement ? 'RR' : 'REC';
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`material-receipt-sequence:${key}`]);
    const [sequence, rows] = await Promise.all([
      client.query('SELECT last_number FROM procurement_sequences WHERE sequence_key=$1 FOR UPDATE', [key]),
      client.query("SELECT COALESCE(max((regexp_match(receipt_number,'([0-9]+)$'))[1]::bigint),0) AS n FROM material_receipts WHERE receipt_number LIKE $1", [`${prefix}-%`])
    ]);
    const next = Math.max(Number(sequence.rows[0]?.last_number || 0), Number(rows.rows[0]?.n || 0)) + 1;
    await client.query('INSERT INTO procurement_sequences(sequence_key,last_number,updated_at) VALUES($1,$2,now()) ON CONFLICT(sequence_key) DO UPDATE SET last_number=EXCLUDED.last_number,updated_at=now()', [key, next]);
    await client.query('COMMIT');
    res.json({ number: `${prefix}-${String(next).padStart(6, '0')}` });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.get('/material-receipts', async (req, res) => {
  authorize(req, 'receipt.view');
  const result = await getPool().query('SELECT * FROM material_receipts WHERE deleted_at IS NULL ORDER BY created_at DESC,receipt_number');
  res.json({ records: result.rows.map(view) });
});
router.get('/material-receipt-quality-checks', async (req, res) => {
  authorizeAny(req, ['production.qc.view', 'receipt.view']);
  const result = await getPool().query('SELECT * FROM material_receipt_inspections ORDER BY updated_at DESC,qc_number');
  res.json({ records: result.rows.map(inspectionView) });
});
router.put('/material-receipts/:id/quality-check', async (req, res) => {
  authorize(req, 'production.qc.manage');
  const input = req.body?.data;
  const expected = Number(req.body?.version || 0);
  if (!input || typeof input !== 'object' || Array.isArray(input) || !String(input.qcNumber || '').trim()) throw bad('A complete receipt Quality Check is required.');
  if (!Number.isInteger(expected) || expected < 0) throw bad('A valid PostgreSQL Quality Check version is required.');
  if (String(input.receiptNumber || '') !== String(req.params.id)) throw bad('Quality Check receipt reference does not match the selected receipt.');
  if (!Array.isArray(input.items) || !input.items.length) throw bad('A Quality Check must contain inspected receipt lines.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const receiptResult = await client.query('SELECT * FROM material_receipts WHERE receipt_number=$1 AND deleted_at IS NULL FOR UPDATE', [req.params.id]);
    const receipt = receiptResult.rows[0];
    if (!receipt) throw Object.assign(new Error('Material Receipt not found.'), { status: 404 });
    const inspectionResult = await client.query('SELECT * FROM material_receipt_inspections WHERE receipt_number=$1 FOR UPDATE', [req.params.id]);
    const current = inspectionResult.rows[0];
    const token = `receipt-inspection:${req.params.id}:${input.qcNumber}`;
    if (current && expected === 0 && current.qc_number === String(input.qcNumber) && current.create_token === token
      && inspectionSignature(current.payload) === inspectionSignature(input)) {
      const linkedReceipt = await client.query('SELECT * FROM material_receipts WHERE receipt_number=$1', [req.params.id]);
      await client.query('COMMIT');
      return res.json({ record: inspectionView(current), receipt: linkedReceipt.rowCount ? view(linkedReceipt.rows[0]) : null, duplicate: true });
    }
    if (current?.posted_at) throw conflict('This inspection has already posted accepted stock and can no longer be edited.', inspectionView(current));
    if (current && Number(current.version) !== expected) throw conflict('Quality Check changed in PostgreSQL. Reload before editing.', inspectionView(current));
    if (!current && expected !== 0) throw conflict('Quality Check no longer exists in PostgreSQL. Reload before saving.');
    if (current && current.qc_number !== String(input.qcNumber)) throw conflict(`Receipt ${req.params.id} already has Quality Check ${current.qc_number}.`);
    const receiptItems = await client.query('SELECT * FROM material_receipt_items WHERE receipt_number=$1 ORDER BY line_number FOR SHARE', [req.params.id]);
    const usedLines = new Set();
    const qcItems = [];
    for (const [index, line] of input.items.entries()) {
      const qty = Number(line.receivedQty); const accepted = Number(line.acceptedQty); const rejected = Number(line.rejectedQty); const rework = Number(line.reworkQty || 0);
      if (![qty, accepted, rejected, rework].every(Number.isFinite) || qty <= 0 || accepted < 0 || rejected < 0 || rework < 0 || accepted + rejected !== qty || rework > rejected) throw bad(`Invalid received, accepted, rejected, or rework quantity for ${line.materialName || line.materialCode || 'receipt line'}.`);
      const matches = receiptItems.rows.filter((candidate) => lineKey(candidate.payload || candidate) === lineKey(line) && !usedLines.has(Number(candidate.line_number)));
      let sourceLine = matches.find((candidate) => String(candidate.batch_number || '') === String(line.batchNumber || '') && String(candidate.lot_number || '') === String(line.lotNumber || ''));
      if (!sourceLine && matches.length === 1) sourceLine = matches[0];
      if (!sourceLine) throw conflict(`Quality Check line ${line.materialName || line.materialCode} does not identify exactly one line on receipt ${req.params.id}.`);
      if (qty > Number(sourceLine.received_qty) + 1e-9) throw conflict(`Inspected quantity exceeds the received quantity for ${line.materialName || line.materialCode}.`);
      usedLines.add(Number(sourceLine.line_number));
      qcItems.push({ ...line, receivedQty: qty, acceptedQty: accepted, rejectedQty: rejected, reworkQty: rework, receiptLineNumber: Number(sourceLine.line_number) });
    }
    const totalReceived = qcItems.reduce((sum, line) => sum + line.receivedQty, 0);
    const totalAccepted = qcItems.reduce((sum, line) => sum + line.acceptedQty, 0);
    const totalRejected = qcItems.reduce((sum, line) => sum + line.rejectedQty, 0);
    const status = totalAccepted === totalReceived ? 'Approved' : totalAccepted > 0 ? 'Partially Approved' : 'Rejected';
    if (String(input.status) !== status) throw bad(`Quality Check status must match inspected quantities (${status}).`);
    const now = new Date().toISOString();
    const payload = { ...input, status, items: qcItems.map(({ receiptLineNumber, ...line }) => line), updatedAt: now, version: current ? Number(current.version) + 1 : 1 };
    let saved;
    if (current) {
      const result = await client.query('UPDATE material_receipt_inspections SET status=$2,payload=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE qc_number=$1 RETURNING *', [current.qc_number, status, JSON.stringify(payload), req.user.email]);
      saved = result.rows[0];
      await client.query('DELETE FROM material_receipt_inspection_items WHERE qc_number=$1', [current.qc_number]);
    } else {
      const result = await client.query('INSERT INTO material_receipt_inspections(qc_number,receipt_number,status,payload,create_token,created_by,updated_by) VALUES($1,$2,$3,$4::jsonb,$5,$6,$6) RETURNING *', [input.qcNumber, req.params.id, status, JSON.stringify(payload), token, req.user.email]);
      saved = result.rows[0];
    }
    for (const [index, line] of qcItems.entries()) await client.query(
      `INSERT INTO material_receipt_inspection_items(qc_number,receipt_number,line_number,receipt_line_number,material_code,material_name,unit,received_qty,accepted_qty,rejected_qty,rework_qty,payload)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
      [input.qcNumber, req.params.id, index + 1, line.receiptLineNumber, String(line.materialCode || ''), String(line.materialName || ''), String(line.unit || 'Nos'), line.receivedQty, line.acceptedQty, line.rejectedQty, line.reworkQty, JSON.stringify(line)]
    );
    const receiptPayload = { ...receipt.payload, qcNumber: input.qcNumber, qcStatus: status, inspectionUpdatedAt: now };
    const receiptUpdated = await client.query('UPDATE material_receipts SET status=$2,payload=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE receipt_number=$1 RETURNING *', [req.params.id, String(receipt.status), JSON.stringify(receiptPayload), req.user.email]);
    await audit(client, req, req.params.id, 'QUALITY_INSPECTION_UPDATED', receipt.payload, receiptPayload);
    await inspectionAudit(client, req, input.qcNumber, req.params.id, current ? 'UPDATE' : 'CREATE', current?.payload || null, payload);
    await reconcilePurchaseOrderProgress(client, req, receipt.po_number, `Quality Check ${input.qcNumber}`);
    await client.query('COMMIT');
    res.status(current ? 200 : 201).json({ record: inspectionView(saved), receipt: view(receiptUpdated.rows[0]), duplicate: false });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.post('/material-receipt-quality-checks/:qcNumber/report', async (req, res) => {
  authorize(req, 'production.qc.manage');
  const qcNumber = ref(req.params.qcNumber);
  const expected = Number(req.body?.version);
  const input = req.body?.reportDocument;
  if (!qcNumber || !Number.isInteger(expected) || expected < 1) throw bad('A current PostgreSQL Quality Check version is required.');
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      !String(input.id || '').trim() || !String(input.name || '').trim() ||
      !Number.isInteger(Number(input.version)) || Number(input.version) < 1 ||
      !/^[a-f0-9]{64}$/i.test(String(input.checksum || ''))) {
    throw bad('A stored report file reference, version, and SHA-256 checksum are required.');
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const inspectionResult = await client.query(
      'SELECT * FROM material_receipt_inspections WHERE qc_number=$1 FOR UPDATE', [qcNumber]
    );
    const current = inspectionResult.rows[0];
    if (!current) throw Object.assign(new Error(`Quality Check ${qcNumber} was not found.`), { status: 404 });
    const currentPayload = current.payload || {};
    if (currentPayload.reportDocument?.id === input.id &&
        Number(currentPayload.reportDocument?.version) === Number(input.version)) {
      await client.query('COMMIT');
      return res.json({ record: inspectionView(current), duplicate: true });
    }
    if (Number(current.version) !== expected) {
      throw conflict('Quality Check changed in PostgreSQL. Reload before saving its report.', inspectionView(current));
    }
    const nextVersion = Number(currentPayload.reportDocument?.version || 0) + 1;
    if (Number(input.version) !== nextVersion) throw conflict('Quality Check report version changed. Reload and retry.');
    const storedFile = await client.query(
      'SELECT file_name,mime_type,scope,metadata,checksum_sha256 FROM file_blobs WHERE id=$1',
      [String(input.id)]
    );
    const file = storedFile.rows[0];
    if (!file || file.scope !== 'quality-report' || file.mime_type !== 'application/pdf' ||
        String(file.metadata?.qcNumber || '') !== qcNumber ||
        Number(file.metadata?.reportVersion) !== nextVersion ||
        String(file.checksum_sha256 || '').toLowerCase() !== String(input.checksum).toLowerCase()) {
      throw conflict('The uploaded PDF does not match the Quality Check report reference.');
    }

    const previous = currentPayload.reportDocument;
    const recordVersion = Number(current.version) + 1;
    const reportDocument = { ...input, recordVersion };
    const payload = {
      ...currentPayload,
      reportDocument,
      reportHistory: previous
        ? [...(Array.isArray(currentPayload.reportHistory) ? currentPayload.reportHistory : []), previous]
        : (Array.isArray(currentPayload.reportHistory) ? currentPayload.reportHistory : []),
      updatedAt: new Date().toISOString(),
      version: recordVersion,
      recordVersion
    };
    const updated = await client.query(
      `UPDATE material_receipt_inspections
       SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3
       WHERE qc_number=$1 AND version=$4 RETURNING *`,
      [qcNumber, JSON.stringify(payload), req.user.email, expected]
    );
    if (!updated.rowCount) throw conflict('Quality Check changed while its report was being saved. Reload and retry.');
    await inspectionAudit(
      client, req, qcNumber, current.receipt_number, 'REPORT_GENERATED',
      currentPayload, payload, `Incoming Material Inspection Report v${nextVersion}`
    );
    await client.query('COMMIT');
    res.json({ record: inspectionView(updated.rows[0]), duplicate: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
});
router.post('/material-receipt-quality-checks/:qcNumber/post-stock', async (req, res) => {
  authorize(req, 'receipt.create');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const inspectionResult = await client.query('SELECT * FROM material_receipt_inspections WHERE qc_number=$1 FOR UPDATE', [req.params.qcNumber]);
    const inspection = inspectionResult.rows[0];
    if (!inspection) throw Object.assign(new Error('PostgreSQL Quality Check not found; stock cannot be posted.'), { status: 404 });
    if (inspection.posted_at) { await client.query('COMMIT'); return res.json({ record: inspectionView(inspection), duplicate: true, movements: [] }); }
    if (!['Approved', 'Partially Approved'].includes(inspection.status)) throw conflict(`Only approved inspection quantity may enter stock (current: ${inspection.status}).`);
    const receiptResult = await client.query('SELECT * FROM material_receipts WHERE receipt_number=$1 AND deleted_at IS NULL FOR UPDATE', [inspection.receipt_number]);
    const receipt = receiptResult.rows[0];
    if (!receipt) throw conflict('Receipt was deleted or is unavailable; stock posting is blocked.');
    const linesResult = await client.query('SELECT * FROM material_receipt_inspection_items WHERE qc_number=$1 ORDER BY line_number FOR UPDATE', [inspection.qc_number]);
    const acceptedLines = linesResult.rows.filter((line) => Number(line.accepted_qty) > 0);
    if (!acceptedLines.length) throw conflict('No accepted quantity is available to post.');
    const existingMovements = await client.query('SELECT id FROM receipt_stock_movements WHERE qc_number=$1', [inspection.qc_number]);
    if (existingMovements.rowCount) throw conflict('Stock movement rows already exist for this inspection; reload and reconcile before retrying.');
    const movements = [];
    for (const line of acceptedLines) {
      const key = String(line.material_code || line.material_name).trim().toLowerCase();
      if (!key) throw bad('Accepted stock line has no material identity.');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`inventory-stock:${key}`]);
      const matcher = line.material_code ? `lower(COALESCE(data->>'itemCode',data->>'code',''))=lower($1)` : `lower(COALESCE(data->>'itemName',data->>'name',''))=lower($1)`;
      const found = await client.query(`SELECT record_id,data,version FROM module_records WHERE storage_key='inventoryItems' AND ${matcher} FOR UPDATE`, [line.material_code || line.material_name]);
      if (found.rowCount > 1) throw conflict(`Inventory master contains multiple matching rows for ${line.material_name || line.material_code}; stock posting is ambiguous.`);
      const before = found.rows[0]?.data || { id: `stock-${createHash('sha256').update(key).digest('hex').slice(0,20)}`, itemCode: line.material_code || `MAT-${createHash('sha256').update(key).digest('hex').slice(0,10).toUpperCase()}`, itemName: line.material_name, unit: line.unit || 'Nos', currentQty: 0, reservedQty: 0, category: 'Raw Material', location: 'Main Store', warehouse: 'Main Store' };
      const balanceBefore = Number(before.currentQty || 0); const quantity = Number(line.accepted_qty); const balanceAfter = balanceBefore + quantity;
      const after = { ...before, currentQty: balanceAfter, unit: before.unit || line.unit || 'Nos' };
      const actor = req.user?.name || req.user?.email || 'ERP user';
      if (found.rowCount) await client.query('UPDATE module_records SET data=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE storage_key=\'inventoryItems\' AND record_id=$1 AND version=$2', [found.rows[0].record_id, found.rows[0].version, JSON.stringify(after), req.user.email]);
      else await client.query('INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by) VALUES(\'inventoryItems\',$1,$2::jsonb,1,now(),$3)', [after.id, JSON.stringify(after), req.user.email]);
      /* The central ledger is authoritative for every stock movement. The
       * legacy module_records copy above is retained only for compatibility;
       * both are committed in this same transaction. */
      await postStockMovement(client, req, {
        ledgerId: `receipt-stock-${inspection.qc_number}-${line.line_number}`,
        itemCode: line.material_code || before.itemCode,
        materialName: line.material_name,
        movementType: 'IN',
        quantity,
        unit: line.unit || before.unit || 'Nos',
        unitCost: Number(before.unitPrice || before.unit_price || 0),
        entryDate: new Date().toISOString().slice(0, 10),
        sourceDocType: 'Quality Accepted Receipt',
        sourceDocRef: inspection.receipt_number,
        batchNo: line.payload?.batchNumber || '',
        batchId: line.payload?.internalBatchId || '',
        batchInitialQty: quantity,
        lotNumber: line.payload?.lotNumber || '',
        reason: 'Quality accepted receipt posting',
        batchMetadata: {
          ...line.payload,
          receiptNumber: inspection.receipt_number,
          qcNumber: inspection.qc_number,
          supplier: receipt.payload?.supplier || receipt.payload?.vendorName || '',
          grnNumber: inspection.receipt_number,
          receivedQty: Number(line.received_qty),
          acceptedQty: Number(line.accepted_qty),
          rejectedQty: Number(line.rejected_qty)
        },
        payload: { receiptNumber: inspection.receipt_number, qcNumber: inspection.qc_number, lineNumber: line.line_number }
      });
      const movement = await client.query(
        `INSERT INTO receipt_stock_movements(receipt_number,qc_number,line_number,material_key,material_code,material_name,unit,quantity,balance_before,balance_after,batch_number,lot_number,actor_id,actor_email)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [inspection.receipt_number, inspection.qc_number, line.line_number, key, line.material_code, line.material_name, line.unit, quantity, balanceBefore, balanceAfter, line.payload?.batchNumber || '', line.payload?.lotNumber || '', req.user.id || null, req.user.email]
      );
      const movementData = { id: `receipt-stock-${inspection.qc_number}-${line.line_number}`, date: new Date().toISOString().slice(0,10), itemCode: line.material_code || after.itemCode, itemName: line.material_name, unit: line.unit, type: 'IN', quantity, acceptedQty: quantity, rejectedQty: Number(line.rejected_qty), balanceAfter, reason: 'Purchase Inward (Quality Approved Material)', source: 'Quality Approved Material', reference: inspection.receipt_number, transactionNumber: inspection.receipt_number, poNumber: receipt.po_number, receiptNumber: inspection.receipt_number, qcNumber: inspection.qc_number, batchNo: line.payload?.batchNumber || '', lotNumber: line.payload?.lotNumber || '', receivedBy: actor, postedAt: new Date().toISOString() };
      await client.query('INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by) VALUES(\'stockTransactions\',$1,$2::jsonb,1,now(),$3) ON CONFLICT(storage_key,record_id) DO NOTHING', [movementData.id, JSON.stringify(movementData), req.user.email]);
      await client.query('INSERT INTO receipt_stock_movement_audit(movement_id,actor_id,actor_email,actor_role,action,before_values,after_values) VALUES($1,$2,$3,$4,\'POST\',$5::jsonb,$6::jsonb)', [movement.rows[0].id, req.user.id || null, req.user.email, req.user.role || '', JSON.stringify({ balanceBefore }), JSON.stringify(movement.rows[0])]);
      movements.push({ ...movement.rows[0], inventoryItem: after, transaction: movementData });
    }
    const postedQty = acceptedLines.reduce((sum, line) => sum + Number(line.accepted_qty), 0);
    const now = new Date().toISOString();
    const qcPayload = { ...inspection.payload, postedToInventory: true, postedAt: now, postedBy: req.user.name || req.user.email, inventoryPostedQty: postedQty, history: [...(inspection.payload.history || []), { action: 'Accepted material added to PostgreSQL inventory', details: `${acceptedLines.length} line(s) | ${postedQty} unit(s)`, at: now, by: req.user.name || req.user.email }] };
    const qcUpdated = await client.query('UPDATE material_receipt_inspections SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3,posted_at=now(),posted_by=$3,posted_qty=$4 WHERE qc_number=$1 RETURNING *', [inspection.qc_number, JSON.stringify(qcPayload), req.user.email, postedQty]);
    const receiptPayload = { ...receipt.payload, postedToInventory: true, inventoryPosted: true, inventoryPostedAt: now, inventoryPostedBy: req.user.name || req.user.email };
    const receiptUpdated = await client.query('UPDATE material_receipts SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE receipt_number=$1 RETURNING *', [inspection.receipt_number, JSON.stringify(receiptPayload), req.user.email]);
    await inspectionAudit(client, req, inspection.qc_number, inspection.receipt_number, 'POST_STOCK', inspection.payload, qcPayload);
    await audit(client, req, inspection.receipt_number, 'STOCK_POSTED', receipt.payload, receiptPayload);
    await reconcilePurchaseOrderProgress(client, req, receipt.po_number, `Stock posted for ${inspection.qc_number}`);
    await client.query('COMMIT');
    res.json({ record: inspectionView(qcUpdated.rows[0]), receipt: view(receiptUpdated.rows[0]), movements, inventoryItems: movements.map((movement) => movement.inventoryItem), stockTransactions: movements.map((movement) => movement.transaction), duplicate: false });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.get('/material-receipts/:id', async (req, res) => {
  authorize(req, 'receipt.view');
  const result = await getPool().query('SELECT * FROM material_receipts WHERE receipt_number=$1 AND deleted_at IS NULL', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: 'Material Receipt not found.' });
  res.json({ record: view(result.rows[0]) });
});
router.post('/material-receipts', async (req, res) => {
  authorize(req, 'receipt.create');
  const record = req.body?.data; const { id, po, invoice } = validateReceipt(record);
  const token = String(req.body?.createToken || '').trim();
  if (!token || token.length > 200) throw bad('A Material Receipt idempotency token is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`material-receipt-po:${po}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`material-receipt-invoice:${invoice.toLowerCase()}`]);
    const retry = await client.query('SELECT * FROM material_receipts WHERE create_token=$1 FOR UPDATE', [token]);
    if (retry.rowCount) {
      if (retry.rows[0].deleted_at) throw conflict('This idempotency token belongs to a deleted receipt. Its identifier cannot be recreated.');
      if (retry.rows[0].po_number !== po || retry.rows[0].invoice_number.toLowerCase() !== invoice.toLowerCase()) throw conflict('This idempotency token was already used for a different Purchase Order or invoice.');
      await client.query('COMMIT'); return res.json({ record: view(retry.rows[0]), duplicate: true });
    }
    const duplicate = await client.query('SELECT receipt_number FROM material_receipts WHERE lower(invoice_number)=lower($1) AND deleted_at IS NULL', [invoice]);
    if (duplicate.rowCount) throw conflict(`Invoice ${invoice} already exists on Material Receipt ${duplicate.rows[0].receipt_number}.`);
    await validateQuantities(client, po, record);
    const vendor = String(record.vendor || '-');
    const inserted = await client.query('INSERT INTO material_receipts(receipt_number,po_number,invoice_number,vendor_name,status,payload,create_token,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$8) RETURNING *', [id, po, invoice, vendor, String(record.status || 'Received'), JSON.stringify({ ...record, version: 1 }), token, req.user.email]);
    await persistReceiptItems(client, id, record.items);
    if (record.qcNumber) {
      const linkedQC = await readLinkedRecord(client, 'qualityChecks', 'qcNumber', record.qcNumber);
      if (!linkedQC || (linkedQC.data?.receiptNumber && String(linkedQC.data.receiptNumber) !== id)) throw conflict(`Quality Check ${record.qcNumber} is no longer available for this receipt.`);
      const before = linkedQC.data;
      const updatedQC = {
        ...before,
        receiptNumber: id,
        history: [...(before.history || []), { action: 'Tax invoice recorded', details: `${id} | invoice ${invoice}`, at: new Date().toISOString(), by: req.user?.name || req.user?.email || 'ERP user' }]
      };
      await writeLinkedRecord(client, req, 'qualityChecks', linkedQC.recordId, linkedQC.version, before, updatedQC);
      await auditLinkedRecord(client, req, 'qualityChecks', linkedQC.recordId, id, 'RECEIPT_LINKED', before, updatedQC);
    }
    await applyReplacementReceipt(client, req, record);
    await audit(client, req, id, 'CREATE', null, record);
    await reconcilePurchaseOrderProgress(client, req, po, `Material Receipt ${id}`);
    await client.query('COMMIT'); res.status(201).json({ record: view(inserted.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.post('/vendor-delivery-records', async (req, res) => {
  authorize(req, 'receipt.create');
  const input = req.body?.data;
  const poNumber = ref(input?.poNumber);
  const invoiceNumber = ref(input?.invoiceNumber);
  const invoiceDate = String(input?.invoiceDate || '').trim();
  const contactNumber = String(input?.contactNumber || '').trim();
  if (input?.documents != null && !Array.isArray(input.documents)) throw bad('Vendor Delivery Record documents must be a list of uploaded files.');
  const documents = Array.isArray(input?.documents) ? input.documents : [];
  const createToken = String(req.body?.createToken || '').trim();
  if (!poNumber || !invoiceNumber || !invoiceDate) throw bad('Purchase Order, supplier invoice number and invoice date are required.');
  if (!/^\d{10}$/.test(contactNumber)) throw bad('Contact number must contain exactly 10 digits.');
  if (!createToken || createToken.length > 200) throw bad('A Vendor Delivery Record idempotency token is required.');
  if (documents.some((document) =>
    !document?.id || !document?.name || !/^(application\/pdf|image\/)/i.test(String(document.type || ''))
  )) throw bad('Vendor Delivery Record attachments must be uploaded PDF or image files.');
  const inputBytes = Buffer.byteLength(JSON.stringify(input));
  if (inputBytes > 8 * 1024 * 1024) throw Object.assign(new Error('Vendor Delivery Record exceeds the 8 MB limit.'), { status: 413 });

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT * FROM purchase_orders WHERE po_number=$1 AND deleted_at IS NULL FOR UPDATE',
      [poNumber]
    );
    const po = found.rows[0];
    if (!po) throw conflict(`Purchase Order ${poNumber} is not present in PostgreSQL.`);
    const currentPayload = po.payload || {};
    const existing = Array.isArray(currentPayload.vendorDeliveryRecords) ? currentPayload.vendorDeliveryRecords : [];
    const duplicate = existing.find((record) => record.createToken === createToken);
    if (duplicate) {
      if (vendorDeliverySignature(duplicate) !== vendorDeliverySignature(input)) {
        throw conflict('This idempotency token was already used for different Vendor Delivery Record details.');
      }
      await client.query('COMMIT');
      return res.json({ record: duplicate, duplicate: true });
    }
    const sameInvoice = existing.find((record) =>
      String(record.invoiceNumber || '').trim().toLowerCase() === invoiceNumber.toLowerCase()
    );
    if (sameInvoice) {
      if (vendorDeliverySignature(sameInvoice) !== vendorDeliverySignature(input)) {
        throw conflict(`Invoice ${invoiceNumber} already belongs to Vendor Delivery Record ${sameInvoice.recordNumber}.`);
      }
      await client.query('COMMIT');
      return res.json({ record: sameInvoice, duplicate: true });
    }
    const progress = (await measurePurchaseOrder(client, po)).progress;
    if (!(Number(progress.ordered) > 0) || Number(progress.pending) !== 0) {
      throw conflict(`Vendor Delivery Record can only be saved for a fully received Purchase Order. Pending quantity: ${Number(progress.pending) || 0}.`, { progress });
    }

    const linkedReceiptResult = await client.query(
      `SELECT receipt_number,payload,created_at FROM material_receipts
       WHERE po_number=$1 AND lower(invoice_number)=lower($2) AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [poNumber, invoiceNumber]
    );
    const linkedReceipt = linkedReceiptResult.rows[0] || null;
    const linkedReceiptItems = Array.isArray(linkedReceipt?.payload?.items) ? linkedReceipt.payload.items : [];
    const linkedReceiptDate = linkedReceipt?.payload?.receiptDate ||
      linkedReceipt?.created_at?.toISOString?.().slice(0, 10) ||
      String(linkedReceipt?.created_at || '').slice(0, 10);

    const documentIds = [...new Set(documents.map((document) => String(document.id)))];
    if (documentIds.length) {
      const stored = await client.query(
        "SELECT id,scope,file_name,mime_type FROM file_blobs WHERE id=ANY($1::text[]) AND scope='workflow'",
        [documentIds]
      );
      if (stored.rowCount !== documentIds.length) throw conflict('Upload each PDF or image before saving the Vendor Delivery Record.');
      const byId = new Map(stored.rows.map((file) => [String(file.id), file]));
      if (documents.some((document) => {
        const file = byId.get(String(document.id));
        return !file || file.file_name !== String(document.name) ||
          String(file.mime_type).toLowerCase() !== String(document.type).toLowerCase();
      })) throw conflict('Vendor Delivery Record file details do not match the stored PDF or image.');
    }

    const record = {
      recordNumber: `VDR-${randomUUID()}`,
      recordType: 'Vendor Delivery Record',
      poNumber,
      receiptNumber: linkedReceipt?.receipt_number || '',
      receiptDate: linkedReceiptDate,
      invoiceNumber,
      invoiceDate,
      dcNumber: String(input.dcNumber || '').trim(),
      dcDate: String(input.dcDate || '').trim(),
      vehicleNumber: String(input.vehicleNumber || '').trim(),
      deliveredBy: String(input.deliveredBy || '').trim(),
      contactNumber,
      transporter: String(input.transporter || '').trim(),
      remarks: String(input.remarks || '').trim(),
      quantityReceived: linkedReceiptItems.reduce((sum, item) => sum + (Number(item.receivedQty) || 0), 0),
      qualityCheckStatus: linkedReceipt ? linkedReceipt.payload?.qcStatus || 'Pending Quality Check' : '',
      documents,
      createToken,
      createdAt: new Date().toISOString(),
      createdBy: req.user?.name || req.user?.email || 'ERP user'
    };
    const nextPayload = { ...currentPayload, vendorDeliveryRecords: [...existing, record] };
    const updated = await client.query(
      'UPDATE purchase_orders SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE po_number=$1 RETURNING version',
      [poNumber, JSON.stringify(nextPayload), req.user?.email || 'system']
    );
    await client.query(
      `INSERT INTO purchase_order_audit(po_number,actor_id,actor_email,actor_role,action,reason,before_values,after_values)
       VALUES($1,$2,$3,$4,'VENDOR_DELIVERY_RECORD_CREATED','Documents-only vendor delivery record',$5::jsonb,$6::jsonb)`,
      [poNumber, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '',
        JSON.stringify({ recordCount: existing.length }), JSON.stringify({ record, version: Number(updated.rows[0].version) })]
    );
    await client.query('COMMIT');
    res.status(201).json({ record, version: Number(updated.rows[0].version) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.put('/material-receipts/:id', async (req, res) => {
  authorize(req, 'receipt.create');
  const expected = Number(req.body?.version); const patch = req.body?.data;
  if (!Number.isInteger(expected) || expected < 1 || !patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('Current PostgreSQL receipt version and updated receipt are required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM material_receipts WHERE receipt_number=$1 FOR UPDATE', [req.params.id]); const old = found.rows[0];
    if (!old || old.deleted_at) throw Object.assign(new Error('Material Receipt not found.'), { status: 404 });
    if (Number(old.version) !== expected) throw conflict('Material Receipt changed in PostgreSQL. Reload before editing.', view(old));
    if (old.payload.postedToInventory || old.payload.inventoryPosted) throw conflict('Receipt has already posted to inventory and can no longer be edited.');
    const merged = { ...old.payload, ...patch, receiptNumber: req.params.id, poNumber: old.po_number, vendor: old.vendor_name, version: undefined };
    const { po, invoice } = validateReceipt(merged);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`material-receipt-po:${po}`]);
    if (po !== old.po_number) throw bad('A receipt cannot be moved to another Purchase Order.');
    const duplicate = await client.query('SELECT 1 FROM material_receipts WHERE lower(invoice_number)=lower($1) AND receipt_number<>$2 AND deleted_at IS NULL', [invoice, req.params.id]);
    if (duplicate.rowCount) throw conflict(`Invoice ${invoice} is already on another receipt.`);
    const linkedInvoice = await client.query('SELECT 1 FROM supplier_invoices WHERE receipt_number=$1 AND deleted_at IS NULL', [req.params.id]);
    if (linkedInvoice.rowCount && invoice !== old.invoice_number) throw conflict('A Supplier Invoice is linked; the vendor invoice number cannot be changed.');
    await validateQuantities(client, po, merged, req.params.id);
    const updated = await client.query('UPDATE material_receipts SET invoice_number=$2,status=$3,payload=$4::jsonb,version=version+1,updated_at=now(),updated_by=$5 WHERE receipt_number=$1 RETURNING *', [req.params.id, invoice, String(merged.status || old.status), JSON.stringify(merged), req.user.email]);
    await persistReceiptItems(client, req.params.id, merged.items);
    await applyReplacementReceipt(client, req, { ...merged, receiptNumber: req.params.id, poNumber: old.po_number }, old.payload.items || [], 'Replacement receipt edited');
    await audit(client, req, req.params.id, 'UPDATE', old.payload, merged);
    await reconcilePurchaseOrderProgress(client, req, po, `Material Receipt ${req.params.id} edited`);
    await client.query('COMMIT'); res.json({ record: view(updated.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.delete('/material-receipts/:id', async (req, res) => {
  authorize(req, 'receipt.create');
  const expected = Number(req.body?.version); const reason = String(req.body?.reason || '').trim();
  if (!Number.isInteger(expected) || expected < 1) throw bad('Current PostgreSQL receipt version is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM material_receipts WHERE receipt_number=$1 FOR UPDATE', [req.params.id]); const old = found.rows[0];
    if (!old || old.deleted_at) throw Object.assign(new Error('Material Receipt not found.'), { status: 404 });
    if (Number(old.version) !== expected) throw conflict('Material Receipt changed in PostgreSQL. Reload before deleting.', view(old));
    if (old.payload.postedToInventory || old.payload.inventoryPosted) throw conflict('Receipt has already been posted to inventory and cannot be deleted.');
    const [invoice, debitNote] = await Promise.all([
      client.query('SELECT invoice_number FROM supplier_invoices WHERE receipt_number=$1 AND deleted_at IS NULL LIMIT 1', [req.params.id]),
      client.query("SELECT 1 FROM debit_notes WHERE deleted_at IS NULL AND status NOT IN ('Cancelled','Voided') AND payload->'sourceStamp'->>'receiptNumber'=$1 LIMIT 1", [req.params.id])
    ]);
    if (invoice.rowCount || old.payload.supplierInvoiceNumber) throw conflict('A Supplier Invoice is linked to this receipt; void it with Purchase first.');
    if (debitNote.rowCount) throw conflict('An active Debit Note depends on this receipt.');
    if (old.payload.postedToInventory || old.payload.inventoryPosted) throw conflict('Receipt is already posted to inventory.');
    const linkedQC = await readLinkedRecord(client, 'qualityChecks', 'qcNumber', req.params.id, "data->>'receiptNumber'");
    if (linkedQC?.data?.postedToInventory) throw conflict(`Quality Check ${linkedQC.data.qcNumber} is posted to inventory; the receipt cannot be deleted.`);
    if (linkedQC) {
      const before = linkedQC.data;
      const updatedQC = {
        ...before,
        receiptNumber: '',
        history: [...(before.history || []), { action: 'Tax invoice removed', details: `${req.params.id} soft-deleted${reason ? ` — ${reason}` : ''}`, at: new Date().toISOString() }]
      };
      await writeLinkedRecord(client, req, 'qualityChecks', linkedQC.recordId, linkedQC.version, before, updatedQC);
      await auditLinkedRecord(client, req, 'qualityChecks', linkedQC.recordId, req.params.id, 'RECEIPT_UNLINKED', before, updatedQC);
    }
    if (old.payload.isReplacement && old.payload.rejectionNumber) {
      const linkedReport = await readLinkedRecord(client, 'rejectionReports', 'rejectionNumber', old.payload.rejectionNumber);
      if (linkedReport) {
        const before = linkedReport.data;
        const report = { ...before };
        const own = new Map((old.payload.items || []).map((line) => [lineKey(line), Number(line.receivedQty || 0)]));
        report.items = (report.items || []).map((line) => { const qty = own.get(lineKey(line)) || 0; const replacementQty = Math.max(0, Number(line.replacementQty || 0) - qty); return qty ? { ...line, replacementQty, pendingReplacementQty: Math.max(0, Number(line.rejectedQty || 0) - replacementQty) } : line; });
        if (String(report.replacementReceiptNumber || '') === req.params.id) { report.replacementReceiptNumber = ''; report.replacementArrivedAt = ''; }
        report.history = [...(report.history || []), { action: 'Replacement receipt deleted', details: req.params.id, at: new Date().toISOString() }];
        await writeLinkedRecord(client, req, 'rejectionReports', linkedReport.recordId, linkedReport.version, before, report);
        await auditLinkedRecord(client, req, 'rejectionReports', linkedReport.recordId, req.params.id, 'REPLACEMENT_RECEIPT_DELETED', before, report);
      }
    }
    await client.query('UPDATE material_receipts SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_at=now(),updated_by=$2 WHERE receipt_number=$1', [req.params.id, req.user.email, reason]);
    await audit(client, req, req.params.id, 'SOFT_DELETE', old.payload, null, reason);
    await reconcilePurchaseOrderProgress(client, req, old.po_number, `Material Receipt ${req.params.id} deleted`);
    await client.query('COMMIT'); res.json({ deleted: req.params.id });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

export default router;

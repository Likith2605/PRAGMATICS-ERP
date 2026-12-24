import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { hasPermissionForRole, normalizeDepartment } from './departmentAccess.js';
import { safeAuditValues } from './auth.js';
import { measurePurchaseOrder, reconcilePurchaseOrderProgress } from './purchaseOrderReconciliation.js';
import { postStockMovement } from './stockLedger.js';
import { reconcileDebitNoteNotifications } from './debitNoteNotifications.js';
import { notifyEvent } from './notificationService.js';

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
const firstPresent = (...values) => values.find((value) =>
  value !== null && value !== undefined && String(value).trim() !== ''
);
// Regular Store receipt APIs must use the persisted PO/Indent type. The
// Project Store has its own receipt and QC tables and inventory posting path.
const projectPOJoin = `LEFT JOIN purchase_indents indent ON indent.indent_number=po.indent_number AND indent.deleted_at IS NULL`;
// Persisted PO payloads nest the authoritative poDetails under payload.payload
// (payload->'payload'->'poDetails'); check every persisted source so a Project
// PO can never be hidden by an empty/regular value at a shallower level.
const projectPOPredicate = `(
  upper(replace(replace(COALESCE(NULLIF(po.payload->>'purchaseType',''),NULLIF(po.payload->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'payload'->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'payload'->>'purchaseType',''),''),' ', '_'),'-','_'))='PROJECT_PO'
  OR upper(replace(replace(COALESCE(NULLIF(po.payload->'payload'->'poDetails'->>'purchaseType',''),''),' ', '_'),'-','_'))='PROJECT_PO'
  OR upper(replace(replace(COALESCE(NULLIF(indent.purchase_type,''),NULLIF(indent.payload->>'purchaseType',''),''),' ', '_'),'-','_'))='PROJECT_PO'
  OR upper(COALESCE(po.payload->'poDetails'->>'storeDestination',po.payload->>'storeDestination',po.payload->'payload'->'poDetails'->>'storeDestination',po.payload->'payload'->>'storeDestination',''))='PROJECT_STORE'
  OR (NULLIF(trim(COALESCE(indent.purchase_type,'')),'') IS NULL
      AND NULLIF(trim(COALESCE(indent.payload->>'purchaseType','')),'') IS NULL
      AND (indent.payload->>'sourceType'='productionProjectRequirement'
        OR EXISTS (SELECT 1 FROM production_requirements pr
          WHERE pr.requirement_number=COALESCE(NULLIF(indent.source_production_requirement_number,''),indent.payload->>'sourceProductionRequirementNumber',indent.payload->>'requirementNumber')
            AND pr.purchase_type='PROJECT_PO')))
)`;
const ensureRegularPurchaseOrder = async (client, poNumber) => {
  const result = await client.query(
    `SELECT po.po_number, ${projectPOPredicate} AS is_project_po
       FROM purchase_orders po ${projectPOJoin}
      WHERE po.po_number=$1 AND po.deleted_at IS NULL`, [poNumber]
  );
  if (!result.rowCount) throw conflict(`Purchase Order ${poNumber} is not present in PostgreSQL.`);
  if (result.rows[0].is_project_po) throw conflict(`Purchase Order ${poNumber} is a Project PO and must use the Project Store workflow.`);
  return result.rows[0];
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
const receiptViewsWithLines = async (rows) => {
  if (!rows.length) return [];
  const receiptNumbers = rows.map((row) => row.receipt_number);
  const lineResult = await getPool().query(
    'SELECT receipt_number,line_number,material_code,material_name,unit,ordered_qty,received_qty,accepted_qty,rejected_qty,batch_number,internal_batch_id,lot_number,mfg_date,expiry_date,payload FROM material_receipt_items WHERE receipt_number=ANY($1::text[]) ORDER BY receipt_number,line_number',
    [receiptNumbers]
  );
  const headersByReceipt = new Map(rows.map((row) => [row.receipt_number, row]));
  const linesByReceipt = new Map();
  for (const row of lineResult.rows) {
    const header = headersByReceipt.get(row.receipt_number);
    const receiptLines = linesByReceipt.get(row.receipt_number) || [];
    const storedLine = row.payload && typeof row.payload === 'object' ? row.payload : {};
    receiptLines.push({
      ...storedLine,
      receiptNumber: row.receipt_number,
      poNumber: header?.po_number || storedLine.poNumber || '',
      receiptLineNumber: Number(row.line_number),
      materialId: String(firstPresent(
        storedLine.materialId,
        storedLine.material_id,
        storedLine.itemId,
        row.material_code
      ) || ''),
      materialCode: row.material_code || storedLine.materialCode || storedLine.itemCode || '',
      materialName: row.material_name || storedLine.materialName || storedLine.itemName || '',
      unit: row.unit || storedLine.unit || 'Nos',
      orderedQty: Number(row.ordered_qty),
      receivedQty: Number(row.received_qty),
      acceptedQty: Number(row.accepted_qty),
      rejectedQty: Number(row.rejected_qty),
      batchNumber: row.batch_number || storedLine.batchNumber || '',
      internalBatchId: row.internal_batch_id || storedLine.internalBatchId || '',
      lotNumber: String(firstPresent(row.lot_number, storedLine.lotNumber, storedLine.lot_number, storedLine.lotNo) || ''),
      mfgDate: row.mfg_date || storedLine.mfgDate || '',
      expiryDate: row.expiry_date || storedLine.expiryDate || ''
    });
    linesByReceipt.set(row.receipt_number, receiptLines);
  }
  return rows.map((row) => {
    const record = view(row);
    const storedLines = linesByReceipt.get(row.receipt_number);
    return storedLines?.length ? { ...record, items: storedLines } : record;
  });
};
const inspectionView = (row) => ({ ...row.payload, version: Number(row.version), recordVersion: Number(row.version), postedToInventory: Boolean(row.posted_at), postedAt: row.posted_at?.toISOString?.() || row.payload.postedAt || '', postedBy: row.posted_by || row.payload.postedBy || '', inventoryPostedQty: Number(row.posted_qty || 0) });
const inspectionAudit = (client, req, qc, receipt, action, before, after, reason = '') => client.query(
  `INSERT INTO material_receipt_inspection_audit(qc_number,receipt_number,actor_id,actor_email,actor_role,action,reason,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
  [qc, receipt, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))]
);
/** Resolve a linked record by its authoritative business field, then fall back
 * to legacy rows whose record_id is the same value. Browser snapshots are never
 * consulted for live validation.
 */
const readLinkedRecord = async (client, key, idField, id) => {
  const authoritative = await client.query(
    'SELECT record_id,data,version FROM module_records WHERE storage_key=$1 AND data->>$2=$3 FOR UPDATE',
    [key, idField, id]
  );
  if (authoritative.rowCount > 1) throw conflict(`${key} business identifier ${id} is not unique in PostgreSQL.`);
  if (authoritative.rowCount) {
    const row = authoritative.rows[0];
    return { recordId: row.record_id, data: row.data, version: Number(row.version) };
  }
  const legacy = await client.query(
    'SELECT record_id,data,version FROM module_records WHERE storage_key=$1 AND record_id=$2 FOR UPDATE',
    [key, id]
  );
  if (!legacy.rowCount) return null;
  const row = legacy.rows[0];
  if (row.data?.[idField] && String(row.data[idField]) !== String(id)) {
    throw conflict(`${key} record ${id} does not match its ${idField} in PostgreSQL.`);
  }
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
  if (!linked) {
    const qcNumber = ref(record.replacementForQc || record.originalQcNumber);
    const sourceReceiptNumber = ref(record.replacementForReceiptNumber || record.originalReceiptNumber);
    const qcResult = await client.query(
      `SELECT inspection.receipt_number,inspection.status,inspection.payload,receipt.po_number
         FROM material_receipt_inspections inspection
         JOIN material_receipts receipt ON receipt.receipt_number=inspection.receipt_number
        WHERE inspection.qc_number=$1 AND receipt.deleted_at IS NULL
        FOR UPDATE OF inspection,receipt`,
      [qcNumber]
    );
    const qc = qcResult.rows[0];
    const expectedRejectionNumber = ref(
      qc?.payload?.rejectionNumber || qc?.payload?.rejectionReportNumber
    ) || (qcNumber ? `RRN-${qcNumber}` : '');
    if (
      !qc ||
      !qcNumber ||
      expectedRejectionNumber !== String(record.rejectionNumber) ||
      String(qc.po_number) !== String(record.poNumber) ||
      String(qc.receipt_number) !== sourceReceiptNumber ||
      !['Approved', 'Partially Approved', 'Rejected'].includes(String(qc.status))
    ) throw conflict(`Replacement receipt no longer matches PostgreSQL Rejection Report ${record.rejectionNumber}.`);

    const sourceLinesResult = await client.query(
      `SELECT qc_line.line_number AS qc_line_number,qc_line.receipt_line_number,
              qc_line.material_code,qc_line.material_name,qc_line.unit,qc_line.rejected_qty,
              qc_line.payload AS qc_line_payload,receipt_line.payload AS receipt_line_payload,
              receipt_line.batch_number,receipt_line.lot_number
         FROM material_receipt_inspection_items qc_line
         JOIN material_receipt_items receipt_line
           ON receipt_line.receipt_number=$2 AND receipt_line.line_number=qc_line.receipt_line_number
        WHERE qc_line.qc_number=$1 AND qc_line.rejected_qty>0
        ORDER BY qc_line.line_number
        FOR UPDATE OF qc_line,receipt_line`,
      [qcNumber, sourceReceiptNumber]
    );
    if (!sourceLinesResult.rowCount) throw conflict(`Quality Check ${qcNumber} has no rejected receipt lines for replacement.`);

    const replacementRows = await client.query(
      `SELECT receipt.receipt_number,receipt_line.line_number,receipt_line.received_qty,
              receipt_line.payload AS line_payload,inspection.status AS qc_status,
              replacement_qc.accepted_qty,replacement_qc.rejected_qty
         FROM material_receipts receipt
         JOIN material_receipt_items receipt_line ON receipt_line.receipt_number=receipt.receipt_number
         LEFT JOIN material_receipt_inspections inspection ON inspection.receipt_number=receipt.receipt_number
         LEFT JOIN material_receipt_inspection_items replacement_qc
           ON replacement_qc.qc_number=inspection.qc_number
          AND replacement_qc.receipt_line_number=receipt_line.line_number
        WHERE receipt.po_number=$1 AND receipt.deleted_at IS NULL
          AND (receipt.payload->>'replacementForQc'=$2 OR receipt.payload->>'originalQcNumber'=$2)
        ORDER BY receipt.receipt_number,receipt_line.line_number
        FOR UPDATE OF receipt,receipt_line`,
      [record.poNumber, qcNumber]
    );
    const totalsBySourceLine = new Map();
    for (const row of replacementRows.rows) {
      const sourceLineNumber = Number(
        row.line_payload?.replacementForReceiptLineNumber ||
        row.line_payload?.sourceReceiptLineNumber
      ) || 0;
      if (!sourceLineNumber) continue;
      const totals = totalsBySourceLine.get(sourceLineNumber) || {
        received: 0,
        accepted: 0,
        rejected: 0,
        awaitingQC: 0
      };
      const received = Number(row.received_qty) || 0;
      totals.received += received;
      if (!['Approved', 'Partially Approved', 'Rejected'].includes(String(row.qc_status || ''))) {
        totals.awaitingQC += received;
      } else {
        const accepted = Number(row.accepted_qty) || 0;
        const rejected = Number(row.rejected_qty) || 0;
        totals.accepted += accepted;
        totals.rejected += rejected;
        totals.awaitingQC += Math.max(0, received - accepted - rejected);
      }
      totalsBySourceLine.set(sourceLineNumber, totals);
    }

    const items = sourceLinesResult.rows.map((line) => {
      const totals = totalsBySourceLine.get(Number(line.receipt_line_number)) || {
        received: 0,
        accepted: 0,
        rejected: 0,
        awaitingQC: 0
      };
      const rejectedQty = Number(line.rejected_qty) || 0;
      const totalRejectedQty = rejectedQty + totals.rejected;
      const sourcePayload = line.receipt_line_payload || {};
      const qcPayload = line.qc_line_payload || {};
      return {
        ...sourcePayload,
        ...qcPayload,
        receiptLineNumber: Number(line.receipt_line_number),
        qcLineNumber: Number(line.qc_line_number),
        materialCode: line.material_code || sourcePayload.materialCode || '',
        materialName: line.material_name || sourcePayload.materialName || '',
        unit: line.unit || sourcePayload.unit || 'Nos',
        batchNumber: line.batch_number || sourcePayload.batchNumber || '',
        lotNumber: line.lot_number || sourcePayload.lotNumber || '',
        rejectedQty,
        totalRejectedQty,
        replacementQty: totals.received,
        replacementReceivedQty: totals.received,
        replacementAcceptedQty: totals.accepted,
        replacementAwaitingQCQty: totals.awaitingQC,
        pendingReplacementQty: Math.max(0, totalRejectedQty - totals.accepted - totals.awaitingQC),
        qualityCheckLineId: `${qcNumber}:${Number(line.qc_line_number)}`
      };
    });
    const rejectionReport = {
      id: null,
      rejectionNumber: expectedRejectionNumber,
      qcNumber,
      receiptNumber: sourceReceiptNumber,
      poNumber: String(qc.po_number),
      status: 'Raised',
      readOnlyProjection: true,
      items,
      rejectedTotal: items.reduce((sum, line) => sum + Number(line.totalRejectedQty || 0), 0),
      replacementQty: items.reduce((sum, line) => sum + Number(line.replacementReceivedQty || 0), 0),
      replacementAcceptedQty: items.reduce((sum, line) => sum + Number(line.replacementAcceptedQty || 0), 0),
      replacementAwaitingQCQty: items.reduce((sum, line) => sum + Number(line.replacementAwaitingQCQty || 0), 0),
      pendingReplacementQty: items.reduce((sum, line) => sum + Number(line.pendingReplacementQty || 0), 0)
    };
    return {
      rejectionReport,
      qualityCheck: {
        ...(qc.payload || {}),
        qcNumber,
        receiptNumber: sourceReceiptNumber,
        poNumber: String(qc.po_number),
        status: qc.status
      },
      replacementLink: {
        rejectionNumber: expectedRejectionNumber,
        rejectionReportId: null,
        replacementReceiptNumber: record.receiptNumber,
        qcNumber,
        originalReceiptNumber: sourceReceiptNumber
      }
    };
  }
  if (String(linked.data?.poNumber) !== String(record.poNumber)) throw conflict(`Replacement receipt no longer matches PostgreSQL Rejection Report ${record.rejectionNumber}.`);
  const before = linked.data;
  const qcNumber = ref(record.replacementForQc || record.originalQcNumber);
  const sourceReceiptNumber = ref(record.replacementForReceiptNumber || record.originalReceiptNumber);
  if (
    (linked.data?.rejectionNumber && String(linked.data.rejectionNumber) !== String(record.rejectionNumber)) ||
    (linked.data?.qcNumber && String(linked.data.qcNumber) !== qcNumber) ||
    (linked.data?.receiptNumber && String(linked.data.receiptNumber) !== sourceReceiptNumber)
  ) throw conflict(`Replacement receipt no longer matches PostgreSQL Rejection Report ${record.rejectionNumber}.`);
  const relationalReportResult = await client.query(
    `SELECT module_record_id,qc_number,receipt_number,po_number
       FROM incoming_rejection_reports
      WHERE rejection_number=$1
      FOR UPDATE`,
    [record.rejectionNumber]
  );
  const relationalReport = relationalReportResult.rows[0];
  if (
    relationalReport &&
    (String(relationalReport.module_record_id) !== String(linked.recordId) ||
      (relationalReport.qc_number && String(relationalReport.qc_number) !== qcNumber) ||
      (relationalReport.receipt_number && String(relationalReport.receipt_number) !== sourceReceiptNumber) ||
      (relationalReport.po_number && String(relationalReport.po_number) !== String(record.poNumber)))
  ) throw conflict(`Replacement receipt no longer matches PostgreSQL Rejection Report ${record.rejectionNumber}.`);
  const report = { ...before };
  for (const line of record.items || []) {
    const sourceLineNumber = Number(
      line.replacementForReceiptLineNumber || line.sourceReceiptLineNumber
    ) || 0;
    const exactMatches = (report.items || []).filter((reportLine) =>
      Number(reportLine.receiptLineNumber || reportLine.sourceReceiptLineNumber) === sourceLineNumber
    );
    const materialMatches = (report.items || []).filter((reportLine) =>
      lineKey(reportLine) === lineKey(line)
    );
    const reportLineMatches = sourceLineNumber && exactMatches.length
      ? exactMatches.some((reportLine) => lineKey(reportLine) === lineKey(line))
      : materialMatches.length === 1;
    if (!reportLineMatches) throw conflict(`Replacement line does not match a unique material line on Rejection Report ${record.rejectionNumber}.`);
  }
  const key = (line, isSourceLine = false) => {
    const receiptLineNumber = Number(
      isSourceLine
        ? line?.replacementForReceiptLineNumber || line?.sourceReceiptLineNumber
        : line?.receiptLineNumber
    ) || 0;
    return receiptLineNumber ? `receipt-line:${receiptLineNumber}` : `material:${lineKey(line)}`;
  };
  const oldByKey = new Map((previousItems || []).map((line) => [key(line, true), Number(line.receivedQty || 0)]));
  const newByKey = new Map((record.items || []).map((line) => [key(line, true), Number(line.receivedQty || 0)]));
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
  const reportVersion = await writeLinkedRecord(client, req, 'rejectionReports', linked.recordId, linked.version, before, report);
  await auditLinkedRecord(client, req, 'rejectionReports', linked.recordId, record.receiptNumber, 'REPLACEMENT_RECEIPT', before, report);
  const relationalLink = await client.query(
    `SELECT report.rejection_number,report.replacement_receipt_number,report.qc_number,
            qc.receipt_number AS qc_receipt_number,qc.status AS qc_status,qc.payload AS qc_payload
       FROM incoming_rejection_reports report
       LEFT JOIN incoming_quality_checks qc ON qc.qc_number=report.qc_number
      WHERE report.rejection_number=$1`,
    [record.rejectionNumber]
  );
  const linkedRows = relationalLink.rows[0];
  return {
    rejectionReport: {
      ...report,
      id: linked.recordId,
      recordVersion: reportVersion
    },
    qualityCheck: linkedRows?.qc_number
      ? {
        ...(linkedRows.qc_payload || {}),
        qcNumber: linkedRows.qc_number,
        receiptNumber: linkedRows.qc_receipt_number || '',
        status: linkedRows.qc_status || ''
      }
      : null,
    replacementLink: linkedRows
      ? {
        rejectionNumber: linkedRows.rejection_number,
        replacementReceiptNumber: linkedRows.replacement_receipt_number,
        rejectionReportId: linked.recordId,
        qcNumber: linkedRows.qc_number
      }
      : {
        rejectionNumber: record.rejectionNumber,
        replacementReceiptNumber: record.receiptNumber,
        rejectionReportId: linked.recordId,
        qcNumber: qcNumber || linked.data?.qcNumber || '',
        originalReceiptNumber: sourceReceiptNumber || linked.data?.receiptNumber || ''
      }
  };
};
const persistReplacementRelationships = async (client, receiptNumber, record, replacementUpdates) => {
  const report = replacementUpdates?.rejectionReport;
  const reportId = replacementUpdates?.replacementLink?.rejectionReportId || report?.id;
  if (!reportId || !report || report.id === null) {
    const hasUntrustedReportIds = Object.prototype.hasOwnProperty.call(record, 'rejectionReportId') ||
      (record.items || []).some((line) => Object.prototype.hasOwnProperty.call(line, 'rejectionReportLineId'));
    if (!hasUntrustedReportIds) return { record };
    const items = (record.items || []).map((line) => {
      const cleanLine = { ...line };
      delete cleanLine.rejectionReportLineId;
      return cleanLine;
    });
    const cleanRecord = { ...record };
    delete cleanRecord.rejectionReportId;
    const sanitizedRecord = { ...cleanRecord, items };
    const saved = await client.query(
      'UPDATE material_receipts SET payload=$2::jsonb,updated_at=now() WHERE receipt_number=$1 RETURNING *',
      [receiptNumber, JSON.stringify(sanitizedRecord)]
    );
    if (!saved.rowCount) throw conflict(`Replacement receipt ${receiptNumber} could not be saved with its PostgreSQL source links.`);
    await persistReceiptItems(client, receiptNumber, items);
    return { record: view(saved.rows[0]), payload: sanitizedRecord };
  }
  const items = (record.items || []).map((line) => {
    const sourceLineNumber = Number(
      line.replacementForReceiptLineNumber || line.sourceReceiptLineNumber
    ) || 0;
    const reportLineIndex = (report.items || []).findIndex((reportLine) =>
      Number(reportLine.receiptLineNumber || reportLine.sourceReceiptLineNumber) === sourceLineNumber
    );
    return {
      ...line,
      rejectionReportLineId: reportLineIndex >= 0
        ? `${report.rejectionNumber}:${reportLineIndex + 1}`
        : ''
    };
  });
  const linkedRecord = {
    ...record,
    rejectionReportId: String(reportId),
    items
  };
  const saved = await client.query(
    'UPDATE material_receipts SET payload=$2::jsonb,updated_at=now() WHERE receipt_number=$1 RETURNING *',
    [receiptNumber, JSON.stringify(linkedRecord)]
  );
  if (!saved.rowCount) throw conflict(`Replacement receipt ${receiptNumber} could not be linked to its PostgreSQL Rejection Report.`);
  await persistReceiptItems(client, receiptNumber, items);
  return { record: view(saved.rows[0]), payload: linkedRecord };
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
const validateQCReplacement = async (client, poNumber, record, previous, poItems, excludeId) => {
  const qcNumber = ref(record.replacementForQc || record.originalQcNumber);
  if (!qcNumber) throw conflict('Replacement receipt must identify its source Quality Check.');
  const inspectionResult = await client.query(
    'SELECT receipt_number,status,payload FROM material_receipt_inspections WHERE qc_number=$1 FOR UPDATE',
    [qcNumber]
  );
  const inspection = inspectionResult.rows[0];
  const sourceReceiptNumber = ref(record.replacementForReceiptNumber || inspection?.receipt_number);
  if (!inspection || !sourceReceiptNumber) throw conflict(`Quality Check ${qcNumber} is not available as a replacement source.`);
  const sourceReceiptResult = await client.query(
    'SELECT po_number,payload FROM material_receipts WHERE receipt_number=$1 AND deleted_at IS NULL FOR UPDATE',
    [sourceReceiptNumber]
  );
  const sourceReceipt = sourceReceiptResult.rows[0];
  if (
    !sourceReceipt ||
    sourceReceipt.po_number !== poNumber ||
    /cancel|void|deleted/i.test(String(sourceReceipt.payload?.status || '')) ||
    inspection.receipt_number !== sourceReceiptNumber ||
    !['Approved', 'Partially Approved', 'Rejected'].includes(inspection.status)
  ) throw conflict(`Quality Check ${qcNumber} is not a completed inspection on a valid receipt for PO ${poNumber}.`);
  const sourceLinesResult = await client.query(
    `SELECT qi.line_number,qi.receipt_line_number,qi.material_code,qi.material_name,qi.rejected_qty,
            qi.payload,ri.payload AS source_line_payload,ri.material_code AS source_material_code
     FROM material_receipt_inspection_items qi
     JOIN material_receipt_items ri
       ON ri.receipt_number=qi.receipt_number AND ri.line_number=qi.receipt_line_number
     WHERE qi.qc_number=$1 ORDER BY qi.line_number FOR UPDATE OF qi,ri`,
    [qcNumber]
  );
  const sourceLines = new Map(
    sourceLinesResult.rows.map((line) => [Number(line.receipt_line_number), line])
  );

  if (sourceReceipt.payload?.isReplacement || sourceReceipt.payload?.receiptType === 'Replacement Receipt') {
    throw conflict(`Use the original Purchase Order Quality Check when creating a replacement for ${qcNumber}.`);
  }
  const allReceiptRows = await client.query(
    'SELECT receipt_number,payload FROM material_receipts WHERE po_number=$1 AND deleted_at IS NULL ORDER BY receipt_number FOR UPDATE',
    [poNumber]
  );
  const receiptsByNumber = new Map(
    allReceiptRows.rows.map((row) => [row.receipt_number, row.payload || {}])
  );
  const allReceiptNumbers = [...receiptsByNumber.keys()];
  const allInspectionRows = allReceiptNumbers.length
    ? await client.query(
      'SELECT qc_number,receipt_number,status FROM material_receipt_inspections WHERE receipt_number=ANY($1::text[]) ORDER BY qc_number FOR UPDATE',
      [allReceiptNumbers]
    )
    : { rows: [] };
  const inspectionByNumber = new Map(allInspectionRows.rows.map((row) => [row.qc_number, row]));
  const inspectionByReceipt = new Map(allInspectionRows.rows.map((row) => [row.receipt_number, row]));
  const allQcNumbers = allInspectionRows.rows.map((row) => row.qc_number);
  const allInspectionLines = allQcNumbers.length
    ? await client.query(
      'SELECT qc_number,receipt_line_number,accepted_qty,rejected_qty FROM material_receipt_inspection_items WHERE qc_number=ANY($1::text[]) ORDER BY qc_number,line_number FOR UPDATE',
      [allQcNumbers]
    )
    : { rows: [] };
  const qcLinesByNumber = new Map();
  for (const line of allInspectionLines.rows) {
    const lines = qcLinesByNumber.get(line.qc_number) || [];
    lines.push(line);
    qcLinesByNumber.set(line.qc_number, lines);
  }
  const isReplacement = (payload) =>
    Boolean(payload?.isReplacement) || payload?.receiptType === 'Replacement Receipt';
  const rootSource = (receiptNumber, lineNumber, seen = new Set()) => {
    const key = `${receiptNumber}:${lineNumber}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const payload = receiptsByNumber.get(receiptNumber);
    if (!payload) return null;
    if (!isReplacement(payload)) {
      const rootInspection = inspectionByReceipt.get(receiptNumber);
      return rootInspection ? { qcNumber: rootInspection.qc_number, receiptLineNumber: lineNumber } : null;
    }
    const receiptLine = (payload.items || []).find(
      (line, index) => (Number(line.receiptLineNumber) || index + 1) === Number(lineNumber)
    );
    if (!receiptLine) return null;
    const parentQcNumber = ref(payload.replacementForQc || payload.originalQcNumber);
    const parentQc = inspectionByNumber.get(parentQcNumber);
    const parentReceiptNumber = ref(payload.replacementForReceiptNumber || parentQc?.receipt_number);
    const parentLineNumber = Number(receiptLine.replacementForReceiptLineNumber || receiptLine.sourceReceiptLineNumber) || 0;
    if (!parentQc || parentQc.receipt_number !== parentReceiptNumber || !parentLineNumber) return null;
    return rootSource(parentReceiptNumber, parentLineNumber, seen);
  };
  const acceptedBySourceLine = new Map();
  const rejectedBySourceLine = new Map();
  const awaitingBySourceLine = new Map();
  for (const [receiptNumber, payload] of receiptsByNumber) {
    if (
      receiptNumber === excludeId ||
      !isReplacement(payload) ||
      /cancel|void|deleted/i.test(String(payload.status || ''))
    ) continue;
    const qc = inspectionByReceipt.get(receiptNumber);
    const completed = ['Approved', 'Partially Approved', 'Rejected'].includes(String(qc?.status || ''));
    for (const [index, line] of (payload.items || []).entries()) {
      const ownLineNumber = Number(line.receiptLineNumber) || index + 1;
      const root = rootSource(receiptNumber, ownLineNumber);
      if (!root || root.qcNumber !== qcNumber) continue;
      const sourceLineNumber = root.receiptLineNumber;
      if (!sourceLines.has(sourceLineNumber)) continue;
      const received = Number(line.receivedQty || 0);
      if (!completed) {
        awaitingBySourceLine.set(sourceLineNumber, (awaitingBySourceLine.get(sourceLineNumber) || 0) + received);
        continue;
      }
      const qcLine = (qcLinesByNumber.get(qc.qc_number) || []).find(
        (item) => Number(item.receipt_line_number) === ownLineNumber
      );
      if (!qcLine) throw conflict(`Quality Check for replacement receipt ${receiptNumber} is missing line ${ownLineNumber}.`);
      acceptedBySourceLine.set(sourceLineNumber, (acceptedBySourceLine.get(sourceLineNumber) || 0) + Number(qcLine.accepted_qty || 0));
      rejectedBySourceLine.set(sourceLineNumber, (rejectedBySourceLine.get(sourceLineNumber) || 0) + Number(qcLine.rejected_qty || 0));
      awaitingBySourceLine.set(
        sourceLineNumber,
        (awaitingBySourceLine.get(sourceLineNumber) || 0) +
          Math.max(0, received - Number(qcLine.accepted_qty || 0) - Number(qcLine.rejected_qty || 0))
      );
    }
  }

  const submittedByLine = new Map();
  for (const line of record.items || []) {
    const sourceLineNumber = Number(line.replacementForReceiptLineNumber) || 0;
    const sourceLine = sourceLines.get(sourceLineNumber);
    if (!sourceLine || !(Number(sourceLine.rejected_qty) > 0)) {
      throw conflict(`Replacement line ${line.materialName || line.materialCode || ''} is not linked to rejected material on Quality Check ${qcNumber}.`);
    }
    if (!poItems.some((item) => lineKey(item) === lineKey(line))) {
      throw conflict(`Material '${line.materialName || line.materialCode}' is not on PO ${poNumber}.`);
    }
    const sourceCode = String(sourceLine.material_code || sourceLine.source_material_code || '').trim().toLowerCase();
    const submittedCode = String(line.materialCode || line.itemCode || '').trim().toLowerCase();
    if (sourceCode && submittedCode && sourceCode !== submittedCode) {
      throw conflict(`Replacement material does not match receipt line ${sourceLineNumber} on Quality Check ${qcNumber}.`);
    }
    const qcLineNumber = Number(line.replacementForQcLineNumber) || 0;
    if (qcLineNumber && qcLineNumber !== Number(sourceLine.line_number)) {
      throw conflict(`Replacement line does not match Quality Check line ${sourceLine.line_number} on ${qcNumber}.`);
    }
    if (line.qualityCheckLineId && String(line.qualityCheckLineId) !== `${qcNumber}:${Number(sourceLine.line_number)}`) {
      throw conflict(`Replacement line does not match the stable Quality Check line ID on ${qcNumber}.`);
    }
    if (line.originalReceiptNumber && String(line.originalReceiptNumber) !== sourceReceiptNumber) {
      throw conflict(`Replacement line does not match original Material Receipt ${sourceReceiptNumber}.`);
    }
    if (
      line.originalReceiptLineId &&
      String(line.originalReceiptLineId) !== `${sourceReceiptNumber}:${sourceLineNumber}`
    ) {
      throw conflict(`Replacement line does not match original receipt line ${sourceLineNumber} on ${sourceReceiptNumber}.`);
    }
    const sourceReceiptPayload = sourceLine.source_line_payload || {};
    const sourceMaterialId = String(
      firstPresent(sourceReceiptPayload.materialId, sourceReceiptPayload.material_id,
        sourceReceiptPayload.itemId, sourceLine.source_material_code) || ''
    );
    const submittedMaterialId = String(line.materialId || '');
    if (sourceMaterialId && submittedMaterialId && sourceMaterialId !== submittedMaterialId) {
      throw conflict(`Replacement material ID does not match receipt line ${sourceLineNumber} on Quality Check ${qcNumber}.`);
    }
    const sourcePoLineCandidates = poItems
      .map((item, index) => ({ item, poLineNumber: index + 1 }))
      .filter(({ item }) => lineKey(item) === lineKey({
        materialCode: sourceLine.source_material_code || sourceLine.material_code,
        materialName: sourceLine.material_name
      }));
    const sourcePoLineNumber = Number(
      sourceReceiptPayload.poLineNumber ||
      sourceReceiptPayload.purchaseOrderLineNumber ||
      (sourcePoLineCandidates.length === 1 ? sourcePoLineCandidates[0].poLineNumber : 0)
    ) || 0;
    const sourcePoItem = sourcePoLineCandidates.find(
      ({ poLineNumber }) => poLineNumber === sourcePoLineNumber
    )?.item;
    const submittedPoLineNumber = Number(line.poLineNumber || line.purchaseOrderLineId) || 0;
    if (sourcePoLineNumber && submittedPoLineNumber !== sourcePoLineNumber) {
      throw conflict(`Replacement line does not match PO line ${sourcePoLineNumber} for Quality Check ${qcNumber}.`);
    }
    const sourcePoLineId = String(
      sourceReceiptPayload.purchaseOrderLineId ||
      sourceReceiptPayload.poLineId ||
      (sourcePoLineNumber > 0
        ? sourcePoItem?.purchaseOrderLineId ||
          sourcePoItem?.poLineId ||
          sourcePoItem?.lineId ||
          `${poNumber}:${sourcePoLineNumber}`
        : '')
    );
    const submittedPoLineId = String(line.purchaseOrderLineId || '');
    if (sourcePoLineId && submittedPoLineId && sourcePoLineId !== submittedPoLineId) {
      throw conflict(`Replacement line does not match the stable Purchase Order line ID on ${poNumber}.`);
    }
    submittedByLine.set(sourceLineNumber, (submittedByLine.get(sourceLineNumber) || 0) + Number(line.receivedQty || 0));
  }
  for (const [sourceLineNumber, received] of submittedByLine) {
    const rejected = (Number(sourceLines.get(sourceLineNumber).rejected_qty) || 0) +
      (rejectedBySourceLine.get(sourceLineNumber) || 0);
    const accepted = acceptedBySourceLine.get(sourceLineNumber) || 0;
    const awaitingQC = awaitingBySourceLine.get(sourceLineNumber) || 0;
    const pending = Math.max(0, rejected - accepted - awaitingQC);
    if (received > pending + 1e-9) {
      throw conflict(`Replacement quantity ${received} exceeds the outstanding replacement quantity ${pending} on receipt line ${sourceLineNumber} for Quality Check ${qcNumber} (rejected ${rejected}, accepted replacement ${accepted}, awaiting QC ${awaitingQC}).`);
    }
  }
};
const validateQuantities = async (client, poNumber, record, excludeId = '') => {
  await ensureRegularPurchaseOrder(client, poNumber);
  const po = await getPurchaseOrder(client, poNumber);
  if (!po) throw conflict(`Purchase Order ${poNumber} is not present in PostgreSQL.`);
  if (String(po.status || '').toLowerCase() === 'cancelled') throw conflict(`Purchase Order ${poNumber} is cancelled.`);
  const poItems = po.record?.payload?.items || po.record?.items || [];
  if (!Array.isArray(poItems) || !poItems.length) throw conflict(`Purchase Order ${poNumber} has no readable material lines.`);
  const previous = (await receiptRows(client, poNumber, excludeId))
    .filter((receipt) => !/cancel|void|deleted/i.test(String(receipt?.status || '')));
  if (record.isReplacement && (record.replacementForQc || record.originalQcNumber)) {
    await validateQCReplacement(client, poNumber, record, previous, poItems, excludeId);
    return;
  }
  const poLineNumberFor = (line) => {
    const explicit = Number(line?.poLineNumber || line?.purchaseOrderLineNumber) || 0;
    if (explicit > 0) return explicit;
    const matches = poItems
      .map((item, index) => ({ item, poLineNumber: index + 1 }))
      .filter(({ item }) => lineKey(item) === lineKey(line));
    return matches.length === 1 ? matches[0].poLineNumber : 0;
  };
  const balanceKeyFor = (line) => {
    const poLineNumber = poLineNumberFor(line);
    return poLineNumber > 0 ? `po-line:${poLineNumber}` : `material:${lineKey(line)}`;
  };
  const totals = new Map();
  for (const receipt of previous) {
    if (receipt.isReplacement) continue;
    for (const line of receipt.items || []) {
      const key = balanceKeyFor(line);
      totals.set(key, (totals.get(key) || 0) + Number(line.receivedQty || 0));
    }
  }
  const submitted = new Map();
  for (const line of record.items) {
    const key = balanceKeyFor(line);
    submitted.set(key, (submitted.get(key) || 0) + Number(line.receivedQty));
  }
  for (const [key, received] of submitted) {
    const line = record.items.find((item) => balanceKeyFor(item) === key);
    const poLineNumber = poLineNumberFor(line);
    const ordered = poLineNumber > 0
      ? poItems[poLineNumber - 1]
      : poItems.find((item) => lineKey(item) === lineKey(line));
    if (!ordered || lineKey(ordered) !== lineKey(line)) {
      throw conflict(`Material '${line.materialName || line.itemName || line.materialCode}' is not on PO line ${poLineNumber || ''} for ${poNumber}.`);
    }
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
  const result = await getPool().query(
    `SELECT receipt.* FROM material_receipts receipt
       LEFT JOIN purchase_orders po ON po.po_number=receipt.po_number
       ${projectPOJoin}
      WHERE receipt.deleted_at IS NULL AND NOT ${projectPOPredicate}
      ORDER BY receipt.created_at DESC,receipt.receipt_number`
  );
  res.json({ records: await receiptViewsWithLines(result.rows) });
});
router.get('/material-receipt-quality-checks', async (req, res) => {
  authorizeAny(req, ['production.qc.view', 'receipt.view']);
  const result = await getPool().query(
    `SELECT inspection.* FROM material_receipt_inspections inspection
       JOIN material_receipts receipt ON receipt.receipt_number=inspection.receipt_number AND receipt.deleted_at IS NULL
       LEFT JOIN purchase_orders po ON po.po_number=receipt.po_number
       ${projectPOJoin}
      WHERE NOT ${projectPOPredicate}
      ORDER BY inspection.updated_at DESC,inspection.qc_number`
  );
  const records = result.rows.map(inspectionView);
  const qcNumbers = records.map((record) => record.qcNumber);
  const itemRows = qcNumbers.length
    ? await getPool().query(
      `SELECT qi.qc_number,qi.receipt_number,qi.line_number AS qc_line_number,
              qi.receipt_line_number,qi.material_code,qi.material_name,qi.unit,
              qi.received_qty,qi.accepted_qty,qi.rejected_qty,qi.rework_qty,qi.payload,
              mr.po_number,ri.payload AS receipt_line_payload
       FROM material_receipt_inspection_items qi
       JOIN material_receipts mr ON mr.receipt_number=qi.receipt_number
       JOIN material_receipt_items ri
         ON ri.receipt_number=qi.receipt_number AND ri.line_number=qi.receipt_line_number
       WHERE qi.qc_number=ANY($1::text[])
       ORDER BY qi.qc_number,qi.line_number`,
      [qcNumbers]
    )
    : { rows: [] };
  const itemsByQc = new Map();
  for (const row of itemRows.rows) {
    const qcItems = itemsByQc.get(row.qc_number) || [];
    const linePayload = row.receipt_line_payload || {};
    qcItems.push({
      ...(row.payload || {}),
      qcLineNumber: Number(row.qc_line_number),
      qualityCheckLineId: `${row.qc_number}:${Number(row.qc_line_number)}`,
      qualityCheckId: row.qc_number,
      receiptNumber: row.receipt_number,
      receiptLineNumber: Number(row.receipt_line_number),
      originalReceiptNumber: row.receipt_number,
      purchaseOrderId: row.po_number,
      poNumber: row.po_number,
      poLineNumber: Number(linePayload.poLineNumber || linePayload.purchaseOrderLineNumber) || 0,
      purchaseOrderLineId: String(
        linePayload.purchaseOrderLineId ||
        linePayload.poLineId ||
        linePayload.lineId ||
        (Number(linePayload.poLineNumber || linePayload.purchaseOrderLineNumber) > 0
          ? `${row.po_number}:${Number(linePayload.poLineNumber || linePayload.purchaseOrderLineNumber)}`
          : '')
      ),
      materialId: String(firstPresent(
        linePayload.materialId,
        linePayload.material_id,
        linePayload.itemId,
        row.material_code
      ) || ''),
      materialCode: row.material_code || '',
      materialName: row.material_name || '',
      unit: row.unit || 'Nos',
      receivedQty: Number(row.received_qty),
      acceptedQty: Number(row.accepted_qty),
      rejectedQty: Number(row.rejected_qty),
      reworkQty: Number(row.rework_qty)
    });
    itemsByQc.set(row.qc_number, qcItems);
  }
  res.json({
    records: records.map((record) => ({
      ...record,
      items: itemsByQc.get(record.qcNumber) || []
    }))
  });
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
    await ensureRegularPurchaseOrder(client, receipt.po_number);
    const inspectionResult = await client.query('SELECT * FROM material_receipt_inspections WHERE receipt_number=$1 FOR UPDATE', [req.params.id]);
    const current = inspectionResult.rows[0];
    const token = `receipt-inspection:${req.params.id}:${input.qcNumber}`;
    if (current && expected === 0 && current.qc_number === String(input.qcNumber) && current.create_token === token
      && inspectionSignature(current.payload) === inspectionSignature(input)) {
      const linkedReceipt = await client.query('SELECT * FROM material_receipts WHERE receipt_number=$1', [req.params.id]);
      await reconcileDebitNoteNotifications(client, {
        qcNumber: current.qc_number,
        receiptNumber: req.params.id,
        actorEmail: req.user.email
      });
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
      const hasReceiptLineNumber = line.receiptLineNumber != null && line.receiptLineNumber !== '';
      const requestedLineNumber = hasReceiptLineNumber ? Number(line.receiptLineNumber) : 0;
      if (hasReceiptLineNumber && (!Number.isInteger(requestedLineNumber) || requestedLineNumber < 1)) {
        throw conflict(`Quality Check line ${line.materialName || line.materialCode} has an invalid receipt line reference.`);
      }
      const materialCode = String(line.materialCode || line.itemCode || '').trim().toLowerCase();
      const candidateMaterialCode = (candidate) => String(
        candidate.material_code || candidate.payload?.materialCode || candidate.payload?.itemCode || ''
      ).trim().toLowerCase();
      let sourceLine;
      if (hasReceiptLineNumber) {
        sourceLine = receiptItems.rows.find((candidate) =>
          Number(candidate.line_number) === requestedLineNumber &&
          !usedLines.has(Number(candidate.line_number))
        );
        if (sourceLine && materialCode && candidateMaterialCode(sourceLine) && candidateMaterialCode(sourceLine) !== materialCode) {
          sourceLine = null;
        }
      } else if (materialCode) {
        const matches = receiptItems.rows.filter((candidate) =>
          candidateMaterialCode(candidate) === materialCode &&
          !usedLines.has(Number(candidate.line_number)) &&
          (!line.batchNumber || String(candidate.batch_number || candidate.payload?.batchNumber || '') === String(line.batchNumber)) &&
          (!line.lotNumber || String(candidate.lot_number || candidate.payload?.lotNumber || '') === String(line.lotNumber))
        );
        if (matches.length === 1) sourceLine = matches[0];
      }
      if (sourceLine) {
        const sourceBatch = String(sourceLine.batch_number || sourceLine.payload?.batchNumber || '');
        const sourceLot = String(sourceLine.lot_number || sourceLine.payload?.lotNumber || '');
        if ((line.batchNumber && String(line.batchNumber) !== sourceBatch) ||
          (line.lotNumber && String(line.lotNumber) !== sourceLot)) sourceLine = null;
      }
      if (!sourceLine) throw conflict(`Quality Check line ${line.materialName || line.materialCode} does not identify exactly one line on receipt ${req.params.id}.`);
      if (qty > Number(sourceLine.received_qty) + 1e-9) throw conflict(`Inspected quantity exceeds the received quantity for ${line.materialName || line.materialCode}.`);
      usedLines.add(Number(sourceLine.line_number));
      qcItems.push({
        ...line,
        poLineNumber: Number(line.poLineNumber || sourceLine.payload?.poLineNumber) || 0,
        materialCode: sourceLine.material_code || sourceLine.payload?.materialCode || sourceLine.payload?.itemCode || '',
        materialName: sourceLine.material_name || sourceLine.payload?.materialName || sourceLine.payload?.itemName || '',
        unit: sourceLine.unit || sourceLine.payload?.unit || 'Nos',
        batchNumber: sourceLine.batch_number || sourceLine.payload?.batchNumber || '',
        internalBatchId: sourceLine.internal_batch_id || sourceLine.payload?.internalBatchId || '',
        lotNumber: sourceLine.lot_number || sourceLine.payload?.lotNumber || '',
        receivedQty: qty,
        acceptedQty: accepted,
        rejectedQty: rejected,
        reworkQty: rework,
        receiptLineNumber: Number(sourceLine.line_number)
      });
    }
    const totalReceived = qcItems.reduce((sum, line) => sum + line.receivedQty, 0);
    const totalAccepted = qcItems.reduce((sum, line) => sum + line.acceptedQty, 0);
    const totalRejected = qcItems.reduce((sum, line) => sum + line.rejectedQty, 0);
    const status = totalAccepted === totalReceived ? 'Approved' : totalAccepted > 0 ? 'Partially Approved' : 'Rejected';
    if (String(input.status) !== status) throw bad(`Quality Check status must match inspected quantities (${status}).`);
    const now = new Date().toISOString();
    const payload = {
      ...input,
      status,
      totalReceived,
      totalAccepted,
      totalRejected,
      items: qcItems,
      updatedAt: now,
      version: current ? Number(current.version) + 1 : 1
    };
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
    await reconcileDebitNoteNotifications(client, {
      qcNumber: input.qcNumber,
      receiptNumber: req.params.id,
      actorEmail: req.user.email
    });
    const rejectedTotal = Number(totalRejected || 0);
    const acceptedTotal = Number(totalAccepted || 0);
    const qcSeverity = status === 'Rejected' ? 'danger' : (rejectedTotal > 0 ? 'warning' : 'success');
    const qcMessage = `Quality Check ${input.qcNumber} for Receipt ${req.params.id} (PO ${receipt.po_number}) is ${status}. Accepted ${acceptedTotal}, rejected ${rejectedTotal}.`;
    await notifyEvent(client, req, {
      eventKey: `material-receipt-qc:${input.qcNumber}:${Number(saved.version || 1)}`,
      targetDepartment: 'Store Department',
      sourceDepartment: normalizeDepartment(req.user?.department || 'Production Department'),
      type: 'material_receipt_qc_completed',
      category: rejectedTotal > 0 ? 'alerts' : 'approvals',
      severity: qcSeverity,
      title: rejectedTotal > 0 ? 'Material Quality Check Completed with Rejections' : 'Material Quality Check Completed',
      message: qcMessage,
      referenceId: req.params.id,
      documentType: 'Material Receipt QC',
      documentNumber: input.qcNumber,
      action: rejectedTotal > 0 ? 'Review rejected quantity and post accepted stock' : 'Post accepted stock to inventory',
      actionRequired: rejectedTotal > 0 ? 'Review rejection and Debit Note eligibility' : 'Post accepted material to inventory',
      navigationPath: '/store/regular/quality-inspection',
      metadata: { qcNumber: input.qcNumber, receiptNumber: req.params.id, poNumber: receipt.po_number, status, acceptedQty: acceptedTotal, rejectedQty: rejectedTotal, lines: qcItems.length }
    });
    await notifyEvent(client, req, {
      eventKey: `material-receipt-qc-purchase:${input.qcNumber}:${Number(saved.version || 1)}`,
      targetDepartment: 'Purchase Department',
      sourceDepartment: normalizeDepartment(req.user?.department || 'Production Department'),
      type: 'material_receipt_qc_completed',
      category: 'approvals',
      severity: qcSeverity,
      title: 'Material Quality Check Updated',
      message: qcMessage,
      referenceId: req.params.id,
      documentType: 'Material Receipt QC',
      documentNumber: input.qcNumber,
      action: 'Review Quality Check outcome',
      actionRequired: rejectedTotal > 0 ? 'Follow up with vendor on rejected quantity' : '',
      navigationPath: '/quality-checks',
      metadata: { qcNumber: input.qcNumber, receiptNumber: req.params.id, poNumber: receipt.po_number, status, acceptedQty: acceptedTotal, rejectedQty: rejectedTotal }
    });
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
    const linkedReceipt = await client.query('SELECT po_number FROM material_receipts WHERE receipt_number=$1 AND deleted_at IS NULL', [current.receipt_number]);
    if (!linkedReceipt.rowCount) throw conflict('Quality Check receipt is unavailable.');
    await ensureRegularPurchaseOrder(client, linkedReceipt.rows[0].po_number);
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
    await ensureRegularPurchaseOrder(client, receipt.po_number);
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
    await notifyEvent(client, req, {
      eventKey: `material-receipt-stock-posted-store:${inspection.qc_number}`,
      targetDepartment: 'Store Department',
      sourceDepartment: 'Production Department',
      type: 'material_receipt_stock_posted',
      category: 'transfers',
      severity: 'success',
      title: 'Accepted Stock Posted to Inventory',
      message: `${postedQty} accepted unit(s) from Receipt ${inspection.receipt_number} (QC ${inspection.qc_number}, PO ${receipt.po_number}) were posted to inventory.`,
      referenceId: inspection.receipt_number,
      documentType: 'Material Receipt',
      documentNumber: inspection.receipt_number,
      action: 'Verify inventory balance and store location',
      actionRequired: '',
      navigationPath: '/store/regular/inventory',
      metadata: { qcNumber: inspection.qc_number, receiptNumber: inspection.receipt_number, poNumber: receipt.po_number, postedQty, movementCount: movements.length }
    });
    await notifyEvent(client, req, {
      eventKey: `material-receipt-stock-posted-purchase:${inspection.qc_number}`,
      targetDepartment: 'Purchase Department',
      sourceDepartment: 'Store Department',
      type: 'material_receipt_stock_posted',
      category: 'transfers',
      severity: 'success',
      title: 'Purchase Receipt Stock Posted',
      message: `Accepted material for Receipt ${inspection.receipt_number} against PO ${receipt.po_number} has been posted to inventory (${postedQty} unit(s)).`,
      referenceId: inspection.receipt_number,
      documentType: 'Material Receipt',
      documentNumber: inspection.receipt_number,
      action: 'Review PO receipt progress',
      actionRequired: '',
      navigationPath: '/material-receipts',
      metadata: { qcNumber: inspection.qc_number, receiptNumber: inspection.receipt_number, poNumber: receipt.po_number, postedQty, movementCount: movements.length }
    });
    await client.query('COMMIT');
    res.json({ record: inspectionView(qcUpdated.rows[0]), receipt: view(receiptUpdated.rows[0]), movements, inventoryItems: movements.map((movement) => movement.inventoryItem), stockTransactions: movements.map((movement) => movement.transaction), duplicate: false });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.get('/material-receipts/:id', async (req, res) => {
  authorize(req, 'receipt.view');
  const result = await getPool().query(
    `SELECT receipt.* FROM material_receipts receipt
       LEFT JOIN purchase_orders po ON po.po_number=receipt.po_number
       ${projectPOJoin}
      WHERE receipt.receipt_number=$1 AND receipt.deleted_at IS NULL AND NOT ${projectPOPredicate}`,
    [req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Material Receipt not found.' });
  res.json({ record: (await receiptViewsWithLines(result.rows))[0] });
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
    const replacementUpdates = await applyReplacementReceipt(client, req, record);
    const savedReceipt = await persistReplacementRelationships(client, id, record, replacementUpdates);
    await audit(client, req, id, 'CREATE', null, savedReceipt.payload || record);
    await reconcilePurchaseOrderProgress(client, req, po, `Material Receipt ${id}`);
    const receiptView = savedReceipt.payload ? savedReceipt.record : view(inserted.rows[0]);
    await notifyEvent(client, req, {
      eventKey: `material-receipt-recorded:${id}`,
      targetDepartment: 'Purchase Department',
      sourceDepartment: 'Store Department',
      type: 'material_receipt_recorded',
      category: 'transfers',
      severity: 'info',
      title: 'Material Receipt Recorded',
      message: `Material Receipt ${id} for PO ${po} (Invoice ${invoice}, Vendor ${vendor}) was recorded${record.qcNumber ? ` with Quality Check ${record.qcNumber}` : ''}.`,
      referenceId: id,
      documentType: 'Material Receipt',
      documentNumber: id,
      action: 'Track PO receipt and quality inspection',
      actionRequired: '',
      navigationPath: `/material-receipts?receipt=${encodeURIComponent(id)}`,
      metadata: { receiptNumber: id, poNumber: po, invoiceNumber: invoice, vendorName: vendor, qcNumber: record.qcNumber || '', itemCount: (record.items || []).length }
    });
    await client.query('COMMIT'); res.status(201).json({ record: receiptView, ...(replacementUpdates || {}) });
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
    await ensureRegularPurchaseOrder(client, poNumber);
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
    const replacementRecord = { ...merged, receiptNumber: req.params.id, poNumber: old.po_number };
    const replacementUpdates = await applyReplacementReceipt(client, req, replacementRecord, old.payload.items || [], 'Replacement receipt edited');
    const savedReceipt = await persistReplacementRelationships(client, req.params.id, replacementRecord, replacementUpdates);
    await audit(client, req, req.params.id, 'UPDATE', old.payload, savedReceipt.payload || merged);
    await reconcilePurchaseOrderProgress(client, req, po, `Material Receipt ${req.params.id} edited`);
    await reconcileDebitNoteNotifications(client, {
      receiptNumber: req.params.id,
      actorEmail: req.user.email
    });
    const receiptView = savedReceipt.payload ? savedReceipt.record : view(updated.rows[0]);
    await notifyEvent(client, req, {
      eventKey: `material-receipt-updated:${req.params.id}:${Number(old.version) + 1}`,
      targetDepartment: 'Purchase Department',
      sourceDepartment: 'Store Department',
      type: 'material_receipt_updated',
      category: 'transfers',
      severity: 'info',
      title: 'Material Receipt Updated',
      message: `Material Receipt ${req.params.id} for PO ${po} was updated by ${req.user?.email || 'Store'}.`,
      referenceId: req.params.id,
      documentType: 'Material Receipt',
      documentNumber: req.params.id,
      action: 'Review updated receipt',
      actionRequired: '',
      navigationPath: `/material-receipts?receipt=${encodeURIComponent(req.params.id)}`,
      metadata: { receiptNumber: req.params.id, poNumber: po, invoiceNumber: invoice, version: Number(old.version) + 1 }
    });
    await client.query('COMMIT'); res.json({ record: receiptView, ...(replacementUpdates || {}) });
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
    await ensureRegularPurchaseOrder(client, old.po_number);
    if (Number(old.version) !== expected) throw conflict('Material Receipt changed in PostgreSQL. Reload before deleting.', view(old));
    if (old.payload.postedToInventory || old.payload.inventoryPosted) throw conflict('Receipt has already been posted to inventory and cannot be deleted.');
    const [invoice, debitNote] = await Promise.all([
      client.query('SELECT invoice_number FROM supplier_invoices WHERE receipt_number=$1 AND deleted_at IS NULL LIMIT 1', [req.params.id]),
      client.query("SELECT 1 FROM debit_notes WHERE deleted_at IS NULL AND status NOT IN ('Cancelled','Voided') AND payload->'sourceStamp'->>'receiptNumber'=$1 LIMIT 1", [req.params.id])
    ]);
    if (invoice.rowCount || old.payload.supplierInvoiceNumber) throw conflict('A Supplier Invoice is linked to this receipt; void it with Purchase first.');
    if (debitNote.rowCount) throw conflict('An active Debit Note depends on this receipt.');
    if (old.payload.postedToInventory || old.payload.inventoryPosted) throw conflict('Receipt is already posted to inventory.');
    const linkedQC = await readLinkedRecord(client, 'qualityChecks', 'receiptNumber', req.params.id);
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

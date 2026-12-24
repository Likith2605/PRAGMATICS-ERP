import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { hasPermissionForRole, normalizeDepartment } from './departmentAccess.js';
import { requireAdmin, safeAuditValues } from './auth.js';
import { reconcileDebitNoteNotifications } from './debitNoteNotifications.js';
import { notifyEvent } from './notificationService.js';
import { measurePurchaseOrder, reconcilePurchaseOrderProgress } from './purchaseOrderReconciliation.js';
import { postStockMovement } from './stockLedger.js';
import { writeAudit } from './productionSupport.js';
import { sendEmail } from './emailTransport.js';
import { validateEmail } from '../shared/fieldValidation.js';
import { applyProjectSupplySummary, getProjectSupplySummary } from './projectStoreSupply.js';

const router = express.Router();
const definitions = {
  purchaseIndent: { table: 'purchase_indents', id: 'indent_number', key: 'indentNumber', sequence: 'purchaseIndent', prefix: 'IND', permissions: ['indent.view', 'indent.create', 'indent.edit', 'indent.submit', 'indent.review', 'indent.admin_approve'] },
  vendorEnquiry: { table: 'vendor_enquiries', id: 'enquiry_number', key: 'enquiryNumber', sequence: 'vendorEnquiry', prefix: 'VE', permissions: ['purchase_request.view'], writePermissions: ['vendor_enquiry.create'] },
  vendorQuotation: { table: 'vendor_quotations', id: 'quotation_number', key: 'quotationNumber', sequence: 'vendorQuotation', prefix: 'VQ', permissions: ['purchase_request.view', 'purchase_request.create', 'purchase_request.approve'] }
};
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const conflict = (message, current = null) => Object.assign(new Error(message), { status: 409, current });
const isAdmin = (req) => req.user?.roleKey === 'admin' || req.user?.role === 'Administrator';
const isStoreDepartment = (req) =>
  !isAdmin(req) &&
  normalizeDepartment(req.user?.activeDepartment || req.user?.department) === 'Store Department';
const authorize = (req, permissions) => {
  if (!isAdmin(req) && !hasPermissionForRole(req.user?.roleKey, permissions, req.user?.rolePermissions)) {
    throw Object.assign(new Error(`Requires one of these permissions: ${permissions.join(', ')}.`), { status: 403 });
  }
};
const definition = (kind) => {
  const value = definitions[kind];
  if (!value) throw Object.assign(new Error('Unknown procurement record type.'), { status: 404 });
  return value;
};
const idOf = (d, payload) => String(payload?.[d.key] || '').trim();
const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    : JSON.stringify(value);
const withoutIndentDeliveryDate = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const remaining = { ...payload };
  delete remaining.deliveryDate;
  return remaining;
};
const sanitizePayload = (kind, payload) =>
  kind === 'purchaseIndent' ? withoutIndentDeliveryDate(payload) : payload;
// Effective store/purchase type of a persisted indent. Legacy Project PO rows
// that predate the purchase_type column are recognised from their source
// references/type instead of rewriting their payload.
const effectiveIndentPurchaseType = (row) => {
  const stored = String(row?.purchase_type || row?.payload?.purchaseType || '').trim().toUpperCase();
  if (stored) return stored;
  if (String(row?.payload?.sourceType || '') === 'productionProjectRequirement') return 'PROJECT_PO';
  if (row?.payload?.sourceConsumablesRequestId) return 'CONSUMABLES';
  return 'REGULAR_PO';
};
const PROJECT_INDENT_SQL = `(
  upper(COALESCE(purchase_indents.purchase_type, purchase_indents.payload->>'purchaseType', '')) = 'PROJECT_PO'
  OR (
    NULLIF(upper(trim(COALESCE(purchase_indents.purchase_type, ''))), '') IS NULL
    AND NULLIF(upper(trim(COALESCE(purchase_indents.payload->>'purchaseType', ''))), '') IS NULL
    AND (
      purchase_indents.payload->>'sourceType' = 'productionProjectRequirement'
      OR EXISTS (
        SELECT 1 FROM production_requirements pr
        WHERE pr.requirement_number = COALESCE(
          NULLIF(btrim(purchase_indents.source_production_requirement_number), ''),
          NULLIF(btrim(purchase_indents.payload->>'sourceProductionRequirementNumber'), ''),
          NULLIF(btrim(purchase_indents.payload->>'requirementNumber'), '')
        ) AND pr.purchase_type = 'PROJECT_PO'
      )
    )
  )
)`;
const requestedPurchaseTypeScope = (req) => {
  const raw = String(
    req.query?.purchaseType || req.query?.purchase_type || req.query?.storeType || req.query?.store_type || ''
  ).trim().toUpperCase();
  if (!raw) return '';
  if (['PROJECT_PO', 'PROJECT', 'PROJECTPO', 'PROJECT_STORE'].includes(raw)) return 'PROJECT_PO';
  if (['REGULAR_PO', 'REGULAR', 'REGULARPO', 'REGULAR_STORE'].includes(raw)) return 'REGULAR_PO';
  if (raw === 'CONSUMABLES' || raw === 'CONSUMABLES_STORE') return 'CONSUMABLES';
  return raw;
};
const indentSourceRequirementNumber = (row) => String(
  row?.source_production_requirement_number ||
  row?.payload?.sourceProductionRequirementNumber ||
  (['productionRequirement', 'productionProjectRequirement'].includes(String(row?.payload?.sourceType || ''))
    ? row?.payload?.requirementNumber || ''
    : '')
).trim();
const isProjectIndentRow = async (db, row) => {
  const stored = String(row?.purchase_type || row?.payload?.purchaseType || '').trim().toUpperCase();
  if (stored) return stored === 'PROJECT_PO';
  if (String(row?.payload?.sourceType || '') === 'productionProjectRequirement') return true;
  const sourceRef = indentSourceRequirementNumber(row);
  if (!sourceRef || !db) return false;
  const result = await db.query('SELECT purchase_type FROM production_requirements WHERE requirement_number=$1', [sourceRef]);
  return String(result.rows[0]?.purchase_type || '').toUpperCase() === 'PROJECT_PO';
};
const validate = (kind, payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw bad(`${kind} data is required.`);
  const d = definition(kind); const id = idOf(d, payload);
  if (!id || id.length > 100 || !/^[A-Za-z0-9._/-]+$/.test(id)) throw bad(`A valid ${d.key} is required.`);
  if (Buffer.byteLength(JSON.stringify(payload)) > 8 * 1024 * 1024) throw Object.assign(new Error('Record exceeds the 8 MB limit.'), { status: 413 });
  if (kind === 'purchaseIndent') {
    if (!Array.isArray(payload.items) || !payload.items.length) throw bad('A Purchase Indent must contain at least one material.');
    if (payload.items.some((item) => !String(item?.materialName || '').trim() || !(Number(item?.purchaseQty) > 0))) throw bad('Every Purchase Indent line must have a material name and positive purchase quantity.');
    if (payload.purchaseType && !['REGULAR_PO', 'PROJECT_PO', 'CONSUMABLES'].includes(String(payload.purchaseType))) {
      throw bad('Purchase Indent has an unsupported Purchase Type.');
    }
  }
  if (kind === 'vendorEnquiry' && (!Array.isArray(payload.items) || !payload.items.length || !String(payload.prNumber || payload.indentNumber || '').trim())) throw bad('Vendor Enquiry must reference an indent or purchase request and contain material lines.');
  if (kind === 'vendorQuotation' && (!String(payload.enquiryNumber || '').trim() || !String(payload.vendorName || '').trim() || !Array.isArray(payload.items) || !payload.items.length)) throw bad('Vendor Quotation requires an enquiry, vendor and item lines.');
  return id;
};
const itemIdentityMatches = (candidate, item) => {
  const candidateCode = String(candidate?.materialCode || candidate?.itemCode || '').trim().toLowerCase();
  const itemCode = String(item?.materialCode || item?.itemCode || '').trim().toLowerCase();
  if (candidateCode && itemCode) return candidateCode === itemCode;
  const candidateName = String(candidate?.materialName || candidate?.partName || '').trim().toLowerCase();
  const itemName = String(item?.materialName || item?.partName || '').trim().toLowerCase();
  return Boolean(candidateName && itemName && candidateName === itemName);
};
const sourceLineForItem = (item, itemIndex, sourceItems) => {
  const explicit = Number(item?.sourceLineNumber || item?.indentLineNumber || 0);
  if (Number.isInteger(explicit) && explicit > 0 && explicit <= sourceItems.length) {
    const source = sourceItems[explicit - 1].payload || sourceItems[explicit - 1];
    return itemIdentityMatches(source, item) ? explicit : 0;
  }
  if (sourceItems[itemIndex] && itemIdentityMatches(sourceItems[itemIndex].payload || sourceItems[itemIndex], item)) return itemIndex + 1;
  const matches = sourceItems
    .map((source, index) => ({ source, index }))
    .filter(({ source }) => itemIdentityMatches(source.payload || source, item));
  return matches.length === 1 ? matches[0].index + 1 : 0;
};
const enquiryLineForItem = (item, itemIndex, enquiryItems) => {
  const sourceLine = Number(item?.sourceLineNumber || item?.indentLineNumber || 0);
  if (Number.isInteger(sourceLine) && sourceLine > 0) {
    const matchIndex = enquiryItems.findIndex((entry) =>
      Number(entry?.sourceLineNumber || entry?.indentLineNumber || 0) === sourceLine
      && itemIdentityMatches(entry, item)
    );
    if (matchIndex >= 0) return matchIndex + 1;
  }
  return sourceLineForItem(item, itemIndex, enquiryItems);
};
const allocationQuantity = (item) => {
  for (const candidate of [item?.allocatedQty, item?.shortageQty, item?.requiredQty, item?.purchaseQty]) {
    const quantity = Number(candidate);
    if (Number.isFinite(quantity) && quantity > 0) return quantity;
  }
  return 0;
};
const syncPurchaseIndentItems = async (client, indentNumber, items) => {
  const sourceItems = Array.isArray(items) ? items : [];
  const current = await client.query(
    'SELECT line_number,payload FROM purchase_indent_items WHERE indent_number=$1 ORDER BY line_number FOR UPDATE',
    [indentNumber]
  );
  const unchanged = current.rowCount === sourceItems.length && current.rows.every((row, index) =>
    Number(row.line_number) === index + 1 && canonical(row.payload) === canonical(sourceItems[index]));
  if (unchanged) return;
  if (current.rowCount) {
    const linked = await client.query('SELECT 1 FROM vendor_enquiries WHERE indent_number=$1 LIMIT 1', [indentNumber]);
    if (linked.rowCount) throw conflict('Purchase Indent material lines cannot be changed after a Vendor Enquiry has been created.');
  }
  await client.query('DELETE FROM purchase_indent_items WHERE indent_number=$1', [indentNumber]);
  for (let index = 0; index < sourceItems.length; index += 1) {
    const item = sourceItems[index] || {};
    const quantity = Number(item.purchaseQty);
    await client.query(
      `INSERT INTO purchase_indent_items(indent_number,line_number,material_code,material_name,unit,required_qty,payload)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [indentNumber, index + 1, String(item.materialCode || item.itemCode || ''), String(item.materialName || item.partName || ''),
        String(item.unit || ''), Number.isFinite(quantity) && quantity > 0 ? quantity : 0, JSON.stringify(item)]
    );
  }
};
const loadPurchaseIndentItems = async (client, indent) => {
  await syncPurchaseIndentItems(client, indent.indent_number, indent.payload?.items || []);
  const result = await client.query(
    'SELECT indent_number,line_number,material_code,material_name,unit,required_qty,payload FROM purchase_indent_items WHERE indent_number=$1 ORDER BY line_number FOR UPDATE',
    [indent.indent_number]
  );
  return result.rows;
};
const existingIndentAllocationTotals = async (client, indentNumber, sourceItems, excludedEnquiryNumber = null) => {
  const enquiries = await client.query(
    `SELECT enquiry_number,status,payload FROM vendor_enquiries
     WHERE indent_number=$1 AND deleted_at IS NULL AND status <> 'Cancelled'
       AND ($2::text IS NULL OR enquiry_number<>$2)
     ORDER BY created_at,enquiry_number`,
    [indentNumber, excludedEnquiryNumber]
  );
  const rejectedQuotes = enquiries.rowCount
    ? await client.query(
        `SELECT enquiry_number
         FROM vendor_quotations
         WHERE enquiry_number=ANY($1::text[]) AND deleted_at IS NULL
         GROUP BY enquiry_number
         HAVING bool_and(lower(status)='rejected')`,
        [enquiries.rows.map((row) => row.enquiry_number)]
      )
    : { rows: [] };
  const rejectedEnquiries = new Set(rejectedQuotes.rows.map((row) => row.enquiry_number));
  const outgoingTransfers = await client.query(
    `SELECT transfer.source_enquiry_number,transfer.source_line_number,
            SUM(transfer.transferred_qty)::numeric AS transferred_qty
     FROM vendor_enquiry_allocation_transfers transfer
     JOIN vendor_enquiries followup
       ON followup.enquiry_number=transfer.followup_enquiry_number
     WHERE transfer.indent_number=$1
       AND followup.deleted_at IS NULL
       AND followup.status <> 'Cancelled'
     GROUP BY transfer.source_enquiry_number,transfer.source_line_number`,
    [indentNumber]
  );
  const transferByEnquiryLine = new Map(outgoingTransfers.rows.map((row) => [
    `${row.source_enquiry_number}:${row.source_line_number}`,
    Number(row.transferred_qty) || 0
  ]));
  const totals = new Array(sourceItems.length).fill(0);
  for (const enquiry of enquiries.rows) {
    if (['cancelled', 'canceled', 'rejected'].includes(String(enquiry.status || '').trim().toLowerCase()) ||
        rejectedEnquiries.has(enquiry.enquiry_number)) continue;
    const lines = Array.isArray(enquiry.payload?.items) ? enquiry.payload.items : [];
    for (let index = 0; index < lines.length; index += 1) {
      const quantity = allocationQuantity(lines[index]);
      if (quantity <= 0) continue;
      const lineNumber = sourceLineForItem(lines[index], index, sourceItems);
      if (!lineNumber) {
        throw conflict(`Existing Vendor Enquiry ${enquiry.enquiry_number} has a material that cannot be matched safely to Purchase Indent ${indentNumber}; reconcile it before allocating more.`);
      }
      const transferred = transferByEnquiryLine.get(`${enquiry.enquiry_number}:${lineNumber}`) || 0;
      if (transferred > quantity + 0.00005) {
        throw conflict(`Follow-up Vendor Enquiry transfers exceed the allocation on ${enquiry.enquiry_number}, line ${lineNumber}.`);
      }
      totals[lineNumber - 1] += Math.max(0, quantity - transferred);
    }
  }
  return totals;
};
const enquiryItemFromAllocation = (source, allocatedQty, enquiryQty = allocatedQty) => {
  const sourcePayload = source.payload || {};
  const materialName = source.material_name || sourcePayload.materialName || sourcePayload.partName || '';
  const materialCode = source.material_code || sourcePayload.materialCode || sourcePayload.itemCode || '';
  const sourceRequiredQty = Number(source.required_qty || sourcePayload.purchaseQty || 0);
  return {
    ...sourcePayload,
    materialCode,
    materialName,
    unit: source.unit || sourcePayload.unit || '',
    sourceLineNumber: Number(source.line_number),
    sourceRequiredQty,
    enquiryQty,
    allocatedQty,
    purchaseQty: allocatedQty,
    requiredQty: enquiryQty,
    shortageQty: enquiryQty
  };
};
const reserveProcurementNumber = async (client, kind) => {
  const d = definition(kind);
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`procurement-sequence:${d.sequence}`]);
  const stored = await client.query('SELECT last_number FROM procurement_sequences WHERE sequence_key=$1 FOR UPDATE', [d.sequence]);
  const maximum = await client.query(`SELECT COALESCE(max((regexp_match(${d.id},'([0-9]+)$'))[1]::bigint),0) AS n FROM ${d.table}`);
  const next = Math.max(Number(stored.rows[0]?.last_number || 0), Number(maximum.rows[0]?.n || 0)) + 1;
  await client.query(
    'INSERT INTO procurement_sequences(sequence_key,last_number,updated_at) VALUES($1,$2,now()) ON CONFLICT(sequence_key) DO UPDATE SET last_number=EXCLUDED.last_number,updated_at=now()',
    [d.sequence, next]
  );
  return `${d.prefix}-${String(next).padStart(6, '0')}`;
};
const prepareVendorEnquiryGroups = (groups, sourceItems) => {
  if (!Array.isArray(groups) || groups.length === 0 || groups.length > 100) throw bad('Select at least one vendor.');
  if (!sourceItems.length) throw bad('The Purchase Indent has no material lines to enquire about.');
  const usedVendors = new Set();
  const prepared = groups.map((group) => {
    const vendor = group?.vendor || {};
    const vendorName = String(vendor.name || vendor.vendorName || '').trim();
    const vendorId = String(vendor.vendorId || vendor.vendorMasterId || vendor.seq || '').trim();
    if (!vendorName) throw bad('Every Vendor Enquiry requires a vendor name.');
    const vendorKey = vendorId ? `id:${vendorId.toLowerCase()}` : `name:${vendorName.toLowerCase()}`;
    if (usedVendors.has(vendorKey)) throw bad(`Vendor ${vendorName} appears more than once in this enquiry batch.`);
    usedVendors.add(vendorKey);
    const requestedLines = Array.isArray(group.allocations) ? group.allocations : sourceItems.map((source) => ({ sourceLineNumber: Number(source.line_number) }));
    if (!requestedLines.length) throw bad(`Select at least one material for ${vendorName}.`);
    const seenLines = new Set();
    const allocations = requestedLines.map((line) => {
      const sourceLineNumber = Number(line?.sourceLineNumber || line?.indentLineNumber || 0);
      const source = sourceItems[sourceLineNumber - 1];
      if (!source || Number(source.line_number) !== sourceLineNumber) throw bad(`Select a valid Purchase Indent line for ${vendorName}.`);
      if (seenLines.has(sourceLineNumber)) throw bad(`Purchase Indent line ${sourceLineNumber} is selected more than once for ${vendorName}.`);
      seenLines.add(sourceLineNumber);
      const sourceRequiredQty = Number(source.required_qty);
      const enquiryQty = Number(line.enquiryQty ?? line.enquiryQuantity ?? line.quantity ?? line.allocatedQty ?? sourceRequiredQty);
      if (!Number.isFinite(sourceRequiredQty) || sourceRequiredQty <= 0) throw bad(`Purchase Indent line ${sourceLineNumber} must have a positive required quantity.`);
      if (!Number.isFinite(enquiryQty) || enquiryQty <= 0) throw bad(`Enquiry quantity for Purchase Indent line ${sourceLineNumber} and ${vendorName} must be a positive number.`);
      return { sourceLineNumber, allocatedQty: sourceRequiredQty, enquiryQty, item: enquiryItemFromAllocation(source, sourceRequiredQty, enquiryQty) };
    });
    return {
      vendor: {
        vendorId,
        name: vendorName,
        contact: String(vendor.contact || vendor.contactPerson || '').trim(),
        email: String(vendor.email || '').trim(),
        phone: String(vendor.phone || '').trim(),
        status: 'Invited'
      },
      allocations,
      termsAndConditions: String(group.termsAndConditions || '').trim(),
      remarks: String(group.remarks || '').trim(),
      validUntil: String(group.validUntil || '').trim()
    };
  });
  return prepared;
};
const assertVendorMaterialPairsNotEnquired = async (client, indentNumber, groups, excludedEnquiryNumber = null) => {
  const existing = await client.query(
    `SELECT enquiry_number,status,payload FROM vendor_enquiries
     WHERE indent_number=$1 AND deleted_at IS NULL AND status <> 'Cancelled'
       AND ($2::text IS NULL OR enquiry_number<>$2) FOR UPDATE`,
    [indentNumber, excludedEnquiryNumber]
  );
  const quotationStatuses = existing.rowCount
    ? await client.query(
        `SELECT enquiry_number,array_agg(status ORDER BY quotation_number) AS statuses
         FROM vendor_quotations
         WHERE enquiry_number=ANY($1::text[]) AND deleted_at IS NULL
         GROUP BY enquiry_number`,
        [existing.rows.map((row) => row.enquiry_number)]
      )
    : { rows: [] };
  const statusesByEnquiry = new Map(quotationStatuses.rows.map((row) => [row.enquiry_number, row.statuses || []]));
  const covered = new Set();
  const addCovered = (vendorId, vendorName, lineNumber) => {
    const line = Number(lineNumber);
    for (const identity of [vendorId, vendorName]) {
      const normalized = String(identity || '').trim().toLowerCase();
      if (normalized) covered.add(`${normalized}::${line}`);
    }
  };
  for (const row of existing.rows) {
    if (['cancelled', 'canceled', 'rejected'].includes(String(row.status || '').trim().toLowerCase())) continue;
    const enquiryNumber = String(row.enquiry_number || '');
    const statuses = statusesByEnquiry.get(enquiryNumber) || [];
    if (statuses.length && statuses.every((status) => String(status).trim().toLowerCase() === 'rejected')) continue;
    const entry = (Array.isArray(row.payload?.vendors) ? row.payload.vendors : [])[0] || {};
    const vendorId = row.vendor_id || row.payload?.vendorId || entry.vendorId || entry.vendorMasterId || entry.seq;
    const vendorName = row.vendor_name || row.payload?.vendorName || entry.name || entry.vendorName;
    for (const item of Array.isArray(row.payload?.items) ? row.payload.items : []) {
      addCovered(vendorId, vendorName, item.sourceLineNumber || item.indentLineNumber);
    }
  }
  for (const group of groups) {
    const vendorId = group.vendor.vendorId || group.vendor.vendorMasterId || group.vendor.seq || '';
    const vendorName = group.vendor.name || group.vendor.vendorName || '';
    for (const allocation of group.allocations) {
      const line = Number(allocation.sourceLineNumber);
      const keys = [vendorId, vendorName].map((value) => `${String(value || '').trim().toLowerCase()}::${line}`);
      if (keys.some((key) => covered.has(key))) {
        throw conflict(`An active Vendor Enquiry already covers Purchase Indent line ${line} for ${vendorName}. Select an uncovered material or another vendor.`);
      }
      addCovered(vendorId, vendorName, line);
    }
  }
};
const validateVendorEnquiryQuotation = (enquiry, quote) => {
  const enquiryItems = Array.isArray(enquiry.payload?.items) ? enquiry.payload.items : [];
  const quoteItems = Array.isArray(quote.items) ? quote.items : [];
  if (!enquiryItems.length || !quoteItems.length) throw bad('Vendor Quotation must contain items from its Vendor Enquiry.');
  const enquiryVendors = Array.isArray(enquiry.payload?.vendors) ? enquiry.payload.vendors : [];
  if (enquiryVendors.length) {
    const vendorId = String(quote.vendorId || '').trim().toLowerCase();
    const vendorName = String(quote.vendorName || '').trim().toLowerCase();
    const permitted = enquiryVendors.some((entry) => {
      const expectedId = String(entry?.vendorId || entry?.vendorMasterId || entry?.seq || '').trim().toLowerCase();
      const expectedName = String(entry?.name || entry?.vendorName || entry || '').trim().toLowerCase();
      if (vendorId && expectedId) return vendorId === expectedId;
      return Boolean(vendorName && expectedName === vendorName);
    });
    if (!permitted) throw bad('Vendor Quotation vendor must match a vendor invited on this Vendor Enquiry.');
  }
  const seenLines = new Set();
  for (let index = 0; index < quoteItems.length; index += 1) {
    const item = quoteItems[index];
    const sourceLineNumber = enquiryLineForItem(item, index, enquiryItems);
    const quantity = Number(item.quotedQty ?? item.requiredQty);
    if (!sourceLineNumber || !Number.isFinite(quantity) || quantity <= 0) {
      throw bad(`Vendor Quotation item ${index + 1} must match a selected Vendor Enquiry material and have a positive quantity.`);
    }
    if (seenLines.has(sourceLineNumber)) throw bad(`Vendor Quotation contains a duplicate material from Vendor Enquiry line ${sourceLineNumber}.`);
    seenLines.add(sourceLineNumber);
    const enquiryQty = Number(enquiryItems[sourceLineNumber - 1]?.enquiryQty ?? enquiryItems[sourceLineNumber - 1]?.requiredQty);
    if (Math.abs(quantity - enquiryQty) > 0.00005) {
      throw conflict(`Vendor Quotation line ${index + 1} must use the ${enquiryQty} quantity requested from this vendor on enquiry line ${sourceLineNumber}.`);
    }
  }
};
const view = (row, d) => ({
  ...(d.table === 'purchase_indents' ? withoutIndentDeliveryDate(row.payload) : row.payload),
  ...(d.table === 'purchase_indents' ? {
    purchaseType: effectiveIndentPurchaseType(row),
    sourceProductionRequirementNumber: row.source_production_requirement_number || row.payload.sourceProductionRequirementNumber || ''
  } : {}),
  ...(d.table === 'vendor_quotations' ? {
    activeRevisionNumber: Number(row.active_revision_number || 0),
    submittedAt: row.created_at?.toISOString?.() || row.created_at || row.payload.createdAt || '',
    createdBy: row.created_by || ''
  } : {}),
  ...(d.table === 'purchase_orders' ? {
    quotationRevisionNumber: Number(row.quotation_revision_number || 0)
  } : {}),
  recordVersion: Number(row.version),
  version: Number(row.version),
  updatedAt: row.updated_at?.toISOString?.() || row.payload.updatedAt
});
const readRecord = async (db, d, id, lock = false) => {
  const result = await db.query(`SELECT * FROM ${d.table} WHERE ${d.id}=$1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return result.rows[0] || null;
};
const audit = (client, req, kind, id, action, before, after, reason = '') => client.query(
  `INSERT INTO procurement_record_audit(entity_type,record_id,actor_id,actor_email,actor_role,action,reason,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
  [kind, id, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))]
);
const writeVendorQuotationNotification = async (client, req, quotation, event, revisionNumber = Number(quotation.activeRevisionNumber || quotation.revisionNumber || 0)) => {
  const submitted = event === 'submitted';
  const revisionSubmitted = event === 'revision_submitted';
  const purchaseReceived = event === 'purchase_received';
  const approved = event === 'approved';
  const pendingApproval = submitted || revisionSubmitted;
  const targetDepartment = pendingApproval ? 'Admin' : 'Purchase Department';
  const statusLabel = approved ? 'approved' : 'rejected';
  const title = submitted
    ? 'Vendor Quotation Awaiting Approval'
    : revisionSubmitted
      ? 'Vendor Quotation Revision Awaiting Approval'
      : purchaseReceived
        ? 'New Vendor Quotation Received'
        : `Vendor Quotation ${approved ? 'Approved' : 'Rejected'}`;
  const detail = submitted || revisionSubmitted || purchaseReceived
    ? `Vendor ${quotation.vendorName} submitted Vendor Quotation ${quotation.quotationNumber}${revisionNumber ? ` Revision ${String(revisionNumber).padStart(2, '0')}` : ''}. Admin approval is required. Enquiry ${quotation.enquiryNumber || ''}; Purchase Indent ${quotation.indentNumber || ''}.`
    : `Vendor Quotation ${quotation.quotationNumber}${revisionNumber ? ` Revision ${String(revisionNumber).padStart(2, '0')}` : ''} for ${quotation.vendorName} was ${statusLabel}. Enquiry ${quotation.enquiryNumber || ''}; Purchase Indent ${quotation.indentNumber || ''}.${quotation.rejectionReason ? ` Reason: ${quotation.rejectionReason}` : ''}`;
  const navigationPath = submitted || revisionSubmitted
    ? `/vendor-quotations/review/${encodeURIComponent(quotation.quotationNumber)}${revisionNumber ? `?revision=${revisionNumber}` : ''}`
    : `/vendor-quotations?quotation=${encodeURIComponent(quotation.quotationNumber)}`;
  const decisionNotificationType = revisionNumber > 0
    ? `vendor_quotation_revision_${event}`
    : `vendor_quotation_${event}`;
  const type = submitted ? 'vendor_quotation_pending_approval'
    : revisionSubmitted ? 'vendor_quotation_revision_pending_approval'
      : purchaseReceived ? 'vendor_quotation_received' : decisionNotificationType;
  await notifyEvent(client, req, {
    eventKey: `vendor-quotation-${event}:${quotation.quotationNumber}:${revisionNumber}`,
    targetDepartment,
    targetPermission: pendingApproval ? 'purchase_request.approve' : null,
    sourceDepartment: 'Purchase Department',
    type,
    category: pendingApproval || approved || !purchaseReceived ? 'approvals' : 'requests',
    severity: approved ? 'success' : (!approved && !pendingApproval && !purchaseReceived ? 'danger' : (pendingApproval ? 'warning' : 'info')),
    title,
    message: detail,
    referenceId: quotation.quotationNumber,
    documentType: 'Vendor Quotation',
    documentNumber: quotation.quotationNumber,
    action: approved ? 'Convert approved quotation to Purchase Order' : (pendingApproval ? 'Review and approve Vendor Quotation' : (purchaseReceived ? 'Review Vendor Quotation' : 'Review Vendor Quotation decision')),
    actionRequired: pendingApproval ? 'Approve or reject Vendor Quotation' : (approved ? 'Create Purchase Order' : ''),
    navigationPath,
    metadata: { quotationNumber: quotation.quotationNumber, revisionNumber, vendorName: quotation.vendorName, enquiryNumber: quotation.enquiryNumber || '', indentNumber: quotation.indentNumber || '', statusLabel, rejectionReason: quotation.rejectionReason || '' }
  });
};
const writeProjectPoPurchaseIndentApprovedNotification = async (client, req, indent, row) => {
  const indentNumber = String(indent.indentNumber || row?.indent_number || '').trim();
  const projectId = String(indent.projectId || row?.project_id || '').trim() || '—';
  const salesOrderNumber = String(indent.soNumber || row?.so_number || '').trim() || '—';
  const customerName = String(indent.customer || indent.customerName || '').trim() || '—';
  const approvalDate = String(indent.adminApprovedAt || '').trim() || '—';
  const message = `Project Purchase Indent ${indentNumber} for Project ${projectId} has been approved by Admin. You can now proceed with Vendor Enquiry. Sales Order: ${salesOrderNumber}. Customer: ${customerName}. Approval Status: Approved by Admin. Approval Date: ${approvalDate}.`;
  await notifyEvent(client, req, {
    eventKey: `project-po-purchase-indent-approved:${indentNumber}`,
    targetDepartment: 'Purchase Department',
    targetRoleKeys: ['purchase_manager', 'purchase_employee', 'admin'],
    sourceDepartment: 'Admin',
    type: 'project_po_purchase_indent_approved',
    category: 'approvals',
    severity: 'success',
    title: 'Project PO Purchase Indent Approved – Vendor Enquiry Required',
    message,
    referenceId: indentNumber,
    documentType: 'Project PO Purchase Indent',
    documentNumber: indentNumber,
    action: 'Proceed with Vendor Enquiry',
    actionRequired: 'Create Vendor Enquiry for the approved Purchase Indent',
    navigationPath: `/store/project/purchase-indents?indent=${encodeURIComponent(indentNumber)}`,
    metadata: { indentNumber, projectId, salesOrderNumber, customerName, approvalDate }
  });
};
const writeQuotationRevisionEvent = (client, req, {
  quotationNumber,
  revisionNumber,
  eventType,
  reason = '',
  purchaseRemarks = '',
  rejectionReason = '',
  eventKey
}) => client.query(
  `INSERT INTO vendor_quotation_revision_events
     (quotation_number,revision_number,event_type,actor_id,actor_email,actor_name,actor_department,
      actor_role,reason,purchase_remarks,rejection_reason,event_key)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
   ON CONFLICT (event_key) DO NOTHING`,
  [
    quotationNumber,
    revisionNumber,
    eventType,
    req.user?.id || null,
    req.user?.email || '',
    req.user?.name || req.user?.username || req.user?.email || '',
    req.user?.department || req.user?.activeDepartment || '',
    req.user?.role || req.user?.roleKey || '',
    reason,
    purchaseRemarks,
    rejectionReason,
    eventKey
  ]
);
const linkProductionRequirementIndent = async (client, req, indent) => {
  if (indent.sourceType !== 'productionRequirement') return;
  const requirementNumber = String(indent.requirementNumber || '').trim();
  if (!requirementNumber) throw bad('A Production Requirement reference is required for this Purchase Indent.');

  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`production-requirement-indent:${requirementNumber}`]);
  const result = await client.query(
    'SELECT * FROM production_requirements WHERE requirement_number=$1 AND deleted_at IS NULL FOR UPDATE',
    [requirementNumber]
  );
  const current = result.rows[0];
  if (!current) throw conflict(`Production Requirement ${requirementNumber} is unavailable in PostgreSQL.`);
  const purchaseType = String(current.purchase_type || current.payload?.purchaseType || 'REGULAR_PO');
  if (purchaseType === 'PROJECT_PO') {
    throw conflict(`Project PO requirement ${requirementNumber} must be converted through the Purchase Project Requirements workflow.`);
  }
  if (String(indent.purchaseType || purchaseType) !== purchaseType) {
    throw conflict(`Purchase Indent type must match Production Requirement ${requirementNumber}.`);
  }
  if (!['Shortage Identified', 'Purchase Required'].includes(String(current.status))) {
    throw conflict(`Production Requirement ${requirementNumber} must have an approved Store shortage review before raising an indent.`);
  }

  const currentPayload = current.payload || {};
  const lineRows = await client.query(
    `SELECT line_number,required_qty,available_qty,shortage_qty,unit,item_part_no,material_code,hsn_code,
            material_description,payload
       FROM production_requirement_items WHERE requirement_number=$1 ORDER BY line_number`,
    [requirementNumber]
  );
  const requirementLines = new Map(lineRows.rows.map((row) => {
    const line = row.payload?.payload || row.payload || {};
    return [String(line.lineId || ''), { ...line, _sourceRow: row }];
  }).filter(([lineId]) => lineId));
  const reviewLines = currentPayload.storeReview?.lines || {};
  const existingIndents = await client.query(
    `SELECT status,payload FROM purchase_indents
     WHERE deleted_at IS NULL AND payload->>'sourceType'='productionRequirement'
       AND payload->>'requirementNumber'=$1 AND indent_number<>$2 FOR UPDATE`,
    [requirementNumber, String(indent.indentNumber)]
  );
  const indentedByLine = new Map();
  const lineIdFor = (line) => {
    if (line.lineId && requirementLines.has(String(line.lineId))) return String(line.lineId);
    const code = String(line.materialCode || line.itemCode || '').trim().toLowerCase();
    if (!code) return '';
    for (const [lineId, item] of requirementLines) {
      if (String(item.itemCode || item.materialCode || '').trim().toLowerCase() === code) return lineId;
    }
    return '';
  };
  for (const row of existingIndents.rows) {
    if (String(row.status).toLowerCase() === 'cancelled') continue;
    for (const line of row.payload?.items || []) {
      const lineId = lineIdFor(line);
      if (lineId) indentedByLine.set(lineId, (indentedByLine.get(lineId) || 0) + Number(line.purchaseQty || 0));
    }
  }

  const requestedLines = new Set();
  const authoritativeIndentLines = [];
  for (const line of indent.items || []) {
    const lineId = String(line.lineId || '');
    const requirementLine = requirementLines.get(lineId);
    const shortage = Number(reviewLines[lineId]?.shortageQty);
    const requested = Number(line.purchaseQty);
    if (!requirementLine || !Number.isFinite(shortage) || shortage <= 0 || !Number.isFinite(requested) || requested <= 0) {
      throw conflict('Purchase Indent lines must reference a reviewed Production Requirement shortage.');
    }
    if (requestedLines.has(lineId)) throw conflict('A Production Requirement line can appear only once in a Purchase Indent.');
    requestedLines.add(lineId);
    if ((indentedByLine.get(lineId) || 0) + requested > shortage + 0.00005) {
      throw conflict(`Purchase Indent quantity exceeds the remaining shortage for line ${lineId}.`);
    }
    const stored = requirementLine._sourceRow;
    const itemPartNo = String(stored.item_part_no || requirementLine.itemPartNo || requirementLine.itemCode || '').trim();
    const materialCode = String(stored.material_code || requirementLine.itemCode || itemPartNo).trim();
    const materialDescription = String(stored.material_description || requirementLine.materialDescription || requirementLine.description || requirementLine.itemName || '').trim();
    const requiredQty = Number(stored.required_qty ?? requirementLine.quantity ?? requirementLine.requiredQty) || 0;
    const availableQty = Number(reviewLines[lineId]?.availableQty ?? stored.available_qty) || 0;
    authoritativeIndentLines.push({
      ...requirementLine,
      _sourceRow: undefined,
      lineId,
      itemPartNo,
      sourceRequirementLineId: String(requirementLine.lineId || lineId),
      sourceRequirementNumber: requirementNumber,
      itemCode: materialCode,
      materialCode,
      materialDescription,
      materialName: materialDescription || itemPartNo,
      description: String(requirementLine.description || materialDescription).trim(),
      hsnCode: String(stored.hsn_code ?? requirementLine.hsnCode ?? requirementLine.hsn_code ?? '').trim(),
      specification: String(requirementLine.specification || requirementLine.gradeSpec || '').trim(),
      gradeSpec: String(requirementLine.gradeSpec || requirementLine.specification || '').trim(),
      size: String(requirementLine.size || '').trim(),
      purpose: String(requirementLine.purpose || '').trim(),
      unit: String(stored.unit || requirementLine.unit || line.unit || 'Nos'),
      requiredQty,
      orderedQty: requiredQty,
      availableQty,
      shortageQty: shortage,
      purchaseQty: requested,
      requiredDate: String(line.requiredDate || requirementLine.requiredDate || indent.requiredDate || ''),
      source: 'Production Requirement Shortage'
    });
  }
  if (!requestedLines.size) throw bad('A Production Requirement Purchase Indent must contain reviewed shortage lines.');
  indent.items = authoritativeIndentLines;

  const now = new Date().toISOString();
  const nextPayload = {
    ...currentPayload,
    indentNumbers: Array.from(new Set([...(currentPayload.indentNumbers || []), String(indent.indentNumber)])),
    status: 'Purchase Required',
    updatedAt: now,
    history: [
      ...(currentPayload.history || []),
      { action: 'Purchase Indent created', details: `Indent ${indent.indentNumber}`, user: String(req.user?.email || ''), at: now }
    ]
  };
  await client.query(
    `UPDATE production_requirements
     SET status='Purchase Required',payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3
     WHERE requirement_number=$1`,
    [requirementNumber, JSON.stringify(nextPayload), String(req.user?.email || '')]
  );
  await writeAudit(client, req, {
    table: 'erp_audit_log',
    idColumn: 'record_id',
    id: requirementNumber,
    action: 'PURCHASE_INDENT_CREATED',
    before: currentPayload,
    after: nextPayload,
    module: 'production_requirements'
  });
};
const authorizePurchaseOrder = (req) => authorize(req, ['purchase.order']);
const authorizePurchaseOrderRead = (req) => authorize(req, ['purchase.order', 'purchase.order.receipt.view']);
const poView = (row) => ({
  ...row.payload,
  quotationRevisionNumber: Number(row.quotation_revision_number || 0),
  version: Number(row.version),
  recordVersion: Number(row.version),
  updatedAt: row.updated_at?.toISOString?.() || row.payload?.updatedAt
});
const zeroedPurchaseOrderProgress = (row) => {
  const payload = row.payload || {};
  const items = Array.isArray(payload.payload?.items) ? payload.payload.items
    : Array.isArray(payload.items) ? payload.items : [];
  const lines = items.map((item) => {
    const rawOrdered = Number(item.quantity ?? item.orderedQty ?? item.qty);
    const orderedQty = Number.isFinite(rawOrdered) ? Math.max(0, rawOrdered) : 0;
    return {
      materialCode: String(item.itemCode || item.materialCode || ''),
      materialName: String(item.itemName || item.materialName || '-'),
      unit: String(item.unit || 'Nos'),
      orderedQty,
      receivedQty: 0,
      originalReceivedQty: 0,
      replacementReceivedQty: 0,
      inspectedQty: 0,
      acceptedQty: 0,
      creditedAcceptedQty: 0,
      rejectedQty: 0,
      inventoryPostedQty: 0,
      invoicedQty: 0,
      pendingQty: orderedQty,
      qcPendingQty: 0,
      openRejectedQty: 0,
      pendingReplacementQty: 0,
      pendingAcceptedQty: 0,
      pendingInvoiceQty: 0
    };
  });
  const ordered = lines.reduce((total, line) => total + line.orderedQty, 0);
  const status = String(row.status || payload.status || '');
  return {
    ordered,
    received: 0,
    pending: ordered,
    inspected: 0,
    qcPending: 0,
    accepted: 0,
    rejected: 0,
    inventoryPosted: 0,
    invoiced: 0,
    receiptCount: 0,
    inspectionCount: 0,
    invoiceCount: 0,
    computedStatus: status || (ordered > 0 ? 'Awaiting Delivery' : 'Draft'),
    status,
    fulfillmentStatus: status || (ordered > 0 ? 'Awaiting Delivery' : 'Draft'),
    lines
  };
};
const poViewWithProgress = async (row, db) => {
  const indentResult = row.indent_number
    ? await db.query('SELECT purchase_type,project_id,so_number,payload FROM purchase_indents WHERE indent_number=$1 AND deleted_at IS NULL', [row.indent_number])
    : { rows: [] };
  const indent = indentResult.rows[0];
  const nestedDetails = row.payload?.payload?.poDetails || {};
  const storeDestination = String(row.payload?.poDetails?.storeDestination || row.payload?.storeDestination ||
    nestedDetails.storeDestination || row.payload?.payload?.storeDestination || '').toUpperCase();
  const rawPurchaseType = String(row.payload?.payload?.poDetails?.purchaseType || row.payload?.payload?.purchaseType ||
    row.payload?.purchaseType || row.payload?.poDetails?.purchaseType ||
    indent?.purchase_type || indent?.payload?.purchaseType ||
    (indent?.payload?.sourceType === 'productionProjectRequirement' ? 'PROJECT_PO' :
      indent?.payload?.sourceConsumablesRequestId ? 'CONSUMABLES' :
        storeDestination === 'PROJECT_STORE' ? 'PROJECT_PO' :
          storeDestination === 'CONSUMABLES_STORE' ? 'CONSUMABLES' : 'REGULAR_PO')).toUpperCase();
  let progress;
  try {
    const measured = await measurePurchaseOrder(db, row);
    progress = {
      ...measured.progress,
      computedStatus: measured.status || measured.progress.status || row.status || ''
    };
  } catch (error) {
    console.warn(`Could not reconcile Purchase Order ${row.po_number} for its API response:`, error);
    progress = zeroedPurchaseOrderProgress(row);
  }
  if (!Array.isArray(progress.lines)) progress.lines = zeroedPurchaseOrderProgress(row).lines;
  // Identity fields for awaiting-receipt lists: progress carries quantities
  // only, so resolve Project/SO/Vendor/Due from the indent FK and poDetails.
  const rawDueDate = String(row.payload?.dueDate || nestedDetails.deliveryDueDate || row.payload?.poDetails?.deliveryDueDate || '').trim();
  progress.projectId = progress.projectId || indent?.project_id || indent?.payload?.projectId ||
    nestedDetails.projectId || row.payload?.poDetails?.projectId || row.payload?.projectRef || '';
  progress.soNumber = progress.soNumber || indent?.so_number || indent?.payload?.soNumber ||
    nestedDetails.soNumber || nestedDetails.salesOrderRef || row.payload?.poDetails?.soNumber || row.payload?.soRef || '';
  progress.vendor = progress.vendor || row.vendor_name || row.payload?.vendor ||
    row.payload?.payload?.vendorDetails?.vendorName || '';
  progress.dueDate = progress.dueDate || (rawDueDate === '-' ? '' : rawDueDate);
  progress.indentNumber = progress.indentNumber || row.indent_number || nestedDetails.indentRef || '';
  return { ...poView(row), purchaseType: rawPurchaseType, progress };
};
const poAudit = (client, req, poNumber, action, before, after, reason = '') => client.query(
  `INSERT INTO purchase_order_audit(po_number,actor_id,actor_email,actor_role,action,reason,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
  [poNumber, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))]
);
const supplierInvoiceSettled = (record, advanceAdjusted = 0, advanceAdjustedINR = 0) => {
  const payload = record?.payload || {};
  const details = payload.invoiceDetails || {};
  const total = Number(payload.totals?.grandTotal) || 0;
  const paid = Number(details.amountPaid) || 0;
  if (paid + advanceAdjusted > total + 0.00005) throw bad('Payments and advance allocations cannot exceed the Supplier Invoice total.');
  const balanceDue = Math.max(0, total - paid - advanceAdjusted);
  const status = balanceDue <= 0.00005 ? 'Paid' : paid + advanceAdjusted > 0 ? 'Partial' : 'Pending';
  return {
    ...record,
    status,
    advanceAdjusted,
    advanceAdjustedINR,
    balanceDue: `₹ ${balanceDue.toFixed(2)}`,
    payload: {
      ...payload,
      invoiceDetails: { ...details, advanceAdjusted, advanceAdjustedINR, balanceDue, paymentStatus: status },
      advanceAdjustedINR,
      balanceINR: Math.max(0, (Number(payload.amountINR) || total) - (Number(payload.receivedINR) || paid) - advanceAdjustedINR)
    }
  };
};
const supplierInvoiceView = (row) => ({
  ...supplierInvoiceSettled(row.payload, Number(row.advance_adjusted) || 0, Number(row.advance_adjusted_inr) || 0),
  version: Number(row.version),
  recordVersion: Number(row.version),
  updatedAt: row.updated_at?.toISOString?.() || row.payload.updatedAt
});
const optionalReference = (value) => {
  const text = String(value || '').trim();
  return ['', '-', '—'].includes(text) ? '' : text;
};
const supplierInvoiceAudit = (client, req, number, action, before, after, reason = '') => client.query(
  `INSERT INTO supplier_invoice_audit(invoice_number,actor_id,actor_email,actor_role,action,reason,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
  [number, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))]
);
const validateSupplierInvoice = (record) => {
  if (!record || typeof record !== 'object' || Array.isArray(record) || !String(record.reference || '').trim() || !record.payload?.invoiceDetails || !record.payload?.vendorDetails) throw bad('Supplier Invoice number, invoice details and supplier details are required.');
  if (!String(record.payload.invoiceDetails.supplierInvoiceNumber || '').trim()) throw bad('Supplier Bill Number is required.');
  if (!String(record.vendor || record.payload.vendorDetails.companyName || record.payload.vendorDetails.vendorName || '').trim()) throw bad('Supplier name is required.');
  if (!Array.isArray(record.payload.items) || !record.payload.items.length) throw bad('Supplier Invoice must contain at least one item.');
  if (record.payload.items.some((item) => !(Number(item.quantity) > 0) || !(Number(item.unitPrice) >= 0))) throw bad('Supplier Invoice item quantities and prices are invalid.');
  if (Number(record.payload.invoiceDetails.amountPaid || 0) < 0 || Number(record.payload.invoiceDetails.amountPaid || 0) > Number(record.payload.totals?.grandTotal || 0) + 0.00005) throw bad('Supplier Invoice payments cannot exceed its total.');
  return String(record.reference).trim();
};

router.get('/supplier-invoices', async (req, res) => {
  authorize(req, ['purchase.supplier_invoice']);
  const result = await getPool().query('SELECT * FROM supplier_invoices WHERE deleted_at IS NULL ORDER BY created_at DESC,invoice_number');
  res.json({ records: result.rows.map(supplierInvoiceView) });
});
router.get('/supplier-invoices/:id', async (req, res) => {
  authorize(req, ['purchase.supplier_invoice']);
  const result = await getPool().query('SELECT * FROM supplier_invoices WHERE invoice_number=$1 AND deleted_at IS NULL', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: 'Supplier Invoice not found.' });
  res.json({ record: supplierInvoiceView(result.rows[0]) });
});
router.post('/supplier-invoices', async (req, res) => {
  authorize(req, ['purchase.supplier_invoice']);
  const record = req.body?.data; const number = validateSupplierInvoice(record);
  const token = String(req.body?.createToken || '').trim();
  if (!token || token.length > 200) throw bad('A valid Supplier Invoice idempotency token is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const retry = await client.query('SELECT * FROM supplier_invoices WHERE create_token=$1 FOR UPDATE', [token]);
    if (retry.rowCount) { await client.query('COMMIT'); return res.json({ record: supplierInvoiceView(retry.rows[0]), duplicate: true }); }
    const po = optionalReference(record.poRef || record.payload.invoiceDetails.poReference);
    const receiptNumber = optionalReference(record.receiptNumber);
    const vendor = String(record.vendor || record.payload.vendorDetails.companyName || record.payload.vendorDetails.vendorName).trim();
    const duplicate = await client.query('SELECT * FROM supplier_invoices WHERE invoice_number=$1 FOR UPDATE', [number]);
    let existingInvoice = duplicate.rows[0] || null;
    if (existingInvoice && (!receiptNumber || (existingInvoice.receipt_number && existingInvoice.receipt_number !== receiptNumber))) {
      throw conflict(`Supplier Invoice ${number} already exists.`);
    }
    let linkedPurchaseOrder = null;
    if (po) {
      const linkedPO = await client.query('SELECT * FROM purchase_orders WHERE po_number=$1 AND deleted_at IS NULL FOR UPDATE', [po]);
      linkedPurchaseOrder = linkedPO.rows[0] || null;
      if (!linkedPurchaseOrder) throw conflict(`Purchase Order ${po} is not present in PostgreSQL.`);
      if (String(linkedPurchaseOrder.vendor_name).trim().toLowerCase() !== vendor.toLowerCase()) {
        throw conflict(`Supplier Invoice vendor does not match Purchase Order ${po}.`);
      }
    }
    let linkedReceipt = null;
    let linkedReceiptType = 'MATERIAL';
    if (receiptNumber) {
      const receiptResult = await client.query('SELECT * FROM material_receipts WHERE receipt_number=$1 AND deleted_at IS NULL FOR UPDATE', [receiptNumber]);
      linkedReceipt = receiptResult.rows[0] || null;
      if (!linkedReceipt) {
        const projectReceipt = await client.query(
          `SELECT receipt_number,po_number,invoice_number,vendor_name,project_id,status
             FROM project_store_receipts WHERE receipt_number=$1 FOR UPDATE`, [receiptNumber]
        );
        if (projectReceipt.rowCount) {
          const row = projectReceipt.rows[0];
          const lines = await client.query(
            'SELECT item_code,material_name,unit,received_qty FROM project_store_receipt_lines WHERE receipt_number=$1 ORDER BY line_number',
            [receiptNumber]
          );
          linkedReceipt = { ...row, payload: { projectId: row.project_id, items: lines.rows.map((line) => ({ materialCode: line.item_code, materialName: line.material_name, unit: line.unit, receivedQty: Number(line.received_qty) })) } };
          linkedReceiptType = 'PROJECT_STORE';
        } else {
          const consumablesReceipt = await client.query(
            `SELECT id,inward_number,po_number,invoice_number,vendor_name,qc_status
               FROM consumables_inward_documents WHERE inward_number=$1 FOR UPDATE`, [receiptNumber]
          );
          if (consumablesReceipt.rowCount) {
            const row = consumablesReceipt.rows[0];
            const lines = await client.query(
              'SELECT item_code,unit,received_qty FROM consumables_inward_lines WHERE inward_id=$1 ORDER BY line_number', [row.id]
            );
            linkedReceipt = { receipt_number: row.inward_number, po_number: row.po_number, invoice_number: row.invoice_number,
              vendor_name: row.vendor_name, payload: { items: lines.rows.map((line) => ({ itemCode: line.item_code, unit: line.unit, receivedQty: Number(line.received_qty) })) } };
            linkedReceiptType = 'CONSUMABLES_STORE';
          }
        }
      }
      if (!linkedReceipt) throw conflict(`Material Receipt ${receiptNumber} is not present in PostgreSQL.`);
      if (linkedReceipt.po_number !== po) throw conflict(`Material Receipt ${receiptNumber} is not linked to Purchase Order ${po}.`);
      if (String(linkedReceipt.vendor_name).trim().toLowerCase() !== vendor.toLowerCase()) throw conflict(`Supplier Invoice vendor does not match Material Receipt ${receiptNumber}.`);
      if (existingInvoice && (existingInvoice.po_number !== po || String(existingInvoice.vendor_name).trim().toLowerCase() !== vendor.toLowerCase())) {
        throw conflict(`Existing Supplier Invoice ${existingInvoice.invoice_number} does not match Purchase Order ${po} and supplier ${vendor}.`);
      }
      if (existingInvoice?.receipt_number && existingInvoice.receipt_number !== receiptNumber) throw conflict(`Supplier Invoice ${existingInvoice.invoice_number} is linked to another Material Receipt.`);
      const linkedNumber = existingInvoice?.invoice_number || number;
      if (linkedReceipt.payload.supplierInvoiceNumber && linkedReceipt.payload.supplierInvoiceNumber !== linkedNumber) {
        throw conflict(`Material Receipt ${receiptNumber} already has Supplier Invoice ${linkedReceipt.payload.supplierInvoiceNumber}.`);
      }
      const receiptOwner = await client.query('SELECT invoice_number FROM supplier_invoices WHERE receipt_number=$1 AND deleted_at IS NULL AND invoice_number<>$2', [receiptNumber, linkedNumber]);
      if (receiptOwner.rowCount) throw conflict(`Material Receipt ${receiptNumber} is already billed by Supplier Invoice ${receiptOwner.rows[0].invoice_number}.`);
      const billNumber = String(record.payload.invoiceDetails.supplierInvoiceNumber || '').trim();
      const existingBillNumber = String(existingInvoice?.payload?.payload?.invoiceDetails?.supplierInvoiceNumber || '').trim();
      if (existingInvoice && existingBillNumber.toLowerCase() !== billNumber.toLowerCase()) {
        throw conflict(`Existing Supplier Invoice ${existingInvoice.invoice_number} is for a different Supplier Bill.`);
      }
      const receiptItems = linkedReceipt.payload.items || [];
      const invoiceItems = existingInvoice?.payload?.payload?.items || record.payload.items || [];
      for (const invoiceLine of invoiceItems) {
      const receiptLine = receiptItems.find((item) => String(item.materialCode || item.itemCode || '').toLowerCase() === String(invoiceLine.itemCode || invoiceLine.materialCode || '').toLowerCase() || String(item.materialName || item.itemName || '').toLowerCase() === String(invoiceLine.itemName || invoiceLine.materialName || '').toLowerCase());
        if (!receiptLine || Number(invoiceLine.quantity || 0) > Number(receiptLine.receivedQty || 0) + 1e-9) throw conflict(`Supplier Invoice quantity exceeds receipt quantity for ${invoiceLine.itemName || invoiceLine.materialName || 'an item'}.`);
      }
    }
    const billNumber = String(record.payload.invoiceDetails.supplierInvoiceNumber || '').trim();
    if (billNumber) {
      const duplicateBill = await client.query(
        "SELECT * FROM supplier_invoices WHERE deleted_at IS NULL AND lower(payload->'payload'->'invoiceDetails'->>'supplierInvoiceNumber')=lower($1) AND invoice_number<>$2 FOR UPDATE",
        [billNumber, number]
      );
      if (duplicateBill.rowCount) {
        const existingBill = duplicateBill.rows[0];
        if (!receiptNumber || existingBill.receipt_number || existingBill.po_number !== po ||
          String(existingBill.vendor_name).trim().toLowerCase() !== vendor.toLowerCase()) {
          throw conflict(`Supplier Bill ${billNumber} is already recorded on Supplier Invoice ${existingBill.invoice_number}.`);
        }
        existingInvoice = existingBill;
        const storedBillNumber = String(existingInvoice.payload?.payload?.invoiceDetails?.supplierInvoiceNumber || '').trim();
        if (storedBillNumber.toLowerCase() !== billNumber.toLowerCase()) {
          throw conflict(`Existing Supplier Invoice ${existingInvoice.invoice_number} is for a different Supplier Bill.`);
        }
      }
    }
    if (existingInvoice) {
      const linkedNumber = existingInvoice.invoice_number;
      if (!linkedReceipt) throw conflict(`Material Receipt ${receiptNumber} is required to link the existing Supplier Invoice.`);
      if (linkedReceipt.payload.supplierInvoiceNumber && linkedReceipt.payload.supplierInvoiceNumber !== linkedNumber) {
        throw conflict(`Material Receipt ${receiptNumber} already has Supplier Invoice ${linkedReceipt.payload.supplierInvoiceNumber}.`);
      }
      const invoicePayload = { ...existingInvoice.payload, receiptNumber, updatedAt: new Date().toISOString() };
      const linked = await client.query(
        `UPDATE supplier_invoices
            SET po_number=$2,receipt_number=$3,payload=$4::jsonb,version=version+1,updated_at=now(),updated_by=$5
          WHERE invoice_number=$1 RETURNING *`,
        [linkedNumber, po, receiptNumber, JSON.stringify(invoicePayload), req.user.email]
      );
      await supplierInvoiceAudit(client, req, linkedNumber, 'LINK_MATERIAL_RECEIPT', existingInvoice.payload, invoicePayload);
      const before = linkedReceipt.payload;
      const after = {
        ...before,
        supplierInvoiceNumber: linkedNumber,
        supplierInvoiceAt: new Date().toISOString(),
        supplierInvoiceBy: req.user.name || req.user.email,
        history: [...(before.history || []), { action: 'Existing Supplier Invoice linked', details: `Bill ${billNumber} | PO ${po}`, at: new Date().toISOString() }]
      };
      const receiptUpdate = linkedReceiptType === 'MATERIAL'
        ? await client.query(
          'UPDATE material_receipts SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE receipt_number=$1 RETURNING *',
          [receiptNumber, JSON.stringify(after), req.user.email]
        )
        : { rows: [{ payload: linkedReceipt.payload, version: 1 }] };
      if (linkedReceiptType === 'MATERIAL') {
        await client.query(
          `INSERT INTO material_receipt_audit(receipt_number,actor_id,actor_email,actor_role,action,before_values,after_values)
           VALUES($1,$2,$3,$4,'SUPPLIER_INVOICE_LINK',$5::jsonb,$6::jsonb)`,
          [receiptNumber, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '',
            JSON.stringify(safeAuditValues(before)), JSON.stringify(safeAuditValues(after))]
        );
      }
      const reconciled = po ? await reconcilePurchaseOrderProgress(client, req, po, `Supplier Invoice ${linkedNumber} linked`) : null;
      await reconcileDebitNoteNotifications(client, { receiptNumber, actorEmail: req.user.email });
      await client.query('COMMIT');
      return res.json({
        record: supplierInvoiceView(linked.rows[0]),
        purchaseOrder: reconciled ? poView(reconciled.record) : null,
        receipt: { ...receiptUpdate.rows[0].payload, version: Number(receiptUpdate.rows[0].version) },
        duplicate: true
      });
    }
    const settledRecord = supplierInvoiceSettled({ ...record, receiptNumber });
    const status = settledRecord.status;
    const inserted = await client.query('INSERT INTO supplier_invoices(invoice_number,po_number,receipt_number,vendor_name,status,payload,create_token,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$8) RETURNING *', [number, po || null, receiptNumber || null, vendor, status, JSON.stringify({ ...settledRecord, version: 1 }), token, req.user.email]);
    await supplierInvoiceAudit(client, req, number, 'CREATE', null, settledRecord);
    let confirmedReceipt = null;
    if (linkedReceipt && linkedReceiptType === 'MATERIAL') {
      const before = linkedReceipt.payload;
      const after = { ...before, supplierInvoiceNumber: number, supplierInvoiceAt: new Date().toISOString(), supplierInvoiceBy: req.user.name || req.user.email, history: [...(before.history || []), { action: 'Recorded as Supplier Invoice', details: `Bill ${number} | PO ${po}`, at: new Date().toISOString() }] };
      const updatedReceipt = await client.query('UPDATE material_receipts SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE receipt_number=$1 RETURNING *', [receiptNumber, JSON.stringify(after), req.user.email]);
      await client.query(`INSERT INTO material_receipt_audit(receipt_number,actor_id,actor_email,actor_role,action,before_values,after_values) VALUES($1,$2,$3,$4,'SUPPLIER_INVOICE_LINK',$5::jsonb,$6::jsonb)`, [receiptNumber, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', JSON.stringify(safeAuditValues(before)), JSON.stringify(safeAuditValues(after))]);
      confirmedReceipt = { ...updatedReceipt.rows[0].payload, version: Number(updatedReceipt.rows[0].version), recordVersion: Number(updatedReceipt.rows[0].version), updatedAt: updatedReceipt.rows[0].updated_at?.toISOString?.() };
    }
    let confirmedPO = null;
    if (linkedPurchaseOrder) {
      const before = linkedPurchaseOrder.payload;
      const after = { ...before, billedInvoiceRef: number, billingStatus: 'Billed', updatedAt: new Date().toISOString() };
      await client.query('UPDATE purchase_orders SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE po_number=$1', [po, JSON.stringify(after), req.user.email]);
      await poAudit(client, req, po, 'SUPPLIER_INVOICE_RECORDED', before, after);
    }
    const reconciled = po ? await reconcilePurchaseOrderProgress(client, req, po, `Supplier Invoice ${number}`) : null;
    if (reconciled) confirmedPO = poView(reconciled.record);
    if (receiptNumber) {
      await reconcileDebitNoteNotifications(client, {
        receiptNumber,
        actorEmail: req.user.email
      });
    }
    await client.query('COMMIT'); res.status(201).json({ record: supplierInvoiceView(inserted.rows[0]), purchaseOrder: confirmedPO, receipt: confirmedReceipt });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.put('/supplier-invoices/:id', async (req, res) => {
  authorize(req, ['purchase.supplier_invoice']);
  const expected = Number(req.body?.version); const patch = req.body?.data;
  if (!Number.isInteger(expected) || expected < 1 || !patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('Current Supplier Invoice version and updated data are required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM supplier_invoices WHERE invoice_number=$1 FOR UPDATE', [req.params.id]); const old = result.rows[0];
    if (!old || old.deleted_at) throw Object.assign(new Error('Supplier Invoice not found.'), { status: 404 });
    if (Number(old.version) !== expected) throw conflict('Supplier Invoice changed in PostgreSQL. Reload before editing.', supplierInvoiceView(old));
    const merged = { ...old.payload, ...patch, reference: req.params.id, updatedAt: new Date().toISOString() };
    if (String(merged.poRef || '') !== String(old.payload.poRef || '') || canonical(merged.payload?.items) !== canonical(old.payload.payload?.items) || canonical(merged.payload?.totals) !== canonical(old.payload.payload?.totals) || canonical(merged.vendor) !== canonical(old.payload.vendor)) throw bad('Supplier, PO relationship, items, quantities and totals cannot change after creation.');
    const settledRecord = supplierInvoiceSettled(merged, Number(old.advance_adjusted) || 0, Number(old.advance_adjusted_inr) || 0);
    const status = settledRecord.status;
    const updated = await client.query('UPDATE supplier_invoices SET status=$2,payload=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE invoice_number=$1 RETURNING *', [req.params.id, status, JSON.stringify(settledRecord), req.user.email]);
    await supplierInvoiceAudit(client, req, req.params.id, 'UPDATE', old.payload, settledRecord);
    await client.query('COMMIT'); res.json({ record: supplierInvoiceView(updated.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.delete('/supplier-invoices/:id', requireAdmin, async (req, res) => {
  const version = Number(req.body?.version); const reason = String(req.body?.reason || '').trim();
  if (!Number.isInteger(version) || version < 1 || !reason) throw bad('Admin deletion requires the current version and a reason.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN'); const result = await client.query('SELECT * FROM supplier_invoices WHERE invoice_number=$1 FOR UPDATE', [req.params.id]); const old = result.rows[0];
    if (!old || old.deleted_at) throw Object.assign(new Error('Supplier Invoice not found.'), { status: 404 });
    if (Number(old.version) !== version) throw conflict('Supplier Invoice changed in PostgreSQL. Reload before deleting.', supplierInvoiceView(old));
    const activeAdvance = await client.query('SELECT 1 FROM supplier_advance_adjustments WHERE invoice_number=$1 AND voided_at IS NULL LIMIT 1', [req.params.id]);
    if (activeAdvance.rowCount) throw conflict('Reverse active advance adjustments before deleting this Supplier Invoice.');
    let unlinkedReceipt = null;
    if (old.receipt_number) {
      const receiptResult = await client.query('SELECT * FROM material_receipts WHERE receipt_number=$1 FOR UPDATE', [old.receipt_number]);
      unlinkedReceipt = receiptResult.rows[0] || null;
      if (unlinkedReceipt && unlinkedReceipt.payload.supplierInvoiceNumber === req.params.id) {
        const before = unlinkedReceipt.payload;
        const after = { ...before, supplierInvoiceNumber: '', supplierInvoiceAt: '', supplierInvoiceBy: '', history: [...(before.history || []), { action: 'Supplier Invoice voided', details: req.params.id, at: new Date().toISOString() }] };
        await client.query('UPDATE material_receipts SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE receipt_number=$1', [old.receipt_number, JSON.stringify(after), req.user.email]);
        await client.query("INSERT INTO material_receipt_audit(receipt_number,actor_id,actor_email,actor_role,action,before_values,after_values) VALUES($1,$2,$3,$4,'SUPPLIER_INVOICE_UNLINK',$5::jsonb,$6::jsonb)", [old.receipt_number, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', JSON.stringify(safeAuditValues(before)), JSON.stringify(safeAuditValues(after))]);
      }
    }
    await client.query('UPDATE supplier_invoices SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_at=now(),updated_by=$2 WHERE invoice_number=$1', [req.params.id, req.user.email, reason]);
    await supplierInvoiceAudit(client, req, req.params.id, 'SOFT_DELETE', old.payload, null, reason);
    await reconcilePurchaseOrderProgress(client, req, old.po_number, `Supplier Invoice ${req.params.id} voided`);
    await client.query('COMMIT'); res.json({ deleted: req.params.id });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
const indentQCAudit = (client, req, qcNumber, indentNumber, action, before, after) => client.query(
  `INSERT INTO purchase_indent_quality_audit(qc_number,indent_number,actor_id,actor_email,actor_role,action,before_values,after_values)
   VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
  [qcNumber, indentNumber, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', action,
    before == null ? null : JSON.stringify(safeAuditValues(before)), after == null ? null : JSON.stringify(safeAuditValues(after))]
);
const validatePurchaseOrderSnapshot = (value, quote) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('Purchase Order data is required.');
  const payload = value.payload;
  const details = payload?.poDetails;
  if (!payload || !details || String(value.reference || '') !== String(details.poNumber || '')) throw bad('Purchase Order number is missing or inconsistent.');
  if (String(details.quotationRef || '') !== String(quote.quotation_number)) throw bad('Purchase Order quotation reference does not match the accepted Vendor Quotation.');
  if (String(details.enquiryRef || '') !== String(quote.enquiry_number)) throw bad('Purchase Order Vendor Enquiry reference does not match the accepted Vendor Quotation.');
  const storeDestination = String(details.storeDestination || 'REGULAR_STORE').toUpperCase();
  if (!['REGULAR_STORE', 'PROJECT_STORE', 'CONSUMABLES_STORE'].includes(storeDestination)) {
    throw bad('Purchase Order Store Destination must be Regular Store, Project Store or Consumables Store.');
  }
  if (storeDestination !== 'CONSUMABLES_STORE' && !String(details.projectRef || '').trim()) {
    throw bad('Project ID is required for Regular Store and Project Store Purchase Orders.');
  }
  if (String(value.vendor || '').trim().toLowerCase() !== String(quote.vendor_name || '').trim().toLowerCase()) throw bad('Purchase Order vendor must match the accepted quotation.');
  const quotedItems = Array.isArray(quote.payload.items) ? quote.payload.items : [];
  const poItems = Array.isArray(payload.items) ? payload.items : [];
  if (!quotedItems.length || poItems.length !== quotedItems.length) throw bad('Purchase Order lines must match the accepted Vendor Quotation.');
  for (let index = 0; index < quotedItems.length; index += 1) {
    const q = quotedItems[index]; const p = poItems[index];
    if (String(p.itemCode || '') !== String(q.materialCode || '') || String(p.itemName || '') !== String(q.materialName || '') ||
      Number(p.quantity) !== Number(q.quotedQty) || Number(p.unitPrice) !== Number(q.unitPrice) || Number(p.gst ?? p.taxPct) !== Number(q.taxPct ?? 0)) {
      throw bad(`Purchase Order line ${index + 1} must preserve the accepted quotation's material, quantity, price, and tax.`);
    }
  }
  if (!String(value.reference || '').trim() || !String(value.date || '').trim()) throw bad('Purchase Order number and date are required.');
  return value;
};

router.get('/purchase-orders/sequences/next', async (req, res) => {
  authorizePurchaseOrder(req);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['procurement-sequence:purchaseOrder']);
    const [stored, maxPO] = await Promise.all([
      client.query("SELECT last_number FROM procurement_sequences WHERE sequence_key='purchaseOrder' FOR UPDATE"),
      client.query("SELECT COALESCE(max((regexp_match(po_number,'([0-9]+)$'))[1]::bigint),0) AS n FROM purchase_orders")
    ]);
    const next = Math.max(Number(stored.rows[0]?.last_number || 0), Number(maxPO.rows[0]?.n || 0)) + 1;
    await client.query("INSERT INTO procurement_sequences(sequence_key,last_number,updated_at) VALUES('purchaseOrder',$1,now()) ON CONFLICT(sequence_key) DO UPDATE SET last_number=EXCLUDED.last_number,updated_at=now()", [next]);
    await client.query('COMMIT');
    res.json({ number: `PO-${String(next).padStart(6, '0')}` });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.get('/purchase-orders', async (req, res) => {
  authorizePurchaseOrderRead(req);
  const db = getPool();
  const storeScope = String(req.query.storeType || req.query.store_type || '').trim().toUpperCase();
  const result = await db.query(
    `SELECT po.* FROM purchase_orders po
       LEFT JOIN purchase_indents indent ON indent.indent_number=po.indent_number AND indent.deleted_at IS NULL
      WHERE po.deleted_at IS NULL
        AND ($1='' OR
          ($1='REGULAR_STORE' AND upper(COALESCE(NULLIF(po.payload->>'purchaseType',''),NULLIF(po.payload->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'payload'->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'payload'->>'purchaseType',''),NULLIF(indent.purchase_type,''),NULLIF(indent.payload->>'purchaseType',''),'REGULAR_PO')) NOT IN ('PROJECT_PO','CONSUMABLES')
            AND upper(COALESCE(NULLIF(po.payload->'payload'->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'poDetails'->>'purchaseType',''),NULLIF(po.payload->>'purchaseType',''),NULLIF(indent.purchase_type,''),'')) NOT IN ('PROJECT_PO','CONSUMABLES')
            AND upper(COALESCE(po.payload->'poDetails'->>'storeDestination',po.payload->>'storeDestination',po.payload->'payload'->'poDetails'->>'storeDestination',po.payload->'payload'->>'storeDestination','REGULAR_STORE'))='REGULAR_STORE'
            AND COALESCE(indent.payload->>'sourceType','') <> 'productionProjectRequirement'
            AND NOT EXISTS (SELECT 1 FROM production_requirements pr
              WHERE pr.requirement_number=COALESCE(NULLIF(indent.source_production_requirement_number,''),indent.payload->>'sourceProductionRequirementNumber',indent.payload->>'requirementNumber')
                AND pr.purchase_type='PROJECT_PO')) OR
          ($1='PROJECT_STORE' AND (upper(COALESCE(NULLIF(po.payload->>'purchaseType',''),NULLIF(po.payload->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'payload'->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'payload'->>'purchaseType',''),NULLIF(indent.purchase_type,''),NULLIF(indent.payload->>'purchaseType','')))= 'PROJECT_PO'
            OR indent.payload->>'sourceType'='productionProjectRequirement'
            OR EXISTS (SELECT 1 FROM production_requirements pr
              WHERE pr.requirement_number=COALESCE(NULLIF(indent.source_production_requirement_number,''),indent.payload->>'sourceProductionRequirementNumber',indent.payload->>'requirementNumber')
                AND pr.purchase_type='PROJECT_PO'))) OR
          ($1='CONSUMABLES_STORE' AND upper(COALESCE(NULLIF(po.payload->>'purchaseType',''),NULLIF(po.payload->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'payload'->'poDetails'->>'purchaseType',''),NULLIF(po.payload->'payload'->>'purchaseType',''),NULLIF(indent.purchase_type,''),NULLIF(indent.payload->>'purchaseType','')))= 'CONSUMABLES'))
      ORDER BY po.created_at DESC,po.po_number`, [storeScope]
  );
  const records = await Promise.all(result.rows.map((row) => poViewWithProgress(row, db)));
  res.json({ records });
});
router.get('/purchase-orders/:id', async (req, res) => {
  authorizePurchaseOrderRead(req);
  const db = getPool();
  const result = await db.query('SELECT * FROM purchase_orders WHERE po_number=$1 AND deleted_at IS NULL', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: 'Purchase Order not found.' });
  res.json({ record: await poViewWithProgress(result.rows[0], db) });
});
router.put('/purchase-orders/:id', async (req, res) => {
  authorizePurchaseOrder(req);
  const version = Number(req.body?.version); const patch = req.body?.data;
  if (!Number.isInteger(version) || version < 1 || !patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('Purchase Order version and updated data are required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM purchase_orders WHERE po_number=$1 FOR UPDATE', [req.params.id]);
    const old = result.rows[0];
    if (!old || old.deleted_at) throw Object.assign(new Error('Purchase Order not found.'), { status: 404 });
    if (Number(old.version) !== version) throw conflict('Purchase Order changed in PostgreSQL. Reload before editing.', poView(old));
    const merged = { ...old.payload, ...patch, reference: req.params.id, updatedAt: new Date().toISOString() };
    delete merged.version; delete merged.recordVersion;
    if (merged.date !== old.payload.date || merged.vendor !== old.payload.vendor || merged.status !== old.payload.status || merged.payload?.poDetails?.quotationRef !== old.payload.payload?.poDetails?.quotationRef ||
      canonical(merged.payload?.items) !== canonical(old.payload.payload?.items) || canonical(merged.payload?.totals) !== canonical(old.payload.payload?.totals) || canonical(merged.payload?.vendorDetails) !== canonical(old.payload.payload?.vendorDetails)) {
      throw bad('Purchase Order vendor, quotation, items, prices, quantities and totals are immutable after creation.');
    }
    const allowedDetails = new Set(['deliveryDueDate','deliveryAddress','billingAddress','transportTerms','notes','internalNotes','termsAndConditions','yourRefNo','yourRefDate','shipToName','shipToAddress','shipToMobile','packingCharges','freight']);
    const beforeDetails = old.payload.payload?.poDetails || {}; const nextDetails = merged.payload?.poDetails || {};
    for (const field of new Set([...Object.keys(beforeDetails), ...Object.keys(nextDetails)])) {
      if (!allowedDetails.has(field) && canonical(beforeDetails[field]) !== canonical(nextDetails[field])) throw bad(`Purchase Order field '${field}' cannot be changed after creation.`);
    }
    const updated = await client.query('UPDATE purchase_orders SET payload=$2::jsonb,status=$3,version=version+1,updated_at=now(),updated_by=$4 WHERE po_number=$1 RETURNING *', [req.params.id, JSON.stringify(merged), String(merged.status || old.status), req.user.email]);
    await poAudit(client, req, req.params.id, 'UPDATE', old.payload, merged);
    await client.query('COMMIT');
    res.json({ record: poView(updated.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
const PO_SHORT_CLOSE_REASONS = new Set([
  'Vendor unable to supply',
  'Customer order cancelled',
  'Material requirement reduced',
  'Alternative supplier selected',
  'Remaining quantity no longer required'
]);
/** Purchase Manager short-close of the unreceived balance. PostgreSQL re-measures
 *  the order in the same transaction; no browser/localStorage state can close a
 *  PG-owned order or change its original ordered quantity. */
router.post('/purchase-orders/:id/short-close', async (req, res) => {
  authorize(req, ['purchase.order.short_close']);
  const version = Number(req.body?.version);
  const reason = String(req.body?.reason || '').trim();
  const remarks = String(req.body?.remarks || '').trim();
  if (!Number.isInteger(version) || version < 1) throw bad('The current PostgreSQL Purchase Order version is required.');
  if (!PO_SHORT_CLOSE_REASONS.has(reason)) throw bad('Select a valid short-close reason.');
  if (!remarks) throw bad('Enter remarks explaining the short-close decision.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM purchase_orders WHERE po_number=$1 FOR UPDATE', [req.params.id]);
    const old = result.rows[0];
    if (!old || old.deleted_at) throw Object.assign(new Error('Purchase Order not found.'), { status: 404 });
    if (Number(old.version) !== version) throw conflict('Purchase Order changed in PostgreSQL. Reload before short-closing.', poView(old));
    const stored = old.payload || {};
    const lockedStatus = String(stored.status || old.status || '');
    if (lockedStatus === 'Cancelled' || lockedStatus === 'Closed' || String(old.status) === 'Cancelled' || String(old.status) === 'Closed') throw conflict('This Purchase Order is already Cancelled or Closed.');
    if (lockedStatus === 'Draft' || String(old.status) === 'Draft') throw conflict('A draft Purchase Order cannot be short-closed.');
    if (stored.shortClose?.closedAt) throw conflict('This Purchase Order has already been short-closed.');
    const reconciled = await reconcilePurchaseOrderProgress(client, req, req.params.id, 'Short-close eligibility re-measurement');
    const current = reconciled?.record || old;
    const progress = reconciled?.progress || null;
    if (!progress) throw conflict('Purchase Order progress could not be measured from PostgreSQL.');
    const remaining = Number(progress.pending) || 0;
    if (remaining <= 0) throw conflict('This Purchase Order has no unreceived quantity to short-close.');
    if (Number(progress.qcPending) > 0 || Number(progress.pendingAccepted) > 0 || Number(progress.pendingInvoice) > 0 || Number(progress.openRejected) > 0 || Number(progress.pendingReplacement) > 0) {
      throw conflict('Receipts, inspection, inventory, invoice or rejection work is still open. Resolve it before short-closing.');
    }
    const user = req.user?.name || req.user?.email || 'system';
    const at = new Date().toISOString();
    const closure = {
      shortClosedQty: remaining,
      lines: (progress.lines || []).filter((line) => Number(line.pendingQty) > 0).map((line) => ({
        itemCode: String(line.materialCode || ''),
        itemName: String(line.materialName || ''),
        quantity: Number(line.pendingQty),
        unit: String(line.unit || '')
      })),
      reason,
      remarks,
      closedAt: at,
      closedBy: user,
      employeeId: req.user?.empId || null,
      department: req.user?.department || null,
      approvedBy: user,
      approvedByEmployeeId: req.user?.empId || null,
      approvedAt: at
    };
    const currentPayload = current.payload || {};
    const details = currentPayload.payload?.poDetails || currentPayload.poDetails || {};
    const closedProgress = { ...progress, status: 'Closed', fulfillmentStatus: 'Closed', updatedAt: at };
    const after = {
      ...currentPayload,
      status: 'Closed',
      shortClose: closure,
      shortCloseHistory: [...(currentPayload.shortCloseHistory || []), closure],
      closedAt: at,
      closedReason: reason,
      closedBy: user,
      progress: closedProgress,
      poDetails: { ...(currentPayload.poDetails || {}), poStatus: 'Closed', shortClose: closure },
      payload: { ...(currentPayload.payload || {}), poDetails: { ...details, poStatus: 'Closed', shortClose: closure } }
    };
    const updated = await client.query('UPDATE purchase_orders SET payload=$2::jsonb,status=$3,version=version+1,updated_at=now(),updated_by=$4 WHERE po_number=$1 RETURNING *', [req.params.id, JSON.stringify(after), 'Closed', req.user.email]);
    await poAudit(client, req, req.params.id, 'SHORT_CLOSED', currentPayload, after, `${reason} | ${remarks}`);
    await client.query('COMMIT');
    res.json({ record: poView(updated.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.delete('/purchase-orders/:id', requireAdmin, async (req, res) => {
  const reason = String(req.body?.reason || '').trim(); const version = Number(req.body?.version);
  if (!reason || !Number.isInteger(version) || version < 1) throw bad('Admin deletion requires a reason and the current PostgreSQL version.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM purchase_orders WHERE po_number=$1 FOR UPDATE', [req.params.id]);
    const old = result.rows[0];
    if (!old || old.deleted_at) throw Object.assign(new Error('Purchase Order not found.'), { status: 404 });
    if (Number(old.version) !== version) throw conflict('Purchase Order changed in PostgreSQL. Reload before deleting.', poView(old));
    const linkedIndent = await client.query("SELECT 1 FROM purchase_indents WHERE payload->>'poNumber'=$1 AND deleted_at IS NULL LIMIT 1", [req.params.id]);
    if (linkedIndent.rowCount) throw conflict('Purchase Order has a converted Purchase Indent history and must be retained.');
    const [linkedInspections, linkedStock, linkedRecords] = await Promise.all([
      client.query('SELECT 1 FROM material_receipt_inspections q JOIN material_receipts r ON r.receipt_number=q.receipt_number WHERE r.po_number=$1 LIMIT 1', [req.params.id]),
      client.query("SELECT 1 FROM stock_ledger_entries WHERE source_doc_ref=$1 OR payload->>'poNumber'=$1 OR payload->>'poRef'=$1 LIMIT 1", [req.params.id]),
      client.query('SELECT data FROM module_records WHERE storage_key = ANY($1::text[])', [['materialArrivals','qualityChecks','stockTransactions']])
    ]);
    const referencesPO = (value) => Array.isArray(value) ? value.some(referencesPO)
      : value && typeof value === 'object' ? Object.entries(value).some(([key, child]) => /po(number|ref)/i.test(key) && String(child) === req.params.id || referencesPO(child))
        : false;
    if (linkedInspections.rowCount || linkedStock.rowCount || linkedRecords.rows.some((row) => referencesPO(row.data))) throw conflict('Purchase Order has receipt, arrival, quality or stock history and cannot be deleted.');
    const pgReceipts = await client.query('SELECT receipt_number FROM material_receipts WHERE po_number=$1 AND deleted_at IS NULL LIMIT 1', [req.params.id]);
    if (pgReceipts.rowCount) throw conflict(`Purchase Order has PostgreSQL Material Receipt ${pgReceipts.rows[0].receipt_number} and cannot be deleted.`);
    await client.query('UPDATE purchase_orders SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_at=now(),updated_by=$2 WHERE po_number=$1', [req.params.id, req.user.email, reason]);
    await poAudit(client, req, req.params.id, 'SOFT_DELETE', old.payload, null, reason);
    await client.query('COMMIT');
    res.json({ deleted: req.params.id });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

/* -------------------------------------------------------------------------- *
 * Legacy-format Purchase Order helpers used by the spreadsheet import.
 *
 * Purchase Orders raised before the Vendor Quotation workflow carry no
 * quotation reference, so they are inserted with a NULL quotation_number and
 * are only ever added — an existing PostgreSQL row is never overwritten.
 * -------------------------------------------------------------------------- */
const purchaseOrderComparable = (value) => {
  if (!value || typeof value !== 'object') return '';
  const copy = { ...value };
  delete copy.version; delete copy.recordVersion; delete copy.updatedAt; delete copy.progress; delete copy.legacyImport;
  if (copy.status) delete copy.status;
  if (copy.payload?.poDetails) {
    copy.payload = { ...copy.payload, poDetails: { ...copy.payload.poDetails } };
    delete copy.payload.poDetails.poStatus;
  }
  return canonical(copy);
};
const legacyPONumber = (row) => String(row?.reference || row?.payload?.poDetails?.poNumber || '').trim();
const legacyPOItems = (row) => (Array.isArray(row?.payload?.payload?.items) ? row.payload.payload.items
  : Array.isArray(row?.payload?.items) ? row.payload.items : []);
const legacyPOVendor = (row) => String(row?.vendor || row?.payload?.vendorDetails?.companyName || row?.payload?.vendorDetails?.vendorName || '').trim();
const validateLegacyPurchaseOrder = (row) => {
  const id = legacyPONumber(row);
  if (!id || id.length > 100 || !/^[A-Za-z0-9._/-]+$/.test(id)) throw bad('A valid Purchase Order number is required.');
  const items = legacyPOItems(row);
  if (!items.length) throw bad('A Purchase Order must contain at least one material line.');
  if (items.some((item) => !String(item.itemName || item.materialName || '').trim() || !(Number(item.quantity ?? item.orderedQty ?? item.qty) > 0))) {
    throw bad('Every Purchase Order line needs a material and a positive quantity.');
  }
  if (!legacyPOVendor(row)) throw bad('Purchase Order vendor is required.');
  if (Buffer.byteLength(JSON.stringify(row)) > 8 * 1024 * 1024) throw Object.assign(new Error('Purchase Order exceeds the 8 MB limit.'), { status: 413 });
  return id;
};
/** Purchase Order Excel import: rows are inserted into PostgreSQL, never into a
 *  browser-only list, and an existing row is preserved instead of overwritten. */
router.post('/purchase-orders/import', async (req, res) => {
  authorizePurchaseOrder(req);
  const requested = Array.isArray(req.body?.records) ? req.body.records : [];
  if (!requested.length || requested.length > 1000) throw bad('Import between 1 and 1000 Purchase Order rows.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const imported = []; const conflicts = []; const skipped = [];
    const seen = new Set();
    for (const record of requested) {
      let id;
      try { id = validateLegacyPurchaseOrder(record); }
      catch (error) { skipped.push({ id: legacyPONumber(record) || '', reason: error.message }); continue; }
      if (seen.has(id)) { skipped.push({ id, reason: 'Duplicate Purchase Order number in this import.' }); continue; }
      seen.add(id);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`purchase-order-import:${id}`]);
      const existing = await client.query('SELECT payload,deleted_at FROM purchase_orders WHERE po_number=$1 FOR UPDATE', [id]);
      if (existing.rowCount) {
        if (existing.rows[0].deleted_at) conflicts.push({ id, reason: 'A soft-deleted PostgreSQL Purchase Order already uses this number.' });
        else if (purchaseOrderComparable(existing.rows[0].payload) === purchaseOrderComparable(record)) skipped.push({ id, reason: 'Already present in PostgreSQL.' });
        else conflicts.push({ id, reason: 'Purchase Order number already exists in PostgreSQL with different content; left unchanged.' });
        continue;
      }
      const token = `excel-purchase-order:${createHash('sha256').update(`${id}:${JSON.stringify(record)}`).digest('hex')}`;
      const retry = await client.query('SELECT * FROM purchase_orders WHERE create_token=$1', [token]);
      if (retry.rowCount) { skipped.push({ id, reason: 'This import was already recorded.' }); continue; }
      const payload = { ...record, reference: id, legacyImport: true, version: 1, updatedAt: new Date().toISOString() };
      const status = String(record.status || record.payload?.poDetails?.poStatus || 'Draft');
      await client.query(
        `INSERT INTO purchase_orders(po_number,quotation_number,indent_number,vendor_name,status,payload,create_token,created_by,updated_by)
         VALUES($1,NULL,NULL,$2,$3,$4::jsonb,$5,$6,$6)`,
        [id, legacyPOVendor(record), status, JSON.stringify(payload), token, req.user.email]
      );
      await poAudit(client, req, id, 'EXCEL_IMPORT', null, payload, 'Purchase Order imported from spreadsheet');
      await reconcilePurchaseOrderProgress(client, req, id, 'Purchase Order spreadsheet import');
      const fresh = await client.query('SELECT * FROM purchase_orders WHERE po_number=$1', [id]);
      imported.push(poView(fresh.rows[0]));
    }
    await client.query('COMMIT'); res.json({ imported, conflicts, skipped });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.get('/purchase-indent-quality-checks', async (req, res) => {
  authorize(req, ['production.qc.view', 'production.qc.manage', 'receipt.view']);
  const result = await getPool().query('SELECT qc.payload,qc.version,qc.updated_at FROM purchase_indent_quality_checks qc ORDER BY qc.updated_at DESC');
  res.json({ records: result.rows.map((row) => ({ ...row.payload, version: Number(row.version), recordVersion: Number(row.version), updatedAt: row.updated_at?.toISOString?.() })) });
});
router.post('/purchase-indent-quality-checks', async (req, res) => {
  throw Object.assign(
    new Error('Purchase Indent quality inspection is obsolete. Inspect the Material Receipt instead.'),
    { status: 410 }
  );
  const record = req.body?.data;
  const expectedIndentVersion = Number(req.body?.indentVersion);
  if (!record || typeof record !== 'object' || Array.isArray(record) || !String(record.qcNumber || '').trim() || !String(record.indentNumber || '').trim() || !Array.isArray(record.items) || !record.items.length) throw bad('A complete Purchase Indent Quality Check is required.');
  if (!Number.isInteger(expectedIndentVersion) || expectedIndentVersion < 1) throw bad('The current PostgreSQL Purchase Indent version is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const indentResult = await client.query('SELECT * FROM purchase_indents WHERE indent_number=$1 AND deleted_at IS NULL FOR UPDATE', [record.indentNumber]);
    const indent = indentResult.rows[0];
    if (!indent) throw Object.assign(new Error('Purchase Indent not found.'), { status: 404 });
    if (Number(indent.version) !== expectedIndentVersion) throw conflict('Purchase Indent changed in PostgreSQL. Reload before saving Quality Check.', view(indent, definitions.purchaseIndent));
    if (!indent.payload.poNumber || indent.status === 'Cancelled') throw conflict('Only an active Indent linked to a Purchase Order can be inspected.');
    const currentResult = await client.query('SELECT * FROM purchase_indent_quality_checks WHERE indent_number=$1 FOR UPDATE', [record.indentNumber]);
    const current = currentResult.rows[0];
    if (current && current.qc_number !== record.qcNumber) throw conflict(`Purchase Indent ${record.indentNumber} already has Quality Check ${current.qc_number}.`);
    const expectedQCVersion = Number(req.body?.qcVersion || 0);
    if (current && expectedQCVersion !== Number(current.version)) throw conflict('Quality Check changed in PostgreSQL. Reload before editing.', { ...current.payload, version: Number(current.version) });
    if (!current && expectedQCVersion !== 0) throw conflict('Quality Check no longer exists in PostgreSQL. Reload before editing.');
    const qcPayload = { ...record, updatedAt: new Date().toISOString() };
    let qcRow;
    if (current) {
      const updated = await client.query('UPDATE purchase_indent_quality_checks SET status=$2,payload=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE qc_number=$1 RETURNING *', [record.qcNumber, String(record.status || 'Pending'), JSON.stringify(qcPayload), req.user.email]);
      qcRow = updated.rows[0];
    } else {
      const inserted = await client.query('INSERT INTO purchase_indent_quality_checks(qc_number,indent_number,status,payload,created_by,updated_by) VALUES($1,$2,$3,$4::jsonb,$5,$5) RETURNING *', [record.qcNumber, record.indentNumber, String(record.status || 'Pending'), JSON.stringify(qcPayload), req.user.email]);
      qcRow = inserted.rows[0];
    }
    const indentAfter = { ...indent.payload, qcNumber: record.qcNumber, qcStatus: 'Inspected', qcResult: record.status, inspectedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [...(indent.payload.history || []), { action: 'Quality Check completed', details: `${record.qcNumber} | ${record.status}`, by: req.user.email, at: new Date().toISOString() }] };
    await client.query("UPDATE purchase_indents SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE indent_number=$1", [record.indentNumber, JSON.stringify(indentAfter), req.user.email]);
    await audit(client, req, 'purchaseIndent', record.indentNumber, 'QUALITY_CHECK_COMPLETED', indent.payload, indentAfter);
    await indentQCAudit(client, req, record.qcNumber, record.indentNumber, current ? 'UPDATE' : 'CREATE', current?.payload || null, qcPayload);
    await client.query('COMMIT');
    res.status(current ? 200 : 201).json({ record: { ...qcRow.payload, version: Number(qcRow.version), recordVersion: Number(qcRow.version) }, indent: { ...withoutIndentDeliveryDate(indentAfter), version: Number(indent.version) + 1 } });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
/**
 * Posts an indent-linked Quality Check's accepted quantity into the normalized
 * Inventory Item Master, lot/batch register and central stock ledger. This is
 * the only inventory-posting endpoint for a QC that has no Material Receipt;
 * it never reads browser state and commits all stock evidence atomically.
 */
router.post('/purchase-indent-quality-checks/:qcNumber/post-stock', async (req, res) => {
  throw Object.assign(
    new Error('Purchase Indent quality stock posting is obsolete. Post accepted material from the linked Material Receipt Quality Check.'),
    { status: 410 }
  );
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const inspectionResult = await client.query(
      'SELECT * FROM purchase_indent_quality_checks WHERE qc_number=$1 FOR UPDATE',
      [req.params.qcNumber]
    );
    const inspection = inspectionResult.rows[0];
    if (!inspection) throw Object.assign(new Error('Purchase Indent Quality Check not found; stock cannot be posted.'), { status: 404 });
    const qc = inspection.payload || {};
    const viewQC = (row, duplicate) => ({
      ...(row.payload || {}),
      version: Number(row.version),
      recordVersion: Number(row.version),
      postedToInventory: Boolean(row.payload?.postedToInventory),
      postedAt: row.payload?.postedAt || '',
      postedBy: row.payload?.postedBy || '',
      inventoryPostedQty: Number(row.payload?.inventoryPostedQty || 0),
      duplicate: Boolean(duplicate)
    });
    const existingMovements = await client.query(
      'SELECT * FROM purchase_indent_qc_stock_movements WHERE qc_number=$1 ORDER BY line_number FOR UPDATE',
      [inspection.qc_number]
    );
    if (qc.postedToInventory && !existingMovements.rowCount) {
      throw conflict('This Quality Check is marked as posted but no stock evidence exists; reconcile it before retrying.');
    }
    if (existingMovements.rowCount || qc.postedToInventory) {
      const indent = await readRecord(client, definitions.purchaseIndent, inspection.indent_number);
      await client.query('COMMIT');
      return res.json({
        record: viewQC(inspection, true),
        indent: indent ? view(indent, definitions.purchaseIndent) : null,
        movements: existingMovements.rows,
        duplicate: true
      });
    }
    if (!['Approved', 'Partially Approved'].includes(String(inspection.status))) {
      throw conflict(`Only approved inspection quantity may enter stock (current: ${inspection.status}).`);
    }
    if (String(qc.receiptNumber || '') || String(qc.arrivalNumber || '')) {
      throw conflict('This Quality Check is linked to a receipt or arrival; use the receipt stock-posting endpoint instead.');
    }
    const indentResult = await client.query(
      'SELECT * FROM purchase_indents WHERE indent_number=$1 AND deleted_at IS NULL FOR UPDATE',
      [inspection.indent_number]
    );
    const indent = indentResult.rows[0];
    if (!indent) throw conflict('The linked Purchase Indent is unavailable; stock posting is blocked.');
    const poNumber = String(indent.payload?.poNumber || qc.poNumber || '').trim();
    if (!poNumber) throw conflict('The linked Purchase Indent has no Purchase Order; stock posting is blocked.');
    const poResult = await client.query('SELECT * FROM purchase_orders WHERE po_number=$1 AND deleted_at IS NULL FOR SHARE', [poNumber]);
    const poItems = Array.isArray(poResult.rows[0]?.payload?.items) ? poResult.rows[0].payload.items : [];
    if (!poItems.length) throw conflict(`Purchase Order ${poNumber} has no material lines to validate posted stock against.`);
    const lines = Array.isArray(qc.items) ? qc.items : [];
    const acceptedLines = [];
    const usedLines = new Set();
    for (const [index, line] of lines.entries()) {
      const received = Number(line?.receivedQty);
      const accepted = Number(line?.acceptedQty);
      const rejected = Number(line?.rejectedQty);
      if (![received, accepted, rejected].every(Number.isFinite) || received <= 0 || accepted < 0 || rejected < 0 || accepted + rejected > received) {
        throw bad(`Invalid inspection quantities on Quality Check line ${index + 1}.`);
      }
      if (accepted <= 0) continue;
      const code = String(line.materialCode || '').trim();
      const name = String(line.materialName || '').trim();
      if (!code && !name) throw bad(`Accepted Quality Check line ${index + 1} has no material identity.`);
      const poLine = poItems.find((item) => code
        ? String(item.itemCode || item.materialCode || '').trim().toLowerCase() === code.toLowerCase()
        : String(item.itemName || item.materialName || '').trim().toLowerCase() === name.toLowerCase());
      if (!poLine) throw bad(`"${name || code}" is not a material on Purchase Order ${poNumber}.`);
      if (usedLines.has(index)) throw bad('Duplicate Quality Check line detected.');
      usedLines.add(index);
      const poQty = Number(poLine.quantity ?? poLine.receivedQty);
      if (Number.isFinite(poQty) && accepted > poQty + 1e-9) {
        throw bad(`Accepted quantity ${accepted} exceeds the ordered quantity ${poQty} for "${name || code}".`);
      }
      acceptedLines.push({ ...line, lineNumber: index + 1, received, accepted, rejected, itemCode: code || String(poLine.itemCode || poLine.materialCode || '') });
    }
    if (!acceptedLines.length) throw conflict('No accepted quantity is available to post.');

    const movements = [];
    for (const line of acceptedLines) {
      const ledgerId = `indent-qc-stock-${inspection.qc_number}-${line.lineNumber}`;
      const result = await postStockMovement(client, req, {
        ledgerId,
        itemCode: line.itemCode,
        materialName: line.materialName || line.itemCode,
        movementType: 'IN',
        quantity: line.accepted,
        unit: line.unit || 'Nos',
        unitCost: 0,
        entryDate: qc.inspectionDate || new Date().toISOString().slice(0, 10),
        sourceDocType: 'Quality Accepted Indent Inspection',
        sourceDocRef: inspection.qc_number,
        location: line.warehouse || '',
        batchNo: String(line.batchNumber || ''),
        batchId: String(line.internalBatchId || ''),
        batchInitialQty: line.accepted,
        lotNumber: String(line.lotNumber || ''),
        batchMetadata: {
          ...line,
          receiptNumber: '',
          indentNumber: inspection.indent_number,
          qcNumber: inspection.qc_number,
          poNumber,
          supplier: qc.vendor || indent.payload?.vendor || '',
          grnNumber: '',
          receivedQty: line.received,
          acceptedQty: line.accepted,
          rejectedQty: line.rejected
        },
        payload: {
          qcNumber: inspection.qc_number,
          indentNumber: inspection.indent_number,
          poNumber,
          lineNumber: line.lineNumber,
          batchNumber: line.batchNumber || '',
          lotNumber: line.lotNumber || ''
        },
        reason: 'Quality accepted Purchase Indent inspection posting'
      });
      if (result.duplicate) throw conflict(`Stock ledger entry ${ledgerId} already exists for a different movement.`);
      const balanceBefore = result.balanceAfter - line.accepted;
      const movement = await client.query(
        `INSERT INTO purchase_indent_qc_stock_movements
           (qc_number,indent_number,po_number,line_number,material_key,material_code,material_name,unit,
            quantity,balance_before,balance_after,batch_number,lot_number,actor_id,actor_email)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        [inspection.qc_number, inspection.indent_number, poNumber, line.lineNumber,
          String(line.itemCode || line.materialName).trim().toLowerCase(), line.itemCode,
          String(line.materialName || line.itemCode), line.unit || 'Nos', line.accepted,
          balanceBefore, result.balanceAfter, String(line.batchNumber || ''), String(line.lotNumber || ''),
          req.user?.id || null, req.user?.email || '']
      );
      await client.query(
        `INSERT INTO purchase_indent_qc_stock_audit
           (movement_id,qc_number,indent_number,actor_id,actor_email,actor_role,action,before_values,after_values)
         VALUES($1,$2,$3,$4,$5,$6,'POST',$7::jsonb,$8::jsonb)`,
        [movement.rows[0].id, inspection.qc_number, inspection.indent_number, req.user?.id || null,
          req.user?.email || '', req.user?.role || req.user?.roleKey || '',
          JSON.stringify({ balanceBefore, stockLedgerId: ledgerId }), JSON.stringify(movement.rows[0])]
      );
      movements.push(movement.rows[0]);
    }

    const postedQty = acceptedLines.reduce((sum, line) => sum + line.accepted, 0);
    const now = new Date().toISOString();
    const actor = req.user?.name || req.user?.email || 'ERP user';
    const qcAfter = {
      ...qc,
      postedToInventory: true,
      postedAt: now,
      postedBy: actor,
      inventoryPostedQty: postedQty,
      history: [...(qc.history || []), { action: 'Accepted material added to PostgreSQL inventory', details: `${acceptedLines.length} line(s) | ${postedQty} unit(s)`, at: now, by: actor }],
      updatedAt: now
    };
    const savedQC = await client.query(
      'UPDATE purchase_indent_quality_checks SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE qc_number=$1 RETURNING *',
      [inspection.qc_number, JSON.stringify(qcAfter), req.user?.email || '']
    );
    const indentAfter = {
      ...indent.payload,
      inventoryPosted: true,
      inventoryPostedAt: now,
      inventoryPostedBy: actor,
      inventoryPostedQty: postedQty,
      updatedAt: now
    };
    const savedIndent = await client.query(
      'UPDATE purchase_indents SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE indent_number=$1 RETURNING *',
      [inspection.indent_number, JSON.stringify(indentAfter), req.user?.email || '']
    );
    await indentQCAudit(client, req, inspection.qc_number, inspection.indent_number, 'POST_STOCK', qc, qcAfter);
    await audit(client, req, 'purchaseIndent', inspection.indent_number, 'INDENT_QC_STOCK_POSTED', indent.payload, indentAfter, `Quality Check ${inspection.qc_number}`);
    await client.query('COMMIT');
    res.json({
      record: viewQC(savedQC.rows[0], false),
      indent: view(savedIndent.rows[0], definitions.purchaseIndent),
      movements,
      duplicate: false
    });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});
router.post('/purchase-orders/from-quotation', async (req, res) => {
  authorizePurchaseOrder(req);
  const data = req.body?.data;
  const token = String(req.body?.createToken || '');
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(token)) throw bad('A valid Purchase Order idempotency token is required.');
  if (Buffer.byteLength(JSON.stringify(data || {})) > 8 * 1024 * 1024) throw Object.assign(new Error('Purchase Order exceeds the 8 MB limit.'), { status: 413 });
  const quotationNumber = String(data?.payload?.poDetails?.quotationRef || '').trim();
  if (!quotationNumber) throw bad('An accepted Vendor Quotation is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`purchase-order-token:${token}`]);
    const retry = await client.query('SELECT * FROM purchase_orders WHERE create_token=$1 FOR UPDATE', [token]);
    if (retry.rowCount) {
      if (retry.rows[0].deleted_at) throw conflict('Deleted Purchase Order cannot be restored by retry.');
      if (String(retry.rows[0].quotation_number) !== String(data?.payload?.poDetails?.quotationRef || '')) throw conflict('This Purchase Order idempotency token is already bound to another quotation.');
      await client.query('COMMIT');
      return res.json({ record: poView(retry.rows[0]), duplicate: true });
    }
    const quoteResult = await client.query('SELECT * FROM vendor_quotations WHERE quotation_number=$1 AND deleted_at IS NULL FOR UPDATE', [quotationNumber]);
    const quote = quoteResult.rows[0];
    if (!quote) throw conflict('The Vendor Quotation must be accepted in PostgreSQL before creating a Purchase Order.');
    const alreadyCreated = await client.query('SELECT * FROM purchase_orders WHERE quotation_number=$1 AND deleted_at IS NULL FOR UPDATE', [quotationNumber]);
    if (alreadyCreated.rowCount) {
      await client.query('COMMIT');
      return res.json({ record: poView(alreadyCreated.rows[0]), duplicate: true });
    }
    if (!['Accepted', 'Approved'].includes(String(quote.status))) throw conflict('The Vendor Quotation must be accepted in PostgreSQL before creating a Purchase Order.');
    const activeRevisionNumber = Number(quote.active_revision_number || 0);
    const activeRevisionStatus = await client.query(
      `SELECT event_type FROM vendor_quotation_revision_events
       WHERE quotation_number=$1 AND revision_number=$2
       ORDER BY id DESC LIMIT 1`,
      [quotationNumber, activeRevisionNumber]
    );
    if (activeRevisionStatus.rows[0]?.event_type !== 'APPROVED') {
      throw conflict('Only the latest approved Vendor Quotation revision can be converted to a Purchase Order.');
    }
    if (quote.payload.poNumber || quote.payload.purchaseOrderNumber || ['PO Created', 'Ordered'].includes(quote.status)) throw conflict('This Vendor Quotation already generated a Purchase Order.');
    validatePurchaseOrderSnapshot(data, quote);
    const poNumber = String(data.reference).trim();
    const indentNumber = String(data.payload.poDetails.indentRef || '').trim() || null;
    const enquiryResult = await client.query('SELECT * FROM vendor_enquiries WHERE enquiry_number=$1 AND deleted_at IS NULL FOR UPDATE', [quote.enquiry_number]);
    const enquiry = enquiryResult.rows[0];
    if (!enquiry) throw conflict('The Vendor Enquiry for this quotation is unavailable in PostgreSQL.');
    const prNumber = String(data.payload.poDetails.prRef || '').trim();
    if (String(enquiry.pr_number || '') !== prNumber) {
      throw bad('Purchase Order Purchase Request reference must match the Vendor Enquiry source.');
    }
    let purchaseRequest = null;
    if (prNumber) {
      const result = await client.query("SELECT * FROM purchase_requests WHERE pr_number=$1 AND deleted_at IS NULL FOR UPDATE", [prNumber]);
      purchaseRequest = result.rows[0];
      if (!purchaseRequest || purchaseRequest.status !== 'Approved') {
        throw conflict(`Purchase Request ${prNumber} must be active and Approved before Purchase Order conversion.`);
      }
      if (purchaseRequest.payload.poNumber && String(purchaseRequest.payload.poNumber) !== String(data.reference)) {
        throw conflict(`Purchase Request ${prNumber} is already linked to Purchase Order ${purchaseRequest.payload.poNumber}.`);
      }
    }
    if (String(data.payload.poDetails.indentRef || '') !== String(enquiry.indent_number || '')) throw bad('Purchase Order Indent reference does not match the Vendor Enquiry linked to the accepted quotation.');
    let indent = null;
    if (indentNumber) {
      const result = await client.query('SELECT * FROM purchase_indents WHERE indent_number=$1 AND deleted_at IS NULL FOR UPDATE', [indentNumber]);
      indent = result.rows[0];
      if (!indent) throw conflict('The referenced Purchase Indent is unavailable in PostgreSQL.');
      const indentPurchaseType = effectiveIndentPurchaseType(indent);
      const expectedDestination = indentPurchaseType === 'PROJECT_PO' ? 'PROJECT_STORE'
        : indentPurchaseType === 'CONSUMABLES' ? 'CONSUMABLES_STORE' : 'REGULAR_STORE';
      if (String(data.payload.poDetails.storeDestination || 'REGULAR_STORE').toUpperCase() !== expectedDestination) {
        throw bad(`Purchase Order Store Destination must match the ${indentPurchaseType} source Purchase Indent.`);
      }
      if (indent.status === 'Cancelled') throw conflict(`Purchase Indent ${indentNumber} is Cancelled and cannot be converted.`);
      if (!indent.payload.adminApprovedAt) throw conflict(`Purchase Indent ${indentNumber} requires Admin approval before conversion.`);
    }
    const requestedPurchaseType = String(
      indent ? effectiveIndentPurchaseType(indent) :
        (data.purchaseType || data.payload.purchaseType || data.payload.poDetails.purchaseType ||
          (data.payload.poDetails.storeDestination === 'PROJECT_STORE' ? 'PROJECT_PO' :
            data.payload.poDetails.storeDestination === 'CONSUMABLES_STORE' ? 'CONSUMABLES' : 'REGULAR_PO'))
    ).trim().toUpperCase().replace(/[ -]+/g, '_');
    if (!['REGULAR_PO', 'PROJECT_PO', 'CONSUMABLES'].includes(requestedPurchaseType)) {
      throw bad('Purchase Order Purchase Type must be Regular PO, Project PO or Consumables.');
    }
    const expectedDestination = requestedPurchaseType === 'PROJECT_PO' ? 'PROJECT_STORE'
      : requestedPurchaseType === 'CONSUMABLES' ? 'CONSUMABLES_STORE' : 'REGULAR_STORE';
    if (String(data.payload.poDetails.storeDestination || 'REGULAR_STORE').toUpperCase() !== expectedDestination) {
      throw bad(`Purchase Order Purchase Type ${requestedPurchaseType} must use ${expectedDestination}.`);
    }
    // Persist the same source type on the PO snapshot as on its authoritative
    // Purchase Indent, so downstream APIs do not have to infer from PO number.
    data.purchaseType = requestedPurchaseType;
    data.payload.purchaseType = requestedPurchaseType;
    data.payload.poDetails.purchaseType = requestedPurchaseType;
    const inserted = await client.query(
      `INSERT INTO purchase_orders(po_number,quotation_number,quotation_revision_number,indent_number,pr_number,vendor_name,status,payload,create_token,created_by,updated_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$10) RETURNING *`,
      [poNumber, quotationNumber, activeRevisionNumber, indentNumber, prNumber, quote.vendor_name, String(data.status || data.payload.poDetails.poStatus || 'Submitted'), JSON.stringify(data), token, req.user.email]
    );
    const quoteAfter = { ...quote.payload, status: 'PO Created', poNumber, purchaseOrderId: poNumber, purchaseOrderNumber: poNumber, poCreatedDate: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await client.query("UPDATE vendor_quotations SET status='PO Created',payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE quotation_number=$1", [quotationNumber, JSON.stringify(quoteAfter), req.user.email]);
    await audit(client, req, 'vendorQuotation', quotationNumber, 'PURCHASE_ORDER_CREATED', quote.payload, quoteAfter);
    const enquiryAfter = { ...enquiry.payload, status: 'Closed', poNumber, closedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await client.query("UPDATE vendor_enquiries SET status='Closed',payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3 WHERE enquiry_number=$1", [enquiry.enquiry_number, JSON.stringify(enquiryAfter), req.user.email]);
    await audit(client, req, 'vendorEnquiry', enquiry.enquiry_number, 'PURCHASE_ORDER_CREATED', enquiry.payload, enquiryAfter);
    let indentAfter = null;
    if (indent) {
      const sourceItems = await loadPurchaseIndentItems(client, indent);
      const totals = await existingIndentAllocationTotals(client, indentNumber, sourceItems);
      const hasUnallocatedQuantity = sourceItems.some((item, index) =>
        Number(item.required_qty) - totals[index] > 0.00005
      );
      const activeEnquiries = await client.query(
        `SELECT count(DISTINCT enquiry.enquiry_number)::int AS total,
                count(DISTINCT order_row.po_number)::int AS converted
         FROM vendor_enquiries enquiry
         LEFT JOIN vendor_quotations quotation
           ON quotation.enquiry_number=enquiry.enquiry_number AND quotation.deleted_at IS NULL
         LEFT JOIN purchase_orders order_row
           ON order_row.quotation_number=quotation.quotation_number AND order_row.deleted_at IS NULL
         WHERE enquiry.indent_number=$1 AND enquiry.deleted_at IS NULL AND enquiry.status <> 'Cancelled'
           AND lower(enquiry.status) <> 'rejected'
           AND (
             NOT EXISTS (SELECT 1 FROM vendor_quotations current_quote
                         WHERE current_quote.enquiry_number=enquiry.enquiry_number AND current_quote.deleted_at IS NULL)
             OR EXISTS (SELECT 1 FROM vendor_quotations active_quote
                        WHERE active_quote.enquiry_number=enquiry.enquiry_number AND active_quote.deleted_at IS NULL
                          AND lower(active_quote.status) <> 'rejected')
           )
           AND NOT EXISTS (
             SELECT 1 FROM vendor_enquiry_items line
             WHERE line.enquiry_number=enquiry.enquiry_number
               AND line.allocated_qty > COALESCE((
                 SELECT SUM(transfer.transferred_qty)
                 FROM vendor_enquiry_allocation_transfers transfer
                 JOIN vendor_enquiries followup
                   ON followup.enquiry_number=transfer.followup_enquiry_number
                 WHERE transfer.source_enquiry_number=line.enquiry_number
                   AND transfer.source_line_number=line.source_line_number
                   AND followup.deleted_at IS NULL AND followup.status <> 'Cancelled'
               ),0) + 0.00005
           )`,
        [indentNumber]
      );
      const allEnquiriesConverted = Number(activeEnquiries.rows[0]?.total || 0) > 0
        && Number(activeEnquiries.rows[0]?.converted || 0) >= Number(activeEnquiries.rows[0]?.total || 0);
      const nextIndentStatus = hasUnallocatedQuantity
        ? (indent.status === 'Converted to PO' ? 'Under Purchase Review' : indent.status)
        : allEnquiriesConverted ? 'Converted to PO' : indent.status;
      const previousPoNumbers = Array.isArray(indent.payload.poNumbers) ? indent.payload.poNumbers : [];
      const poNumbers = Array.from(new Set([...previousPoNumbers, ...(indent.payload.poNumber ? [indent.payload.poNumber] : []), poNumber]));
      indentAfter = {
        ...indent.payload,
        status: nextIndentStatus,
        poNumber: indent.payload.poNumber || poNumber,
        poNumbers,
        convertedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        history: [...(indent.payload.history || []), { action: 'Converted to Purchase Order', details: `PO ${poNumber}`, at: new Date().toISOString(), by: req.user.email }]
      };
      await client.query('UPDATE purchase_indents SET status=$2,payload=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE indent_number=$1', [indentNumber, nextIndentStatus, JSON.stringify(indentAfter), req.user.email]);
      await audit(client, req, 'purchaseIndent', indentNumber, 'CONVERTED_TO_PO', indent.payload, indentAfter);
    }
    let purchaseRequestAfter = null;
    if (purchaseRequest) {
      purchaseRequestAfter = { ...purchaseRequest.payload, status: 'Converted to PO', poNumber, convertedAt: new Date().toISOString() };
      await client.query(
        "UPDATE purchase_requests SET status='Converted to PO',payload=$2::jsonb,version=version+1,updated_by=$3,updated_at=now() WHERE pr_number=$1",
        [prNumber, JSON.stringify(purchaseRequestAfter), req.user.email]
      );
      await client.query(
        `INSERT INTO purchase_request_audit(pr_number,actor_id,actor_email,actor_role,action,reason,before_values,after_values)
         VALUES($1,$2,$3,$4,'CONVERTED_TO_PO',$5,$6::jsonb,$7::jsonb)`,
        [prNumber, req.user?.id || null, req.user.email, req.user?.role || req.user?.roleKey || '', `Converted to Purchase Order ${poNumber}`, JSON.stringify(safeAuditValues(purchaseRequest.payload)), JSON.stringify(safeAuditValues(purchaseRequestAfter))]
      );
    }
    await poAudit(client, req, poNumber, 'CREATE_FROM_ACCEPTED_QUOTATION', null, data);
    const destination = requestedPurchaseType === 'PROJECT_PO' ? 'Project Store'
      : requestedPurchaseType === 'CONSUMABLES' ? 'Consumables Store' : 'Regular Store';
    const targetPath = requestedPurchaseType === 'PROJECT_PO' ? '/store/project/material-receipts'
      : requestedPurchaseType === 'CONSUMABLES' ? '/store/consumables/inward'
        : '/store/regular/material-receipts';
    await notifyEvent(client, req, {
      eventKey: `purchase-order-created:${poNumber}`,
      targetDepartment: 'Store Department',
      targetPermission: 'receipt.create',
      sourceDepartment: 'Purchase Department',
      type: 'purchase_order_receipt_pending',
      category: 'requests',
      severity: 'warning',
      title: 'Purchase Order Ready for Receiving',
      message: `Purchase Order ${poNumber} for ${quote.vendor_name} (${destination}) has been created and is awaiting material receipt${data.payload?.poDetails?.indentRef ? ` against Indent ${data.payload.poDetails.indentRef}` : ''}.`,
      referenceId: poNumber,
      documentType: 'Purchase Order',
      documentNumber: poNumber,
      action: 'Record Material Receipt',
      actionRequired: 'Receive material and record Material Receipt / Quality Check',
      navigationPath: targetPath,
      metadata: { poNumber, quotationNumber, indentNumber, prNumber, vendorName: quote.vendor_name, purchaseType: requestedPurchaseType, storeDestination: destination, total: data.payload?.totals?.grandTotal ?? null }
    });
    await client.query('COMMIT');
    res.status(201).json({ record: poView(inserted.rows[0]), quotation: { ...quoteAfter, version: Number(quote.version) + 1 }, enquiry: { ...enquiryAfter, version: Number(enquiry.version) + 1 }, indent: indentAfter ? { ...withoutIndentDeliveryDate(indentAfter), version: Number(indent.version) + 1 } : null, purchaseRequest: purchaseRequest ? { ...purchaseRequestAfter, version: Number(purchaseRequest.version) + 1 } : null, duplicate: false });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
const writeRecord = async (client, req, kind, d, id, payload, token, existing = null) => {
  const status = String(payload.status || 'Draft');
  const common = [id, String(payload.soNumber || ''), String(payload.projectId || ''), status, JSON.stringify(payload), token || null, req.user.email];
  if (kind === 'purchaseIndent') {
    const sourceProductionRequirementNumber = String(
      payload.sourceProductionRequirementNumber ||
      (['productionRequirement', 'productionProjectRequirement'].includes(String(payload.sourceType || ''))
        ? payload.requirementNumber || ''
        : '')
    ).trim() || null;
    const indentPurchaseType = (() => {
      const explicit = String(payload.purchaseType || '').trim().toUpperCase();
      if (explicit) return explicit;
      if (String(payload.sourceType || '') === 'productionProjectRequirement') return 'PROJECT_PO';
      if (payload.sourceConsumablesRequestId) return 'CONSUMABLES';
      return 'REGULAR_PO';
    })();
    const row = await client.query(
      `INSERT INTO purchase_indents(indent_number,so_number,project_id,status,purchase_type,
         source_production_requirement_number,payload,create_token,created_by,updated_by)
       VALUES($1,$2,$3,$4,$8,$9,$5::jsonb,$6,$7,$7) RETURNING *`,
      [...common, indentPurchaseType, sourceProductionRequirementNumber]);
    return row.rows[0];
  }
  if (kind === 'vendorEnquiry') {
    const vals = [id, payload.indentNumber ? String(payload.indentNumber) : null, String(payload.prNumber || ''), status, JSON.stringify(payload), token || null, req.user.email];
    const row = await client.query(
      `INSERT INTO vendor_enquiries(enquiry_number,indent_number,pr_number,status,payload,create_token,created_by,updated_by)
       VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$7) RETURNING *`, vals);
    return row.rows[0];
  }
  const vals = [id, String(payload.enquiryNumber), String(payload.vendorId || ''), String(payload.vendorName).trim(), status, JSON.stringify(payload), token || null, req.user.email];
  const row = await client.query(
    `INSERT INTO vendor_quotations(quotation_number,enquiry_number,vendor_id,vendor_name,status,payload,create_token,created_by,updated_by)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$8) RETURNING *`, vals);
  return row.rows[0];
};
const writeVendorEnquiryItems = async (client, enquiryNumber, indentNumber, allocations) => {
  for (const allocation of allocations) {
    await client.query(
      `INSERT INTO vendor_enquiry_items(enquiry_number,indent_number,source_line_number,allocated_qty,enquiry_qty,payload)
       VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
      [enquiryNumber, indentNumber, allocation.sourceLineNumber, allocation.allocatedQty, allocation.enquiryQty ?? allocation.allocatedQty, JSON.stringify(allocation.item)]
    );
  }
};

router.get('/sequences/:kind/next', async (req, res) => {
  const d = definition(req.params.kind); authorize(req, d.writePermissions || d.permissions);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const number = await reserveProcurementNumber(client, req.params.kind);
    await client.query('COMMIT');
    res.json({ number });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

router.get('/vendor-enquiries/vendors', async (req, res) => {
  authorize(req, definitions.vendorEnquiry.writePermissions);
  const search = String(req.query.search || '').trim().slice(0, 100);
  const result = await getPool().query(
    `SELECT id,vendor_code,name,contact_person,phone,email,payload->>'product' AS product,payload->>'seq' AS payload_seq
     FROM vendors
     WHERE deleted_at IS NULL
       AND ($1='' OR name ILIKE '%' || $1 || '%' OR vendor_code ILIKE '%' || $1 || '%' OR contact_person ILIKE '%' || $1 || '%')
     ORDER BY lower(name),id
     LIMIT 50`,
    [search]
  );
  res.json({
    records: result.rows.map((row) => ({
      id: row.id,
      seq: Number(row.payload_seq) || Number(String(row.vendor_code || '').replace(/\D/g, '')) || row.id,
      name: row.name,
      vendorCode: row.vendor_code,
      contactPerson: row.contact_person,
      phone: row.phone,
      email: row.email,
      product: row.product || 'Other'
    }))
  });
});

router.get('/vendor-quotations/:number/revisions', async (req, res) => {
  authorize(req, ['purchase_request.view']);
  const quotationNumber = String(req.params.number || '').trim();
  const quotation = await getPool().query(
    'SELECT active_revision_number FROM vendor_quotations WHERE quotation_number=$1 AND deleted_at IS NULL',
    [quotationNumber]
  );
  if (!quotation.rowCount) throw Object.assign(new Error('Vendor Quotation not found.'), { status: 404 });
  const revisions = await getPool().query(
    `SELECT revision_number,snapshot,submitted_by,submitted_at
     FROM vendor_quotation_revisions WHERE quotation_number=$1
     ORDER BY revision_number DESC`,
    [quotationNumber]
  );
  const events = await getPool().query(
    `SELECT revision_number,event_type,actor_email,actor_name,actor_department,actor_role,
            reason,purchase_remarks,rejection_reason,created_at
     FROM vendor_quotation_revision_events WHERE quotation_number=$1
     ORDER BY id`,
    [quotationNumber]
  );
  const followups = await getPool().query(
    `SELECT followup.followup_enquiry_number,followup.parent_enquiry_number,
            followup.indent_number,followup.reason,followup.created_by,followup.created_at,
            enquiry.payload->>'vendorName' AS vendor_name,enquiry.status
     FROM vendor_enquiry_followups followup
     JOIN vendor_enquiries enquiry
       ON enquiry.enquiry_number=followup.followup_enquiry_number
     WHERE followup.source_quotation_number=$1 AND enquiry.deleted_at IS NULL
     ORDER BY followup.created_at DESC`,
    [quotationNumber]
  );
  const eventsByRevision = new Map();
  const activity = events.rows.map((event) => ({
    revisionNumber: Number(event.revision_number),
    type: event.event_type,
    actorEmail: event.actor_email,
    actorName: event.actor_name,
    actorDepartment: event.actor_department,
    actorRole: event.actor_role,
    reason: event.reason,
    purchaseRemarks: event.purchase_remarks,
    rejectionReason: event.rejection_reason,
    at: event.created_at?.toISOString?.() || event.created_at
  }));
  for (const event of events.rows) {
    const list = eventsByRevision.get(Number(event.revision_number)) || [];
    list.push({
      type: event.event_type,
      actorEmail: event.actor_email,
      actorName: event.actor_name,
      actorDepartment: event.actor_department,
      actorRole: event.actor_role,
      reason: event.reason,
      purchaseRemarks: event.purchase_remarks,
      rejectionReason: event.rejection_reason,
      at: event.created_at?.toISOString?.() || event.created_at
    });
    eventsByRevision.set(Number(event.revision_number), list);
  }
  res.json({
    activeRevisionNumber: Number(quotation.rows[0].active_revision_number || 0),
    activity,
    revisions: revisions.rows.map((revision) => ({
      revisionNumber: Number(revision.revision_number),
      snapshot: revision.snapshot,
      submittedBy: revision.submitted_by,
      submittedAt: revision.submitted_at?.toISOString?.() || revision.submitted_at || null,
      events: eventsByRevision.get(Number(revision.revision_number)) || []
    })),
    followupEnquiries: followups.rows.map((followup) => ({
      enquiryNumber: followup.followup_enquiry_number,
      parentEnquiryNumber: followup.parent_enquiry_number,
      indentNumber: followup.indent_number,
      reason: followup.reason,
      vendorName: followup.vendor_name,
      status: followup.status,
      createdBy: followup.created_by,
      createdAt: followup.created_at?.toISOString?.() || followup.created_at
    }))
  });
});

router.post('/vendor-quotations/:number/revision-requests', async (req, res) => {
  const permissions = ['vendor_quotation.revision.request', 'vendor_quotation.revision'];
  authorize(req, permissions);
  const isAdmin = req.user?.roleKey === 'admin' || req.user?.activeDepartment === 'Admin';
  const hasPurchaseRole = req.user?.activeDepartment === 'Purchase Department'
    && ['purchase_manager', 'purchase_employee'].includes(req.user?.roleKey);
  if (isAdmin || !hasPurchaseRole) {
    throw Object.assign(new Error('Only Purchase users can mark a revision request as sent.'), { status: 403 });
  }
  const quotationNumber = String(req.params.number || '').trim();
  const purchaseRemarks = String(req.body?.purchaseRemarks || '').trim();
  if (purchaseRemarks.length > 2000) throw bad('Purchase remarks cannot exceed 2,000 characters.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      'SELECT * FROM vendor_quotations WHERE quotation_number=$1 AND deleted_at IS NULL FOR UPDATE',
      [quotationNumber]
    );
    if (!selected.rowCount) throw Object.assign(new Error('Vendor Quotation not found.'), { status: 404 });
    const quotation = selected.rows[0];
    if (quotation.status !== 'Rejected') throw conflict('A revision request can only be marked as sent for a rejected Vendor Quotation.');
    const revisionNumber = Number(quotation.active_revision_number || 0);
    const latest = await client.query(
      `SELECT event_type,reason FROM vendor_quotation_revision_events
       WHERE quotation_number=$1 AND revision_number=$2 ORDER BY id DESC LIMIT 1`,
      [quotationNumber, revisionNumber]
    );
    if (latest.rows[0]?.event_type === 'REQUESTED') {
      await client.query('COMMIT');
      return res.json({ status: 'Revision Requested', revisionNumber, duplicate: true });
    }
    if (latest.rows[0]?.event_type !== 'REJECTED') {
      throw conflict('Only the latest rejected quotation revision can be marked as sent.');
    }
    const rejectionReason = String(quotation.payload?.rejectionReason || latest.rows[0]?.reason || '');
    await writeQuotationRevisionEvent(client, req, {
      quotationNumber,
      revisionNumber,
      eventType: 'REQUESTED',
      reason: purchaseRemarks || 'Revision request marked as sent.',
      purchaseRemarks,
      rejectionReason,
      eventKey: `vendor-quotation-revision-requested:${quotationNumber}:${revisionNumber}:${randomUUID()}`
    });
    await audit(client, req, 'vendorQuotation', quotationNumber, 'REVISION_REQUEST_MARKED_SENT', {
      status: 'Rejected',
      revisionNumber,
      rejectionReason
    }, {
      status: 'Revision Requested',
      revisionNumber,
      purchaseRemarks
    });
    await client.query('COMMIT');
    res.status(201).json({ status: 'Revision Requested', revisionNumber, duplicate: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

router.post('/vendor-enquiries/:number/emails', async (req, res) => {
  authorize(req, ['vendor_enquiry.create']);
  const enquiryNumber = String(req.params.number || '').trim();
  const subject = String(req.body?.subject || '').trim();
  const body = String(req.body?.body || '').trim();
  const idempotencyKey = String(req.body?.idempotencyKey || req.get('idempotency-key') || '').trim();
  const rawDocumentIds = req.body?.documentIds ?? [];
  if (!subject || subject.length > 500) throw bad('An email subject of 1–500 characters is required.');
  if (!body || body.length > 50000) throw bad('Email content of 1–50,000 characters is required.');
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(idempotencyKey)) throw bad('A valid email idempotency key is required.');
  if (!Array.isArray(rawDocumentIds) || rawDocumentIds.length > 10) throw bad('Select no more than 10 procurement documents.');
  const documentIds = [...new Set(rawDocumentIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (documentIds.length !== rawDocumentIds.length) throw bad('Document IDs must be non-empty and unique.');

  const client = await getPool().connect();
  let emailRecord;
  let mailMessage;
  try {
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT enquiry.*,followup.parent_enquiry_number,followup.source_quotation_number
       FROM vendor_enquiry_followups followup
       JOIN vendor_enquiries enquiry
         ON enquiry.enquiry_number=followup.followup_enquiry_number
       WHERE followup.followup_enquiry_number=$1 AND enquiry.deleted_at IS NULL
       FOR UPDATE OF enquiry`,
      [enquiryNumber]
    );
    if (!selected.rowCount) throw Object.assign(new Error('Follow-up Vendor Enquiry not found.'), { status: 404 });
    const enquiry = selected.rows[0];
    const vendorId = enquiry.vendor_id || enquiry.payload?.vendorId;
    const vendorName = enquiry.vendor_name || enquiry.payload?.vendorName;
    const vendorResult = await client.query(
      `SELECT id::text AS id,name,email FROM vendors
       WHERE deleted_at IS NULL
         AND (($1<>'' AND (id::text=$1 OR vendor_code=$1))
           OR ($1='' AND lower(name)=lower($2)))
       ORDER BY id LIMIT 2`,
      [String(vendorId || '').trim(), String(vendorName || '').trim()]
    );
    if (vendorResult.rowCount !== 1) {
      throw conflict(vendorResult.rowCount ? 'The Vendor Master match is ambiguous.' : 'The linked Vendor Master record could not be found.');
    }
    const vendor = vendorResult.rows[0];
    if (validateEmail(vendor.email, { required: true })) {
      throw conflict(`Vendor ${vendor.name} does not have a valid email address in Vendor Master.`);
    }
    const requestHash = createHash('sha256').update(canonical({
      enquiryNumber,
      recipient: vendor.email,
      subject,
      body,
      documentIds
    })).digest('hex');
    const previous = await client.query(
      'SELECT id,status,request_hash,provider_message_id,created_at,sent_at FROM procurement_email_history WHERE idempotency_key=$1 FOR UPDATE',
      [idempotencyKey]
    );
    if (previous.rowCount) {
      const row = previous.rows[0];
      if (row.request_hash !== requestHash) throw conflict('This email idempotency key was already used for different content.');
      await client.query('COMMIT');
      if (row.status === 'SENT') {
        return res.json({
          email: {
            id: row.id,
            status: row.status,
            providerMessageId: row.provider_message_id,
            createdAt: row.created_at,
            sentAt: row.sent_at
          },
          duplicate: true
        });
      }
      return res.status(409).json({
        error: `This email attempt is already ${row.status.toLowerCase()}. Use a new email attempt to retry.`,
        email: { id: row.id, status: row.status }
      });
    }
    const relatedEnquiries = [enquiryNumber, enquiry.parent_enquiry_number].filter(Boolean);
    const relatedQuotations = [enquiry.source_quotation_number].filter(Boolean);
    const attachments = documentIds.length
      ? await client.query(
        `SELECT document.id,blob.file_name,blob.mime_type,blob.size_bytes,blob.content
         FROM procurement_documents document
         JOIN file_blobs blob ON blob.id=document.id
         WHERE document.id=ANY($1::text[]) AND blob.scope='procurement'
           AND (document.enquiry_number=ANY($2::text[]) OR document.quotation_number=ANY($3::text[]))
         ORDER BY document.uploaded_at,document.id`,
        [documentIds, relatedEnquiries, relatedQuotations]
      )
      : { rows: [] };
    if (attachments.rows.length !== documentIds.length) {
      throw Object.assign(new Error('One or more selected documents are not linked to this Vendor Enquiry or Quotation.'), { status: 403 });
    }
    if (attachments.rows.reduce((total, attachment) => total + Number(attachment.size_bytes || 0), 0) > 20 * 1024 * 1024) {
      throw bad('Email attachments cannot exceed 20 MB in total.');
    }
    const emailId = randomUUID();
    const inserted = await client.query(
      `INSERT INTO procurement_email_history
         (id,email_type,enquiry_number,vendor_id,vendor_name,recipient_email,subject,body,
          sent_by,sent_by_name,sent_by_department,status,idempotency_key,request_hash)
       VALUES($1,'vendor_enquiry',$2,$3,$4,$5,$6,$7,$8,$9,$10,'PENDING',$11,$12)
       RETURNING id,status,created_at,sent_at`,
      [emailId, enquiryNumber, vendor.id, vendor.name, vendor.email, subject, body,
        req.user?.email || '', req.user?.name || req.user?.username || req.user?.email || '',
        req.user?.department || req.user?.activeDepartment || '', idempotencyKey, requestHash]
    );
    for (const attachment of attachments.rows) {
      await client.query('INSERT INTO procurement_email_attachments(email_id,document_id) VALUES($1,$2)', [emailId, attachment.id]);
    }
    await audit(client, req, 'vendorEnquiry', enquiryNumber, 'EMAIL_PENDING', null, { emailId, status: 'PENDING', recipient: vendor.email, subject });
    await client.query('COMMIT');
    emailRecord = inserted.rows[0];
    mailMessage = {
      to: vendor.email,
      subject,
      text: body,
      attachments: attachments.rows.map((attachment) => ({
        filename: attachment.file_name,
        contentType: attachment.mime_type,
        content: attachment.content
      }))
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  const recordEmailDelivery = async (status, providerMessageId = '', errorMessage = '') => {
    const outcomeClient = await getPool().connect();
    try {
      await outcomeClient.query('BEGIN');
      await outcomeClient.query(
        `UPDATE procurement_email_history
         SET status=$2,provider_message_id=$3,sent_at=CASE WHEN $2='SENT' THEN now() ELSE sent_at END,
             error_message=$4
         WHERE id=$1 AND status='PENDING'`,
        [emailRecord.id, status, providerMessageId, errorMessage]
      );
      await audit(
        outcomeClient,
        req,
        'vendorEnquiry',
        enquiryNumber,
        status === 'SENT' ? 'EMAIL_SENT' : 'EMAIL_FAILED',
        { status: 'PENDING' },
        { emailId: emailRecord.id, status, providerMessageId: providerMessageId || null, error: errorMessage || '' }
      );
      await outcomeClient.query('COMMIT');
    } catch (error) {
      await outcomeClient.query('ROLLBACK');
      throw error;
    } finally {
      outcomeClient.release();
    }
  };

  let delivery;
  try {
    delivery = await sendEmail(mailMessage);
    const recipient = String(mailMessage.to).toLowerCase();
    const rejected = Array.isArray(delivery?.rejected) && delivery.rejected.some((address) => String(address).toLowerCase() === recipient);
    const accepted = Array.isArray(delivery?.accepted)
      ? delivery.accepted.some((address) => String(address).toLowerCase() === recipient)
      : !rejected;
    if (!accepted || rejected) throw new Error('SMTP server did not accept the vendor recipient.');
  } catch (error) {
    const message = String(error?.message || 'Email delivery failed.').slice(0, 1000);
    await recordEmailDelivery('FAILED', '', message);
    return res.status(502).json({
      error: message.slice(0, 500),
      email: { id: emailRecord.id, status: 'FAILED' }
    });
  }
  await recordEmailDelivery('SENT', String(delivery?.messageId || '').slice(0, 1000));
  res.status(201).json({
    email: {
      id: emailRecord.id,
      status: 'SENT',
      providerMessageId: delivery?.messageId || null,
      createdAt: emailRecord.created_at,
      sentAt: new Date().toISOString()
    },
    duplicate: false
  });
});

router.get('/vendor-enquiries/:number/emails', async (req, res) => {
  authorize(req, ['purchase_request.view']);
  const enquiryNumber = String(req.params.number || '').trim();
  const enquiry = await getPool().query(
    'SELECT enquiry_number FROM vendor_enquiries WHERE enquiry_number=$1 AND deleted_at IS NULL',
    [enquiryNumber]
  );
  if (!enquiry.rowCount) throw Object.assign(new Error('Vendor Enquiry not found.'), { status: 404 });
  const result = await getPool().query(
    `SELECT email.id,email.email_type,email.quotation_number,email.enquiry_number,email.revision_number,
            email.vendor_id,email.vendor_name,email.recipient_email,email.subject,email.body,email.sent_by,
            email.sent_by_name,email.sent_by_department,email.status,email.provider_message_id,
            email.error_message,email.created_at,email.sent_at,
            COALESCE(
              jsonb_agg(jsonb_build_object(
                'id',document.id,'fileName',blob.file_name,'mimeType',blob.mime_type,
                'sizeBytes',blob.size_bytes,'category',document.category
              ) ORDER BY document.uploaded_at,document.id)
              FILTER (WHERE document.id IS NOT NULL),
              '[]'::jsonb
            ) AS attachments
     FROM procurement_email_history email
     LEFT JOIN procurement_email_attachments email_attachment ON email_attachment.email_id=email.id
     LEFT JOIN procurement_documents document ON document.id=email_attachment.document_id
     LEFT JOIN file_blobs blob ON blob.id=document.id
     WHERE email.enquiry_number=$1 AND email.email_type='vendor_enquiry'
     GROUP BY email.id
     ORDER BY email.created_at DESC,email.id`,
    [enquiryNumber]
  );
  res.json({ records: result.rows.map((row) => ({
    id: row.id,
    type: row.email_type,
    quotationNumber: row.quotation_number,
    enquiryNumber: row.enquiry_number,
    revisionNumber: row.revision_number == null ? null : Number(row.revision_number),
    vendorId: row.vendor_id,
    vendorName: row.vendor_name,
    recipientEmail: row.recipient_email,
    subject: row.subject,
    body: row.body,
    sentBy: row.sent_by,
    sentByName: row.sent_by_name,
    sentByDepartment: row.sent_by_department,
    status: row.status,
    providerMessageId: row.provider_message_id,
    error: row.error_message,
    createdAt: row.created_at?.toISOString?.() || row.created_at,
    sentAt: row.sent_at?.toISOString?.() || row.sent_at || null,
    attachments: row.attachments
  })) });
});

router.post('/vendor-quotations/:number/revisions', async (req, res) => {
  authorize(req, ['vendor_quotation.revision.submit', 'vendor_quotation.revision']);
  const quotationNumber = String(req.params.number || '').trim();
  const token = String(req.body?.submissionToken || '');
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(token)) throw bad('A valid revision submission idempotency token is required.');
  const patch = sanitizePayload('vendorQuotation', req.body?.data);
  const pdfInput = req.body?.revisedPdf || {};
  const pdfName = String(pdfInput.fileName || '').trim().slice(0, 300);
  const pdfMimeType = String(pdfInput.mimeType || '').trim().toLowerCase();
  const pdfBase64 = String(pdfInput.contentBase64 || '').replace(/\s+/g, '');
  if (!pdfName.toLowerCase().endsWith('.pdf') || pdfMimeType !== 'application/pdf') {
    throw bad('A revised Vendor Quotation PDF is required.');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(pdfBase64) || pdfBase64.length % 4 !== 0 || !pdfBase64) {
    throw bad('A valid base64 revised quotation PDF is required.');
  }
  const pdfContent = Buffer.from(pdfBase64, 'base64');
  const maxFileBytes = Number(process.env.MAX_FILE_BYTES) || 50 * 1024 * 1024;
  if (!pdfContent.length || pdfContent.length > maxFileBytes) {
    throw Object.assign(new Error(`Revised quotation PDF must be between 1 and ${maxFileBytes} bytes.`), { status: 413 });
  }
  if (pdfContent.subarray(0, Math.min(pdfContent.length, 1024)).indexOf(Buffer.from('%PDF-')) < 0 ||
      pdfContent.subarray(Math.max(0, pdfContent.length - 1024)).indexOf(Buffer.from('%%EOF')) < 0) {
    throw bad('The revised quotation file does not have a valid PDF signature.');
  }
  const pdfChecksum = createHash('sha256').update(pdfContent).digest('hex');
  const requestHash = createHash('sha256').update(canonical({ patch, pdfChecksum })).digest('hex');
  const version = Number(req.body?.version);
  if (!Number.isInteger(version) || version < 1) throw bad('The PostgreSQL version last read is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vendor-quotation-revision-token:${token}`]);
    const retry = await client.query(
      'SELECT * FROM vendor_quotation_revisions WHERE submission_token=$1 FOR SHARE',
      [token]
    );
    if (retry.rowCount) {
      if (retry.rows[0].quotation_number !== quotationNumber || retry.rows[0].submission_hash !== requestHash) {
        throw conflict('This revision submission token was already used for different data.');
      }
      const current = await readRecord(client, definitions.vendorQuotation, quotationNumber);
      if (!current || current.deleted_at) throw conflict('The Vendor Quotation revision is no longer available.');
      await client.query('COMMIT');
      return res.json({ record: view(current, definitions.vendorQuotation), revisionNumber: Number(retry.rows[0].revision_number), duplicate: true });
    }
    const current = await readRecord(client, definitions.vendorQuotation, quotationNumber, true);
    if (!current || current.deleted_at) throw Object.assign(new Error('Vendor Quotation not found.'), { status: 404 });
    if (Number(current.version) !== version) throw conflict('Record changed in PostgreSQL. Reload before submitting a revision.', view(current, definitions.vendorQuotation));
    if (current.status !== 'Rejected') throw conflict('Only a rejected Vendor Quotation can receive a new revision.');
    const activeRevisionNumber = Number(current.active_revision_number || 0);
    const latest = await client.query(
      `SELECT event_type FROM vendor_quotation_revision_events
       WHERE quotation_number=$1 AND revision_number=$2 ORDER BY id DESC LIMIT 1`,
      [quotationNumber, activeRevisionNumber]
    );
    if (latest.rows[0]?.event_type !== 'REQUESTED') {
      throw conflict('Purchase must request a revision before the revised quotation can be submitted.');
    }
    const enquiry = await readRecord(client, definitions.vendorEnquiry, current.enquiry_number, true);
    if (!enquiry || enquiry.deleted_at || enquiry.status === 'Cancelled') {
      throw conflict('Referenced active Vendor Enquiry does not exist in PostgreSQL.');
    }
    const nextRevisionNumber = activeRevisionNumber + 1;
    const submittedAt = new Date().toISOString();
    const revised = {
      ...current.payload,
      ...patch,
      quotationNumber,
      enquiryNumber: current.enquiry_number,
      vendorId: current.vendor_id,
      vendorName: current.vendor_name,
      revisionNumber: nextRevisionNumber,
      submittedBy: String(req.user?.name || req.user?.email || ''),
      submittedAt,
      status: 'Received',
      rejectionReason: '',
      rejectedBy: '',
      rejectedAt: '',
      rejectedDate: '',
      rejectedTime: '',
      acceptedBy: '',
      acceptedDate: '',
      acceptedTime: '',
      approvedBy: '',
      approvedAt: '',
      updatedAt: submittedAt
    };
    validate('vendorQuotation', revised);
    validateVendorEnquiryQuotation(enquiry, revised);
    const submitted = await client.query(
      `INSERT INTO vendor_quotation_revisions
         (quotation_number,revision_number,snapshot,submission_token,submission_hash,submitted_by,submitted_at)
       VALUES($1,$2,$3::jsonb,$4,$5,$6,$7)`,
      [quotationNumber, nextRevisionNumber, JSON.stringify(revised), token, requestHash,
        req.user.email, submittedAt]
    );
    void submitted;
    const documentId = randomUUID();
    const uploadedBy = String(req.user?.username || req.user?.email || req.user?.id || 'unknown').slice(0, 160);
    const documentMetadata = {
      procurementDocument: true,
      enquiryNumber: current.enquiry_number,
      quotationNumber,
      revisionNumber: nextRevisionNumber,
      category: 'revised_vendor_quotation'
    };
    await client.query(
      `INSERT INTO file_blobs
         (id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by,created_at,updated_at)
       VALUES($1,$2,'application/pdf',$3,'procurement',$4::jsonb,$5::bytea,$6,$7,now(),now())`,
      [documentId, pdfName, pdfContent.length, JSON.stringify(documentMetadata), pdfContent, pdfChecksum, uploadedBy]
    );
    await client.query(
      `INSERT INTO procurement_documents
         (id,enquiry_number,quotation_number,revision_number,category,uploaded_by)
       VALUES($1,$2,$3,$4,'revised_vendor_quotation',$5)`,
      [documentId, current.enquiry_number, quotationNumber, nextRevisionNumber, uploadedBy]
    );
    await client.query(
      `INSERT INTO erp_audit_log(user_id,email,role,module,record_id,record_label,action,reason,after_values)
       VALUES($1,$2,$3,'Procurement Documents',$4,$5,'UPLOAD','Revised Vendor Quotation PDF uploaded',$6::jsonb)`,
      [String(req.user?.id || ''), String(req.user?.email || ''), String(req.user?.role || ''),
        documentId, pdfName, JSON.stringify(documentMetadata)]
    );
    const updated = await client.query(
      `UPDATE vendor_quotations
       SET active_revision_number=$2,status='Received',payload=$3::jsonb,
           version=version+1,updated_at=now(),updated_by=$4
       WHERE quotation_number=$1 AND version=$5 RETURNING *`,
      [quotationNumber, nextRevisionNumber, JSON.stringify(revised), req.user.email, version]
    );
    if (!updated.rowCount) throw conflict('Record changed while the revision was being submitted.');
    await writeQuotationRevisionEvent(client, req, {
      quotationNumber,
      revisionNumber: nextRevisionNumber,
      eventType: 'SUBMITTED',
      eventKey: `vendor-quotation-revision-submitted:${quotationNumber}:${nextRevisionNumber}`
    });
    await audit(client, req, 'vendorQuotation', quotationNumber, 'REVISION_SUBMITTED',
      current.payload, revised);
    await writeVendorQuotationNotification(
      client, req, view(updated.rows[0], definitions.vendorQuotation), 'revision_submitted', nextRevisionNumber
    );
    await client.query('COMMIT');
    res.status(201).json({ record: view(updated.rows[0], definitions.vendorQuotation), revisionNumber: nextRevisionNumber, duplicate: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
});

router.post('/vendor-enquiries/:number/follow-ups', async (req, res) => {
  authorize(req, ['vendor_enquiry.followup.create', 'vendor_quotation.revision']);
  const parentEnquiryNumber = String(req.params.number || '').trim();
  const sourceQuotationNumber = String(req.body?.sourceQuotationNumber || '').trim();
  const reason = String(req.body?.reason || '').trim().slice(0, 2000);
  const vendorId = String(req.body?.vendorId || '').trim();
  const allocations = req.body?.allocations;
  const createToken = String(req.body?.createToken || '');
  if (!sourceQuotationNumber || !reason || !vendorId) {
    throw bad('Rejected quotation, alternate vendor and reason are required to create a follow-up enquiry.');
  }
  if (!Array.isArray(allocations) || !allocations.length) throw bad('Select at least one rejected material and quantity.');
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(createToken)) throw bad('A valid follow-up enquiry idempotency token is required.');
  const request = { parentEnquiryNumber, sourceQuotationNumber, reason, vendorId, allocations };
  const requestHash = createHash('sha256').update(canonical(request)).digest('hex');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vendor-enquiry-followup-token:${createToken}`]);
    const retry = await client.query(
      'SELECT * FROM vendor_enquiry_followups WHERE create_token=$1 FOR UPDATE',
      [createToken]
    );
    if (retry.rowCount) {
      if (retry.rows[0].request_hash !== requestHash) {
        throw conflict('This follow-up enquiry idempotency token was already used for different data.');
      }
      const saved = await readRecord(client, definitions.vendorEnquiry, retry.rows[0].followup_enquiry_number);
      if (!saved || saved.deleted_at) throw conflict('This follow-up enquiry is no longer available.');
      await client.query('COMMIT');
      return res.json({ record: view(saved, definitions.vendorEnquiry), duplicate: true });
    }

    const quoteResult = await client.query(
      'SELECT * FROM vendor_quotations WHERE quotation_number=$1 AND deleted_at IS NULL FOR UPDATE',
      [sourceQuotationNumber]
    );
    const quotation = quoteResult.rows[0];
    if (!quotation || quotation.status !== 'Rejected') {
      throw conflict('A rejected Vendor Quotation is required to create a follow-up enquiry.');
    }
    const quoteRevision = Number(quotation.active_revision_number || 0);
    const quoteDecision = await client.query(
      `SELECT event_type FROM vendor_quotation_revision_events
       WHERE quotation_number=$1 AND revision_number=$2 ORDER BY id DESC LIMIT 1`,
      [sourceQuotationNumber, quoteRevision]
    );
    if (quoteDecision.rows[0]?.event_type !== 'REJECTED') {
      throw conflict('The latest Vendor Quotation revision is not rejected.');
    }
    if (quotation.enquiry_number !== parentEnquiryNumber) {
      throw bad('The rejected Vendor Quotation does not belong to the selected Vendor Enquiry.');
    }
    const parent = await readRecord(client, definitions.vendorEnquiry, parentEnquiryNumber, true);
    if (!parent || parent.deleted_at || !parent.indent_number) {
      throw conflict('The original Vendor Enquiry or Purchase Indent is unavailable.');
    }
    const indentNumber = String(parent.indent_number);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vendor-enquiry-indent:${indentNumber}`]);
    const indent = await readRecord(client, definitions.purchaseIndent, indentNumber, true);
    if (!indent || indent.deleted_at || indent.status === 'Cancelled') {
      throw conflict('The original Purchase Indent is unavailable or cancelled.');
    }
    const vendorResult = await client.query(
      `SELECT id,vendor_code,name,contact_person,phone,email,payload->>'gstin' AS gstin
       FROM vendors WHERE deleted_at IS NULL
         AND (id::text=$1 OR lower(vendor_code)=lower($1))
       FOR SHARE`,
      [vendorId]
    );
    const vendor = vendorResult.rows[0];
    if (!vendor) throw bad('Select an active vendor from Vendor Master.');
    if (String(vendor.id) === String(quotation.vendor_id) ||
        String(vendor.name).trim().toLowerCase() === String(quotation.vendor_name).trim().toLowerCase()) {
      throw bad('A follow-up enquiry must use a different vendor.');
    }
    const sourceRows = await client.query(
      `SELECT source_line_number,allocated_qty,enquiry_qty,payload
       FROM vendor_enquiry_items WHERE enquiry_number=$1 ORDER BY source_line_number FOR UPDATE`,
      [parentEnquiryNumber]
    );
    const sourceItems = sourceRows.rows.map((row) => ({
      ...row.payload,
      sourceLineNumber: Number(row.source_line_number),
      allocatedQty: Number(row.allocated_qty),
      enquiryQty: Number(row.enquiry_qty),
      requiredQty: Number(row.enquiry_qty)
    }));
    const allowedLines = new Map();
    const quoteItems = Array.isArray(quotation.payload?.items) ? quotation.payload.items : [];
    quoteItems.forEach((line, index) => {
      const enquiryLine = enquiryLineForItem(line, index, sourceItems);
      if (!enquiryLine) return;
      const sourceItem = sourceItems[enquiryLine - 1];
      const qty = Number(line.quotedQty ?? line.requiredQty ?? sourceItem.enquiryQty);
      if (sourceItem && Number.isFinite(qty) && qty > 0) {
        allowedLines.set(Number(sourceItem.sourceLineNumber), Math.min(qty, Number(sourceItem.enquiryQty)));
      }
    });
    const normalized = [];
    const seen = new Set();
    for (const allocation of allocations) {
      const sourceLineNumber = Number(allocation?.sourceLineNumber);
      const quantity = Number(allocation?.quantity ?? allocation?.allocatedQty);
      const allowedQuantity = allowedLines.get(sourceLineNumber);
      if (!Number.isInteger(sourceLineNumber) || !allowedQuantity ||
          !Number.isFinite(quantity) || quantity <= 0) {
        throw bad('Each follow-up allocation must select a material line from the rejected quotation and use a positive quantity.');
      }
      if (seen.has(sourceLineNumber)) throw bad(`Duplicate follow-up allocation for Purchase Indent line ${sourceLineNumber}.`);
      seen.add(sourceLineNumber);
      const sourceItem = sourceItems.find((item) => Number(item.sourceLineNumber) === sourceLineNumber);
      const allocated = await client.query(
        'SELECT allocated_qty FROM vendor_enquiry_items WHERE enquiry_number=$1 AND source_line_number=$2',
        [parentEnquiryNumber, sourceLineNumber]
      );
      const transferred = await client.query(
        `SELECT COALESCE(SUM(transferred_qty),0)::numeric AS total
         FROM vendor_enquiry_allocation_transfers
         WHERE source_enquiry_number=$1 AND source_line_number=$2`,
        [parentEnquiryNumber, sourceLineNumber]
      );
      const remainingSourceAllocation = Number(allocated.rows[0]?.allocated_qty || 0) - Number(transferred.rows[0]?.total || 0);
      if (quantity > allowedQuantity + 0.00005 || quantity > remainingSourceAllocation + 0.00005) {
        throw conflict(`Follow-up quantity for Purchase Indent line ${sourceLineNumber} exceeds the rejected quotation or untransferred allocation.`);
      }
      normalized.push({
        sourceLineNumber,
        transferredQty: quantity,
        item: enquiryItemFromAllocation({
          line_number: sourceLineNumber,
          payload: sourceItem
        }, quantity)
      });
    }

    const enquiryNumber = await reserveProcurementNumber(client, 'vendorEnquiry');
    const alternateVendor = {
      vendorId: String(vendor.id),
      vendorMasterId: String(vendor.id),
      seq: Number(vendor.id) || vendor.vendor_code,
      name: vendor.name,
      vendorCode: vendor.vendor_code,
      contactPerson: vendor.contact_person || '',
      phone: vendor.phone || '',
      email: vendor.email || '',
      gstin: vendor.gstin || ''
    };
    const payload = {
      enquiryNumber,
      indentNumber,
      prNumber: parent.pr_number || '',
      soNumber: String(parent.payload.soNumber || indent.payload.soNumber || ''),
      projectId: String(parent.payload.projectId || indent.payload.projectId || ''),
      projectName: String(parent.payload.projectName || indent.payload.projectName || ''),
      customer: String(parent.payload.customer || indent.payload.customer || indent.payload.customerName || ''),
      requiredDate: String(parent.payload.requiredDate || indent.payload.requiredDate || ''),
      sourceType: 'Purchase Indent',
      vendorId: String(vendor.id),
      vendorName: vendor.name,
      vendors: [alternateVendor],
      items: normalized.map((entry) => entry.item),
      termsAndConditions: '',
      remarks: reason,
      validUntil: '',
      status: 'Draft',
      quotationNumbers: [],
      poNumber: '',
      parentEnquiryNumber,
      sourceQuotationNumber,
      followupReason: reason,
      createdAt: new Date().toISOString()
    };
    const followup = await writeRecord(
      client, req, 'vendorEnquiry', definitions.vendorEnquiry, enquiryNumber,
      payload, `vendor-enquiry-followup:${createToken}`
    );
    await writeVendorEnquiryItems(client, enquiryNumber, indentNumber, normalized.map((entry) => ({
      sourceLineNumber: entry.sourceLineNumber,
      allocatedQty: entry.transferredQty,
      item: entry.item
    })));
    await client.query(
      `INSERT INTO vendor_enquiry_followups
         (followup_enquiry_number,parent_enquiry_number,source_quotation_number,indent_number,reason,create_token,request_hash,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [enquiryNumber, parentEnquiryNumber, sourceQuotationNumber, indentNumber, reason, createToken, requestHash, req.user.email]
    );
    for (const entry of normalized) {
      await client.query(
        `INSERT INTO vendor_enquiry_allocation_transfers
           (followup_enquiry_number,source_enquiry_number,indent_number,source_line_number,transferred_qty)
         VALUES($1,$2,$3,$4,$5)`,
        [enquiryNumber, parentEnquiryNumber, indentNumber, entry.sourceLineNumber, entry.transferredQty]
      );
    }
    await audit(client, req, 'vendorEnquiry', enquiryNumber, 'CREATE_FOLLOWUP', null, payload, reason);
    await audit(client, req, 'vendorQuotation', sourceQuotationNumber, 'FOLLOWUP_ENQUIRY_CREATED',
      quotation.payload, { followupEnquiryNumber: enquiryNumber, vendorName: vendor.name }, reason);
    await client.query(
      `INSERT INTO erp_notifications
         (id,event_key,target_department,notification_type,title,message,reference_id,navigation_path,created_by)
       VALUES($1,$2,'Purchase Department','vendor_enquiry_followup_created',
         'Follow-up Vendor Enquiry Created',$3,$4,$5,$6)
       ON CONFLICT (event_key) DO NOTHING`,
      [
        randomUUID(),
        `vendor-enquiry-followup-created:${enquiryNumber}`,
        `Follow-up Vendor Enquiry ${enquiryNumber} was created for ${vendor.name} from rejected quotation ${sourceQuotationNumber}.`,
        enquiryNumber,
        `/vendor-enquiry/preview?enquiryNumber=${encodeURIComponent(enquiryNumber)}`,
        req.user?.email || ''
      ]
    );
    await client.query('COMMIT');
    res.status(201).json({ record: view(followup, definitions.vendorEnquiry), duplicate: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
});

router.get('/:kind', async (req, res) => {
  const d = definition(req.params.kind); authorize(req, d.permissions);
  const scope = requestedPurchaseTypeScope(req);
  let storeIndentFilter = '';
  if (d.table === 'purchase_indents') {
    if (scope === 'PROJECT_PO') storeIndentFilter = ` AND ${PROJECT_INDENT_SQL}`;
    else if (scope === 'CONSUMABLES') storeIndentFilter = ` AND upper(COALESCE(purchase_type,payload->>'purchaseType','')) = 'CONSUMABLES'`;
    else if (scope === 'REGULAR_PO') storeIndentFilter = ` AND NOT ${PROJECT_INDENT_SQL}`;
    else if (isStoreDepartment(req)) storeIndentFilter = ` AND NOT ${PROJECT_INDENT_SQL}`;
  }
  const result = await getPool().query(
    `SELECT * FROM ${d.table} WHERE deleted_at IS NULL${storeIndentFilter} ORDER BY updated_at DESC, ${d.id}`
  );
  let records = result.rows.map((row) => view(row, d));
  if (d.table === 'vendor_enquiries' && records.length) {
    const batches = await getPool().query(
      `SELECT enquiry_number,batch_token FROM vendor_enquiry_batch_records
       WHERE enquiry_number = ANY($1::text[])`,
      [records.map((record) => record.enquiryNumber)]
    );
    const batchByEnquiry = new Map(batches.rows.map((row) => [row.enquiry_number, row.batch_token]));
    records = records.map((record) => ({ ...record, enquiryBatchToken: batchByEnquiry.get(record.enquiryNumber) || '' }));
  }
  res.json({ records });
});
router.get('/:kind/:id', async (req, res) => {
  const d = definition(req.params.kind); authorize(req, d.permissions);
  const row = await readRecord(getPool(), d, req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Procurement record not found.' });
  if (d.table === 'purchase_indents') {
    const scope = requestedPurchaseTypeScope(req);
    const isProject = await isProjectIndentRow(getPool(), row);
    if (scope === 'PROJECT_PO' && !isProject) return res.status(404).json({ error: 'Procurement record not found.' });
    if (scope === 'REGULAR_PO' && isProject) return res.status(404).json({ error: 'Procurement record not found.' });
    if (!scope && isStoreDepartment(req) && isProject) {
      return res.status(404).json({ error: 'Procurement record not found.' });
    }
  }
  res.json({ record: view(row, d) });
});
router.post('/purchase-indents/from-project-requirement/:requirementNumber', async (req, res) => {
  authorize(req, ['project_requirement.indent.create']);
  const requirementNumber = String(req.params.requirementNumber || '').trim();
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(requirementNumber)) throw bad('A valid Production Requirement number is required.');
  const token = String(req.body?.createToken || '');
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(token)) throw bad('A valid idempotency token is required.');
  const requestedLines = req.body?.items;
  if (!Array.isArray(requestedLines) || !requestedLines.length) throw bad('Review and select at least one item for the Purchase Indent.');
  const requestHash = createHash('sha256').update(canonical({ requirementNumber, items: requestedLines })).digest('hex');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`procurement-create-token:${token}`]);
    const retry = await client.query('SELECT * FROM purchase_indents WHERE create_token=$1 FOR UPDATE', [token]);
    if (retry.rowCount) {
      if (retry.rows[0].deleted_at) throw conflict('Deleted record cannot be restored by retry.');
      if (retry.rows[0].payload?.projectRequirementCreateHash !== requestHash) {
        throw conflict('This idempotency token was already used for different Project PO data.');
      }
      await client.query('COMMIT');
      return res.json({ record: view(retry.rows[0], definitions.purchaseIndent), duplicate: true });
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project-requirement-indent:${requirementNumber}`]);
    const requirementResult = await client.query(
      'SELECT * FROM production_requirements WHERE requirement_number=$1 AND deleted_at IS NULL FOR UPDATE',
      [requirementNumber]
    );
    const requirement = requirementResult.rows[0];
    if (!requirement) throw conflict(`Production Requirement ${requirementNumber} is unavailable.`);
    if (String(requirement.purchase_type || requirement.payload?.purchaseType || '') !== 'PROJECT_PO') {
      throw conflict(`Production Requirement ${requirementNumber} is not a Project PO requirement.`);
    }
    if (['Draft', 'Cancelled'].includes(String(requirement.status))) {
      throw conflict(`Production Requirement ${requirementNumber} has not been submitted to Purchase.`);
    }

    const existing = await client.query(
      'SELECT indent_number FROM purchase_indents WHERE source_production_requirement_number=$1 FOR UPDATE',
      [requirementNumber]
    );
    if (existing.rowCount) throw conflict(`Project PO requirement ${requirementNumber} already has Purchase Indent ${existing.rows[0].indent_number}.`);

    const sourceRows = await client.query(
      `SELECT id,line_number,material_code,material_name,required_qty,unit,item_part_no,hsn_code,
              material_description,payload
         FROM production_requirement_items
        WHERE requirement_number=$1
        ORDER BY line_number
        FOR UPDATE`,
      [requirementNumber]
    );
    if (!sourceRows.rowCount) throw bad(`Production Requirement ${requirementNumber} has no item lines.`);
    const projectSupply = await getProjectSupplySummary(
      client,
      requirement.project_id,
      sourceRows.rows.map((row) =>
        String(row.material_code || row.payload?.itemCode || row.payload?.itemPartNo || '').trim()
      )
    );
    const sourceById = new Map(sourceRows.rows.map((row) => [String(row.id), row]));
    const sourceByStableLineId = new Map(sourceRows.rows.map((row) => [
      String(row.payload?.lineId || row.payload?.line_id || ''), row
    ]).filter(([lineId]) => lineId));
    const seen = new Set();
    const indentItems = [];
    for (const selection of requestedLines) {
      const sourceRequirementLineId = String(selection?.sourceRequirementLineId || '').trim();
      const sourceStableLineId = String(selection?.sourceRequirementStableLineId || '').trim();
      const source = sourceById.get(sourceRequirementLineId);
      const purchaseQty = Number(selection?.purchaseQty);
      const sourcePayload = source?.payload && typeof source.payload === 'object' ? source.payload : {};
      const stableLineId = String(sourcePayload.lineId || sourcePayload.line_id || '').trim();
      if (!source || !sourceStableLineId || stableLineId !== sourceStableLineId ||
          sourceByStableLineId.get(sourceStableLineId)?.id !== source.id || seen.has(sourceRequirementLineId)) {
        throw bad('Every selected item must retain its exact Production Requirement line identity.');
      }
      seen.add(sourceRequirementLineId);
      const lineNumber = Number(source.line_number);
      if (!Number.isFinite(purchaseQty) || purchaseQty < 0 || purchaseQty > Number(source.required_qty)) {
        throw bad(`Purchase quantity for requirement line ${lineNumber} must be between zero and its requested quantity.`);
      }
      if (purchaseQty === 0) continue;
      const itemPartNo = String(source.item_part_no || sourcePayload.itemPartNo || '').trim();
      const code = String(source.material_code || sourcePayload.itemCode || itemPartNo).trim();
      const computed = applyProjectSupplySummary(projectSupply.get(code), Number(source.required_qty));
      if (Math.abs(purchaseQty - computed.purchaseQty) > 0.00005) {
        throw bad(
          `Purchase quantity for requirement line ${lineNumber} must be ${computed.purchaseQty} after Project Store stock and pending supply.`
        );
      }
      const hsnCode = String(source.hsn_code ?? sourcePayload.hsnCode ?? sourcePayload.hsn_code ?? '').trim();
      const materialDescription = String(
        source.material_description ?? sourcePayload.materialDescription ?? sourcePayload.description ?? ''
      ).trim();
      const materialCode = String(source.material_code || sourcePayload.itemCode || itemPartNo).trim();
      const materialName = materialDescription || itemPartNo || String(source.material_name || '').trim();
      indentItems.push({
        ...sourcePayload,
        lineId: String(sourcePayload.lineId || `PR:${requirementNumber}:${lineNumber}`),
        sourceLineNumber: lineNumber,
        sourceRequirementLineId,
        sourceRequirementStableLineId: stableLineId,
        sourceRequirementNumber: requirementNumber,
        itemPartNo,
        hsnCode,
        materialDescription,
        materialCode,
        itemCode: materialCode,
        materialName,
        description: materialDescription,
        specification: String(sourcePayload.specification || sourcePayload.gradeSpec || '').trim(),
        gradeSpec: String(sourcePayload.gradeSpec || sourcePayload.specification || '').trim(),
        size: String(sourcePayload.size || '').trim(),
        purpose: String(sourcePayload.purpose || '').trim(),
        unit: String(source.unit || sourcePayload.unit || 'Nos').trim() || 'Nos',
        requiredQty: Number(source.required_qty),
        orderedQty: Number(source.required_qty),
        purchaseQty,
        requiredDate: String(requirement.payload?.requiredDate || '').trim()
      });
    }
    if (!indentItems.length) throw bad('At least one Project PO line must have a positive Purchase quantity.');

    const indentNumber = await reserveProcurementNumber(client, 'purchaseIndent');
    const attachments = Array.isArray(requirement.payload?.attachments) ? requirement.payload.attachments : [];
    const createdAt = new Date().toISOString();
    const payload = {
      indentNumber,
      soNumber: String(requirement.so_number || ''),
      projectId: String(requirement.project_id || ''),
      customer: String(requirement.customer || ''),
      requiredDate: String(requirement.payload?.requiredDate || ''),
      reason: `Project PO from Production Item Requirement ${requirementNumber}`,
      remarks: '',
      status: 'Submitted',
      sourceType: 'productionProjectRequirement',
      purchaseType: 'PROJECT_PO',
      requirementNumber,
      productionRequirementNumber: requirementNumber,
      sourceProductionRequirementNumber: requirementNumber,
      projectName: String(requirement.payload?.projectName || ''),
      attachments,
      sourceRequirementAttachments: attachments,
      projectRequirementCreateHash: requestHash,
      items: indentItems,
      createdBy: String(req.user?.name || req.user?.email || ''),
      createdByDept: String(req.user?.activeDepartment || req.user?.department || 'Purchase Department'),
      createdAt,
      submittedAt: createdAt,
      history: [
        { action: 'Indent created from Project PO requirement', details: `Requirement ${requirementNumber}`, user: String(req.user?.email || ''), at: createdAt },
        { action: 'Indent submitted for Admin approval', details: `Project ${String(requirement.project_id || '')}`, user: String(req.user?.email || ''), at: createdAt }
      ]
    };
    validate('purchaseIndent', payload);
    const row = await writeRecord(
      client, req, 'purchaseIndent', definitions.purchaseIndent, indentNumber, payload, token
    );
    await syncPurchaseIndentItems(client, indentNumber, payload.items);
    await audit(client, req, 'purchaseIndent', indentNumber, 'CREATE_FROM_PROJECT_REQUIREMENT', null, payload);
    await client.query(
      `INSERT INTO erp_notifications
         (id,event_key,target_department,notification_type,title,message,reference_id,navigation_path,created_by)
       VALUES($1,$2,'Admin','purchase_indent_pending_approval','Project PO Purchase Indent Awaiting Approval',
         $3,$4,$5,$6)
       ON CONFLICT(event_key) DO NOTHING`,
      [
        randomUUID(),
        `project-purchase-indent-submitted:${requirementNumber}`,
        `Purchase Indent ${indentNumber} was created from Project PO Requirement ${requirementNumber} for Project ${String(requirement.project_id || '')}. Admin approval is required before Vendor Enquiry.`,
        requirementNumber,
        `/store/project/purchase-indents?indent=${encodeURIComponent(indentNumber)}`,
        String(req.user?.email || '')
      ]
    );

    const requirementPayload = {
      ...(requirement.payload || {}),
      indentNumbers: Array.from(new Set([...(requirement.payload?.indentNumbers || []), indentNumber])),
      projectPurchaseWorkflow: {
        ...(requirement.payload?.projectPurchaseWorkflow || {}),
        status: 'Indent Created',
        indentNumber,
        createdAt: payload.createdAt,
        createdBy: String(req.user?.email || '')
      },
      history: [
        ...(requirement.payload?.history || []),
        { action: 'Project PO Purchase Indent created', details: `Indent ${indentNumber}`, user: String(req.user?.email || ''), at: payload.createdAt }
      ]
    };
    await client.query(
      `UPDATE production_requirements
          SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3
        WHERE requirement_number=$1`,
      [requirementNumber, JSON.stringify(requirementPayload), String(req.user?.email || '')]
    );
    await writeAudit(client, req, {
      table: 'erp_audit_log',
      idColumn: 'record_id',
      id: requirementNumber,
      action: 'PROJECT_PO_INDENT_CREATED',
      before: requirement.payload,
      after: requirementPayload,
      module: 'production_requirements'
    });
    await client.query('COMMIT');
    res.status(201).json({ record: view(row, definitions.purchaseIndent), duplicate: false });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
});
router.post('/vendor-enquiries/from-indent', async (req, res) => {
  authorize(req, definitions.vendorEnquiry.writePermissions);
  const data = req.body?.data;
  const indentNumber = String(data?.indentNumber || '').trim();
  const batchToken = String(req.body?.createToken || '');
  if (!indentNumber) throw bad('A Purchase Indent reference is required.');
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(batchToken)) throw bad('A valid Vendor Enquiry batch idempotency token is required.');
  if (!Array.isArray(data?.groups) || !data.groups.length) throw bad('Select at least one vendor.');
  if (Buffer.byteLength(JSON.stringify(data)) > 8 * 1024 * 1024) throw Object.assign(new Error('Vendor Enquiry batch exceeds the 8 MB limit.'), { status: 413 });
  const requestHash = createHash('sha256').update(canonical(data)).digest('hex');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vendor-enquiry-batch:${batchToken}`]);
    const retry = await client.query('SELECT * FROM vendor_enquiry_batches WHERE batch_token=$1 FOR UPDATE', [batchToken]);
    if (retry.rowCount) {
      if (retry.rows[0].request_hash !== requestHash) throw conflict('This Vendor Enquiry batch token was already used for different data.');
      const saved = await client.query(
        `SELECT enquiry.* FROM vendor_enquiry_batch_records batch
         JOIN vendor_enquiries enquiry ON enquiry.enquiry_number=batch.enquiry_number
         WHERE batch.batch_token=$1 ORDER BY batch.position FOR UPDATE OF enquiry`,
        [batchToken]
      );
      if (!saved.rowCount || saved.rows.some((row) => row.deleted_at)) throw conflict('The Vendor Enquiry batch can no longer be replayed.');
      await client.query('COMMIT');
      return res.json({ records: saved.rows.map((row) => view(row, definitions.vendorEnquiry)), duplicate: true });
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vendor-enquiry-indent:${indentNumber}`]);
    const indent = await readRecord(client, definitions.purchaseIndent, indentNumber, true);
    if (!indent || indent.deleted_at) throw conflict('Referenced Purchase Indent does not exist in PostgreSQL.');
    if (!indent.payload.adminApprovedAt && !indent.payload.repurchaseFor) throw conflict('Purchase Indent must be Admin-approved before Vendor Enquiry.');
    if (indent.payload.sourceType === 'storeDirect') throw conflict('Historical direct indents cannot start new Vendor Enquiries.');
    const sourceItems = await loadPurchaseIndentItems(client, indent);
    const groups = prepareVendorEnquiryGroups(data.groups, sourceItems);
    await assertVendorMaterialPairsNotEnquired(client, indentNumber, groups);
    await client.query(
      'INSERT INTO vendor_enquiry_batches(batch_token,indent_number,request_hash,created_by) VALUES($1,$2,$3,$4)',
      [batchToken, indentNumber, requestHash, req.user.email]
    );

    const records = [];
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      const enquiryNumber = await reserveProcurementNumber(client, 'vendorEnquiry');
      const vendor = group.vendor;
      const items = group.allocations.map((allocation) => allocation.item);
      const payload = {
        enquiryNumber,
        indentNumber,
        prNumber: '',
        soNumber: String(indent.payload.soNumber || ''),
        projectId: String(indent.payload.projectId || ''),
        projectName: String(indent.payload.projectName || ''),
        purchaseType: effectiveIndentPurchaseType(indent),
        productionRequirementNumber: String(
          indent.payload.sourceProductionRequirementNumber ||
          indent.source_production_requirement_number ||
          indent.payload.requirementNumber ||
          ''
        ),
        customer: String(indent.payload.customer || indent.payload.customerName || ''),
        requiredDate: String(indent.payload.requiredDate || ''),
        sourceType: 'Purchase Indent',
        vendorId: vendor.vendorId,
        vendorName: vendor.name,
        vendors: [vendor],
        items,
        termsAndConditions: group.termsAndConditions,
        remarks: group.remarks || String(data.remarks || '').trim(),
        validUntil: group.validUntil || String(data.validUntil || '').trim(),
        status: 'Draft',
        quotationNumbers: [],
        poNumber: '',
        createdAt: new Date().toISOString()
      };
      const tokenSuffix = createHash('sha256').update(batchToken).digest('hex').slice(0, 40);
      const recordToken = `vendor-enquiry-batch:${tokenSuffix}:${index + 1}`;
      const row = await writeRecord(client, req, 'vendorEnquiry', definitions.vendorEnquiry, enquiryNumber, payload, recordToken);
      await writeVendorEnquiryItems(client, enquiryNumber, indentNumber, group.allocations);
      await audit(client, req, 'vendorEnquiry', enquiryNumber, 'CREATE', null, payload);
      await client.query(
        'INSERT INTO vendor_enquiry_batch_records(batch_token,enquiry_number,position) VALUES($1,$2,$3)',
        [batchToken, enquiryNumber, index + 1]
      );
      records.push(view(row, definitions.vendorEnquiry));
    }
    await client.query('COMMIT');
    res.status(201).json({ records, duplicate: false });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.post('/:kind', async (req, res) => {
  const kind = req.params.kind; const d = definition(kind); authorize(req, d.writePermissions || d.permissions);
  const payload = sanitizePayload(kind, req.body?.data); const id = validate(kind, payload); const token = String(req.body?.createToken || '');
  if (kind === 'purchaseIndent' &&
      (payload.purchaseType === 'PROJECT_PO' || payload.sourceType === 'productionProjectRequirement' || payload.sourceProductionRequirementNumber)) {
    throw Object.assign(new Error('Project PO Indents must be created from the Purchase Project Requirements section.'), { status: 403 });
  }
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(token)) throw bad('A valid idempotency token is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`procurement-create-token:${token}`]);
    const retry = await client.query(`SELECT * FROM ${d.table} WHERE create_token=$1 FOR UPDATE`, [token]);
    if (retry.rowCount) {
      if (retry.rows[0].deleted_at) throw conflict('Deleted record cannot be restored by retry.');
      const sameReplacementIntent = kind === 'purchaseIndent' && payload?.repurchaseFor && String(payload.repurchaseFor) === String(retry.rows[0].payload?.repurchaseFor || '');
      if (canonical(sanitizePayload(kind, retry.rows[0].payload)) !== canonical(payload) && !sameReplacementIntent) throw conflict('This idempotency token was already used for different record data.');
      await client.query('COMMIT'); return res.json({ record: view(retry.rows[0], d), duplicate: true });
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`procurement:${kind}:${id}`]);
    if (kind === 'purchaseIndent') {
      const sourceType = String(payload.sourceType || '');
      const sourceId = sourceType === 'materialRequest' ? String(payload.requirementNumber || '') : String(payload.repurchaseFor || '');
      if (sourceId) {
        const sourceKey = sourceType === 'materialRequest' ? 'materialRequest' : 'repurchase';
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`purchase-indent-source:${sourceKey}:${sourceId}`]);
        const duplicate = sourceKey === 'materialRequest'
          ? await client.query("SELECT indent_number FROM purchase_indents WHERE deleted_at IS NULL AND payload->>'sourceType'='materialRequest' AND payload->>'requirementNumber'=$1", [sourceId])
          : await client.query("SELECT indent_number FROM purchase_indents WHERE deleted_at IS NULL AND payload->>'repurchaseFor'=$1", [sourceId]);
        if (duplicate.rowCount) throw conflict(`This source already has Purchase Indent ${duplicate.rows[0].indent_number}.`);
      }
    }
    let consumablesRequestLink = null;
    if (kind === 'purchaseIndent' && payload.sourceConsumablesRequestId) {
      if (String(payload.purchaseType || '').toUpperCase() !== 'CONSUMABLES') throw bad('A Consumables Purchase Request can only be linked to a Consumables Purchase Indent.');
      const requestId = String(payload.sourceConsumablesRequestId);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`shared-consumables-request:${requestId}`]);
      const requestResult = await client.query(`SELECT * FROM vyavastha_purchase_requests WHERE (id=$1 OR lower(pr_number)=lower($1)) AND request_category='CONSUMABLES_STORE' AND deleted_at IS NULL FOR UPDATE`, [requestId]);
      const request = requestResult.rows[0];
      if (!request || !['Approved','Partially Approved'].includes(String(request.status))) throw conflict('The linked Consumables Store Purchase Request must be approved and open for procurement.');
      const requestLines = await client.query('SELECT id,part_number,quantity,payload FROM vyavastha_purchase_request_items WHERE purchase_request_id=$1 ORDER BY line_number', [request.id]);
      const sourceLines = new Map(requestLines.rows.map(line => [line.id, line]));
      const seenRequestLines = new Set();
      for (const line of payload.items) {
        const requestLineId = String(line.purchaseRequestItemId || line.consumablesRequestItemId || '');
        const sourceLine = sourceLines.get(requestLineId);
        const itemCode = String(line.itemCode || line.materialCode || '');
        const quantity = Number(line.purchaseQty);
        const approvedQty = Number(sourceLine?.payload?.approvedQty ?? sourceLine?.quantity ?? 0);
        if (!sourceLine || !Number.isFinite(quantity) || quantity <= 0 || !itemCode) {
          throw bad('Every linked Consumables Indent line must carry its matching Purchase Request item ID, inventory item code and positive purchase quantity.');
        }
        if (seenRequestLines.has(requestLineId)) throw bad(`Duplicate Purchase Request line ${requestLineId} in the Indent.`);
        seenRequestLines.add(requestLineId);
        const prior = await client.query(`SELECT COALESCE(SUM(CASE WHEN COALESCE(line->>'purchaseQty','') ~ '^[0-9]+([.][0-9]+)?$' THEN (line->>'purchaseQty')::numeric ELSE 0 END),0)::numeric allocated FROM purchase_indents pi CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(pi.payload->'items')='array' THEN pi.payload->'items' ELSE '[]'::jsonb END) line WHERE pi.deleted_at IS NULL AND upper(COALESCE(pi.status,'')) NOT IN ('CANCELLED','CANCELED','REJECTED','DELETED') AND pi.payload->>'sourceConsumablesRequestId'=$1 AND COALESCE(line->>'purchaseRequestItemId',line->>'consumablesRequestItemId')=$2`, [request.id, requestLineId]);
        if (Number(prior.rows[0]?.allocated || 0) + quantity > approvedQty + 0.00005) throw conflict(`Indent quantity exceeds the approved remaining quantity on Purchase Request line ${requestLineId}.`);
      }
      consumablesRequestLink = request;
    }
    if (await readRecord(client, d, id, true)) throw conflict(`${d.key} already exists or is protected by deletion.`);
    let indentAllocation = null;
    if (kind === 'vendorEnquiry' && payload.indentNumber) {
      const indentNumber = String(payload.indentNumber);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vendor-enquiry-indent:${indentNumber}`]);
      const indent = await readRecord(client, definitions.purchaseIndent, indentNumber, true);
      if (!indent || indent.deleted_at) throw conflict('Referenced Purchase Indent does not exist in PostgreSQL.');
      if (!indent.payload.adminApprovedAt && !indent.payload.repurchaseFor) throw conflict('Purchase Indent must be Admin-approved before Vendor Enquiry.');
      if (indent.payload.sourceType === 'storeDirect') throw conflict('Historical direct indents cannot start new Vendor Enquiries.');
      const vendors = Array.isArray(payload.vendors) ? payload.vendors : [];
      if (vendors.length !== 1 || !String(vendors[0]?.name || vendors[0]?.vendorName || '').trim()) {
        throw bad('Each Purchase Indent Vendor Enquiry must contain exactly one named vendor.');
      }
      const sourceItems = await loadPurchaseIndentItems(client, indent);
      const seenLines = new Set();
      const allocations = (payload.items || []).map((item, index) => {
        const sourceLineNumber = sourceLineForItem(item, index, sourceItems);
        if (!sourceLineNumber) throw bad('Every Purchase Indent enquiry item must match a source line.');
        if (seenLines.has(sourceLineNumber)) throw bad(`Duplicate Purchase Indent line ${sourceLineNumber} in the enquiry.`);
        seenLines.add(sourceLineNumber);
        const source = sourceItems[sourceLineNumber - 1];
        const allocatedQty = Number(source.required_qty);
        const enquiryQty = Number(item.enquiryQty ?? item.enquiryQuantity ?? item.quantity ?? item.requiredQty ?? item.allocatedQty);
        if (!Number.isFinite(allocatedQty) || allocatedQty <= 0) {
          throw bad(`Purchase Indent line ${sourceLineNumber} must have a positive required quantity.`);
        }
        if (!Number.isFinite(enquiryQty) || enquiryQty <= 0) {
          throw bad(`Enquiry quantity for Purchase Indent line ${sourceLineNumber} must be a positive number.`);
        }
        return {
          sourceLineNumber,
          allocatedQty,
          enquiryQty,
          item: enquiryItemFromAllocation(source, allocatedQty, enquiryQty)
        };
      });
      if (!allocations.length) throw bad('Include at least one Purchase Indent item in the enquiry.');
      await assertVendorMaterialPairsNotEnquired(client, indentNumber, [{ vendor: vendors[0], allocations }]);
      payload.items = allocations.map((allocation) => allocation.item);
      indentAllocation = { indentNumber, allocations };
    }
    if (kind === 'vendorEnquiry' && payload.prNumber) {
      const request = await client.query("SELECT status,deleted_at FROM purchase_requests WHERE pr_number=$1 FOR UPDATE", [String(payload.prNumber)]);
      if (!request.rowCount || request.rows[0].deleted_at || request.rows[0].status !== 'Approved') {
        throw conflict(`Purchase Request ${payload.prNumber} must be present in PostgreSQL and Approved before creating a Vendor Enquiry.`);
      }
    }
    if (kind === 'vendorQuotation') {
      const enquiry = await readRecord(client, definitions.vendorEnquiry, String(payload.enquiryNumber), true);
      if (!enquiry || enquiry.deleted_at || enquiry.status === 'Cancelled') throw conflict('Referenced active Vendor Enquiry does not exist in PostgreSQL.');
      if (enquiry.payload.sourceType === 'Purchase Indent' && !(await readRecord(client, definitions.purchaseIndent, String(enquiry.indent_number)))) throw conflict('Referenced Purchase Indent is missing.');
      validateVendorEnquiryQuotation(enquiry, payload);
      const vendorId = String(payload.vendorId || '').trim();
      const duplicate = vendorId
        ? await client.query('SELECT quotation_number FROM vendor_quotations WHERE enquiry_number=$1 AND deleted_at IS NULL AND (lower(vendor_id)=lower($2) OR lower(vendor_name)=lower($3))', [enquiry.enquiry_number, vendorId, String(payload.vendorName || '').trim()])
        : await client.query('SELECT quotation_number FROM vendor_quotations WHERE enquiry_number=$1 AND deleted_at IS NULL AND lower(vendor_name)=lower($2)', [enquiry.enquiry_number, String(payload.vendorName || '').trim()]);
      if (duplicate.rowCount) throw conflict(`A quotation from this vendor already exists for enquiry ${enquiry.enquiry_number}.`);
      const nextEnquiry = { ...enquiry.payload, quotationNumbers: [...(enquiry.payload.quotationNumbers || []), id], status: ['Closed', 'Cancelled'].includes(enquiry.status) ? enquiry.status : 'Quotation Received', updatedAt: new Date().toISOString() };
      await client.query('UPDATE vendor_enquiries SET status=$2,payload=$3::jsonb,version=version+1,updated_at=now(),updated_by=$4 WHERE enquiry_number=$1', [enquiry.enquiry_number, nextEnquiry.status, JSON.stringify(nextEnquiry), req.user.email]);
      await audit(client, req, 'vendorEnquiry', enquiry.enquiry_number, 'QUOTATION_RECEIVED', enquiry.payload, nextEnquiry);
    }
    if (kind === 'purchaseIndent') await linkProductionRequirementIndent(client, req, payload);
    const row = await writeRecord(client, req, kind, d, id, payload, token);
    if (kind === 'vendorQuotation') {
      const submittedAt = row.status === 'Received' ? new Date().toISOString() : null;
      await client.query(
        `INSERT INTO vendor_quotation_revisions
           (quotation_number,revision_number,snapshot,submitted_by,submitted_at)
         VALUES($1,0,$2::jsonb,$3,$4)`,
        [id, JSON.stringify(payload), req.user.email, submittedAt]
      );
      if (row.status === 'Received') {
        await writeQuotationRevisionEvent(client, req, {
          quotationNumber: id,
          revisionNumber: 0,
          eventType: 'SUBMITTED',
          eventKey: `vendor-quotation-revision-submitted:${id}:0`
        });
        await writeVendorQuotationNotification(client, req, view(row, d), 'submitted', 0);
        await writeVendorQuotationNotification(client, req, view(row, d), 'purchase_received', 0);
      }
    }
    if (indentAllocation) await writeVendorEnquiryItems(client, id, indentAllocation.indentNumber, indentAllocation.allocations);
    await audit(client, req, kind, id, 'CREATE', null, payload);
    if (kind === 'purchaseIndent') {
      const indentStatus = String(row.status || payload.status || '').trim();
      if (!String(payload.adminApprovedAt || '').trim() && !['Draft', 'Cancelled', 'Rejected'].includes(indentStatus)) {
        await notifyEvent(client, req, {
          eventKey: `purchase-indent-pending-approval:${id}`,
          targetDepartment: 'Admin',
          sourceDepartment: normalizeDepartment(payload.department || req.user?.department || 'Purchase Department'),
          type: 'purchase_indent_pending_approval',
          category: 'approvals',
          severity: 'warning',
          title: 'Purchase Indent Awaiting Approval',
          message: `Purchase Indent ${id} has been submitted and requires Admin approval before procurement.`,
          referenceId: id,
          documentType: 'Purchase Indent',
          documentNumber: id,
          action: 'Approve Purchase Indent',
          actionRequired: 'Review and approve the Purchase Indent',
          navigationPath: `/purchase-indents?indent=${encodeURIComponent(id)}`,
          metadata: { indentNumber: id, purchaseType: effectiveIndentPurchaseType(row), status: indentStatus }
        });
      }
      await syncPurchaseIndentItems(client, id, payload.items);
      if (consumablesRequestLink) {
        const nextPayload = { ...(consumablesRequestLink.payload || {}), indentNumbers: [...new Set([...(consumablesRequestLink.payload?.indentNumbers || []), id])], updatedAt: new Date().toISOString() };
        await client.query('UPDATE vyavastha_purchase_requests SET payload=$2::jsonb,updated_at=now() WHERE id=$1', [consumablesRequestLink.id, JSON.stringify(nextPayload)]);
        await client.query(`INSERT INTO consumables_audit(id,reference,action,actor_id,actor_name,department,after_values) VALUES($1,$2,'PURCHASE_INDENT_LINKED',$3,$4,$5,$6::jsonb)`, [randomUUID(), consumablesRequestLink.pr_number, req.user?.id || req.user?.email || '', req.user?.username || req.user?.email || '', req.user?.department || '', JSON.stringify({ indentNumber: id, purchaseRequestId: consumablesRequestLink.id })]);
      }
    }
    await client.query('COMMIT'); res.status(201).json({ record: view(row, d), duplicate: false });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.put('/:kind/:id', async (req, res) => {
  const kind = req.params.kind; const d = definition(kind); authorize(req, d.writePermissions || d.permissions);
  const version = Number(req.body?.version); if (!Number.isInteger(version) || version < 1) throw bad('The PostgreSQL version last read is required.');
  const patch = sanitizePayload(kind, req.body?.data); if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('Updated record data is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    if (kind === 'vendorEnquiry') {
      const reference = await readRecord(client, d, req.params.id);
      if (!reference || reference.deleted_at) throw Object.assign(new Error('Procurement record not found.'), { status: 404 });
      if (reference.indent_number) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vendor-enquiry-indent:${reference.indent_number}`]);
      }
    }
    const old = await readRecord(client, d, req.params.id, true);
    if (!old || old.deleted_at) throw Object.assign(new Error('Procurement record not found.'), { status: 404 });
    if (kind === 'purchaseIndent' && isStoreDepartment(req) &&
        effectiveIndentPurchaseType(old) === 'PROJECT_PO') {
      throw Object.assign(new Error('Project PO Purchase Indents are handled by Purchase, not Store.'), { status: 403 });
    }
    if (Number(old.version) !== version) throw conflict('Record changed in PostgreSQL. Reload before editing.', view(old, d));
    const merged = { ...old.payload, ...patch, [d.key]: req.params.id, updatedAt: new Date().toISOString() };
    delete merged.version; delete merged.recordVersion;
    // Every saved indent keeps its explicit store type; changing it after
    // creation would mix Project Store and Regular Store records.
    if (kind === 'purchaseIndent') {
      const existingPurchaseType = effectiveIndentPurchaseType(old);
      const requestedPurchaseType = String(merged.purchaseType || '').trim().toUpperCase();
      if (requestedPurchaseType && requestedPurchaseType !== existingPurchaseType) {
        throw conflict('Purchase Indent Purchase Type cannot be changed after creation.');
      }
      merged.purchaseType = existingPurchaseType;
    }
    if (kind === 'purchaseIndent' &&
        ['productionRequirement', 'productionProjectRequirement'].includes(String(old.payload.sourceType || ''))) {
      const priorItems = Array.isArray(old.payload.items) ? old.payload.items : [];
      const editedItems = Array.isArray(merged.items) ? merged.items : [];
      const identityOf = (item) => String(item?.sourceRequirementLineId || '').trim();
      const priorIds = priorItems.map(identityOf);
      const editedIds = editedItems.map(identityOf);
      if (priorIds.some((id) => !id) || editedIds.length !== priorIds.length ||
          editedIds.some((id) => !id || !priorIds.includes(id)) || new Set(editedIds).size !== editedIds.length ||
          new Set(priorIds).size !== priorIds.length) {
        throw conflict('Purchase Indent lines created from a Production Requirement must retain the same source requirement lines.');
      }
      const priorBySourceId = new Map(priorItems.map((item) => [identityOf(item), item]));
      const sourceFields = [
        'lineId', 'sourceRequirementLineId', 'sourceRequirementStableLineId', 'sourceRequirementNumber', 'sourceLineNumber',
        'itemPartNo', 'itemCode', 'materialCode', 'materialName', 'materialDescription', 'description',
        'unit', 'requiredQty', 'orderedQty', 'availableQty', 'availableStock', 'shortageQty',
        'hsnCode', 'size', 'specification', 'gradeSpec', 'purpose'
      ];
      merged.items = editedItems.map((item) => {
        const restored = { ...item };
        const sourceItem = priorBySourceId.get(identityOf(item));
        for (const field of sourceFields) {
          if (sourceItem[field] !== undefined) restored[field] = sourceItem[field];
          else delete restored[field];
        }
        return restored;
      });
    }
    let quotationDecision = null;
    if (kind === 'vendorQuotation' && merged.status !== old.status &&
        ['Accepted', 'Approved', 'Rejected'].includes(String(merged.status))) {
      if (!isAdmin(req)) throw Object.assign(new Error('Only an Admin can approve or reject a Vendor Quotation.'), { status: 403 });
      if (old.status !== 'Received') throw conflict('Only a Vendor Quotation awaiting approval can be approved or rejected.');
      const activeRevisionNumber = Number(old.active_revision_number || 0);
      const latestEvent = await client.query(
        `SELECT event_type FROM vendor_quotation_revision_events
         WHERE quotation_number=$1 AND revision_number=$2
         ORDER BY id DESC LIMIT 1`,
        [req.params.id, activeRevisionNumber]
      );
      if (latestEvent.rows[0]?.event_type !== 'SUBMITTED') {
        throw conflict('Only the latest submitted Vendor Quotation revision can be approved or rejected.');
      }
      merged.activeRevisionNumber = activeRevisionNumber;
      const now = new Date();
      const actedAt = now.toISOString();
      const actor = String(req.user?.name || req.user?.email || 'Administrator');
      if (merged.status === 'Rejected') {
        const rejectionReason = String(patch.rejectionReason || '').trim();
        if (!rejectionReason) throw bad('A rejection reason is required.');
        merged.rejectionReason = rejectionReason;
        merged.rejectedBy = actor;
        merged.rejectedAt = actedAt;
        merged.rejectedTime = actedAt.slice(11, 19);
        merged.rejectedDate = actedAt.slice(0, 10);
        quotationDecision = 'rejected';
      } else {
        merged.acceptedBy = actor;
        merged.acceptedDate = actedAt.slice(0, 10);
        merged.acceptedTime = actedAt.slice(11, 19);
        merged.approvedBy = actor;
        merged.approvedAt = actedAt;
        quotationDecision = 'approved';
      }
    }
    if (kind === 'vendorQuotation' && old.status !== 'Draft' && !quotationDecision) {
      throw conflict('Submitted Vendor Quotations are immutable. Request and submit a new revision after rejection.');
    }
    if (kind === 'vendorQuotation' && old.status === 'Draft' && merged.status !== 'Draft') {
      throw conflict('A draft Vendor Quotation must be submitted as an immutable revision.');
    }
    validate(kind, merged);
    if (kind === 'purchaseIndent' && canonical(merged.items) !== canonical(old.payload.items)) {
      const linked = await client.query('SELECT 1 FROM vendor_enquiries WHERE indent_number=$1 LIMIT 1', [req.params.id]);
      if (linked.rowCount) throw conflict('Purchase Indent material lines cannot be changed after a Vendor Enquiry has been created.');
      await syncPurchaseIndentItems(client, req.params.id, merged.items);
    }
    if (kind === 'vendorEnquiry' && (merged.indentNumber !== old.indent_number || merged.prNumber !== old.pr_number)) throw bad('A Vendor Enquiry source reference cannot be changed after creation.');
    let updatedEnquiryAllocations = null;
    if (kind === 'vendorEnquiry' && old.indent_number) {
      const mergedVendors = Array.isArray(merged.vendors) ? merged.vendors : [];
      if (mergedVendors.length !== 1 || !String(mergedVendors[0]?.name || mergedVendors[0]?.vendorName || '').trim()) {
        throw bad('A Purchase Indent Vendor Enquiry must retain exactly one named vendor.');
      }
      const existingVendor = old.payload.vendors?.[0] || {};
      const updatedVendor = mergedVendors[0];
      const vendorIdentityChanged =
        String(merged.vendorId || '').trim().toLowerCase() !== String(old.payload.vendorId || '').trim().toLowerCase() ||
        String(merged.vendorName || '').trim().toLowerCase() !== String(old.payload.vendorName || '').trim().toLowerCase() ||
        String(updatedVendor.vendorId || updatedVendor.vendorMasterId || updatedVendor.seq || '').trim().toLowerCase() !==
          String(existingVendor.vendorId || existingVendor.vendorMasterId || existingVendor.seq || '').trim().toLowerCase() ||
        String(updatedVendor.name || updatedVendor.vendorName || '').trim().toLowerCase() !==
          String(existingVendor.name || existingVendor.vendorName || '').trim().toLowerCase();
      const allocationsChanged = canonical(merged.items) !== canonical(old.payload.items);
      if (vendorIdentityChanged || allocationsChanged) {
        const linkedQuotation = await client.query(
          'SELECT 1 FROM vendor_quotations WHERE enquiry_number=$1 AND deleted_at IS NULL LIMIT 1',
          [req.params.id]
        );
        if (linkedQuotation.rowCount) {
          throw conflict('Vendor identity or allocations cannot be changed after a Vendor Quotation has been recorded.');
        }
      }
      if (allocationsChanged) {
        const indentNumber = String(old.indent_number);
        const indent = await readRecord(client, definitions.purchaseIndent, indentNumber, true);
        if (!indent || indent.deleted_at) throw conflict('Referenced Purchase Indent does not exist in PostgreSQL.');
        const sourceItems = await loadPurchaseIndentItems(client, indent);
        const seenLines = new Set();
        const allocations = (merged.items || []).map((item, index) => {
          const sourceLineNumber = sourceLineForItem(item, index, sourceItems);
          if (!sourceLineNumber) throw bad('Every edited Purchase Indent enquiry item must match a source line.');
          if (seenLines.has(sourceLineNumber)) throw bad(`Duplicate Purchase Indent line ${sourceLineNumber} in the enquiry.`);
          seenLines.add(sourceLineNumber);
          const source = sourceItems[sourceLineNumber - 1];
          const allocatedQty = Number(source.required_qty);
          const enquiryQty = Number(item.enquiryQty ?? item.enquiryQuantity ?? item.quantity ?? item.requiredQty ?? item.allocatedQty);
          if (!Number.isFinite(allocatedQty) || allocatedQty <= 0) throw bad(`Purchase Indent line ${sourceLineNumber} must have a positive required quantity.`);
          if (!Number.isFinite(enquiryQty) || enquiryQty <= 0) throw bad(`Enquiry quantity for Purchase Indent line ${sourceLineNumber} must be a positive number.`);
          return {
            sourceLineNumber,
            allocatedQty,
            enquiryQty,
            item: enquiryItemFromAllocation(source, allocatedQty, enquiryQty)
          };
        });
        if (!allocations.length) throw bad('Include at least one Purchase Indent item in the enquiry.');
        merged.items = allocations.map((allocation) => allocation.item);
        updatedEnquiryAllocations = allocations;
      }
      if ((vendorIdentityChanged || allocationsChanged) && merged.status !== 'Cancelled') {
        const indent = await readRecord(client, definitions.purchaseIndent, String(old.indent_number), true);
        if (!indent || indent.deleted_at) throw conflict('Referenced Purchase Indent does not exist in PostgreSQL.');
        const sourceItems = await loadPurchaseIndentItems(client, indent);
        const pairAllocations = updatedEnquiryAllocations || (merged.items || []).map((item, index) => ({
          sourceLineNumber: sourceLineForItem(item, index, sourceItems)
        }));
        if (pairAllocations.some((allocation) => !Number(allocation.sourceLineNumber))) {
          throw bad('Every edited Vendor Enquiry material must match a source Purchase Indent line.');
        }
        await assertVendorMaterialPairsNotEnquired(client, String(old.indent_number), [{
          vendor: updatedVendor,
          allocations: pairAllocations
        }], req.params.id);
      }
    }
    if (kind === 'vendorEnquiry' && merged.status === 'Cancelled' && old.status !== 'Cancelled') {
      const linkedPO = await client.query(
        `SELECT 1 FROM vendor_quotations quotation
         JOIN purchase_orders order_row ON order_row.quotation_number=quotation.quotation_number
         WHERE quotation.enquiry_number=$1 AND order_row.deleted_at IS NULL LIMIT 1`,
        [req.params.id]
      );
      if (linkedPO.rowCount) throw conflict('A Vendor Enquiry linked to a Purchase Order cannot be cancelled.');
    }
    if (kind === 'purchaseIndent' && merged.adminApprovedAt !== old.payload.adminApprovedAt && !isAdmin(req)) throw Object.assign(new Error('Only an Admin can approve a Purchase Indent.'), { status: 403 });
    if (kind === 'purchaseIndent' && effectiveIndentPurchaseType(old) === 'PROJECT_PO') {
      const oldSourceRef = indentSourceRequirementNumber(old);
      const mergedSourceRef = String(
        merged.sourceProductionRequirementNumber ||
        merged.productionRequirementNumber ||
        merged.requirementNumber ||
        ''
      ).trim();
      const sourceChanged = ['sourceProductionRequirementNumber', 'productionRequirementNumber', 'requirementNumber']
        .some((field) => {
          const before = String(old.payload?.[field] || '').trim();
          const after = String(merged[field] || '').trim();
          return before ? after !== before : Boolean(after) && after !== oldSourceRef;
        });
      if (
        String(merged.purchaseType || effectiveIndentPurchaseType(old)).trim().toUpperCase() !== effectiveIndentPurchaseType(old) ||
        !oldSourceRef ||
        mergedSourceRef !== oldSourceRef ||
        sourceChanged ||
        String(merged.sourceType || 'productionProjectRequirement') !== String(old.payload.sourceType || 'productionProjectRequirement') ||
        String(merged.projectId || '') !== String(old.project_id || '') ||
        String(merged.soNumber || '') !== String(old.so_number || '')
      ) {
        throw conflict('Project PO Purchase Indent source, Project, Sales Order, and Purchase Type cannot be changed.');
      }
    }
    if (kind === 'purchaseIndent' && merged.status !== old.status) {
      const permittedTransitions = {
        Submitted: { from: ['Draft'], permission: 'indent.submit' },
        'Under Purchase Review': { from: ['Submitted'], permission: 'indent.review' },
        Cancelled: { from: ['Draft', 'Submitted', 'Under Purchase Review', 'Awaiting Production'], admin: true },
        'Converted to PO': { systemOnly: true },
        Completed: { systemOnly: true },
        'Quotation Received': { systemOnly: true },
        'Quotation Accepted': { systemOnly: true },
        'PO Created': { systemOnly: true }
      };
      const rule = permittedTransitions[merged.status];
      if (!rule || rule.systemOnly || !rule.from.includes(old.status)) throw conflict(`Purchase Indent cannot transition from '${old.status}' to '${merged.status}' through this operation.`);
      if (rule.admin && !isAdmin(req)) throw Object.assign(new Error('Only an Admin can cancel a Purchase Indent.'), { status: 403 });
      if (rule.permission && !isAdmin(req)) authorize(req, [rule.permission]);
    }
    if (kind === 'vendorQuotation' && ['Accepted', 'Rejected', 'PO Created', 'Ordered'].includes(String(merged.status)) && !isAdmin(req)) {
      throw Object.assign(new Error('Only an Admin can approve, reject, or mark a Vendor Quotation as ordered.'), { status: 403 });
    }
    if (kind === 'vendorQuotation' && merged.enquiryNumber !== old.enquiry_number) throw bad('A Vendor Quotation cannot be moved to another enquiry.');
    if (kind === 'vendorQuotation') {
      const enquiry = await readRecord(client, definitions.vendorEnquiry, old.enquiry_number, true);
      if (!enquiry || enquiry.deleted_at || enquiry.status === 'Cancelled') throw conflict('Referenced active Vendor Enquiry does not exist in PostgreSQL.');
      validateVendorEnquiryQuotation(enquiry, merged);
      const vendorId = String(merged.vendorId || '').trim();
      const duplicate = vendorId
        ? await client.query('SELECT quotation_number FROM vendor_quotations WHERE enquiry_number=$1 AND quotation_number<>$2 AND deleted_at IS NULL AND (lower(vendor_id)=lower($3) OR lower(vendor_name)=lower($4)) LIMIT 1', [old.enquiry_number, req.params.id, vendorId, String(merged.vendorName || '').trim()])
        : await client.query('SELECT quotation_number FROM vendor_quotations WHERE enquiry_number=$1 AND quotation_number<>$2 AND deleted_at IS NULL AND lower(vendor_name)=lower($3) LIMIT 1', [old.enquiry_number, req.params.id, String(merged.vendorName || '').trim()]);
      if (duplicate.rowCount) throw conflict('A quotation from this vendor already exists for this enquiry.');
    }
    if (kind === 'vendorQuotation' && ['Accepted', 'Approved'].includes(String(merged.status))) {
      const problems = [];
      if (!String(merged.vendorName || '').trim()) problems.push('Vendor name is missing.');
      if (!Array.isArray(merged.items) || !merged.items.length) problems.push('Quotation has no items.');
      (merged.items || []).forEach((line, index) => {
        if (!(Number(line.quotedQty) > 0)) problems.push(`Item ${index + 1}: quantity must be greater than zero.`);
        if (line.unitPrice === '' || line.unitPrice == null || !(Number(line.unitPrice) >= 0)) problems.push(`Item ${index + 1}: unit price is missing.`);
        if (!(Number(line.taxPct) >= 0)) problems.push(`Item ${index + 1}: tax percentage is invalid.`);
      });
      if (problems.length) throw bad(`Quotation cannot be accepted: ${problems.join(' ')}`);
      if (['PO Created', 'Ordered'].includes(old.status)) throw conflict('A quotation already converted to a Purchase Order cannot be re-approved.');
    }
    const mergedPurchaseType = kind === 'purchaseIndent'
      ? (String(merged.purchaseType || '').trim().toUpperCase() || null)
      : null;
    const params = kind === 'purchaseIndent'
      ? [req.params.id, String(merged.soNumber || ''), String(merged.projectId || ''), String(merged.status || ''), JSON.stringify(merged), req.user.email, mergedPurchaseType]
      : kind === 'vendorEnquiry'
        ? [req.params.id, String(merged.indentNumber || ''), String(merged.prNumber || ''), String(merged.status || ''), JSON.stringify(merged), req.user.email]
        : [req.params.id, String(merged.enquiryNumber || ''), String(merged.vendorId || ''), String(merged.vendorName || ''), String(merged.status || ''), JSON.stringify(merged), req.user.email];
    const sets = kind === 'purchaseIndent' ? 'so_number=$2,project_id=$3,status=$4,payload=$5::jsonb,version=version+1,updated_at=now(),updated_by=$6,purchase_type=COALESCE($7,purchase_type)'
      : kind === 'vendorEnquiry' ? 'indent_number=$2,pr_number=$3,status=$4,payload=$5::jsonb,version=version+1,updated_at=now(),updated_by=$6'
        : 'enquiry_number=$2,vendor_id=$3,vendor_name=$4,status=$5,payload=$6::jsonb,version=version+1,updated_at=now(),updated_by=$7';
    const result = await client.query(`UPDATE ${d.table} SET ${sets} WHERE ${d.id}=$1 RETURNING *`, params);
    if (updatedEnquiryAllocations) {
      await client.query('DELETE FROM vendor_enquiry_items WHERE enquiry_number=$1', [req.params.id]);
      await writeVendorEnquiryItems(client, req.params.id, String(old.indent_number), updatedEnquiryAllocations);
    }
    await audit(client, req, kind, req.params.id, 'UPDATE', old.payload, merged,
      quotationDecision === 'rejected' ? merged.rejectionReason : '');
    if (kind === 'purchaseIndent' &&
        !String(old.payload?.adminApprovedAt || '').trim() &&
        String(merged.adminApprovedAt || '').trim()) {
      const indentType = effectiveIndentPurchaseType(old);
      if (indentType === 'PROJECT_PO') {
        await writeProjectPoPurchaseIndentApprovedNotification(client, req, merged, result.rows[0]);
      } else {
        await notifyEvent(client, req, {
          eventKey: `purchase-indent-approved:${req.params.id}`,
          targetDepartment: 'Purchase Department',
          sourceDepartment: 'Admin',
          type: 'purchase_indent_approved',
          category: 'approvals',
          severity: 'success',
          title: 'Purchase Indent Approved',
          message: `Purchase Indent ${req.params.id} has been approved by ${req.user?.email || 'Admin'} and is ready for Vendor Enquiry.`,
          referenceId: req.params.id,
          documentType: 'Purchase Indent',
          documentNumber: req.params.id,
          action: 'Proceed with Vendor Enquiry',
          actionRequired: 'Create Vendor Enquiry for the approved Purchase Indent',
          navigationPath: `/purchase-indents?indent=${encodeURIComponent(req.params.id)}`,
          metadata: { indentNumber: req.params.id, purchaseType: indentType, approvedAt: merged.adminApprovedAt || '' }
        });
      }
    }
    if (kind === 'vendorQuotation' && quotationDecision) {
      const revisionNumber = Number(old.active_revision_number || 0);
      await writeQuotationRevisionEvent(client, req, {
        quotationNumber: req.params.id,
        revisionNumber,
        eventType: quotationDecision === 'approved' ? 'APPROVED' : 'REJECTED',
        reason: quotationDecision === 'rejected' ? merged.rejectionReason : '',
        rejectionReason: quotationDecision === 'rejected' ? merged.rejectionReason : '',
        eventKey: `vendor-quotation-revision-${quotationDecision}:${req.params.id}:${revisionNumber}`
      });
      await writeVendorQuotationNotification(client, req, merged, quotationDecision, revisionNumber);
    }
    await client.query('COMMIT'); res.json({ record: view(result.rows[0], d) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
router.delete('/:kind/:id', requireAdmin, async (req, res) => {
  const kind = req.params.kind; const d = definition(kind); const reason = String(req.body?.reason || '').trim();
  if (!reason) throw bad('A deletion reason is required.');
  const version = Number(req.body?.version); if (!Number.isInteger(version) || version < 1) throw bad('The PostgreSQL version last read is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN'); const old = await readRecord(client, d, req.params.id, true);
    if (!old || old.deleted_at) throw Object.assign(new Error('Procurement record not found.'), { status: 404 });
    if (Number(old.version) !== version) throw conflict('Record changed in PostgreSQL. Reload before deleting.', view(old, d));
    if (kind === 'vendorEnquiry') {
      const linked = await client.query('SELECT 1 FROM vendor_quotations WHERE enquiry_number=$1 AND deleted_at IS NULL LIMIT 1', [req.params.id]);
      if (linked.rowCount) throw conflict('This Vendor Enquiry has quotation history and cannot be deleted.');
    }
    if (kind === 'purchaseIndent') {
      const linked = await client.query('SELECT 1 FROM vendor_enquiries WHERE indent_number=$1 AND deleted_at IS NULL LIMIT 1', [req.params.id]);
      if (linked.rowCount || old.payload.adminApprovedAt || ['Converted to PO', 'Completed'].includes(old.status)) throw conflict('This Purchase Indent has approval or procurement history and cannot be deleted.');
    }
    const result = await client.query(`UPDATE ${d.table} SET deleted_at=now(),deleted_by=$2,delete_reason=$3,updated_at=now(),updated_by=$2,version=version+1 WHERE ${d.id}=$1 RETURNING ${d.id}`, [req.params.id, req.user.email, reason]);
    await audit(client, req, kind, req.params.id, 'SOFT_DELETE', old.payload, null, reason);
    await client.query('COMMIT'); res.json({ deleted: result.rows[0][d.id] });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

export default router;

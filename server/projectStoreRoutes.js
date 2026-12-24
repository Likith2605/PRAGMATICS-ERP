import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { safeAuditValues } from './auth.js';
import { hasPermissionForRole } from './departmentAccess.js';
import { notifyEvent } from './notificationService.js';

const router = express.Router();
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const forbidden = (message) => Object.assign(new Error(message), { status: 403 });
const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const notFound = (message) => Object.assign(new Error(message), { status: 404 });
const text = (value) => String(value ?? '').trim();
const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const admin = (user) => user?.roleKey === 'admin' || user?.role === 'Administrator';
const has = (req, permission) => admin(req.user) ||
  hasPermissionForRole(req.user?.roleKey, permission, req.user?.rolePermissions);
const isStoreMember = (req) => has(req, 'store.module');
const today = () => new Date().toISOString().slice(0, 10);
const validDate = (value) => {
  const date = text(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw bad('A valid date in YYYY-MM-DD format is required.');
  }
  return date;
};
const optionalDate = (value) => {
  const date = text(value);
  return date ? validDate(date) : null;
};
const quantity = (value, { allowZero = false, allowNegative = false } = {}) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed * 10000 - Math.round(parsed * 10000)) > 1e-7 ||
      (!allowNegative && (allowZero ? parsed < 0 : parsed <= 0)) ||
      (allowNegative && (allowZero ? parsed === 0 : parsed === 0))) {
    throw bad('Quantity must be a non-zero number with no more than four decimal places.');
  }
  return parsed;
};
const validIdempotencyKey = (value) => {
  const key = text(value);
  if (!/^[A-Za-z0-9._:-]{8,200}$/.test(key)) throw bad('A valid idempotency key is required.');
  return key;
};
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};
const fingerprint = (value) => createHash('sha256').update(canonical(value)).digest('hex');
const actorId = (req) => text(req.user?.id || req.user?.employeeId || req.user?.email);
const actorEmail = (req) => text(req.user?.email);
const actorRole = (req) => text(req.user?.role || req.user?.roleKey);

const fail = (res, error) => {
  const status = Number(error?.status) || 500;
  if (status >= 500) {
    console.error('Project Store API failed:', error?.stack || error?.message || error);
  }
  return res.status(status).json({
    error: status >= 500 ? 'Project Store operation failed. Check the server logs.' : error.message
  });
};

const handle = (action) => async (req, res) => {
  try {
    await action(req, res);
  } catch (error) {
    fail(res, error);
  }
};

const requireStorePermission = (permission) => (req, res, next) => {
  if (admin(req.user)) return next();
  if (!isStoreMember(req) || !has(req, permission)) {
    return res.status(403).json({ error: `Project Store permission denied: ${permission}` });
  }
  return next();
};

const requireStoreRead = (permission) => (req, res, next) => {
  if (admin(req.user)) return next();
  if (!isStoreMember(req) || !has(req, permission)) {
    return res.status(403).json({ error: `Project Store permission denied: ${permission}` });
  }
  return next();
};

const requireIssueRead = (req, res, next) => {
  if (admin(req.user) || has(req, 'material_issue.view')) return next();
  return res.status(403).json({ error: 'Project Store permission denied: material_issue.view' });
};

const requirePurchaseOrderRead = (req, res, next) => {
  if (admin(req.user) ||
      (isStoreMember(req) && has(req, 'purchase.order.receipt.view')) ||
      has(req, 'purchase.order')) return next();
  return res.status(403).json({ error: 'Project Store permission denied: Purchase Order read access.' });
};

const requireProjectLookup = (req, res, next) => {
  if (admin(req.user) || isStoreMember(req)) return next();
  if (has(req, 'project_requirement.view') || has(req, 'material_issue.view')) return next();
  return res.status(403).json({ error: 'Project Store project lookup is not allowed for this role.' });
};

const withTransaction = async (action) => {
  const client = await getPool().connect();
  let started = false;
  try {
    await client.query('BEGIN');
    started = true;
    const result = await action(client);
    await client.query('COMMIT');
    started = false;
    return result;
  } catch (error) {
    if (started) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Project Store transaction rollback failed:', rollbackError.message);
      }
    }
    throw error;
  } finally {
    client.release();
  }
};

const nextNumber = async (client, key, prefix) => {
  const result = await client.query(
    `INSERT INTO project_store_sequences(sequence_key,last_number,updated_at)
     VALUES($1,1,now())
     ON CONFLICT(sequence_key) DO UPDATE
       SET last_number=project_store_sequences.last_number+1,updated_at=now()
     RETURNING last_number`,
    [key]
  );
  return `${prefix}-${String(result.rows[0].last_number).padStart(6, '0')}`;
};

const writeAudit = (client, req, { sourceType, sourceRef, action, before = null, after = {} }) =>
  client.query(
    `INSERT INTO project_store_audit
       (id,source_type,source_ref,action,actor_id,actor_email,actor_role,before_values,after_values)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
    [randomUUID(), sourceType, sourceRef, action, actorId(req), actorEmail(req), actorRole(req),
      before == null ? null : JSON.stringify(safeAuditValues(before)),
      JSON.stringify(safeAuditValues(after))]
  );

const writeMovement = (client, req, movement) => client.query(
  `INSERT INTO project_store_movements
     (movement_id,project_id,item_code,movement_type,quantity,balance_before,balance_after,
      source_doc_ref,source_line_number,receipt_number,inspection_number,issue_number,
      return_number,adjustment_number,actor_id,actor_email,reason,batch_number,lot_number)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
  [randomUUID(), movement.projectId, movement.itemCode, movement.type, movement.quantity,
    movement.before, movement.after, movement.sourceRef, movement.lineNumber,
    movement.receiptNumber || null, movement.inspectionNumber || null,
    movement.issueNumber || null, movement.returnNumber || null,
    movement.adjustmentNumber || null, actorId(req), actorEmail(req), text(movement.reason),
    text(movement.batchNumber), text(movement.lotNumber)]
);

const ensureItem = (client, itemCode, materialName, unit, specification = '') => client.query(
  `INSERT INTO project_store_items(item_code,material_name,unit,specification)
   VALUES($1,$2,$3,$4) ON CONFLICT(item_code) DO UPDATE SET
     specification=CASE WHEN project_store_items.specification='' THEN EXCLUDED.specification ELSE project_store_items.specification END`,
  [itemCode, materialName || itemCode, unit || 'Nos', text(specification)]
);

const projectForId = async (client, projectId, { lock = false } = {}) => {
  const result = await client.query(
    `SELECT project_id,project_name,active FROM project_store_projects
      WHERE lower(project_id)=lower($1) ${lock ? 'FOR SHARE' : ''}`,
    [text(projectId)]
  );
  if (!result.rowCount || !result.rows[0].active) throw notFound('Project is not available in the Project Store.');
  return result.rows[0];
};

const orderPayloadItems = (payload) => {
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.payload?.items)) return payload.payload.items;
  return [];
};

const orderLineView = (item, index) => {
  const itemCode = text(item?.itemCode || item?.materialCode || item?.materialId || item?.item_code || item?.code);
  const lineKey = text(item?.id || item?.lineId || item?.line_id || item?.lineNumber || item?.lineIndex || index);
  const materialName = text(item?.materialName || item?.itemName || item?.description || item?.materialDescription || itemCode);
  const orderedQty = number(item?.purchaseQty ?? item?.orderedQty ?? item?.quantity ?? item?.qty);
  if (!itemCode || !lineKey || !materialName || orderedQty <= 0) return null;
  return {
    lineNumber: index + 1,
    poItemKey: lineKey,
    itemCode,
    materialName,
    unit: text(item?.unit || item?.uom) || 'Nos',
    specification: text(item?.specification || item?.spec || item?.materialSpec),
    orderedQty,
    salesOrderNumber: text(item?.salesOrderNumber || item?.soNumber || item?.salesOrderRef),
    sourceRequirementNumber: text(item?.sourceRequirementNumber),
    sourceRequirementLineId: text(item?.sourceRequirementLineId),
    sourceIndentNumber: text(item?.sourceIndentNumber)
  };
};

const projectOrderType = (row) => {
  const types = [
    row.purchase_type,
    row.indent_payload?.purchaseType,
    row.payload?.poDetails?.purchaseType,
    row.payload?.purchaseType,
    row.payload?.payload?.poDetails?.purchaseType
  ].map((value) => text(value).toUpperCase().replace(/[ -]/g, '_')).filter(Boolean);
  return types.length && types.every((value) => value === 'PROJECT_PO') ? 'PROJECT_PO' : '';
};

const projectOrderId = (row) => {
  const orderProject = text(row.payload?.poDetails?.projectId || row.payload?.projectId ||
    row.payload?.payload?.poDetails?.projectId || row.payload?.payload?.projectId);
  const indentProject = text(row.indent_project_id || row.indent_payload?.projectId);
  if (orderProject && indentProject && orderProject.toLowerCase() !== indentProject.toLowerCase()) {
    throw conflict(`Purchase Order ${row.po_number} and its Project Indent reference different projects.`);
  }
  return indentProject || orderProject;
};

const projectOrderStoreDestination = (row) => text(
  row.payload?.poDetails?.storeDestination ||
  row.payload?.storeDestination ||
  row.payload?.payload?.poDetails?.storeDestination ||
  row.payload?.payload?.storeDestination ||
  row.indent_payload?.storeDestination ||
  row.indent_payload?.poDetails?.storeDestination ||
  ''
).toUpperCase();

const getProjectOrders = async (executor, projectId = '') => {
  const result = await executor.query(
    `SELECT po.po_number,po.vendor_name,po.status,po.payload,po.created_at,
            indent.project_id AS indent_project_id,indent.purchase_type,indent.payload AS indent_payload
       FROM purchase_orders po
       LEFT JOIN purchase_indents indent ON indent.indent_number=po.indent_number
      WHERE po.deleted_at IS NULL
      ORDER BY po.created_at DESC,po.po_number`
  );
  const orders = [];
  for (const row of result.rows) {
    if (projectOrderType(row) !== 'PROJECT_PO') continue;
    const storeDestination = projectOrderStoreDestination(row);
    if (storeDestination && storeDestination !== 'PROJECT_STORE') continue;
    const linkedProjectId = projectOrderId(row);
    if (!linkedProjectId || (projectId && linkedProjectId.toLowerCase() !== projectId.toLowerCase())) continue;
    const projectResult = await executor.query(
      'SELECT project_name FROM project_store_projects WHERE lower(project_id)=lower($1)',
      [linkedProjectId]
    );
    const project = projectResult.rows[0];
    const receiptProgress = await executor.query(
      `SELECT line.po_item_key,
              COALESCE(SUM(line.received_qty),0)::numeric AS received_qty,
              COALESCE(SUM(qc.accepted_qty),0)::numeric AS accepted_qty,
              COALESCE(SUM(qc.rejected_qty),0)::numeric AS rejected_qty,
              COALESCE(SUM(resolution.replacement_required_qty),0)::numeric AS replacement_required_qty,
              COALESCE(SUM(resolution.replacement_received_qty),0)::numeric AS replacement_received_qty,
              COALESCE(SUM(resolution.replacement_accepted_qty),0)::numeric AS replacement_accepted_qty,
              COALESCE(SUM(resolution.debit_note_required_qty),0)::numeric AS debit_note_required_qty,
              COALESCE(string_agg(DISTINCT COALESCE((SELECT note.status FROM debit_notes note
                WHERE note.rejection_number='PSRR-'||resolution.receipt_number||'-'||resolution.line_number
                  AND note.deleted_at IS NULL ORDER BY note.created_at DESC LIMIT 1),resolution.debit_note_status),',')
                FILTER (WHERE resolution.debit_note_required_qty>0),'NOT_REQUIRED') AS debit_note_status
         FROM project_store_receipt_lines line
         JOIN project_store_receipts receipt ON receipt.receipt_number=line.receipt_number
         LEFT JOIN project_store_receipt_qc_lines qc
           ON qc.receipt_number=line.receipt_number AND qc.line_number=line.line_number
         LEFT JOIN project_store_rejection_resolutions resolution
           ON resolution.receipt_number=line.receipt_number AND resolution.line_number=line.line_number
        WHERE receipt.po_number=$1 AND receipt.replacement_resolution_id IS NULL
        GROUP BY line.po_item_key`,
      [row.po_number]
    );
    const progressByLine = new Map(receiptProgress.rows.map((line) => [line.po_item_key, line]));
    const items = orderPayloadItems(row.payload).map(orderLineView);
    if (!items.length || items.some((item) => !item)) continue;
    orders.push({
      poNumber: row.po_number,
      projectId: linkedProjectId,
      projectName: text(project?.project_name || row.indent_payload?.projectName),
      vendorName: row.vendor_name,
      status: row.status,
      storeDestination: storeDestination || 'PROJECT_STORE',
      createdAt: row.created_at,
      items: items.map((item) => {
        const progress = progressByLine.get(item.poItemKey);
        const receivedQty = number(progress?.received_qty);
        return {
          ...item,
          receivedQty,
          acceptedQty: number(progress?.accepted_qty),
          rejectedQty: number(progress?.rejected_qty),
          replacementRequiredQty: number(progress?.replacement_required_qty),
          replacementReceivedQty: number(progress?.replacement_received_qty),
          replacementAcceptedQty: number(progress?.replacement_accepted_qty),
          replacementPendingQty: Math.max(0, number(progress?.replacement_required_qty) - number(progress?.replacement_accepted_qty)),
          debitNoteRequiredQty: number(progress?.debit_note_required_qty),
          debitNoteStatus: progress?.debit_note_status || 'NOT_REQUIRED',
          outstandingQty: Math.max(0, item.orderedQty - receivedQty)
        };
      })
    });
  }
  return orders;
};

const receiptView = async (executor, receiptNumber) => {
  const result = await executor.query(
    `SELECT receipt.*,project.project_name,inspection.inspection_number,
            inspection.status AS qc_status,inspection.posted_at AS qc_posted_at,
            resolution.resolution_id,resolution.rejected_qty AS resolution_rejected_qty,
            resolution.replacement_required_qty,resolution.debit_note_required_qty,
            resolution.replacement_received_qty,resolution.replacement_accepted_qty,
            resolution.replacement_rejected_qty,resolution.debit_note_status,resolution.debit_note_number,
            resolution.decision_reason,resolution.receipt_number AS rejected_receipt_number,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'lineNumber',line.line_number,'poItemKey',line.po_item_key,
                'itemCode',line.item_code,'materialName',line.material_name,'unit',line.unit,
                'orderedQty',line.ordered_qty,'previouslyReceived',line.previously_received,
                'outstandingBefore',line.outstanding_before,'receivedQty',line.received_qty,
                'acceptedQty',qc.accepted_qty,'rejectedQty',qc.rejected_qty,
                'rejectionReason',qc.rejection_reason,
                'salesOrderNumber',line.sales_order_number,
                'sourceRequirementNumber',line.source_requirement_number,
                'sourceRequirementLineId',line.source_requirement_line_id,
                'sourceIndentNumber',line.source_indent_number,
                'batchNumber',line.batch_number,'lotNumber',line.lot_number,
                'mfgDate',COALESCE(to_char(line.mfg_date,'YYYY-MM-DD'),''),
                'expiryDate',COALESCE(to_char(line.expiry_date,'YYYY-MM-DD'),''),
                'lineRemarks',line.remarks,
                'rejectionResolution',(SELECT jsonb_build_object(
                  'resolutionId',resolution_line.resolution_id,
                  'rejectedQty',resolution_line.rejected_qty,
                  'replacementRequiredQty',resolution_line.replacement_required_qty,
                  'replacementPendingQty',GREATEST(0,resolution_line.replacement_required_qty-resolution_line.replacement_accepted_qty),
                  'replacementReceivedQty',resolution_line.replacement_received_qty,
                  'replacementAcceptedQty',resolution_line.replacement_accepted_qty,
                  'replacementRejectedQty',resolution_line.replacement_rejected_qty,
                  'debitNoteRequiredQty',resolution_line.debit_note_required_qty,
                  'debitNoteStatus',COALESCE((SELECT note.status FROM debit_notes note
                    WHERE note.rejection_number='PSRR-'||line.receipt_number||'-'||line.line_number
                      AND note.deleted_at IS NULL ORDER BY note.created_at DESC LIMIT 1),resolution_line.debit_note_status),
                  'debitNoteNumber',COALESCE((SELECT note.debit_note_number FROM debit_notes note
                    WHERE note.rejection_number='PSRR-'||line.receipt_number||'-'||line.line_number
                      AND note.deleted_at IS NULL ORDER BY note.created_at DESC LIMIT 1),resolution_line.debit_note_number)
                ) FROM project_store_rejection_resolutions resolution_line
                 WHERE resolution_line.receipt_number=line.receipt_number AND resolution_line.line_number=line.line_number)
              ) ORDER BY line.line_number)
                FROM project_store_receipt_lines line
                LEFT JOIN project_store_receipt_qc_lines qc
                  ON qc.receipt_number=line.receipt_number AND qc.line_number=line.line_number
               WHERE line.receipt_number=receipt.receipt_number
            ),'[]'::jsonb) AS items
       FROM project_store_receipts receipt
       JOIN project_store_projects project ON project.project_id=receipt.project_id
       LEFT JOIN project_store_receipt_inspections inspection ON inspection.receipt_number=receipt.receipt_number
       LEFT JOIN project_store_rejection_resolutions resolution
         ON resolution.receipt_number=receipt.replacement_for_receipt_number
        AND resolution.line_number=receipt.replacement_for_line_number
      WHERE receipt.receipt_number=$1`,
    [receiptNumber]
  );
  const row = result.rows[0] || null;
  if (row && row.resolution_id) row.replacement_resolution = {
    resolutionId: row.resolution_id,
    originalReceiptNumber: row.rejected_receipt_number,
    rejectedQty: number(row.resolution_rejected_qty),
    replacementRequiredQty: number(row.replacement_required_qty),
    replacementPendingQty: Math.max(0, number(row.replacement_required_qty) - number(row.replacement_accepted_qty)),
    replacementReceivedQty: number(row.replacement_received_qty),
    replacementAcceptedQty: number(row.replacement_accepted_qty),
    replacementRejectedQty: number(row.replacement_rejected_qty),
    debitNoteRequiredQty: number(row.debit_note_required_qty),
    debitNoteStatus: row.debit_note_status,
    debitNoteNumber: row.debit_note_number
  };
  return row;
};

const issueView = async (executor, issueNumber) => {
  const result = await executor.query(
    `SELECT issue.*,project.project_name,card.part_name AS job_card_part_name,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'lineNumber',line.line_number,'itemCode',line.item_code,
                'materialName',line.material_name,'unit',line.unit,
                'issuedQty',line.issued_qty,'returnedQty',line.returned_qty,
                'balanceBefore',line.balance_before,'balanceAfter',line.balance_after
              ) ORDER BY line.line_number)
                FROM project_store_issue_lines line WHERE line.issue_number=issue.issue_number
            ),'[]'::jsonb) AS items
       FROM project_store_issues issue
       JOIN project_store_projects project ON project.project_id=issue.project_id
       JOIN job_cards card ON card.job_card_number=issue.job_card_number
      WHERE issue.issue_number=$1`,
    [issueNumber]
  );
  return result.rows[0] || null;
};

const addFingerprintLock = (client, key) =>
  client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project-store-idempotency:${key}`]);

router.get('/projects', requireProjectLookup, handle(async (_req, res) => {
  const result = await getPool().query(
    `SELECT project.project_id,project.project_name,project.active,project.source_updated_at,
            job.customer_name,
            job.so_number AS sales_order_number
       FROM project_store_projects project
       LEFT JOIN LATERAL (
         SELECT NULLIF(btrim(card.customer_name), '') AS customer_name,
                NULLIF(btrim(card.so_number), '') AS so_number
           FROM job_cards card
          WHERE lower(card.project_id)=lower(project.project_id)
            AND card.deleted_at IS NULL
          ORDER BY card.updated_at DESC NULLS LAST, card.created_at DESC NULLS LAST
          LIMIT 1
       ) job ON true
      WHERE project.active=true
      ORDER BY lower(project.project_name),lower(project.project_id)`
  );
  res.json({ records: result.rows });
}));

router.get('/dashboard', requireStoreRead('project.view'), handle(async (_req, res) => {
  const result = await getPool().query(
    `SELECT
       (SELECT count(*)::int FROM project_store_projects WHERE active=true) AS active_projects,
       (SELECT COALESCE(sum(GREATEST(0,quantity-reserved_qty)),0)::numeric FROM project_store_balances) AS available_stock,
       (SELECT count(*)::int FROM project_store_receipts WHERE status='QC_PENDING') AS pending_receipts,
       (SELECT count(*)::int FROM project_store_receipt_inspections WHERE status='PENDING') AS pending_qc,
       (SELECT count(*)::int FROM project_store_issues WHERE issue_date=CURRENT_DATE) AS issues_today`
  );
  const recent = await getPool().query(
    `SELECT movement.movement_id,movement.project_id,project.project_name,movement.item_code,
            item.material_name,movement.movement_type,movement.quantity,movement.balance_after,
            movement.source_doc_ref,movement.created_at
       FROM project_store_movements movement
       JOIN project_store_projects project ON project.project_id=movement.project_id
       JOIN project_store_items item ON item.item_code=movement.item_code
      ORDER BY movement.created_at DESC,movement.movement_id DESC LIMIT 8`
  );
  res.json({ summary: result.rows[0], recentMovements: recent.rows });
}));

router.get('/purchase-orders', requirePurchaseOrderRead, handle(async (req, res) => {
  const projectId = text(req.query.projectId);
  const records = await getProjectOrders(getPool(), projectId);
  res.json({ records });
}));

router.get('/job-cards', requireStorePermission('material_issue.create'), handle(async (req, res) => {
  const projectId = text(req.query.projectId);
  if (!projectId) throw bad('Project ID is required.');
  const project = await projectForId(getPool(), projectId);
  const result = await getPool().query(
    `SELECT job_card_number,project_id,customer_name,part_name,status
       FROM job_cards
      WHERE deleted_at IS NULL AND lower(project_id)=lower($1)
      ORDER BY job_card_date DESC,job_card_number`,
    [project.project_id]
  );
  res.json({ records: result.rows });
}));

router.get('/employees', requireStorePermission('material_issue.create'), handle(async (req, res) => {
  const search = text(req.query.search);
  const result = await getPool().query(
    `SELECT employee_id,name,department
       FROM employees
      WHERE active=true AND deleted_at IS NULL
        AND ($1='' OR employee_id ILIKE $2 OR name ILIKE $2)
      ORDER BY lower(name),lower(employee_id)
      LIMIT 50`,
    [search, `%${search}%`]
  );
  res.json({ records: result.rows });
}));

router.get('/balances', (req,res,next) => has(req,'inventory.view')||has(req,'material_request.create')||has(req,'inventory.item.lookup')?next():res.status(403).json({error:'Project Store inventory read access denied.'}), handle(async (req, res) => {
  const projectId = text(req.query.projectId);
  const result = await getPool().query(
    `SELECT balance.project_id,project.project_name,balance.item_code,item.material_name,item.specification,
            item.inventory_item_code,item.unit,balance.quantity,balance.reserved_qty,
            GREATEST(0,balance.quantity-balance.reserved_qty) AS available_qty,balance.version,balance.updated_at
       FROM project_store_balances balance
       JOIN project_store_projects project ON project.project_id=balance.project_id
       JOIN project_store_items item ON item.item_code=balance.item_code
      WHERE ($1='' OR lower(balance.project_id)=lower($1))
      ORDER BY lower(project.project_name),lower(item.material_name),balance.item_code`,
    [projectId]
  );
  res.json({ records: result.rows });
}));

/* Item Master Mapping removed - Project Store items use their own project-specific identifiers.
   The /items/map endpoint and inventory_item_code mapping are no longer required for
   Project Store workflows. Existing project_store_items records are preserved. */

router.get('/items', requireStoreRead('inventory.view'), handle(async(_req,res)=>{
  const result=await getPool().query('SELECT item_code,material_name,unit,specification,inventory_item_code FROM project_store_items ORDER BY lower(material_name),item_code');
  res.json({records:result.rows});
}));

router.get('/receipts', requireStoreRead('receipt.view'), handle(async (req, res) => {
  const projectId = text(req.query.projectId);
  const status = text(req.query.status).toUpperCase();
  if (status && !['QC_PENDING', 'QC_POSTED'].includes(status)) throw bad('Unsupported Project Store receipt status.');
  const result = await getPool().query(
    `SELECT receipt_number FROM project_store_receipts
      WHERE ($1='' OR lower(project_id)=lower($1))
        AND ($2='' OR status=$2)
      ORDER BY receipt_date DESC,created_at DESC,receipt_number`,
    [projectId, status]
  );
  const records = [];
  for (const row of result.rows) records.push(await receiptView(getPool(), row.receipt_number));
  res.json({ records });
}));

router.get('/issues', requireIssueRead, handle(async (req, res) => {
  const projectId = text(req.query.projectId);
  const result = await getPool().query(
    `SELECT issue_number FROM project_store_issues
      WHERE ($1='' OR lower(project_id)=lower($1))
      ORDER BY issue_date DESC,created_at DESC,issue_number`,
    [projectId]
  );
  const records = [];
  for (const row of result.rows) records.push(await issueView(getPool(), row.issue_number));
  res.json({ records });
}));

router.get('/issues/my-pending', handle(async (req, res) => {
  const employeeId = text(req.user?.employeeId);
  if (!employeeId || employeeId === '-') throw forbidden('Employee identity is not linked to this account.');
  const result = await getPool().query(
    `SELECT issue_number FROM project_store_issues
      WHERE receiver_employee_id=$1 AND acknowledgement_status='PENDING'
      ORDER BY issue_date DESC,created_at DESC`,
    [employeeId]
  );
  const records = [];
  for (const row of result.rows) records.push(await issueView(getPool(), row.issue_number));
  res.json({ records });
}));

router.get('/transactions', requireStoreRead('inventory.transaction.view'), handle(async (req, res) => {
  const projectId = text(req.query.projectId);
  const result = await getPool().query(
    `SELECT movement.movement_id,movement.project_id,project.project_name,movement.item_code,
            item.material_name,item.unit,movement.movement_type,movement.quantity,
            movement.balance_before,movement.balance_after,movement.source_doc_ref,
            movement.source_line_number,movement.reason,movement.actor_email,movement.created_at,
            movement.batch_number,movement.lot_number
       FROM project_store_movements movement
       JOIN project_store_projects project ON project.project_id=movement.project_id
       JOIN project_store_items item ON item.item_code=movement.item_code
      WHERE ($1='' OR lower(movement.project_id)=lower($1))
      ORDER BY movement.created_at DESC,movement.movement_id DESC`,
    [projectId]
  );
  res.json({ records: result.rows });
}));

router.get('/reports', requireStoreRead('inventory.view'), handle(async (_req, res) => {
  const stock = await getPool().query(
    `SELECT balance.project_id,project.project_name,balance.item_code,item.material_name,item.unit,
            balance.quantity,balance.reserved_qty,GREATEST(0,balance.quantity-balance.reserved_qty) AS available_qty
       FROM project_store_balances balance
       JOIN project_store_projects project ON project.project_id=balance.project_id
       JOIN project_store_items item ON item.item_code=balance.item_code
      ORDER BY lower(project.project_name),lower(item.material_name),balance.item_code`
  );
  const purchaseOrders = await getProjectOrders(getPool());
  const issues = await getPool().query(
    `SELECT issue.project_id,project.project_name,issue.job_card_number,
            line.item_code,item.material_name,item.unit,
            sum(line.issued_qty)::numeric AS issued_qty,
            sum(line.returned_qty)::numeric AS returned_qty
       FROM project_store_issues issue
       JOIN project_store_projects project ON project.project_id=issue.project_id
       JOIN project_store_issue_lines line ON line.issue_number=issue.issue_number
       JOIN project_store_items item ON item.item_code=line.item_code
      GROUP BY issue.project_id,project.project_name,issue.job_card_number,line.item_code,item.material_name,item.unit
      ORDER BY lower(project.project_name),issue.job_card_number,line.item_code`
  );
  res.json({ stock: stock.rows, purchaseOrders, issues: issues.rows });
}));

router.get('/audit/:sourceType/:sourceRef', requireStoreRead('store.audit.view'), handle(async (req, res) => {
  const result = await getPool().query(
    `SELECT id,source_type,source_ref,action,actor_id,actor_email,actor_role,
            before_values,after_values,created_at
       FROM project_store_audit
      WHERE source_type=$1 AND source_ref=$2
      ORDER BY created_at,id`,
    [text(req.params.sourceType), text(req.params.sourceRef)]
  );
  res.json({ records: result.rows });
}));

router.post('/receipts', requireStorePermission('receipt.create'), handle(async (req, res) => {
  const body = req.body || {};
  const poNumber = text(body.poNumber);
  const invoiceNumber = text(body.invoiceNumber);
  const replacementForReceiptNumber = text(body.replacementForReceiptNumber);
  const replacementForLineNumber = body.replacementForLineNumber == null ? null : Number(body.replacementForLineNumber);
  if (Boolean(replacementForReceiptNumber) !== (replacementForLineNumber !== null)) {
    throw bad('Replacement receipt must identify its original rejected receipt line.');
  }
  const key = validIdempotencyKey(body.idempotencyKey);
  if (!poNumber || !invoiceNumber) throw bad('Project Purchase Order and supplier invoice number are required.');
  if (!Array.isArray(body.lines) || !body.lines.length) throw bad('At least one Project PO line quantity is required.');
  const lines = body.lines.map((line) => ({
    poItemKey: text(line?.poItemKey),
    qty: quantity(line?.quantity),
    batchNumber: text(line?.batchNumber),
    lotNumber: text(line?.lotNumber),
    mfgDate: optionalDate(line?.mfgDate),
    expiryDate: optionalDate(line?.expiryDate),
    remarks: text(line?.remarks)
  }));
  if (lines.some((line) => !line.poItemKey) || new Set(lines.map((line) => line.poItemKey)).size !== lines.length) {
    throw bad('Receipt lines must contain unique Project PO item references.');
  }
  const documents = Array.isArray(body.documents)
    ? body.documents
      .map((document) => ({
        id: text(document?.id),
        name: text(document?.name),
        kind: text(document?.kind),
        type: text(document?.type),
        size: number(document?.size),
        uploadedAt: text(document?.uploadedAt),
        scope: text(document?.scope),
        checksumSha256: text(document?.checksumSha256)
      }))
      .filter((document) => document.id)
    : [];
  const request = {
    poNumber,
    projectId: text(body.projectId),
    invoiceNumber,
    invoiceDate: validDate(body.invoiceDate || body.receiptDate || today()),
    dcNumber: text(body.dcNumber),
    dcDate: optionalDate(body.dcDate),
    vehicleDetails: text(body.vehicleNumber ?? body.vehicleDetails),
    deliveredBy: text(body.deliveredBy),
    contactNumber: text(body.contactNumber),
    transporter: text(body.transporter),
    remarks: text(body.remarks),
    documents,
    replacementForReceiptNumber,
    replacementForLineNumber,
    receiptDate: validDate(body.receiptDate || body.invoiceDate || today()),
    lines: [...lines].sort((a, b) => a.poItemKey.localeCompare(b.poItemKey))
  };
  const digest = fingerprint(request);
  const record = await withTransaction(async (client) => {
    await addFingerprintLock(client, key);
    const previous = await client.query(
      'SELECT receipt_number,payload_fingerprint FROM project_store_receipts WHERE idempotency_key=$1 FOR UPDATE',
      [key]
    );
    if (previous.rowCount) {
      if (previous.rows[0].payload_fingerprint !== digest) {
        throw conflict('This idempotency key was already used with a different Project Store receipt.');
      }
      return { record: await receiptView(client, previous.rows[0].receipt_number), duplicate: true };
    }

    const poResult = await client.query(
      `SELECT po.po_number,po.vendor_name,po.status,po.payload,
              indent.project_id AS indent_project_id,indent.purchase_type,
              indent.payload AS indent_payload
         FROM purchase_orders po
         LEFT JOIN purchase_indents indent ON indent.indent_number=po.indent_number
        WHERE po.po_number=$1 AND po.deleted_at IS NULL
        FOR UPDATE OF po`,
      [poNumber]
    );
    const po = poResult.rows[0];
    if (!po) throw notFound('Project Purchase Order was not found.');
    if (projectOrderType(po) !== 'PROJECT_PO') throw bad('Only Project Purchase Orders can be received into Project Store.');
    const destination = projectOrderStoreDestination(po);
    if (destination && destination !== 'PROJECT_STORE') {
      throw bad('This Purchase Order is not assigned to Project Store.');
    }
    const linkedProjectId = projectOrderId(po);
    if (!linkedProjectId) throw bad('Project Purchase Order is missing its Project ID.');
    const project = await projectForId(client, linkedProjectId, { lock: true });
    if (request.projectId && request.projectId.toLowerCase() !== project.project_id.toLowerCase()) {
      throw conflict('Selected Project does not match the Project Purchase Order.');
    }
    const orderStatus = text(po.status || po.payload?.status).toUpperCase();
    if (['CANCELLED', 'DRAFT'].includes(orderStatus) || (orderStatus === 'CLOSED' && !replacementForReceiptNumber)) {
      throw conflict(`Purchase Order ${poNumber} is not open for receipt.`);
    }
    const orderLines = orderPayloadItems(po.payload).map((item, index) => orderLineView({
      ...item,
      salesOrderNumber: item.salesOrderNumber || item.soNumber || item.salesOrderRef || po.payload?.poDetails?.salesOrderRef,
      sourceIndentNumber: item.sourceIndentNumber || item.indentNumber || po.indent_number
    }, index));
    if (!orderLines.length || orderLines.some((line) => !line)) {
      throw conflict(`Purchase Order ${poNumber} has no valid item lines for receipt.`);
    }
    if (new Set(orderLines.map((line) => line.poItemKey)).size !== orderLines.length) {
      throw conflict(`Purchase Order ${poNumber} contains duplicate item references.`);
    }
    const progress = await client.query(
      `SELECT line.po_item_key,COALESCE(SUM(line.received_qty),0)::numeric AS received_qty
         FROM project_store_receipt_lines line
         JOIN project_store_receipts receipt ON receipt.receipt_number=line.receipt_number
        WHERE receipt.po_number=$1 AND receipt.replacement_resolution_id IS NULL GROUP BY line.po_item_key`,
      [poNumber]
    );
    const receivedByLine = new Map(progress.rows.map((line) => [line.po_item_key, number(line.received_qty)]));
    const orderByKey = new Map(orderLines.map((line) => [line.poItemKey, line]));
    let replacementResolution = null;
    if (replacementForReceiptNumber) {
      if (request.lines.length !== 1) throw bad('A replacement receipt must contain one line from its original rejection record.');
      const original = await client.query(
        `SELECT resolution.* FROM project_store_rejection_resolutions resolution
          WHERE resolution.receipt_number=$1 AND resolution.line_number=$2 AND resolution.po_number=$3
          FOR UPDATE`,
        [replacementForReceiptNumber, replacementForLineNumber, poNumber]
      );
      replacementResolution = original.rows[0];
      if (!replacementResolution || number(replacementResolution.replacement_required_qty) <= 0) {
        throw conflict('The original rejected line has no authorised replacement quantity.');
      }
      const pendingReceipt = await client.query(
        `SELECT COALESCE(SUM(line.received_qty),0)::numeric pending_qty
           FROM project_store_receipts replacement
           JOIN project_store_receipt_lines line ON line.receipt_number=replacement.receipt_number
          WHERE replacement.replacement_resolution_id=$1 AND replacement.status='QC_PENDING'`,
        [replacementResolution.resolution_id]
      );
      replacementResolution.pendingReceiptQty = number(pendingReceipt.rows[0]?.pending_qty);
      const remaining = Math.max(0, number(replacementResolution.replacement_required_qty)
        - number(replacementResolution.replacement_accepted_qty) - replacementResolution.pendingReceiptQty);
      if (request.lines[0].poItemKey !== replacementResolution.po_item_key || request.lines[0].qty > remaining + 1e-8) {
        throw conflict(`Replacement receipt quantity exceeds the ${remaining} still due against the original rejection.`);
      }
    }
    const receiptLines = request.lines.map((line) => {
      const orderLine = orderByKey.get(line.poItemKey);
      if (!orderLine) throw bad(`Project PO line '${line.poItemKey}' does not belong to ${poNumber}.`);
      const previouslyReceived = receivedByLine.get(line.poItemKey) || 0;
      const outstanding = Math.max(0, orderLine.orderedQty - previouslyReceived);
      const allowed = replacementResolution
        ? Math.max(0, number(replacementResolution.replacement_required_qty)
          - number(replacementResolution.replacement_accepted_qty) - number(replacementResolution.pendingReceiptQty))
        : outstanding;
      if (allowed <= 0 || line.qty > allowed + 1e-8) {
        throw conflict(`Receipt quantity exceeds the ${allowed} outstanding on ${poNumber}, line ${line.poItemKey}.`);
      }
      return {
        ...orderLine,
        previouslyReceived,
        outstandingBefore: replacementResolution ? allowed : outstanding,
        receivedQty: line.qty,
        batchNumber: line.batchNumber,
        lotNumber: line.lotNumber,
        mfgDate: line.mfgDate,
        expiryDate: line.expiryDate,
        remarks: line.remarks
      };
    });
    const receiptNumber = await nextNumber(client, 'receipt', 'PSR');
    const inspectionNumber = await nextNumber(client, 'inspection', 'PSQC');
    await client.query(
      `INSERT INTO project_store_receipts
         (receipt_number,project_id,po_number,vendor_name,invoice_number,invoice_date,receipt_date,status,
          idempotency_key,payload_fingerprint,created_by,replacement_for_receipt_number,
          replacement_for_line_number,replacement_resolution_id,dc_number,dc_date,vehicle_details,
          delivered_by,contact_number,transporter,remarks,documents)
       VALUES($1,$2,$3,$4,$5,$6,$7,'QC_PENDING',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb)`,
      [receiptNumber, project.project_id, poNumber, po.vendor_name || '', invoiceNumber,
        request.invoiceDate, request.receiptDate, key, digest, actorEmail(req), replacementForReceiptNumber,
        replacementForLineNumber, replacementResolution?.resolution_id || null,
        request.dcNumber, request.dcDate, request.vehicleDetails, request.deliveredBy,
        request.contactNumber, request.transporter, request.remarks, JSON.stringify(request.documents)]
    );
    for (const [index, line] of receiptLines.entries()) {
      await ensureItem(client,line.itemCode,line.materialName,line.unit,line.specification);
      await client.query(
        `INSERT INTO project_store_receipt_lines
           (receipt_number,line_number,po_item_key,item_code,material_name,unit,ordered_qty,
            previously_received,outstanding_before,received_qty,sales_order_number,
            source_requirement_number,source_requirement_line_id,source_indent_number,
            batch_number,lot_number,mfg_date,expiry_date,remarks)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [receiptNumber, index + 1, line.poItemKey, line.itemCode, line.materialName, line.unit,
          line.orderedQty, line.previouslyReceived, line.outstandingBefore, line.receivedQty,
          line.salesOrderNumber, line.sourceRequirementNumber, line.sourceRequirementLineId, line.sourceIndentNumber,
          line.batchNumber, line.lotNumber, line.mfgDate, line.expiryDate, line.remarks]
      );
    }
    if (replacementResolution) {
      await client.query(
        `UPDATE project_store_rejection_resolutions SET replacement_received_qty=replacement_received_qty+$2,
            updated_at=now() WHERE resolution_id=$1`,
        [replacementResolution.resolution_id, receiptLines.reduce((sum, line) => sum + line.receivedQty, 0)]
      );
    }
    await client.query(
      `INSERT INTO project_store_receipt_inspections
         (inspection_number,receipt_number,status,created_by)
       VALUES($1,$2,'PENDING',$3)`,
      [inspectionNumber, receiptNumber, actorEmail(req)]
    );
    await writeAudit(client, req, {
      sourceType: 'receipt',
      sourceRef: receiptNumber,
      action: 'PROJECT_RECEIPT_CREATED',
      after: { projectId: project.project_id, poNumber, invoiceNumber, lines: receiptLines }
    });
    return { record: await receiptView(client, receiptNumber), duplicate: false };
  });
  res.status(record.duplicate ? 200 : 201).json(record);
}));

router.post('/receipts/:receiptNumber/qc', requireStorePermission('receipt.quality.manage'), handle(async (req, res) => {
  const receiptNumber = text(req.params.receiptNumber);
  const key = validIdempotencyKey(req.body?.idempotencyKey);
  const requested = req.body?.lines;
  if (!Array.isArray(requested) || !requested.length) throw bad('Accepted and rejected quantities are required for every receipt line.');
  const seen = new Set();
  const lines = requested.map((line) => {
    const lineNumber = Number(line?.lineNumber);
    if (!Number.isInteger(lineNumber) || lineNumber < 1 || seen.has(lineNumber)) {
      throw bad('QC line references must be unique positive line numbers.');
    }
    seen.add(lineNumber);
    return {
      lineNumber,
      acceptedQty: quantity(line?.acceptedQty, { allowZero: true }),
      rejectedQty: quantity(line?.rejectedQty, { allowZero: true }),
      rejectionReason: text(line?.rejectionReason)
    };
  });
  const request = { receiptNumber, lines: [...lines].sort((a, b) => a.lineNumber - b.lineNumber) };
  const digest = fingerprint(request);
  const result = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project-store-qc:${receiptNumber}`]);
    const receiptResult = await client.query(
      'SELECT * FROM project_store_receipts WHERE receipt_number=$1 FOR UPDATE',
      [receiptNumber]
    );
    const receipt = receiptResult.rows[0];
    if (!receipt) throw notFound('Project Store receipt was not found.');
    const inspectionResult = await client.query(
      'SELECT * FROM project_store_receipt_inspections WHERE receipt_number=$1 FOR UPDATE',
      [receiptNumber]
    );
    const inspection = inspectionResult.rows[0];
    if (!inspection) throw conflict('Project Store receipt is missing its QC record.');
    if (inspection.status === 'POSTED') {
      if (inspection.idempotency_key === key && inspection.payload_fingerprint === digest) {
        return { record: await receiptView(client, receiptNumber), duplicate: true };
      }
      throw conflict('QC has already been posted for this Project Store receipt.');
    }
    const receiptLines = await client.query(
      'SELECT * FROM project_store_receipt_lines WHERE receipt_number=$1 ORDER BY line_number FOR UPDATE',
      [receiptNumber]
    );
    if (lines.length !== receiptLines.rowCount || lines.some((line) => !receiptLines.rows.some((row) => Number(row.line_number) === line.lineNumber))) {
      throw bad('QC must include exactly one accepted/rejected quantity pair for every receipt line.');
    }
    const qcByLine = new Map(lines.map((line) => [line.lineNumber, line]));
    for (const line of receiptLines.rows) {
      const qc = qcByLine.get(Number(line.line_number));
      const receivedQty = number(line.received_qty);
      if (Math.abs(qc.acceptedQty + qc.rejectedQty - receivedQty) > 0.00005) {
        throw bad(`Accepted and rejected quantities must equal the received quantity for line ${line.line_number}.`);
      }
      if (qc.rejectedQty > 0 && !qc.rejectionReason) {
        throw bad(`A rejection reason is required for receipt line ${line.line_number}.`);
      }
    }
    const usedKey = await client.query(
      'SELECT inspection_number FROM project_store_receipt_inspections WHERE idempotency_key=$1 AND receipt_number<>$2',
      [key, receiptNumber]
    );
    if (usedKey.rowCount) throw conflict('This QC idempotency key was already used for another receipt.');
    await client.query(
      `UPDATE project_store_receipt_inspections
          SET idempotency_key=$2,payload_fingerprint=$3,status='POSTED',
              posted_by=$4,posted_at=now()
        WHERE inspection_number=$1`,
      [inspection.inspection_number, key, digest, actorEmail(req)]
    );
    let totalAccepted = 0;
    let totalRejected = 0;
    for (const row of receiptLines.rows) {
      const qc = qcByLine.get(Number(row.line_number));
      totalAccepted += qc.acceptedQty;
      totalRejected += qc.rejectedQty;
      await client.query(
        `INSERT INTO project_store_receipt_qc_lines
           (inspection_number,receipt_number,line_number,received_qty,accepted_qty,rejected_qty,rejection_reason)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [inspection.inspection_number, receiptNumber, row.line_number, row.received_qty,
          qc.acceptedQty, qc.rejectedQty, qc.rejectionReason]
      );
      if (receipt.replacement_resolution_id) {
        await client.query(
          `UPDATE project_store_rejection_resolutions
              SET replacement_accepted_qty=replacement_accepted_qty+$2,
                  replacement_rejected_qty=replacement_rejected_qty+$3,updated_at=now()
            WHERE resolution_id=$1`,
          [receipt.replacement_resolution_id, qc.acceptedQty, qc.rejectedQty]
        );
      }
      if (qc.acceptedQty <= 0) continue;
      await ensureItem(client, row.item_code, row.material_name, row.unit);
      await client.query(
        `INSERT INTO project_store_balances(project_id,item_code,quantity)
         VALUES($1,$2,0) ON CONFLICT(project_id,item_code) DO NOTHING`,
        [receipt.project_id, row.item_code]
      );
      const balanceResult = await client.query(
        'SELECT quantity FROM project_store_balances WHERE project_id=$1 AND item_code=$2 FOR UPDATE',
        [receipt.project_id, row.item_code]
      );
      const before = number(balanceResult.rows[0].quantity);
      const after = before + qc.acceptedQty;
      await client.query(
        `UPDATE project_store_balances
            SET quantity=$3,version=version+1,updated_at=now()
          WHERE project_id=$1 AND item_code=$2`,
        [receipt.project_id, row.item_code, after]
      );
      await writeMovement(client, req, {
        projectId: receipt.project_id, itemCode: row.item_code, type: 'QC_ACCEPTED',
        quantity: qc.acceptedQty, before, after, sourceRef: receiptNumber,
        lineNumber: Number(row.line_number), receiptNumber,
        inspectionNumber: inspection.inspection_number, reason: 'Accepted Project Store receipt quantity',
        batchNumber: row.batch_number || '', lotNumber: row.lot_number || ''
      });
    }
    await client.query(
      `UPDATE project_store_receipts SET status='QC_POSTED',qc_posted_at=now()
        WHERE receipt_number=$1`,
      [receiptNumber]
    );
    await writeAudit(client, req, {
      sourceType: 'receipt',
      sourceRef: receiptNumber,
      action: 'PROJECT_RECEIPT_QC_POSTED',
      before: { status: receipt.status },
      after: { status: 'QC_POSTED', acceptedQty: totalAccepted, rejectedQty: totalRejected, lines }
    });
    return { record: await receiptView(client, receiptNumber), duplicate: false };
  });
  res.status(result.duplicate ? 200 : 201).json(result);
}));

router.post('/receipts/:receiptNumber/rejections/:lineNumber/resolve', requireStorePermission('material_request.create'), handle(async (req, res) => {
  const receiptNumber = text(req.params.receiptNumber);
  const lineNumber = Number(req.params.lineNumber);
  const replacementQty = quantity(req.body?.replacementQty ?? 0, { allowZero: true });
  const debitQty = quantity(req.body?.debitNoteQty ?? 0, { allowZero: true });
  const reason = text(req.body?.reason);
  const idempotencyKey = validIdempotencyKey(req.body?.idempotencyKey);
  const decisionFingerprint = fingerprint({ receiptNumber, lineNumber, replacementQty, debitQty, reason });
  if (!Number.isInteger(lineNumber) || lineNumber < 1 || replacementQty + debitQty <= 0) {
    throw bad('Enter a replacement quantity, debit note quantity, or both for this rejected line.');
  }
  const result = await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project-store-rejection-decision:${idempotencyKey}`]);
    const duplicate = await client.query(
      'SELECT receipt_number,decision_payload_fingerprint FROM project_store_rejection_resolutions WHERE decision_idempotency_key=$1 FOR UPDATE',
      [idempotencyKey]
    );
    if (duplicate.rowCount) {
      if (duplicate.rows[0].decision_payload_fingerprint !== decisionFingerprint) {
        throw conflict('This decision key was already used with different rejection quantities.');
      }
      return { record: await receiptView(client, duplicate.rows[0].receipt_number), duplicate: true };
    }
    const header = await client.query(
      `SELECT receipt.*,po.payload AS po_payload
         FROM project_store_receipts receipt JOIN purchase_orders po ON po.po_number=receipt.po_number
        WHERE receipt.receipt_number=$1 FOR UPDATE OF receipt`, [receiptNumber]
    );
    if (!header.rowCount) throw notFound('Project Store receipt was not found.');
    if (header.rows[0].status !== 'QC_POSTED') throw conflict('Rejection resolution is available after QC is posted.');
    const line = await client.query(
      `SELECT receipt_line.*,qc.rejected_qty,qc.rejection_reason
         FROM project_store_receipt_lines receipt_line
         JOIN project_store_receipt_qc_lines qc ON qc.receipt_number=receipt_line.receipt_number AND qc.line_number=receipt_line.line_number
        WHERE receipt_line.receipt_number=$1 AND receipt_line.line_number=$2 FOR UPDATE OF receipt_line,qc`,
      [receiptNumber, lineNumber]
    );
    if (!line.rowCount || number(line.rows[0].rejected_qty) <= 0) throw conflict('This receipt line has no rejected quantity.');
    const rejected = number(line.rows[0].rejected_qty);
    if (Math.abs(replacementQty + debitQty - rejected) > 0.00005) {
      throw bad(`Allocate the full rejected quantity (${rejected}) between replacement and debit note quantities.`);
    }
    const prior = await client.query(
      'SELECT * FROM project_store_rejection_resolutions WHERE receipt_number=$1 AND line_number=$2 FOR UPDATE',
      [receiptNumber, lineNumber]
    );
    let resolution;
    if (prior.rowCount) {
      resolution = prior.rows[0];
      if (number(resolution.replacement_received_qty) > 0 || resolution.debit_note_status !== 'NOT_REQUIRED') {
        throw conflict('This rejection already has replacement or debit note activity and its original allocation is locked.');
      }
      const updated = await client.query(
        `UPDATE project_store_rejection_resolutions SET replacement_required_qty=$2,
            debit_note_required_qty=$3,decision_reason=$4,decided_by=$5,decided_at=now(),
            decision_idempotency_key=$6,decision_payload_fingerprint=$7,updated_at=now()
          WHERE resolution_id=$1 RETURNING *`,
        [resolution.resolution_id, replacementQty, debitQty, reason, actorEmail(req), idempotencyKey, decisionFingerprint]
      );
      resolution = updated.rows[0];
    } else {
      const resolutionId = randomUUID();
      const inserted = await client.query(
        `INSERT INTO project_store_rejection_resolutions
           (resolution_id,receipt_number,line_number,project_id,po_number,po_item_key,item_code,
            rejected_qty,replacement_required_qty,debit_note_required_qty,debit_note_status,
            decision_reason,decided_by,decided_at,decision_idempotency_key,decision_payload_fingerprint)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now(),$14,$15) RETURNING *`,
        [resolutionId, receiptNumber, lineNumber, header.rows[0].project_id, header.rows[0].po_number,
          line.rows[0].po_item_key, line.rows[0].item_code, rejected, replacementQty, debitQty,
          debitQty > 0 ? 'INITIATED' : 'NOT_REQUIRED', reason, actorEmail(req), idempotencyKey, decisionFingerprint]
      );
      resolution = inserted.rows[0];
    }
    let debitRejectionNumber = '';
    if (debitQty > 0) {
      debitRejectionNumber = `PSRR-${receiptNumber}-${lineNumber}`;
      const report = {
        rejectionNumber: debitRejectionNumber,
        rejectionDate: today(),
        sourceType: 'PROJECT_STORE',
        projectStoreResolutionId: resolution.resolution_id,
        receiptNumber,
        receiptLineNumber: lineNumber,
        poNumber: header.rows[0].po_number,
        invoiceNumber: header.rows[0].invoice_number,
        vendor: header.rows[0].vendor_name,
        projectId: header.rows[0].project_id,
        soNumber: line.rows[0].sales_order_number,
        indentNumber: line.rows[0].source_indent_number,
        rejectedTotal: debitQty,
        replacementQty: debitQty,
        pendingReplacementQty: 0,
        sourceRequirementNumber: line.rows[0].source_requirement_number,
        sourceRequirementLineId: line.rows[0].source_requirement_line_id,
        forwardRemarks: reason || line.rows[0].rejection_reason,
        items: [{
          receiptLineNumber: lineNumber,
          poItemKey: line.rows[0].po_item_key,
          materialCode: line.rows[0].item_code,
          materialName: line.rows[0].material_name,
          unit: line.rows[0].unit,
          rejectedQty: debitQty,
          replacementQty: debitQty,
          sourceRejectedQty: rejected,
          rejectionReason: line.rows[0].rejection_reason,
          sourceRequirementNumber: line.rows[0].source_requirement_number,
          sourceRequirementLineId: line.rows[0].source_requirement_line_id
        }]
      };
      await client.query(
        `INSERT INTO module_records(storage_key,record_id,data,version,updated_at,updated_by)
         VALUES('rejectionReports',$1,$2::jsonb,1,now(),$3)
         ON CONFLICT(storage_key,record_id) DO UPDATE SET data=EXCLUDED.data,version=module_records.version+1,
           updated_at=now(),updated_by=EXCLUDED.updated_by`,
        [debitRejectionNumber, JSON.stringify(report), actorEmail(req)]
      );
    }
    await writeAudit(client, req, {
      sourceType: 'receipt', sourceRef: receiptNumber, action: 'PROJECT_REJECTION_RESOLVED',
      after: { lineNumber, rejectedQty: rejected, replacementQty, debitNoteQty: debitQty, debitRejectionNumber, resolutionId: resolution.resolution_id }
    });
    return { record: await receiptView(client, receiptNumber), debitRejectionNumber };
  });
  res.status(200).json(result);
}));

router.post('/issues', requireStorePermission('material_issue.create'), handle(async (req, res) => {
  const body = req.body || {};
  const projectId = text(body.projectId);
  const jobCardNumber = text(body.jobCardNumber);
  const receiverEmployeeId = text(body.receiverEmployeeId);
  const key = validIdempotencyKey(body.idempotencyKey);
  if (!projectId || !jobCardNumber || !receiverEmployeeId) {
    throw bad('Project, Job Card and receiver employee are required for a Project Store issue.');
  }
  if (!Array.isArray(body.items) || !body.items.length) throw bad('At least one Project Store issue line is required.');
  const items = body.items.map((item) => ({
    itemCode: text(item?.itemCode),
    qty: quantity(item?.quantity)
  }));
  if (items.some((item) => !item.itemCode) || new Set(items.map((item) => item.itemCode)).size !== items.length) {
    throw bad('Issue lines must contain unique Project Store item codes.');
  }
  const request = {
    projectId, jobCardNumber, receiverEmployeeId,
    receiverName: text(body.receiverName), issueDate: validDate(body.issueDate || today()),
    remarks: text(body.remarks),
    items: [...items].sort((a, b) => a.itemCode.localeCompare(b.itemCode))
  };
  if (!request.receiverName) throw bad('Receiver employee name is required.');
  const digest = fingerprint(request);
  const result = await withTransaction(async (client) => {
    await addFingerprintLock(client, key);
    const previous = await client.query(
      'SELECT issue_number,payload_fingerprint FROM project_store_issues WHERE idempotency_key=$1 FOR UPDATE',
      [key]
    );
    if (previous.rowCount) {
      if (previous.rows[0].payload_fingerprint !== digest) {
        throw conflict('This idempotency key was already used with a different Project Store issue.');
      }
      return { record: await issueView(client, previous.rows[0].issue_number), duplicate: true };
    }
    const project = await projectForId(client, projectId, { lock: true });
    const cardResult = await client.query(
      `SELECT job_card_number,project_id,status FROM job_cards
        WHERE job_card_number=$1 AND deleted_at IS NULL FOR SHARE`,
      [jobCardNumber]
    );
    const card = cardResult.rows[0];
    if (!card) throw notFound('Job Card was not found or is deleted.');
    if (String(card.project_id || '').toLowerCase() !== project.project_id.toLowerCase()) {
      throw conflict('The selected Job Card belongs to a different project.');
    }
    const employee = await client.query(
      `SELECT employee_id,name FROM employees
        WHERE employee_id=$1 AND active=true AND deleted_at IS NULL FOR SHARE`,
      [receiverEmployeeId]
    );
    if (!employee.rowCount) throw bad('Receiver must be an active employee in the PostgreSQL employee directory.');
    const codes = request.items.map((item) => item.itemCode).sort();
    const balances = await client.query(
      `SELECT balance.item_code,balance.quantity,balance.reserved_qty,item.material_name,item.unit
         FROM project_store_balances balance
         JOIN project_store_items item ON item.item_code=balance.item_code
        WHERE balance.project_id=$1 AND balance.item_code=ANY($2::text[])
        ORDER BY balance.item_code FOR UPDATE OF balance`,
      [project.project_id, codes]
    );
    const balanceByCode = new Map(balances.rows.map((row) => [row.item_code, row]));
    const issueNumber = await nextNumber(client, 'issue', 'PSI');
    await client.query(
      `INSERT INTO project_store_issues
         (issue_number,project_id,job_card_number,issue_date,receiver_employee_id,receiver_name,
          acknowledgement_status,remarks,idempotency_key,payload_fingerprint,created_by)
       VALUES($1,$2,$3,$4,$5,$6,'PENDING',$7,$8,$9,$10)`,
      [issueNumber, project.project_id, jobCardNumber, request.issueDate,
        employee.rows[0].employee_id, request.receiverName, request.remarks, key, digest, actorEmail(req)]
    );
    for (const [index, requestedItem] of request.items.entries()) {
      const row = balanceByCode.get(requestedItem.itemCode);
      if (!row) throw conflict(`Item ${requestedItem.itemCode} has no stock balance in project ${project.project_id}.`);
      const before = number(row.quantity);
      const available = Math.max(0,before-number(row.reserved_qty));
      if (requestedItem.qty > available + 1e-8) {
        throw conflict(`Insufficient unreserved Project Store stock for ${requestedItem.itemCode}: available ${available}, requested ${requestedItem.qty}.`);
      }
      const after = before - requestedItem.qty;
      await client.query(
        `UPDATE project_store_balances
            SET quantity=$3,version=version+1,updated_at=now()
          WHERE project_id=$1 AND item_code=$2`,
        [project.project_id, requestedItem.itemCode, after]
      );
      await client.query(
        `INSERT INTO project_store_issue_lines
           (issue_number,line_number,item_code,material_name,unit,issued_qty,returned_qty,balance_before,balance_after)
         VALUES($1,$2,$3,$4,$5,$6,0,$7,$8)`,
        [issueNumber, index + 1, requestedItem.itemCode, row.material_name, row.unit,
          requestedItem.qty, before, after]
      );
      await writeMovement(client, req, {
        projectId: project.project_id, itemCode: requestedItem.itemCode, type: 'ISSUE',
        quantity: requestedItem.qty, before, after, sourceRef: issueNumber,
        lineNumber: index + 1, issueNumber, reason: request.remarks || 'Project material issue'
      });
    }
    await writeAudit(client, req, {
      sourceType: 'issue',
      sourceRef: issueNumber,
      action: 'PROJECT_MATERIAL_ISSUED',
      after: { projectId: project.project_id, jobCardNumber, receiverEmployeeId, items: request.items }
    });
    return { record: await issueView(client, issueNumber), duplicate: false };
  });
  res.status(result.duplicate ? 200 : 201).json(result);
}));

router.post('/issues/:issueNumber/acknowledge', handle(async (req, res) => {
  const employeeId = text(req.user?.employeeId);
  if (!employeeId || employeeId === '-') throw forbidden('Employee identity is not linked to this account.');
  const issueNumber = text(req.params.issueNumber);
  const result = await withTransaction(async (client) => {
    const current = await client.query(
      'SELECT * FROM project_store_issues WHERE issue_number=$1 FOR UPDATE',
      [issueNumber]
    );
    if (!current.rowCount || current.rows[0].receiver_employee_id !== employeeId) {
      throw forbidden('This Project Store issue is not assigned to the signed-in employee.');
    }
    if (current.rows[0].acknowledgement_status === 'ACKNOWLEDGED') {
      return { record: await issueView(client, issueNumber), duplicate: true };
    }
    const saved = await client.query(
      `UPDATE project_store_issues
          SET acknowledgement_status='ACKNOWLEDGED',acknowledged_by=$2,acknowledged_at=now()
        WHERE issue_number=$1 RETURNING issue_number`,
      [issueNumber, actorEmail(req)]
    );
    await writeAudit(client, req, {
      sourceType: 'issue',
      sourceRef: issueNumber,
      action: 'PROJECT_ISSUE_ACKNOWLEDGED',
      before: { acknowledgementStatus: 'PENDING' },
      after: { acknowledgementStatus: 'ACKNOWLEDGED', employeeId }
    });
    return { record: await issueView(client, saved.rows[0].issue_number), duplicate: false };
  });
  res.status(result.duplicate ? 200 : 201).json(result);
}));

router.post('/returns', requireStorePermission('material_return.create'), handle(async (req, res) => {
  const body = req.body || {};
  const issueNumber = text(body.issueNumber);
  const key = validIdempotencyKey(body.idempotencyKey);
  const reason = text(body.reason);
  if (!issueNumber || !reason || !Array.isArray(body.items) || !body.items.length) {
    throw bad('Project issue, return reason and at least one return line are required.');
  }
  const items = body.items.map((item) => {
    const issueLineNumber = Number(item?.issueLineNumber);
    if (!Number.isInteger(issueLineNumber) || issueLineNumber < 1) throw bad('A valid Project Store issue line is required.');
    return { issueLineNumber, qty: quantity(item?.quantity) };
  });
  if (new Set(items.map((item) => item.issueLineNumber)).size !== items.length) {
    throw bad('Project Store return lines must reference unique issue lines.');
  }
  const request = { issueNumber, reason, items: [...items].sort((a, b) => a.issueLineNumber - b.issueLineNumber) };
  const digest = fingerprint(request);
  const result = await withTransaction(async (client) => {
    await addFingerprintLock(client, key);
    const previous = await client.query(
      'SELECT return_number,payload_fingerprint FROM project_store_returns WHERE idempotency_key=$1 FOR UPDATE',
      [key]
    );
    if (previous.rowCount) {
      if (previous.rows[0].payload_fingerprint !== digest) throw conflict('This idempotency key was used with a different Project Store return.');
      return { record: previous.rows[0], duplicate: true };
    }
    const issueResult = await client.query(
      'SELECT * FROM project_store_issues WHERE issue_number=$1 FOR UPDATE',
      [issueNumber]
    );
    const issue = issueResult.rows[0];
    if (!issue) throw notFound('Project Store issue was not found.');
    const linesResult = await client.query(
      `SELECT * FROM project_store_issue_lines
        WHERE issue_number=$1 AND line_number=ANY($2::int[])
        ORDER BY line_number FOR UPDATE`,
      [issueNumber, items.map((item) => item.issueLineNumber)]
    );
    const lineByNumber = new Map(linesResult.rows.map((line) => [Number(line.line_number), line]));
    if (lineByNumber.size !== items.length) throw notFound('One or more Project Store issue lines were not found.');
    const returnNumber = await nextNumber(client, 'return', 'PSR-RET');
    await client.query(
      `INSERT INTO project_store_returns
         (return_number,issue_number,project_id,reason,idempotency_key,payload_fingerprint,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [returnNumber, issueNumber, issue.project_id, reason, key, digest, actorEmail(req)]
    );
    for (const [index, item] of request.items.entries()) {
      const issueLine = lineByNumber.get(item.issueLineNumber);
      const unreturned = number(issueLine.issued_qty) - number(issueLine.returned_qty);
      if (item.qty > unreturned + 1e-8) {
        throw conflict(`Return quantity exceeds the ${unreturned} unreturned quantity on issue line ${item.issueLineNumber}.`);
      }
      const balanceResult = await client.query(
        `SELECT quantity FROM project_store_balances
          WHERE project_id=$1 AND item_code=$2 FOR UPDATE`,
        [issue.project_id, issueLine.item_code]
      );
      if (!balanceResult.rowCount) throw conflict('Project Store balance is missing for the returned item.');
      const before = number(balanceResult.rows[0].quantity);
      const after = before + item.qty;
      await client.query(
        `UPDATE project_store_balances
            SET quantity=$3,version=version+1,updated_at=now()
          WHERE project_id=$1 AND item_code=$2`,
        [issue.project_id, issueLine.item_code, after]
      );
      await client.query(
        `UPDATE project_store_issue_lines SET returned_qty=returned_qty+$3
          WHERE issue_number=$1 AND line_number=$2`,
        [issueNumber, item.issueLineNumber, item.qty]
      );
      await client.query(
        `INSERT INTO project_store_return_lines
           (return_number,issue_number,line_number,issue_line_number,item_code,quantity,balance_before,balance_after)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [returnNumber, issueNumber, index + 1, item.issueLineNumber, issueLine.item_code, item.qty, before, after]
      );
      await writeMovement(client, req, {
        projectId: issue.project_id, itemCode: issueLine.item_code, type: 'RETURN',
        quantity: item.qty, before, after, sourceRef: returnNumber,
        lineNumber: index + 1, returnNumber, reason
      });
    }
    await writeAudit(client, req, {
      sourceType: 'return',
      sourceRef: returnNumber,
      action: 'PROJECT_MATERIAL_RETURNED',
      after: { issueNumber, projectId: issue.project_id, reason, items: request.items }
    });
    return {
      record: {
        returnNumber, issueNumber, projectId: issue.project_id,
        reason, items: request.items, createdBy: actorEmail(req)
      },
      duplicate: false
    };
  });
  res.status(result.duplicate ? 200 : 201).json(result);
}));

router.post('/adjustments', requireStorePermission('inventory.adjust'), handle(async (req, res) => {
  const body = req.body || {};
  const projectId = text(body.projectId);
  const reason = text(body.reason);
  const key = validIdempotencyKey(body.idempotencyKey);
  if (!projectId || !reason || !Array.isArray(body.items) || !body.items.length) {
    throw bad('Project, adjustment reason and at least one adjustment line are required.');
  }
  const items = body.items.map((item) => ({
    itemCode: text(item?.itemCode),
    delta: quantity(item?.quantityDelta, { allowNegative: true })
  }));
  if (items.some((item) => !item.itemCode) || new Set(items.map((item) => item.itemCode)).size !== items.length) {
    throw bad('Project Store adjustment lines must contain unique item codes.');
  }
  const request = {
    projectId, reason, adjustmentDate: validDate(body.adjustmentDate || today()),
    items: [...items].sort((a, b) => a.itemCode.localeCompare(b.itemCode))
  };
  const digest = fingerprint(request);
  const result = await withTransaction(async (client) => {
    await addFingerprintLock(client, key);
    const previous = await client.query(
      'SELECT adjustment_number,payload_fingerprint FROM project_store_adjustments WHERE idempotency_key=$1 FOR UPDATE',
      [key]
    );
    if (previous.rowCount) {
      if (previous.rows[0].payload_fingerprint !== digest) throw conflict('This idempotency key was used with a different stock adjustment.');
      return { record: previous.rows[0], duplicate: true };
    }
    const project = await projectForId(client, projectId, { lock: true });
    const codes = request.items.map((item) => item.itemCode);
    const balances = await client.query(
      `SELECT balance.item_code,balance.quantity,balance.reserved_qty,item.material_name,item.unit
         FROM project_store_balances balance
         JOIN project_store_items item ON item.item_code=balance.item_code
        WHERE balance.project_id=$1 AND balance.item_code=ANY($2::text[])
        ORDER BY balance.item_code FOR UPDATE OF balance`,
      [project.project_id, codes]
    );
    const balanceByCode = new Map(balances.rows.map((row) => [row.item_code, row]));
    const adjustmentNumber = await nextNumber(client, 'adjustment', 'PSA');
    await client.query(
      `INSERT INTO project_store_adjustments
         (adjustment_number,project_id,adjustment_date,reason,idempotency_key,payload_fingerprint,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [adjustmentNumber, project.project_id, request.adjustmentDate, reason, key, digest, actorEmail(req)]
    );
    for (const [index, item] of request.items.entries()) {
      const row = balanceByCode.get(item.itemCode);
      if (!row) throw notFound(`Project Store item ${item.itemCode} has no balance to adjust.`);
      const before = number(row.quantity);
      const after = before + item.delta;
      if (after < number(row.reserved_qty) - 1e-8) throw conflict(`Adjustment would reduce ${item.itemCode} stock below its reserved quantity.`);
      const movementType = item.delta < 0 ? 'ADJUSTMENT_OUT' : 'ADJUSTMENT_IN';
      await client.query(
        `UPDATE project_store_balances SET quantity=$3,version=version+1,updated_at=now()
          WHERE project_id=$1 AND item_code=$2`,
        [project.project_id, item.itemCode, Math.max(0, after)]
      );
      await client.query(
        `INSERT INTO project_store_adjustment_lines
           (adjustment_number,line_number,item_code,quantity_delta,balance_before,balance_after)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [adjustmentNumber, index + 1, item.itemCode, item.delta, before, Math.max(0, after)]
      );
      await writeMovement(client, req, {
        projectId: project.project_id, itemCode: item.itemCode, type: movementType,
        quantity: Math.abs(item.delta), before, after: Math.max(0, after),
        sourceRef: adjustmentNumber, lineNumber: index + 1, adjustmentNumber, reason
      });
    }
    await writeAudit(client, req, {
      sourceType: 'adjustment',
      sourceRef: adjustmentNumber,
      action: 'PROJECT_STOCK_ADJUSTED',
      after: { projectId: project.project_id, reason, items: request.items }
    });
    return {
      record: { adjustmentNumber, projectId: project.project_id, reason, items: request.items },
      duplicate: false
    };
  });
  res.status(result.duplicate ? 200 : 201).json(result);
}));

// Separate Production request queue. These reservations never touch Regular Store stock.
router.get('/material-requests', (req,res,next) => {
  if(has(req,'material_issue.view')||has(req,'material_request.create'))return next();
  return res.status(403).json({error:'Project Store request read access denied.'});
}, handle(async (req, res) => {
  const result = await getPool().query(`SELECT * FROM store_material_requests WHERE store_type='PROJECT' ORDER BY created_at DESC LIMIT 500`);
  res.json({ records: result.rows });
}));

router.post('/material-requests', (req,res,next) => {
  if (has(req,'material_request.create')) return next();
  return res.status(403).json({error:'Project Store request permission denied: material_request.create'});
}, handle(async (req, res) => {
  const body=req.body||{}, projectId=text(body.projectId), jobCardNumber=text(body.jobCardNumber), salesOrderRef=text(body.salesOrderRef);
  const items=Array.isArray(body.items)?body.items:[], key=validIdempotencyKey(body.idempotencyKey);
  if(!projectId||!jobCardNumber||!salesOrderRef||!items.length) throw bad('Sales Order, project, Job Card and request lines are required.');
  const normalized=items.map(x=>{const qty=quantity(x.quantity??x.requiredQty);return {itemCode:text(x.itemCode||x.materialId),quantity:qty,requestedQty:qty,approvedQty:0,issuedQty:0};});
  if(normalized.some(x=>!x.itemCode)||new Set(normalized.map(x=>x.itemCode.toLowerCase())).size!==normalized.length) throw bad('Request item codes must be unique.');
  normalized.sort((a,b)=>a.itemCode.localeCompare(b.itemCode));
  const request={projectId,jobCardNumber,salesOrderRef,employeeId:text(body.employeeId),employeeName:text(body.employeeName),department:text(body.department),items:normalized}; const digest=fingerprint(request);
  const result=await withTransaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`project-store-mr:${key}`]);
    const old=await client.query('SELECT * FROM store_material_requests WHERE idempotency_key=$1 FOR UPDATE',[key]);
    if(old.rowCount){if(old.rows[0].payload_fingerprint!==digest)throw conflict('Idempotency key payload mismatch.');return old.rows[0];}
    const project=await projectForId(client,projectId,{lock:true});
    const requestingEmployee=await client.query('SELECT employee_id FROM employees WHERE employee_id=$1 AND active=true AND deleted_at IS NULL FOR SHARE',[request.employeeId]);
    if(!requestingEmployee.rowCount)throw bad('Requesting account must be linked to an active employee.');
    const card=await client.query('SELECT job_card_number,project_id FROM job_cards WHERE job_card_number=$1 AND deleted_at IS NULL FOR SHARE',[jobCardNumber]);
    if(!card.rowCount||String(card.rows[0].project_id||'').toLowerCase()!==project.project_id.toLowerCase())throw conflict('Job Card does not belong to the selected project.');
    for(const item of normalized){
      const b=await client.query('SELECT quantity,reserved_qty FROM project_store_balances WHERE project_id=$1 AND item_code=$2 FOR UPDATE',[project.project_id,item.itemCode]);
      if(!b.rowCount||item.quantity>number(b.rows[0].quantity)-number(b.rows[0].reserved_qty))throw conflict(`Insufficient Project Store stock for ${item.itemCode}.`);
    }
    for(const item of normalized) await client.query('UPDATE project_store_balances SET reserved_qty=reserved_qty+$3,version=version+1,updated_at=now() WHERE project_id=$1 AND item_code=$2',[project.project_id,item.itemCode,item.quantity]);
    const id=randomUUID(), no=await nextNumber(client,'material-request','PMR');
    const row=(await client.query(`INSERT INTO store_material_requests(request_id,request_number,store_type,project_id,job_card_number,sales_order_ref,employee_id,employee_name,department,status,items,remarks,idempotency_key,payload_fingerprint,created_by) VALUES($1,$2,'PROJECT',$3,$4,$5,$6,$7,$8,'SUBMITTED',$9::jsonb,$10,$11,$12,$13) RETURNING *`,[id,no,project.project_id,jobCardNumber,salesOrderRef,request.employeeId,request.employeeName,request.department,JSON.stringify(normalized),text(body.remarks),key,digest,actorEmail(req)])).rows[0];
    await client.query(`INSERT INTO store_material_request_events(event_id,request_id,action,actor_id,details) VALUES($1,$2,'SUBMITTED',$3,$4::jsonb)`,[randomUUID(),id,actorId(req),JSON.stringify({items:normalized})]);
    await notifyEvent(client, req, {
      eventKey: `project-mr-submit:${id}`,
      targetDepartment: 'Store Department',
      targetPermission: 'material_request.approve',
      sourceDepartment: request.department || 'Production Department',
      type: 'project_material_request_submitted',
      category: 'requests',
      severity: 'warning',
      title: 'Project Store request awaiting approval',
      message: `Project ${project.project_id}, Job Card ${jobCardNumber}: ${no} is awaiting Project Store approval.`,
      referenceId: no,
      documentType: 'Project Material Request',
      documentNumber: no,
      action: 'Review Project Store request',
      actionRequired: 'Review and approve or reject Project Store request',
      navigationPath: '/project-store/material-issues',
      metadata: { requestId: id, projectId: project.project_id, jobCardNumber, salesOrderRef, employeeId: request.employeeId, department: request.department }
    });
    return row;
  }); res.status(201).json({record:result});
}));

router.post('/material-requests/:requestNumber/:action', (req,res,next) => {
  const permission=req.params.action==='cancel'?'material_request.create':'material_issue.confirm';
  if(has(req,permission))return next();
  return res.status(403).json({error:`Project Store request permission denied: ${permission}`});
}, handle(async(req,res)=>{
  const action=req.params.action, reason=text(req.body?.reason);
  if(!['approve','reject','cancel'].includes(action))throw notFound('Unknown request action.');
  const row=await withTransaction(async client=>{
    const q=await client.query("SELECT * FROM store_material_requests WHERE request_number=$1 AND store_type='PROJECT' FOR UPDATE",[req.params.requestNumber]);
    if(!q.rowCount)throw notFound('Project Material Request not found.'); const r=q.rows[0];
    if(r.status!=='SUBMITTED')throw conflict(`Request is ${r.status} and cannot be ${action}d.`);
    if(action==='cancel'&&!admin(req.user)&&String(r.created_by).toLowerCase()!==actorEmail(req).toLowerCase())throw forbidden('Only the request creator may cancel this request.');
    if(action==='approve'){
      const project=await projectForId(client,r.project_id,{lock:true});
      const card=await client.query('SELECT job_card_number FROM job_cards WHERE job_card_number=$1 AND lower(project_id)=lower($2) AND deleted_at IS NULL FOR UPDATE',[r.job_card_number,project.project_id]); if(!card.rowCount)throw conflict('Job Card project link changed.');
      const receiver=await client.query('SELECT employee_id,name FROM employees WHERE employee_id=$1 AND active=true AND deleted_at IS NULL',[r.employee_id]);
      if(!receiver.rowCount)throw conflict('Requesting employee must be linked to an active employee before Project Store issue.');
      const issueNo=await nextNumber(client,'issue','PSI');
      await client.query(`INSERT INTO project_store_issues(issue_number,project_id,job_card_number,issue_date,receiver_employee_id,receiver_name,acknowledgement_status,remarks,idempotency_key,payload_fingerprint,created_by) VALUES($1,$2,$3,CURRENT_DATE,$4,$5,'PENDING',$6,$7,$8,$9)`,[issueNo,project.project_id,r.job_card_number,receiver.rows[0].employee_id,receiver.rows[0].name,`Material Request ${r.request_number}`,`issue:${r.request_id}`,r.payload_fingerprint,actorEmail(req)]);
      for(const [i,item] of r.items.entries()){
        const b=await client.query('SELECT quantity,reserved_qty FROM project_store_balances WHERE project_id=$1 AND item_code=$2 FOR UPDATE',[project.project_id,item.itemCode]); if(!b.rowCount||number(b.rows[0].reserved_qty)<number(item.quantity)||number(b.rows[0].quantity)<number(item.quantity))throw conflict(`Reserved stock is no longer available for ${item.itemCode}.`);
        const before=number(b.rows[0].quantity),after=before-number(item.quantity);
        const details=await client.query('SELECT material_name,unit FROM project_store_items WHERE item_code=$1',[item.itemCode]);
        await client.query('UPDATE project_store_balances SET quantity=$3,reserved_qty=reserved_qty-$4,version=version+1,updated_at=now() WHERE project_id=$1 AND item_code=$2',[project.project_id,item.itemCode,after,item.quantity]);
        await client.query('INSERT INTO project_store_issue_lines(issue_number,line_number,item_code,material_name,unit,issued_qty,returned_qty,balance_before,balance_after) VALUES($1,$2,$3,$4,$5,$6,0,$7,$8)',[issueNo,i+1,item.itemCode,details.rows[0].material_name,details.rows[0].unit,item.quantity,before,after]);
        await writeMovement(client,req,{projectId:project.project_id,itemCode:item.itemCode,type:'ISSUE',quantity:number(item.quantity),before,after,sourceRef:issueNo,lineNumber:i+1,issueNumber:issueNo,reason:`Material Request ${r.request_number}`});
      }
      const issuedItems=r.items.map(item=>({...item,approvedQty:Number(item.quantity),issuedQty:Number(item.quantity),reservedQty:0}));
      const updated=(await client.query("UPDATE store_material_requests SET status='ISSUED',items=$4::jsonb,approved_by=$2,approved_at=now(),issue_ref=$3,updated_at=now() WHERE request_id=$1 RETURNING *",[r.request_id,actorEmail(req),issueNo,JSON.stringify(issuedItems)])).rows[0];
      await client.query(`INSERT INTO store_material_request_events(event_id,request_id,action,actor_id,details) VALUES($1,$2,'APPROVED_AND_ISSUED',$3,$4::jsonb)`,[randomUUID(),r.request_id,actorId(req),JSON.stringify({issueNumber:issueNo})]);
      await notifyEvent(client, req, {
        eventKey: `project-mr-issued:${r.request_id}`,
        targetDepartment: normalizeDepartment(r.department || 'Production Department'),
        sourceDepartment: 'Store Department',
        type: 'project_material_request_issued',
        category: 'transfers',
        severity: 'info',
        title: 'Project material request issued',
        message: `${r.request_number} was approved and issued as ${issueNo}.`,
        referenceId: r.request_number,
        documentType: 'Project Material Request',
        documentNumber: r.request_number,
        action: 'Receive Project Store material',
        actionRequired: 'Acknowledge receipt of issued material',
        navigationPath: '/production/material-requests',
        metadata: { requestId: r.request_id, issueNumber: issueNo, projectId: project.project_id, jobCardNumber: r.job_card_number }
      });
      return updated;
    }
    for(const item of r.items) await client.query('UPDATE project_store_balances SET reserved_qty=GREATEST(0,reserved_qty-$3),version=version+1,updated_at=now() WHERE project_id=$1 AND item_code=$2',[r.project_id,item.itemCode,item.quantity]);
    const status=action==='reject'?'REJECTED':'CANCELLED';
    const updated=(await client.query('UPDATE store_material_requests SET status=$2,rejected_by=$3,rejected_at=now(),rejection_reason=$4,updated_at=now() WHERE request_id=$1 RETURNING *',[r.request_id,status,actorEmail(req),reason])).rows[0];
    await client.query('INSERT INTO store_material_request_events(event_id,request_id,action,actor_id,reason) VALUES($1,$2,$3,$4,$5)',[randomUUID(),r.request_id,status,actorId(req),reason]);
    const rejected = status === 'REJECTED';
    await notifyEvent(client, req, {
      eventKey: `project-mr-${status.toLowerCase()}:${r.request_id}`,
      targetDepartment: normalizeDepartment(r.department || 'Production Department'),
      targetEmployeeId: text(r.employee_id) || null,
      sourceDepartment: 'Store Department',
      type: `project_material_request_${status.toLowerCase()}`,
      category: 'approvals',
      severity: rejected ? 'danger' : 'neutral',
      title: `Project Store request ${status.toLowerCase()}`,
      message: `${r.request_number} was ${status.toLowerCase()}${reason ? `: ${reason}` : ''}.`,
      referenceId: r.request_number,
      documentType: 'Project Material Request',
      documentNumber: r.request_number,
      action: rejected ? 'Review rejection reason' : 'Request closed',
      actionRequired: rejected ? 'Review and correct the rejected request' : '',
      navigationPath: '/production/material-requests',
      metadata: { requestId: r.request_id, status, reason, decidedBy: actorEmail(req) }
    });
    return updated;
  }); res.json({record:row});
}));

// Get project material issues for Production and QC panels.
router.get('/production/project-material-issues', requireIssueRead, handle(async (req, res) => {
  const projectId = text(req.query.projectId);
  const jobCardNumber = text(req.query.jobCardNumber);
  const values = [projectId];
  let jobCardFilter = '';
  if (jobCardNumber) {
    values.push(jobCardNumber);
    jobCardFilter = ` AND lower(job_card_number)=lower($${values.length})`;
  }
  const result = await getPool().query(
    `SELECT issue_number FROM project_store_issues
      WHERE ($1='' OR lower(project_id)=lower($1))${jobCardFilter}
      ORDER BY issue_date DESC,created_at DESC,issue_number`,
    values
  );
  const records = [];
  for (const row of result.rows) records.push(await issueView(getPool(), row.issue_number));
  res.json({ records });
}));

export default router;

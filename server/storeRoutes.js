import express from 'express';
import { randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { requireAdmin, safeAuditValues } from './auth.js';
import { hasPermissionForRole, normalizeDepartment } from './departmentAccess.js';
import { postStockMovement } from './stockLedger.js';
import { notifyEvent } from './notificationService.js';
import {
  calculateMaterialRequestScopeQuantities,
  calculateMaxMaterialRequestQty,
  calculateRemainingMaterialQty,
  isMaterialRequestReservationStatus,
  isValidMaterialRequestQuantity
} from '../src/utils/materialRequestQuantity.js';

const router = express.Router();
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const forbidden = (message) => Object.assign(new Error(message), { status: 403 });
const conflict = (message, current = null) => Object.assign(new Error(message), { status: 409, current });
const notFound = (message) => Object.assign(new Error(message), { status: 404 });
const num = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const text = (value, fallback = '') => String(value ?? fallback).trim();
const today = () => new Date().toISOString().slice(0, 10);
const dateText = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
const isAdminUser = (user) => user?.roleKey === 'admin' || user?.role === 'Administrator';
const isProductionUser = (user) => normalizeDepartment(user?.department) === 'Production Department';
const isStoreUser = (user) => normalizeDepartment(user?.department) === 'Store Department';
const closedStatuses = new Set(['Cancelled', 'Closed', 'Rejected', 'Fully Issued']);
const issuableStatuses = new Set(['Submitted', 'Approved', 'Pending Store', 'Partially Issued']);
/* Mirrors MR_EDITABLE_STATUSES in src/utils/storeService.js. */
const editableStatuses = new Set(['Draft', 'Submitted', 'Approved', 'Pending Store', 'Cancelled', 'Rejected']);

const WRITE_PERMISSIONS = [
  'store.module', 'material_issue.create', 'material_issue.confirm', 'material_request.create',
  'material_request.edit', 'material_return.create'
];
const VIEW_PERMISSIONS = ['store.module', 'material_issue.view', 'production.view'];
const DELIVERY_SALES_ORDER_LOOKUP_PERMISSION = 'delivery.sales_order.lookup';

const authorizeStore = (req, res, next) => {
  if (req.user?.roleKey === 'admin' || req.user?.role === 'Administrator') return next();
  const permissions = req.user?.rolePermissions;
  if (req.method === 'GET' && req.path === '/sales-orders/lookup') {
    if (isStoreUser(req.user) &&
        hasPermissionForRole(req.user?.roleKey, [DELIVERY_SALES_ORDER_LOOKUP_PERMISSION], permissions)) return next();
    return res.status(403).json({ error: 'Your department role does not allow this Store operation.' });
  }
  if (hasPermissionForRole(req.user?.roleKey, WRITE_PERMISSIONS, permissions)) return next();
  if (req.method === 'GET' && hasPermissionForRole(req.user?.roleKey, VIEW_PERMISSIONS, permissions)) return next();
  return res.status(403).json({ error: 'Your department role does not allow this Store operation.' });
};
const requirePermission = (permission, adminOnly = false) => (req, res, next) => {
  if (adminOnly && (req.user?.roleKey === 'admin' || req.user?.role === 'Administrator')) return next();
  if (adminOnly) return res.status(403).json({ error: 'Administrator access is required.' });
  if (req.user?.roleKey === 'admin' || req.user?.role === 'Administrator') return next();
  if (hasPermissionForRole(req.user?.roleKey, [permission], req.user?.rolePermissions)) return next();
  return res.status(403).json({ error: `Permission denied: ${permission}` });
};
router.use((req, res, next) => {
  if (req.method === 'POST' && req.path === '/audit') return next();
  return authorizeStore(req, res, next);
});

const auditIssue = (client, req, issueNumber, action, before, after, reason = '') => client.query(
  `INSERT INTO material_issue_audit (issue_number, action, actor_id, actor_email, actor_role, reason, before_values, after_values)
   VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
  [issueNumber, action, req.user?.id || null, req.user?.email || '', req.user?.role || req.user?.roleKey || '', reason,
    before ? JSON.stringify(safeAuditValues(before)) : null, after ? JSON.stringify(safeAuditValues(after)) : null]
);

/** PostgreSQL sequence mirrors the established MR-000001 / SI-000001 format. */
const sequenceNext = async (client, prefix, key, table, column) => {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('store-seq:' || $1))", [key]);
  const row = await client.query('SELECT last_number FROM store_sequences WHERE sequence_key=$1 FOR UPDATE', [key]);
  let next = (Number(row.rows[0]?.last_number) || 0) + 1;
  const active = await client.query(`SELECT COALESCE(max(substring(${column} from '(\\d+)$')::bigint),0)::bigint AS n FROM ${table}`);
  next = Math.max(next, Number(active.rows[0]?.n) + 1);
  await client.query(
    `INSERT INTO store_sequences (sequence_key,last_number,updated_at) VALUES ($1,$2,now())
     ON CONFLICT (sequence_key) DO UPDATE SET last_number=EXCLUDED.last_number,updated_at=now()`,
    [key, next]
  );
  return `${prefix}-${String(next).padStart(6, '0')}`;
};

const requestItems = async (client, mrNumber) => {
  const result = await client.query(
    'SELECT * FROM material_request_items WHERE mr_number=$1 ORDER BY line_number FOR UPDATE',
    [mrNumber]
  );
  return result.rows;
};

const requestDateText = (value) => value instanceof Date
  ? value.toISOString().slice(0, 10)
  : String(value || '').slice(0, 10);
const requestTimestampText = (value) => value instanceof Date ? value.toISOString() : String(value || '');

const requestViews = async (client, mrNumbers = null, includeDeleted = false) => {
  if (Array.isArray(mrNumbers) && mrNumbers.length === 0) return [];
  const filter = Array.isArray(mrNumbers)
    ? `WHERE mr.mr_number=ANY($1::text[])${includeDeleted ? '' : ' AND mr.deleted_at IS NULL'}`
    : includeDeleted ? '' : 'WHERE mr.deleted_at IS NULL';
  const result = await client.query(
    `SELECT mr.*,
       COALESCE(NULLIF(mr.sales_order_ref,''),NULLIF(jc.so_number,''),'') AS related_sales_order_ref,
       COALESCE(NULLIF(jc.project_id,''),NULLIF(so.project_id,''),NULLIF(mr.project_id,'')) AS related_project_id,
       COALESCE(NULLIF(project.data->>'projectName',''),NULLIF(project.data->>'name',''),
         NULLIF(project.data->>'title',''),NULLIF(jc.payload->>'projectName',''),
         NULLIF(so.payload->'soDetails'->>'projectName',''),NULLIF(so.payload->>'projectName','')) AS related_project_name,
       CASE WHEN so.so_number IS NOT NULL AND
         (NULLIF(mr.project_id,'') IS NULL OR NULLIF(so.project_id,'') IS NULL OR lower(mr.project_id)=lower(so.project_id)) AND
         (NULLIF(jc.project_id,'') IS NULL OR NULLIF(so.project_id,'') IS NULL OR lower(jc.project_id)=lower(so.project_id))
         THEN COALESCE(NULLIF(so.customer_po_number,''),NULLIF(jc.customer_po_number,''),'') ELSE '' END AS related_customer_po_number,
       COALESCE(NULLIF(so.payload->'customerDetails'->>'companyName',''),NULLIF(jc.customer_name,''),
         NULLIF(so.payload->'customerDetails'->>'customerName',''),NULLIF(so.customer_name,'')) AS related_customer,
       COALESCE(NULLIF(jc.part_name,''),NULLIF(so_line.part_name,'')) AS related_part_name,
       COALESCE(NULLIF(jc.payload->>'drawingNumber',''),NULLIF(jc.payload->>'drawingNo',''),
         NULLIF(so_line.drawing_number,'')) AS related_drawing_number,
       request_audit.submitted_at,request_audit.created_as_submitted_at,
       item.id AS request_item_id,item.line_number AS request_item_line_number,
       item.material_id AS request_item_material_id,item.material_name AS request_item_material_name,
       item.required_qty AS request_item_required_qty,item.issued_qty AS request_item_issued_qty,
       item.unit AS request_item_unit,item.batch_no AS request_item_batch_no,
       item.payload AS request_item_payload
     FROM material_requests mr
     LEFT JOIN job_cards jc ON jc.job_card_number=mr.job_card_number AND jc.deleted_at IS NULL
     LEFT JOIN sales_orders so ON so.so_number=COALESCE(NULLIF(mr.sales_order_ref,''),NULLIF(jc.so_number,'')) AND so.deleted_at IS NULL
     LEFT JOIN module_records project
       ON project.storage_key='projectRequests'
       AND project.record_id=COALESCE(NULLIF(jc.project_id,''),NULLIF(so.project_id,''),NULLIF(mr.project_id,''))
     LEFT JOIN LATERAL (
       SELECT
         CASE WHEN count(*)=1 THEN max(line.item_name) ELSE '' END AS part_name,
         CASE WHEN count(*)=1 THEN max(NULLIF(COALESCE(line.payload->>'drawingNo',
           line.payload->>'drawingNumber',line.payload->>'drawing_no'),'')) ELSE '' END AS drawing_number
       FROM sales_order_items line
       WHERE line.so_number=mr.sales_order_ref
         AND (
           (NULLIF(jc.part_code,'') IS NOT NULL AND lower(COALESCE(
             NULLIF(line.payload->>'itemCode',''),NULLIF(line.payload->>'item_code',''),''))=lower(jc.part_code))
           OR (NULLIF(jc.part_name,'') IS NOT NULL AND lower(trim(line.item_name))=lower(trim(jc.part_name)))
         )
     ) so_line ON true
     LEFT JOIN LATERAL (
       SELECT
         min(created_at) FILTER (WHERE action='MATERIAL_REQUEST_SUBMITTED') AS submitted_at,
         min(created_at) FILTER (
           WHERE action='MATERIAL_REQUEST_CREATED' AND after_values->>'status'='Submitted'
         ) AS created_as_submitted_at
       FROM material_issue_audit
       WHERE issue_number=mr.mr_number
     ) request_audit ON true
     LEFT JOIN material_request_items item ON item.mr_number=mr.mr_number
     ${filter}
     ORDER BY mr.mr_date DESC,mr.created_at DESC,item.line_number`,
    Array.isArray(mrNumbers) ? [mrNumbers] : []
  );
  const grouped = new Map();
  for (const row of result.rows) {
    let request = grouped.get(row.mr_number);
    if (!request) {
      const record = { ...row };
      const relatedProjectId = record.related_project_id;
      const relatedSalesOrderRef = record.related_sales_order_ref;
      const relatedProjectName = record.related_project_name;
      const relatedCustomer = record.related_customer;
      const relatedCustomerPoNumber = record.related_customer_po_number;
      const relatedPartName = record.related_part_name;
      const relatedDrawingNumber = record.related_drawing_number;
      const submittedAt = record.submitted_at;
      const createdAsSubmittedAt = record.created_as_submitted_at;
      [
        'related_sales_order_ref', 'related_project_id', 'related_project_name', 'related_customer', 'related_customer_po_number', 'related_part_name',
        'related_drawing_number', 'submitted_at', 'created_as_submitted_at',
        'request_item_id', 'request_item_line_number', 'request_item_material_id',
        'request_item_material_name', 'request_item_required_qty', 'request_item_issued_qty',
        'request_item_unit', 'request_item_batch_no', 'request_item_payload'
      ].forEach((key) => delete record[key]);
      request = {
        ...record,
        mrNumber: record.mr_number,
        salesOrderRef: text(relatedSalesOrderRef || record.payload?.salesOrderRef),
        recordVersion: Number(record.version),
        projectId: text(relatedProjectId || record.project_id || record.payload?.projectId),
        projectName: text(relatedProjectName || record.project_name || record.payload?.projectName),
        customer: text(relatedCustomer || record.customer || record.payload?.customer),
        salesOrderCustomerPoNumber: text(relatedCustomerPoNumber),
        partName: text(relatedPartName || record.payload?.partName),
        drawingNumber: text(relatedDrawingNumber || record.payload?.drawingNumber || record.payload?.drawingNo),
        requestDate: requestDateText(submittedAt || createdAsSubmittedAt || record.payload?.submittedAt ||
          record.payload?.requestDate || record.mr_date),
        requiredDate: text(record.payload?.requiredDate || record.payload?.required_date || record.required_date),
        createdAt: requestTimestampText(record.created_at || record.payload?.createdAt),
        items: []
      };
      grouped.set(row.mr_number, request);
    }
    if (row.request_item_id != null) {
      const item = {
        id: row.request_item_id,
        mr_number: row.mr_number,
        line_number: row.request_item_line_number,
        material_id: row.request_item_material_id,
        material_name: row.request_item_material_name,
        required_qty: row.request_item_required_qty,
        issued_qty: row.request_item_issued_qty,
        unit: row.request_item_unit,
        batch_no: row.request_item_batch_no,
        payload: row.request_item_payload
      };
      request.items.push({
        ...item,
        ...(item.payload || {}),
        issuedQty: num(item.issued_qty),
        balanceQty: Math.max(0, num(item.required_qty) - num(item.issued_qty))
      });
    }
  }
  return Array.from(grouped.values());
};

const requestView = async (client, row) =>
  (await requestViews(client, [row.mr_number], true))[0];

router.get('/sales-orders/lookup', async (req, res) => {
  const projectId = text(req.query.projectId).toLowerCase();
  const salesOrderNo = text(req.query.salesOrderNo).toLowerCase();
  const result = await getPool().query(
    `SELECT so.so_number,so.so_date,so.project_id,so.customer_name,so.customer_po_number,
            so.status,so.currency,so.grand_total,so.amount_inr,so.payload AS header_payload,
            item.line_number,item.item_name,item.quantity,item.unit_price,item.line_amount,item.payload AS item_payload
       FROM sales_orders so
       LEFT JOIN sales_order_items item ON item.so_number=so.so_number
      WHERE so.deleted_at IS NULL
        AND lower(so.status) NOT IN ('cancelled','canceled','closed')
        AND ($1='' OR lower(so.project_id)=$1)
        AND ($2='' OR lower(so.so_number)=$2)
      ORDER BY so.so_date DESC,so.so_number DESC,item.line_number`,
    [projectId, salesOrderNo]
  );
  if (salesOrderNo && !result.rowCount) return res.json({ records: [] });

  const orderNumbers = [...new Set(result.rows.map((row) => row.so_number))];
  if (!orderNumbers.length) return res.json({ records: [] });
  const [challanRows, dispatchRows, jobCardRows] = await Promise.all([
    getPool().query(
      `SELECT dc.sales_order_ref,dc.dc_number,di.line_number,di.quantity,di.payload AS item_payload
         FROM delivery_challans dc
         JOIN delivery_challan_items di ON di.dc_number=dc.dc_number
        WHERE dc.deleted_at IS NULL AND lower(dc.status) NOT IN ('cancelled','canceled')
          AND dc.sales_order_ref=ANY($1::text[])`, [orderNumbers]
    ),
    getPool().query(
      `SELECT request.data,card.part_code
         FROM module_records request
         LEFT JOIN job_cards card ON card.job_card_number=request.data->>'jobCardNumber' AND card.deleted_at IS NULL
        WHERE request.storage_key='productionDispatchRequests'
          AND lower(COALESCE(request.data->>'salesOrderNo',''))=ANY($1::text[])`, [orderNumbers.map((number) => number.toLowerCase())]
    ),
    getPool().query(
      `SELECT job_card_number,so_number,project_id,part_code,part_name,status,payload
         FROM job_cards
        WHERE deleted_at IS NULL AND lower(COALESCE(so_number,''))=ANY($1::text[])`, [orderNumbers.map((number) => number.toLowerCase())]
    )
  ]);
  const challansByOrder = new Map();
  challanRows.rows.forEach((row) => {
    const list = challansByOrder.get(row.sales_order_ref) || [];
    list.push({ ...row, item_payload: row.item_payload || {} });
    challansByOrder.set(row.sales_order_ref, list);
  });
  const dispatchByOrder = new Map();
  dispatchRows.rows.forEach((row) => {
    const request = row.data || {};
    const key = String(request.salesOrderNo || '').toLowerCase();
    const list = dispatchByOrder.get(key) || [];
    list.push({ ...request, partCode: request.partCode || row.part_code || '' });
    dispatchByOrder.set(key, list);
  });
  const jobCardsByOrder = new Map();
  jobCardRows.rows.forEach((card) => {
    const key = String(card.so_number || '').toLowerCase();
    const list = jobCardsByOrder.get(key) || [];
    list.push(card);
    jobCardsByOrder.set(key, list);
  });

  const grouped = new Map();
  result.rows.forEach((row) => {
    let order = grouped.get(row.so_number);
    if (!order) {
      const header = row.header_payload || {};
      const soDetails = header.soDetails || {};
      const customer = header.customerDetails || {};
      order = {
        date: String(row.so_date).slice(0, 10), reference: row.so_number,
        status: row.status, company: row.customer_name, total: row.grand_total,
        projectId: row.project_id || soDetails.projectId || '',
        payload: {
          soDetails: {
            soNumber: row.so_number, projectId: row.project_id || soDetails.projectId || '',
            quotationRef: soDetails.quotationRef || '', customerPoNumber: row.customer_po_number || '',
            customerPoDate: soDetails.customerPoDate || '', currency: row.currency || soDetails.currency || 'INR',
            exchangeRate: soDetails.exchangeRate ?? '', taxMode: soDetails.taxMode || 'intra',
            discount: soDetails.discount ?? '', notes: soDetails.notes || ''
          },
          customerDetails: {
            customerName: customer.customerName || row.customer_name,
            companyName: customer.companyName || row.customer_name,
            address: customer.address || '', contactNumber: customer.contactNumber || '',
            email: customer.email || '', gstNumber: customer.gstNumber || customer.gstin || '',
            state: customer.state || ''
          },
          items: []
        }
      };
      grouped.set(row.so_number, order);
    }
    if (row.line_number == null) return;
    const source = row.item_payload || {};
    const partNumber = text(source.itemPartNo || source.item_part_no || source.partNumber || source.part_number ||
      source.partNo || source.part_no || source.itemCode || source.item_code || source.materialCode || source.materialId);
    const itemCode = text(source.itemCode || source.item_code || source.materialCode || source.materialId);
    const drawingNo = text(source.drawingNo || source.drawingNumber || source.drawing_no);
    const itemName = text(row.item_name || source.itemName || source.item_name || source.name);
    const dispatched = (challansByOrder.get(row.so_number) || []).reduce((total, challanItem) => {
      const saved = challanItem.item_payload;
      const savedLineNo = Number(saved.salesOrderLineNumber || saved.lineNumber || 0);
      if (savedLineNo) return savedLineNo === Number(row.line_number) ? total + num(challanItem.quantity) : total;
      const savedCode = text(saved.itemPartNo || saved.itemCode || saved.materialCode);
      const sameLine = savedCode
        ? savedCode.toLowerCase() === partNumber.toLowerCase()
        : text(saved.itemName).toLowerCase() === itemName.toLowerCase();
      const equivalentLines = result.rows.filter((lineRow) => {
        if (lineRow.so_number !== row.so_number || lineRow.line_number == null) return false;
        const lineSource = lineRow.item_payload || {};
        const linePart = text(lineSource.itemPartNo || lineSource.item_part_no || lineSource.partNumber || lineSource.part_number ||
          lineSource.partNo || lineSource.part_no || lineSource.itemCode || lineSource.item_code || lineSource.materialCode || lineSource.materialId);
        const lineName = text(lineRow.item_name || lineSource.itemName || lineSource.item_name || lineSource.name);
        return (savedCode && linePart.toLowerCase() === savedCode.toLowerCase()) ||
          (!savedCode && lineName.toLowerCase() === text(saved.itemName).toLowerCase());
      });
      return sameLine && equivalentLines.length === 1 ? total + num(challanItem.quantity) : total;
    }, 0);
    const remaining = Math.max(0, num(row.quantity) - dispatched);
    const orderDispatches = (dispatchByOrder.get(row.so_number.toLowerCase()) || []).filter((request) =>
      String(request.projectId || '').toLowerCase() === String(order.projectId || '').toLowerCase()
    );
    const orderJobCards = (jobCardsByOrder.get(row.so_number.toLowerCase()) || []).filter((card) =>
      String(card.project_id || '').toLowerCase() === String(order.projectId || '').toLowerCase()
    );
    const matchingJobCards = orderJobCards.filter((card) => {
      const codeMatches = text(card.part_code) && partNumber && text(card.part_code).toLowerCase() === partNumber.toLowerCase();
      if (codeMatches) return true;
      const nameMatches = result.rows.filter((lineRow) => lineRow.so_number === row.so_number &&
        text(lineRow.item_name || lineRow.item_payload?.itemName || lineRow.item_payload?.item_name).toLowerCase() === text(card.part_name).toLowerCase());
      return !text(card.part_code) && nameMatches.length === 1 && text(card.part_name).toLowerCase() === itemName.toLowerCase();
    });
    const jobCard = matchingJobCards.length === 1 ? matchingJobCards[0] : null;
    const relatedRequests = orderDispatches.filter((request) => {
      const requestPartCode = text(request.partCode);
      if (requestPartCode && partNumber && requestPartCode.toLowerCase() === partNumber.toLowerCase()) return true;
      const nameMatches = result.rows.filter((lineRow) => lineRow.so_number === row.so_number &&
        text(lineRow.item_name || lineRow.item_payload?.itemName || lineRow.item_payload?.item_name).toLowerCase() === text(request.partName).toLowerCase());
      return !requestPartCode && nameMatches.length === 1 && text(request.partName).toLowerCase() === itemName.toLowerCase();
    });
    const dispatch = relatedRequests.sort((left, right) => String(right.requestedAt || '').localeCompare(String(left.requestedAt || '')))[0];
    const finalQc = jobCard?.payload?.qualityControl?.finalQC || jobCard?.payload?.finalQC || {};
    order.payload.items.push({
      ...source,
      lineNumber: Number(row.line_number), salesOrderLineNumber: Number(row.line_number),
      itemPartNo: partNumber, itemCode, itemName,
      description: text(source.description || source.itemDescription || source.item_description || itemName),
      drawingNo, hsnSac: text(source.hsnSac || source.hsnCode || source.hsn || source.sac),
      quantity: remaining, orderQuantity: num(row.quantity), eligibleQuantity: remaining,
      unit: text(source.unit, 'Nos'), unitPrice: num(row.unit_price), gst: source.gst ?? source.gstPct ?? '18',
      productionStatus: jobCard?.status || 'No Job Card',
      productionDispatchStatus: dispatch?.status || (jobCard ? 'Not Requested' : 'No Job Card'),
      qcStatus: dispatch?.qcStatus || finalQc.disposition || finalQc.status || source.qcStatus || 'Not Available',
      productionEligibleQuantity: num(dispatch?.eligibleQuantity)
    });
  });
  res.json({ records: Array.from(grouped.values()).filter((order) => order.payload.items.some((item) => item.eligibleQuantity > 0)) });
});

router.post('/sequences/next', async (req, res) => {
  const prefix = text(req.body?.prefix, 'SI');
  const key = text(req.body?.key, 'storeIssue');
  const table = prefix === 'MR' ? 'material_requests' : prefix === 'SR' ? 'store_returns' : 'store_issues';
  const column = prefix === 'MR' ? 'mr_number' : prefix === 'SR' ? 'return_number' : 'issue_number';
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const nextNumber = await sequenceNext(client, prefix, key, table, column);
    await client.query('COMMIT');
    res.json({ nextNumber, sequence: Number(nextNumber.split('-').pop()) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

router.get('/requests', async (req, res) => {
  const client = await getPool().connect();
  try {
    const records = await requestViews(client);
    res.json({ records });
  } finally { client.release(); }
});

const insertRequestItems = async (client, mrNumber, items) => {
  for (const [index, item] of items.entries()) {
    await client.query(
      `INSERT INTO material_request_items (mr_number,line_number,material_id,material_name,required_qty,issued_qty,unit,batch_no,payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [mrNumber, index + 1, text(item.materialId || item.itemCode || item.materialCode),
        text(item.materialName || item.itemName), num(item.requiredQty ?? item.quantity),
        num(item.issuedQty || 0), text(item.unit, 'Nos'), text(item.batchNo), JSON.stringify(item)]
    );
  }
};

const normalizedKey = (value) => text(value).toLowerCase();
const requestLineSourceIds = (item) => {
  const ids = Array.isArray(item?.termsRequirementItemIds)
    ? item.termsRequirementItemIds
    : [item?.termsRequirementItemId];
  return ids.map((id) => text(id)).filter(Boolean);
};

const materialMasterIndex = async (client) => {
  const result = await client.query(
    'SELECT item_code,material_name FROM inventory_items WHERE deleted_at IS NULL ORDER BY material_name,item_code'
  );
  const byCode = new Map();
  const byName = new Map();
  result.rows.forEach((row) => {
    const code = text(row.item_code);
    const name = normalizedKey(row.material_name);
    if (code) byCode.set(normalizedKey(code), code);
    if (name && !byName.has(name)) byName.set(name, code);
  });
  return { byCode, byName };
};

const loadRequirementSources = async (client, salesOrderRef, jobCardNumber) => {
  const so = text(salesOrderRef);
  const jc = text(jobCardNumber);
  const headers = await client.query(
    `SELECT * FROM production_requirements
      WHERE deleted_at IS NULL
        AND (($1 <> '' AND lower(COALESCE(so_number,''))=lower($1))
          OR ($2 <> '' AND payload->>'jobCardNumber'=$2))
      ORDER BY created_at,requirement_number`,
    [so, jc]
  );
  const relevantHeaders = headers.rows.filter((row) => {
    if (normalizedKey(row.status) === 'cancelled') return false;
    const rowSO = text(row.so_number || row.payload?.soNumber || row.payload?.salesOrderRef);
    const rowJC = text(row.payload?.jobCardNumber || row.payload?.jobCardId);
    if (jc) return rowJC === jc || (!rowJC && so && normalizedKey(rowSO) === normalizedKey(so));
    return Boolean(so && !rowJC && normalizedKey(rowSO) === normalizedKey(so));
  });
  const inventory = await materialMasterIndex(client);
  const byMaterial = new Map();
  if (relevantHeaders.length) {
    const requirementNumbers = relevantHeaders.map((row) => row.requirement_number);
    const items = await client.query(
      `SELECT * FROM production_requirement_items
        WHERE requirement_number=ANY($1::text[]) ORDER BY requirement_number,line_number`,
      [requirementNumbers]
    );
    const headersByNumber = new Map(relevantHeaders.map((row) => [row.requirement_number, row]));
    items.rows.forEach((item, index) => {
      const header = headersByNumber.get(item.requirement_number);
      if (!header) return;
      const payload = item.payload || {};
      const rawCode = text(item.material_code || payload.materialCode || payload.itemCode || payload.materialId);
      const name = text(item.material_name || payload.materialName || payload.itemName);
      const materialId = inventory.byCode.get(normalizedKey(rawCode)) ||
        inventory.byName.get(normalizedKey(name)) || rawCode;
      const materialKey = normalizedKey(materialId);
      if (!materialKey) return;
      const lineId = text(payload.lineId || payload.line_id) ||
        `REQ:${header.requirement_number}#${Number(item.line_number) || index + 1}`;
      const current = byMaterial.get(materialKey) || {
        materialId,
        materialName: name,
        unit: text(item.unit || payload.unit, 'Nos'),
        requiredQty: 0,
        lineIds: [],
        sourceRefs: []
      };
      current.requiredQty += num(item.required_qty);
      if (!current.lineIds.includes(lineId)) current.lineIds.push(lineId);
      if (!current.sourceRefs.includes(header.requirement_number)) current.sourceRefs.push(header.requirement_number);
      byMaterial.set(materialKey, current);
    });
  }

  if (byMaterial.size === 0 && so) {
    const order = await client.query(
      `SELECT item.line_number,item.item_name,item.quantity,item.payload
         FROM sales_order_items item
         JOIN sales_orders header ON header.so_number=item.so_number
        WHERE item.so_number=$1 AND header.deleted_at IS NULL
        ORDER BY item.line_number`,
      [so]
    );
    order.rows.forEach((item, index) => {
      const payload = item.payload || {};
      const rawCode = text(payload.itemCode || payload.item_code || payload.materialCode);
      const name = text(item.item_name || payload.itemName || payload.item_name);
      const materialId = inventory.byCode.get(normalizedKey(rawCode)) ||
        inventory.byName.get(normalizedKey(name));
      if (!materialId) return;
      const materialKey = normalizedKey(materialId);
      const current = byMaterial.get(materialKey) || {
        materialId,
        materialName: name,
        unit: text(payload.unit, 'Nos'),
        requiredQty: 0,
        lineIds: [],
        sourceRefs: []
      };
      const lineNumber = Number(item.line_number) || index + 1;
      const lineId = `SO:${so}#${lineNumber}`;
      current.requiredQty += num(item.quantity);
      if (!current.lineIds.includes(lineId)) current.lineIds.push(lineId);
      if (!current.sourceRefs.includes(so)) current.sourceRefs.push(so);
      byMaterial.set(materialKey, current);
    });
  }
  return byMaterial;
};

const lockMaterialRequestBudget = async (client, scopes) => {
  const keys = new Set();
  (scopes || []).forEach((scope) => {
    const so = normalizedKey(scope.salesOrderRef);
    const jc = normalizedKey(scope.jobCardNumber);
    if (so) keys.add(`so:${so}`);
    if (jc) keys.add(`jc:${jc}`);
    if (!so && !jc) keys.add('unscoped');
  });
  for (const key of [...keys].sort()) {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('material-request-budget:' || $1))",
      [key]
    );
  }
};

const resolveMaterialRequestScope = async (client, salesOrderRef, jobCardNumber, projectId) => {
  const so = text(salesOrderRef);
  const jc = text(jobCardNumber);
  const project = text(projectId);
  if (!project) throw badRequest('Project ID is required for a Regular Store Material Request.');
  const projectRecord = await client.query(
    `SELECT record_id FROM module_records
      WHERE storage_key='projectRequests' AND lower(record_id)=lower($1)`,
    [project]
  );
  if (!projectRecord.rowCount) throw badRequest(`Project ID ${project} is not available in PostgreSQL.`);
  if (!jc) {
    if (so) {
      const order = await client.query(
        'SELECT project_id FROM sales_orders WHERE so_number=$1 AND deleted_at IS NULL',
        [so]
      );
      if (order.rowCount && text(order.rows[0].project_id) &&
          normalizedKey(order.rows[0].project_id) !== normalizedKey(project)) {
        throw badRequest(`Sales Order ${so} belongs to a different Project ID.`);
      }
    }
    return { salesOrderRef: so, jobCardNumber: jc, projectId: project };
  }
  const card = await client.query(
    'SELECT so_number,project_id FROM job_cards WHERE job_card_number=$1 AND deleted_at IS NULL',
    [jc]
  );
  const cardSO = text(card.rows[0]?.so_number);
  const cardProject = text(card.rows[0]?.project_id);
  if (cardSO && so && normalizedKey(cardSO) !== normalizedKey(so)) {
    throw badRequest(`Job Card ${jc} does not belong to Sales Order ${so}.`);
  }
  if (cardProject && normalizedKey(cardProject) !== normalizedKey(project)) {
    throw badRequest(`Job Card ${jc} belongs to a different Project ID.`);
  }
  return { salesOrderRef: so || cardSO, jobCardNumber: jc, projectId: project };
};

const loadMaterialRequestProgress = async (client, {
  salesOrderRef,
  jobCardNumber,
  excludeMrNumber,
  requirementSources
}) => {
  const so = text(salesOrderRef);
  const jc = text(jobCardNumber);
  const requestResult = await client.query(
    `SELECT * FROM material_requests
      WHERE ($1 <> '' AND lower(COALESCE(sales_order_ref,''))=lower($1))
         OR ($2 <> '' AND job_card_number=$2)`,
    [so, jc]
  );
  const requests = requestResult.rows.map((row) => ({
    ...(row.payload || {}),
    mrNumber: row.mr_number,
    status: row.status,
    jobCardNumber: row.job_card_number || '',
    salesOrderRef: row.sales_order_ref || '',
    deleted_at: row.deleted_at,
    items: []
  }));
  const requestNumbers = requests.map((row) => row.mrNumber);
  if (requestNumbers.length) {
    const requestItemsResult = await client.query(
      `SELECT * FROM material_request_items
        WHERE mr_number=ANY($1::text[]) ORDER BY mr_number,line_number`,
      [requestNumbers]
    );
    const requestByNumber = new Map(requests.map((row) => [row.mrNumber, row]));
    requestItemsResult.rows.forEach((item) => {
      const request = requestByNumber.get(item.mr_number);
      if (request) request.items.push({
        ...(item.payload || {}),
        materialId: item.material_id,
        requiredQty: num(item.required_qty)
      });
    });
  }

  const issueResult = await client.query(
    `SELECT s.issue_number,s.mr_number,s.job_card_number,s.sales_order_ref,s.deleted_at,
            i.material_id,i.material_name,i.quantity,i.payload
       FROM store_issues s
       JOIN store_issue_items i ON i.issue_number=s.issue_number
      WHERE s.deleted_at IS NULL
        AND (($1 <> '' AND lower(COALESCE(s.sales_order_ref,''))=lower($1))
          OR ($2 <> '' AND s.job_card_number=$2)
          OR s.mr_number=ANY($3::text[]))
      ORDER BY s.issue_number,i.line_number`,
    [so, jc, requestNumbers]
  );
  const issueByNumber = new Map();
  issueResult.rows.forEach((row) => {
    const issue = issueByNumber.get(row.issue_number) || {
      issueNumber: row.issue_number,
      mrNumber: row.mr_number || '',
      jobCardNumber: row.job_card_number || '',
      salesOrderRef: row.sales_order_ref || '',
      items: []
    };
    issue.items.push({
      ...(row.payload || {}),
      materialId: row.material_id,
      quantity: num(row.quantity)
    });
    issueByNumber.set(row.issue_number, issue);
  });

  const requirementLineIdsByMaterial = Object.fromEntries([...requirementSources.entries()].map(([key, source]) => [
    key,
    source.lineIds
  ]));
  return calculateMaterialRequestScopeQuantities({
    requests,
    issues: [...issueByNumber.values()],
    salesOrderRef: so,
    jobCardNumber: jc,
    excludeMrNumber,
    requirementLineIdsByMaterial
  });
};

const validateMaterialRequestLines = async (client, {
  items,
  salesOrderRef,
  jobCardNumber,
  projectId,
  excludeMrNumber = ''
}) => {
  if (!Array.isArray(items) || !items.length) throw badRequest('At least one item line is required.');
  const scope = await resolveMaterialRequestScope(client, salesOrderRef, jobCardNumber, projectId);
  const effectiveSO = scope.salesOrderRef;
  const jc = scope.jobCardNumber;

  const sources = await loadRequirementSources(client, effectiveSO, jc);
  const progress = await loadMaterialRequestProgress(client, {
    salesOrderRef: effectiveSO,
    jobCardNumber: jc,
    excludeMrNumber,
    requirementSources: sources
  });
  const requestedMaterialKeys = [...new Set(items
    .map((item) => normalizedKey(item?.materialId || item?.itemCode || item?.materialCode))
    .filter(Boolean))].sort();
  const stockRows = requestedMaterialKeys.length
    ? await client.query(
      `SELECT item_code,current_qty,
              CASE
                WHEN COALESCE(NULLIF(payload->>'reservedQty',''),NULLIF(payload->>'reserved_qty',''),'') ~ '^-?[0-9]+([.][0-9]+)?$'
                THEN GREATEST(COALESCE(NULLIF(payload->>'reservedQty',''),NULLIF(payload->>'reserved_qty',''))::numeric,0)
                ELSE 0
              END AS reserved_qty
         FROM inventory_items
        WHERE deleted_at IS NULL AND lower(item_code)=ANY($1::text[])
        ORDER BY lower(item_code),item_code
        FOR UPDATE`,
      [requestedMaterialKeys]
    )
    : { rows: [] };
  const eligibleStockByMaterial = new Map(stockRows.rows.map((row) => [
    normalizedKey(row.item_code),
    Math.max(0, num(row.current_qty) - num(row.reserved_qty))
  ]));
  const seen = new Set();
  const normalizedItems = [];
  for (const [index, raw] of items.entries()) {
    const item = raw || {};
    const materialId = text(item.materialId || item.itemCode || item.materialCode);
    const materialKey = normalizedKey(materialId);
    const label = text(item.materialName || item.itemName, materialId || `line ${index + 1}`);
    const quantity = Number(item.requiredQty ?? item.quantity);
    if (!materialId) throw badRequest(`Material code is required on line ${index + 1}.`);
    if (!isValidMaterialRequestQuantity(quantity)) {
      throw badRequest(`Request quantity for "${label}" must be positive and have no more than four decimal places.`);
    }
    if (seen.has(materialKey)) {
      throw badRequest(`"${label}" is already included in the Material Request. Update the existing line instead.`);
    }
    seen.add(materialKey);
    const eligibleStock = eligibleStockByMaterial.get(materialKey);
    if (eligibleStock === undefined) {
      throw badRequest(`"${label}" is not an active Inventory Item Master record.`);
    }

    const source = sources.get(materialKey);
    const suppliedIds = requestLineSourceIds(item);
    if ((suppliedIds.length || text(item.sourceType).toUpperCase() === 'TERMS_REQUIREMENT') && !source) {
      throw conflict(
        `The Terms & Requirement line for "${label}" is no longer available for Job Card ${jc || 'N/A'} ` +
        `and Sales Order ${effectiveSO || 'N/A'}. Reload the current requirements.`
      );
    }
    if (source) {
      if (suppliedIds.length && !suppliedIds.some((id) =>
        source.lineIds.some((sourceId) => normalizedKey(sourceId) === normalizedKey(id))
      )) {
        throw conflict(`The Terms & Requirement reference for "${label}" does not match the current PostgreSQL requirement.`);
      }
      const applicableIds = suppliedIds.length
        ? suppliedIds.filter((id) => source.lineIds.some((sourceId) => normalizedKey(sourceId) === normalizedKey(id)))
        : source.lineIds;
      const alreadyRequested = Number(progress.requested[materialKey]) || 0;
      const alreadyIssued = Number(progress.issued[materialKey]) || 0;
      const balance = calculateRemainingMaterialQty(source.requiredQty, alreadyRequested, alreadyIssued);
      const maximum = calculateMaxMaterialRequestQty(balance, eligibleStock);
      if (quantity > maximum) {
        throw conflict(
          `"${label}": request quantity ${quantity} exceeds the PostgreSQL maximum ${maximum} ` +
          `(remaining requirement ${balance}; eligible Store stock ${eligibleStock}).`
        );
      }
      normalizedItems.push({
        ...item,
        materialId: source.materialId,
        materialName: text(item.materialName || item.itemName, source.materialName),
        requiredQty: quantity,
        termsRequiredQty: source.requiredQty,
        sourceType: 'TERMS_REQUIREMENT',
        termsRequirementItemId: applicableIds[0] || '',
        termsRequirementItemIds: applicableIds,
        sourceRef: source.sourceRefs.join(', ')
      });
      continue;
    }

    if (text(item.sourceType).toUpperCase() === 'ADDITIONAL' && !text(item.reason)) {
      throw badRequest(`"${label}" needs a reason because it is an Additional Item.`);
    }
    if (quantity > eligibleStock) {
      throw conflict(`"${label}": request quantity ${quantity} exceeds eligible Store stock ${eligibleStock}.`);
    }
    normalizedItems.push({ ...item, materialId, requiredQty: quantity });
  }
  return { items: normalizedItems, salesOrderRef: effectiveSO };
};

router.post('/requests', requirePermission('material_request.create'), async (req, res) => {
  const data = req.body?.data || req.body || {};
  const productionRequest = isProductionUser(req.user);
  if (productionRequest && data.status && data.status !== 'Draft') {
    throw forbidden('Production Material Requests must be created as Draft and submitted through the submit action.');
  }
  const items = Array.isArray(data.items) ? data.items : [];
  if (!items.length) throw badRequest('At least one item line is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const scope = await resolveMaterialRequestScope(client, data.salesOrderRef, data.jobCardNumber, data.projectId);
    await lockMaterialRequestBudget(client, [scope]);
    const validated = await validateMaterialRequestLines(client, {
      items,
      ...scope
    });
    const requestData = { ...data, items: validated.items, salesOrderRef: validated.salesOrderRef };
    const storeType = text(requestData.storeType, data.storeType, 'REGULAR_STORE');
    const mrNumber = text(requestData.mrNumber) || await sequenceNext(client, 'MR', 'materialRequest', 'material_requests', 'mr_number');
    const duplicate = await client.query('SELECT 1 FROM material_requests WHERE mr_number=$1 FOR UPDATE', [mrNumber]);
    if (duplicate.rowCount) throw conflict(`Material Request ${mrNumber} already exists.`);
    await client.query(
      `INSERT INTO material_requests (mr_number,mr_date,department,requested_by,status,job_card_number,sales_order_ref,
        project_id,project_name,customer,remarks,store_type,created_by,updated_by,version,payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,1,$16::jsonb)`,
      [mrNumber, requestData.date || requestData.mrDate || today(), productionRequest ? 'Production Department' : text(requestData.department, req.user?.department || 'Production'),
        text(requestData.requestedBy, req.user?.name || req.user?.email || 'User'), productionRequest ? 'Draft' : text(requestData.status, 'Submitted'),
        requestData.jobCardNumber || null, requestData.salesOrderRef || null, scope.projectId || null, requestData.projectName || null,
        requestData.customer || null, text(requestData.remarks), storeType, req.user?.email || 'System', JSON.stringify(requestData)]
    );
    await insertRequestItems(client, mrNumber, validated.items);
    await auditIssue(client, req, mrNumber, 'MATERIAL_REQUEST_CREATED', null, requestData, 'Created through PostgreSQL API');
    await client.query('COMMIT');
    res.status(201).json({ record: await requestView(client, (await getPool().query('SELECT * FROM material_requests WHERE mr_number=$1', [mrNumber])).rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

router.put('/requests/:mrNumber', requirePermission('material_request.edit'), async (req, res) => {
  const mrNumber = req.params.mrNumber;
  const data = req.body?.data || req.body || {};
  const version = Number(req.body?.version);
  if (!Number.isInteger(version) || version < 1) throw badRequest('The current PostgreSQL version is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM material_requests WHERE mr_number=$1 AND deleted_at IS NULL FOR UPDATE', [mrNumber]);
    if (!current.rowCount) throw notFound(`Material Request ${mrNumber} not found.`);
    if (Number(current.rows[0].version) !== version) throw conflict('Material Request changed on the server. Reload before editing.', await requestView(client, current.rows[0]));
    if (closedStatuses.has(String(current.rows[0].status))) throw conflict(`Material Request ${mrNumber} is ${current.rows[0].status} and cannot be edited.`);
    const currentRow = current.rows[0];
    if (isProductionUser(req.user) && (
      normalizeDepartment(currentRow.department) !== 'Production Department' ||
      currentRow.status !== 'Draft' ||
      String(currentRow.created_by || '').trim().toLowerCase() !== String(req.user?.email || '').trim().toLowerCase()
    )) {
      throw forbidden('Production may edit only its own Draft Material Requests.');
    }
    if (isStoreUser(req.user) && normalizeDepartment(currentRow.department) === 'Production Department' && currentRow.status === 'Draft') {
      throw forbidden('Store cannot edit an unsubmitted Production Material Request.');
    }
    const requestedStatus = text(data.status, currentRow.status);
    if (requestedStatus !== currentRow.status && !isAdminUser(req.user) &&
      !(['Pending Store', 'Closed'].includes(requestedStatus) &&
        hasPermissionForRole(req.user?.roleKey, ['material_issue.confirm'], req.user?.rolePermissions))) {
      throw forbidden('Use the authorized Material Request workflow action to change its status.');
    }
    const nextDepartment = isAdminUser(req.user) ? text(data.department, currentRow.department) : currentRow.department;
    const nextJobCardNumber = Object.prototype.hasOwnProperty.call(data, 'jobCardNumber')
      ? text(data.jobCardNumber)
      : text(currentRow.job_card_number);
    const nextSalesOrderRef = Object.prototype.hasOwnProperty.call(data, 'salesOrderRef')
      ? text(data.salesOrderRef)
      : text(currentRow.sales_order_ref);
    const nextProjectId = Object.prototype.hasOwnProperty.call(data, 'projectId')
      ? text(data.projectId)
      : text(currentRow.project_id);
    const nextStoreType = Object.prototype.hasOwnProperty.call(data, 'storeType')
      ? text(data.storeType)
      : text(currentRow.store_type);
    const scope = await resolveMaterialRequestScope(client, nextSalesOrderRef, nextJobCardNumber, nextProjectId);
    await lockMaterialRequestBudget(client, [
      { salesOrderRef: currentRow.sales_order_ref, jobCardNumber: currentRow.job_card_number },
      scope
    ]);

    const currentItems = (await requestItems(client, mrNumber)).map((item) => ({
      ...(item.payload || {}),
      materialId: item.material_id,
      materialName: item.material_name,
      requiredQty: num(item.required_qty),
      issuedQty: num(item.issued_qty)
    }));
    if (Array.isArray(data.items)) {
      const issueHistory = await client.query(
        'SELECT 1 FROM store_issues WHERE mr_number=$1 AND deleted_at IS NULL LIMIT 1',
        [mrNumber]
      );
      if (currentItems.some((item) => num(item.issuedQty) > 0) || issueHistory.rowCount) {
        throw conflict('Request lines cannot be edited after material has been issued; existing issue quantities must remain unchanged.');
      }
    }
    const nextItems = Array.isArray(data.items) ? data.items : currentItems;
    const scopeChanged =
      normalizedKey(scope.salesOrderRef) !== normalizedKey(currentRow.sales_order_ref) ||
      normalizedKey(scope.jobCardNumber) !== normalizedKey(currentRow.job_card_number) ||
      normalizedKey(scope.projectId) !== normalizedKey(currentRow.project_id);
    const newlyReserved = !isMaterialRequestReservationStatus(currentRow.status) &&
      isMaterialRequestReservationStatus(requestedStatus);
    const validated = Array.isArray(data.items) || scopeChanged || newlyReserved
      ? await validateMaterialRequestLines(client, {
        items: nextItems,
        salesOrderRef: scope.salesOrderRef,
        jobCardNumber: scope.jobCardNumber,
        projectId: scope.projectId,
        excludeMrNumber: mrNumber
      })
      : null;
    const savedItems = validated?.items || nextItems;
    const payload = {
      ...(current.rows[0].payload || {}),
      ...data,
      mrNumber,
      department: nextDepartment,
      jobCardNumber: scope.jobCardNumber,
      salesOrderRef: validated?.salesOrderRef || scope.salesOrderRef,
      projectId: scope.projectId
    };
    const saved = await client.query(
      `UPDATE material_requests SET mr_date=$2,department=$3,status=$4,job_card_number=$5,sales_order_ref=$6,
        project_id=$7,project_name=$8,customer=$9,remarks=$10,store_type=$11,updated_by=$12,version=version+1,payload=$13::jsonb
       WHERE mr_number=$1 RETURNING *`,
      [mrNumber, data.date || data.mrDate || currentRow.mr_date, nextDepartment,
        requestedStatus, scope.jobCardNumber || null,
        scope.salesOrderRef || null, scope.projectId || null,
        data.projectName || current.rows[0].project_name, data.customer || current.rows[0].customer,
        nextStoreType, req.user?.email || 'System', JSON.stringify(payload)]
    );
    if (Array.isArray(data.items)) {
      await client.query('DELETE FROM material_request_items WHERE mr_number=$1', [mrNumber]);
      await insertRequestItems(client, mrNumber, savedItems);
    } else if (validated) {
      await client.query('DELETE FROM material_request_items WHERE mr_number=$1', [mrNumber]);
      await insertRequestItems(client, mrNumber, savedItems);
    }
    await auditIssue(client, req, mrNumber, 'MATERIAL_REQUEST_UPDATED', current.rows[0], saved.rows[0], text(req.body?.reason));
    await client.query('COMMIT');
    res.json({ record: await requestView(client, saved.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

/** Authoritative soft delete. Linked issue history is retained, never rewritten. */
router.delete('/requests/:mrNumber', requireAdmin, async (req, res) => {
  const mrNumber = req.params.mrNumber;
  const version = Number(req.body?.version);
  const reason = text(req.body?.reason);
  if (!Number.isInteger(version) || version < 1) throw badRequest('The current PostgreSQL version is required.');
  if (!reason) throw badRequest('A deletion reason is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM material_requests WHERE mr_number=$1 AND deleted_at IS NULL FOR UPDATE', [mrNumber]);
    if (!current.rowCount) throw notFound(`Material Request ${mrNumber} not found.`);
    if (Number(current.rows[0].version) !== version) throw conflict('Material Request changed on the server. Reload before deleting.', await requestView(client, current.rows[0]));
    if (!editableStatuses.has(String(current.rows[0].status))) throw conflict(`Material Request ${mrNumber} cannot be deleted in status ${current.rows[0].status}.`);
    const items = await requestItems(client, mrNumber);
    if (items.some((item) => num(item.issued_qty) > 0)) throw conflict('Material has already been issued against this request.');
    const issue = await client.query('SELECT 1 FROM store_issues WHERE mr_number=$1 AND deleted_at IS NULL LIMIT 1', [mrNumber]);
    if (issue.rowCount) throw conflict('A Store Issue references this Material Request.');
    const payload = { ...(current.rows[0].payload || {}), deletedBy: req.user?.email || '', deletedAt: new Date().toISOString() };
    const deleted = await client.query(
      `UPDATE material_requests SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_at=now(),payload=$4::jsonb
        WHERE mr_number=$1 RETURNING *`,
      [mrNumber, req.user?.email || 'System', reason, JSON.stringify(payload)]
    );
    await auditIssue(client, req, mrNumber, 'MATERIAL_REQUEST_DELETED', current.rows[0], deleted.rows[0], reason);
    await client.query('COMMIT');
    res.json({ record: await requestView(client, deleted.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

const transitionRequest = (target, action, allowedFrom) => async (req, res) => {
  const version = Number(req.body?.version);
  if (!Number.isInteger(version) || version < 1) throw badRequest('The current PostgreSQL version is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM material_requests WHERE mr_number=$1 AND deleted_at IS NULL FOR UPDATE', [req.params.mrNumber]);
    if (!current.rowCount) throw notFound('Material Request not found.');
    if (Number(current.rows[0].version) !== version) throw conflict('Material Request changed on the server. Reload before retrying.');
    if (!allowedFrom.includes(String(current.rows[0].status))) {
      throw conflict(`Material Request cannot be ${action} from ${current.rows[0].status}.`);
    }
    if (action === 'MATERIAL_REQUEST_REJECTED') {
      const items = await requestItems(client, req.params.mrNumber);
      if (items.some((item) => num(item.issued_qty) > 0)) throw conflict('Material cannot be rejected after any quantity has been issued.');
    }
    const payload = { ...(current.rows[0].payload || {}), status: target, decisionReason: text(req.body?.reason), decidedBy: req.user?.email || '', decidedAt: new Date().toISOString() };
    const saved = await client.query(
      'UPDATE material_requests SET status=$2,payload=$3::jsonb,version=version+1,updated_by=$4,updated_at=now() WHERE mr_number=$1 RETURNING *',
      [req.params.mrNumber, target, JSON.stringify(payload), req.user?.email || 'System']
    );
    await auditIssue(client, req, req.params.mrNumber, action, current.rows[0], saved.rows[0], text(req.body?.reason));
    if (action === 'MATERIAL_REQUEST_SUBMITTED') {
      const projectId = text(current.rows[0].project_id || payload.projectId);
      const jobCardNumber = text(current.rows[0].job_card_number || payload.jobCardNumber);
      const context = [projectId && `Project ${projectId}`, jobCardNumber && `Job Card ${jobCardNumber}`].filter(Boolean).join(' · ');
      await notifyEvent(client, req, {
        eventKey: `material-request-submit:${req.params.mrNumber}:${Number(current.rows[0].version) + 1}`,
        targetDepartment: 'Store Department',
        targetPermission: 'material_request.approve',
        sourceDepartment: current.rows[0].department || 'Production Department',
        type: 'material_request_submitted',
        category: 'requests',
        severity: 'warning',
        title: 'New Production Material Request',
        message: `Material Request ${req.params.mrNumber} submitted by Production${context ? ` — ${context}` : ''} is ready for Store review.`,
        referenceId: req.params.mrNumber,
        documentType: 'Material Request',
        documentNumber: req.params.mrNumber,
        action: 'Review Material Request',
        actionRequired: 'Review and approve or issue Material Request',
        navigationPath: '/store/issues?tab=pending',
        metadata: { projectId, jobCardNumber, department: current.rows[0].department || 'Production Department' }
      });
    } else if (action === 'MATERIAL_REQUEST_APPROVED' || action === 'MATERIAL_REQUEST_REJECTED') {
      const approved = action === 'MATERIAL_REQUEST_APPROVED';
      const originDepartment = normalizeDepartment(current.rows[0].department || payload.department || 'Production Department');
      const reason = text(req.body?.reason);
      await notifyEvent(client, req, {
        eventKey: `material-request-${approved ? 'approved' : 'rejected'}:${req.params.mrNumber}:${Number(current.rows[0].version) + 1}`,
        targetDepartment: originDepartment,
        targetEmployeeId: text(payload.requestedByEmployeeId || payload.employeeId) || null,
        sourceDepartment: 'Store Department',
        type: approved ? 'material_request_approved' : 'material_request_rejected',
        category: 'approvals',
        severity: approved ? 'success' : 'danger',
        title: approved ? 'Material Request Approved' : 'Material Request Rejected',
        message: `Material Request ${req.params.mrNumber} was ${approved ? 'approved' : 'rejected'} by Store${reason ? `. Reason: ${reason}` : ''}.`,
        referenceId: req.params.mrNumber,
        documentType: 'Material Request',
        documentNumber: req.params.mrNumber,
        action: approved ? 'Collect material from Store' : 'Review rejection reason',
        actionRequired: approved ? 'Coordinate material issue with Store' : 'Review and resubmit the request',
        navigationPath: '/production/material-requests',
        metadata: { status: target, reason, decidedBy: req.user?.email || '', originDepartment }
      });
    }
    await client.query('COMMIT');
    res.json({ record: await requestView(client, saved.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
};
router.post('/requests/:mrNumber/submit', requirePermission('material_request.submit'), transitionRequest('Submitted', 'MATERIAL_REQUEST_SUBMITTED', ['Draft']));
router.post('/requests/:mrNumber/approve', requirePermission('material_request.approve'), transitionRequest('Approved', 'MATERIAL_REQUEST_APPROVED', ['Submitted']));
router.post('/requests/:mrNumber/reject', requirePermission('material_issue.confirm'), transitionRequest('Rejected', 'MATERIAL_REQUEST_REJECTED', ['Submitted', 'Pending Store', 'Partially Issued']));

const selectBatchAllocations = async (client, materialId, requested, batchInfo, location) => {
  const batches = (await client.query(
    `SELECT b.*,
       lb.quantity AS location_qty,
       EXISTS (
         SELECT 1 FROM inventory_location_batch_balances any_lb WHERE any_lb.batch_id=b.id
       ) AS has_location_balances
     FROM inventory_batches b
     LEFT JOIN inventory_location_batch_balances lb ON lb.batch_id=b.id AND lb.location=$2
     WHERE b.item_code=$1 AND b.available_qty>0
     ORDER BY b.expiry_date NULLS LAST,b.batch_number
     FOR UPDATE OF b`,
    [materialId, location]
  )).rows.map((row) => ({
    ...row,
    availableAtLocation: row.location_qty != null
      ? Math.min(num(row.location_qty), num(row.available_qty))
      : row.has_location_balances ? 0 : num(row.available_qty)
  }));
  const asAllocation = (batch, quantity) => ({
    batchId: batch.id,
    batchNo: batch.batch_number,
    lotNumber: text(batch.payload?.lotNumber) || text(batch.lot_number),
    quantity
  });
  const explicit = text(batchInfo?.receiptBatchId);
  const supplierBatch = text(batchInfo?.batchNo);
  let selected = null;
  if (explicit) {
    selected = batches.find((row) => row.id === explicit);
    if (!selected || selected.availableAtLocation < requested) {
      throw badRequest(`Selected receipt batch is unavailable or has insufficient stock at ${location} for material ${materialId}.`);
    }
  } else if (supplierBatch) {
    const matches = batches.filter((row) =>
      row.batch_number === supplierBatch || text(row.payload?.supplierBatchNumber) === supplierBatch);
    if (matches.length > 1) throw badRequest(`Supplier batch ${supplierBatch} is ambiguous for material ${materialId}. Select its receipt batch ID.`);
    selected = matches[0] || null;
    if (selected && selected.availableAtLocation < requested) {
      throw badRequest(`Selected batch ${selected.batch_number} has only ${selected.availableAtLocation} available at ${location}; issue a smaller quantity.`);
    }
  }
  if (selected) return [asAllocation(selected, requested)];
  if (supplierBatch) return [];
  if (!batches.length) return [];

  const eligible = batches.filter((row) => row.availableAtLocation > 0 &&
    (!dateText(row.expiry_date) || dateText(row.expiry_date) >= today()));
  let remaining = requested;
  const allocations = [];
  for (const batch of eligible) {
    const quantity = Math.min(remaining, batch.availableAtLocation);
    if (quantity > 0) allocations.push(asAllocation(batch, quantity));
    remaining -= quantity;
    if (remaining <= 1e-9) break;
  }
  if (remaining > 1e-9) {
    const available = requested - remaining;
    throw badRequest(`Only ${available} non-expired batch stock is available at ${location} for material ${materialId}; ${requested} requested.`);
  }
  return allocations;
};

const issueFingerprint = (mrNumber, receiver, mrItems, issueQtyById) => JSON.stringify({
  mrNumber,
  receiver: { name: receiver.name, employeeId: receiver.employeeId },
  lines: mrItems.map((item) => ({
    materialId: text(item.material_id),
    quantity: num(issueQtyById[text(item.material_id)])
  })).filter((line) => line.quantity > 0)
});

const duplicateIssueResponse = async (client, res, existingIssue, fingerprint, body) => {
  if (text(body.issueNumber) && text(body.issueNumber) !== existingIssue.issue_number) {
    throw conflict(`Store Issue ${text(body.issueNumber)} already exists for a different request.`);
  }
  const token = text(body.createToken);
  const previousToken = text(existingIssue.payload?.createToken);
  if (token && previousToken && token !== previousToken) {
    throw conflict(`Store Issue ${existingIssue.issue_number} already exists for a different request.`);
  }
  if (text(existingIssue.payload?.fingerprint) !== fingerprint) {
    throw conflict(`Store Issue ${existingIssue.issue_number} already exists for a different request.`);
  }
  await client.query('COMMIT');
  return res.json({ duplicate: true, record: await issueView(client, existingIssue), stockMovements: [] });
};

router.post('/issue', requirePermission('material_issue.confirm'), async (req, res) => {
  const body = req.body || {};
  const mrNumber = text(body.mrNumber);
  if (!mrNumber) throw badRequest('Material Request number is required.');
  const receiver = body.receiver || {};
  if (!text(receiver.name) || !text(receiver.employeeId)) throw badRequest('Receiver employee name and employee ID are required.');
  if (!receiver.acknowledged) throw badRequest('Employee acknowledgement is required before issuing.');
  const issueQtyById = body.issueQtyById || {};
  const batchInfo = body.batchInfo || {};
  const issueRefs = body.issueRefs || {};
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const createToken = text(body.createToken);
    if (createToken) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('store-issue-token:' || $1))", [createToken]);
    }
    const mrResult = await client.query('SELECT * FROM material_requests WHERE mr_number=$1 AND deleted_at IS NULL FOR UPDATE', [mrNumber]);
    if (!mrResult.rowCount) throw notFound(`Material Request ${mrNumber} not found.`);
    const mr = mrResult.rows[0];
    const mrItems = await requestItems(client, mrNumber);
    const fingerprint = issueFingerprint(mrNumber, receiver, mrItems, issueQtyById);
    if (!mrItems.length) throw badRequest('Material Request has no item lines.');

    let existingIssue = null;
    const requestedIssueNumber = text(body.issueNumber);
    if (requestedIssueNumber) {
      existingIssue = (await client.query(
        'SELECT * FROM store_issues WHERE issue_number=$1 FOR UPDATE',
        [requestedIssueNumber]
      )).rows[0] || null;
    }
    if (createToken) {
      const tokenIssue = (await client.query(
        "SELECT * FROM store_issues WHERE payload->>'createToken'=$1 AND deleted_at IS NULL FOR UPDATE",
        [createToken]
      )).rows[0] || null;
      if (existingIssue && tokenIssue && existingIssue.issue_number !== tokenIssue.issue_number) {
        throw conflict('The Store Issue number and submission token identify different records.');
      }
      existingIssue = tokenIssue || existingIssue;
    }
    if (existingIssue) {
      return await duplicateIssueResponse(client, res, existingIssue, fingerprint, body);
    }
    if (!issuableStatuses.has(String(mr.status))) throw conflict(`Cannot issue material: request status is ${mr.status}.`);

    const jobCardNumber = text(issueRefs.jobCardNumber) || text(mr.job_card_number);
    if (jobCardNumber && jobCardNumber !== text(mr.job_card_number)) {
      const entered = await client.query('SELECT project_id FROM job_cards WHERE job_card_number=$1', [jobCardNumber]);
      if (entered.rowCount && text(mr.project_id) && text(entered.rows[0].project_id) &&
          text(mr.project_id).toUpperCase() !== text(entered.rows[0].project_id).toUpperCase()) {
        throw badRequest(`Cross-project linkage blocked: Job Card ${jobCardNumber} belongs to project ${entered.rows[0].project_id}, but Material Request ${mrNumber} belongs to ${mr.project_id}.`);
      }
    }

    const prepared = [];
    for (const [index, mrItem] of mrItems.entries()) {
      const materialId = text(mrItem.material_id);
      const requested = num(issueQtyById[materialId]);
      if (requested <= 0) continue;
      const balance = Math.max(0, num(mrItem.required_qty) - num(mrItem.issued_qty));
      const inventory = await client.query('SELECT * FROM inventory_items WHERE item_code=$1 AND deleted_at IS NULL FOR UPDATE', [materialId]);
      const available = num(inventory.rows[0]?.current_qty);
      if (requested > balance || requested > available) {
        throw badRequest(`Issue exceeds the permitted limit for "${mrItem.material_name || materialId}": available ${available}, remaining to be issued ${balance}, but ${requested} was entered.`);
      }
      if (inventory.rows[0]?.shelf_life_managed) {
        const nearest = (await client.query(
          `SELECT * FROM inventory_batches WHERE item_code=$1 AND available_qty>0 AND expiry_date IS NOT NULL
            ORDER BY expiry_date LIMIT 1`,
          [materialId]
        )).rows[0];
        if (nearest && dateText(nearest.expiry_date) < today()) {
          throw conflict(`FEFO blocked for "${mrItem.material_name || materialId}": batch ${nearest.batch_number} expired on ${nearest.expiry_date}. Write it off before issuing.`);
        }
      }
      const location = text(inventory.rows[0]?.location) || 'Unassigned';
      const batchAllocations = await selectBatchAllocations(
        client, materialId, requested, batchInfo[materialId], location
      );
      const singleAllocation = batchAllocations.length === 1 ? batchAllocations[0] : null;
      const batchNo = batchAllocations.length > 1 ? '' :
        text(batchInfo[materialId]?.batchNo) || text(singleAllocation?.batchNo) || text(mrItem.payload?.batchNo);
      const lotNumber = batchAllocations.length > 1 ? '' :
        text(batchInfo[materialId]?.lotNumber) || text(singleAllocation?.lotNumber) || text(mrItem.payload?.lotNumber);
      const line = {
        lineNumber: index + 1,
        materialId,
        materialName: text(mrItem.material_name),
        unit: text(mrItem.payload?.unit || inventory.rows[0]?.unit, 'Nos'),
        requestedQty: num(mrItem.required_qty),
        previouslyIssued: num(mrItem.issued_qty),
        currentIssueQty: requested,
        totalIssued: num(mrItem.issued_qty) + requested,
        remainingQty: Math.max(0, balance - requested),
        batchNo,
        receiptBatchId: singleAllocation?.batchId || '',
        batchId: singleAllocation?.batchId || '',
        lotNumber,
        batchAllocations,
        heatNumber: text(batchInfo[materialId]?.heatNumber),
        serialNumber: text(batchInfo[materialId]?.serialNumber)
      };
      prepared.push(line);
    }
    if (!prepared.length) throw badRequest('Enter an issue quantity for at least one material.');

    const issueNumber = requestedIssueNumber ||
      await sequenceNext(client, 'SI', 'storeIssue', 'store_issues', 'issue_number');
    const issueNumberCollision = await client.query(
      'SELECT * FROM store_issues WHERE issue_number=$1 FOR UPDATE',
      [issueNumber]
    );
    if (issueNumberCollision.rowCount) {
      return await duplicateIssueResponse(client, res, issueNumberCollision.rows[0], fingerprint, body);
    }

    for (const line of prepared) {
      const movements = line.batchAllocations.length > 0
        ? line.batchAllocations
        : [{
          batchId: line.batchId,
          batchNo: line.batchNo,
          lotNumber: line.lotNumber,
          quantity: line.currentIssueQty
        }];
      for (const [allocationIndex, allocation] of movements.entries()) {
        await postStockMovement(client, req, {
          ledgerId: `issue-${issueNumber}-${line.lineNumber}${movements.length > 1 ? `-${allocationIndex + 1}` : ''}`,
          itemCode: line.materialId,
          materialName: line.materialName,
          movementType: 'OUT',
          quantity: allocation.quantity,
          unit: line.unit,
          entryDate: text(body.issueDate) || today(),
          sourceDocType: 'Store Issue',
          sourceDocRef: issueNumber,
          batchNo: allocation.batchNo,
          batchId: allocation.batchId,
          lotNumber: allocation.lotNumber,
          reason: `Store Issue against ${mrNumber}`,
          payload: { ...line, batchAllocation: allocation, mrNumber, jobCardNumber, receiver }
        });
      }
    }

    const payload = {
      issueNumber,
      fingerprint,
      createToken: text(body.createToken),
      issueDate: text(body.issueDate) || today(),
      mrNumber,
      jobCardNumber,
      poNumber: text(issueRefs.poNumber),
      customer: text(issueRefs.customer) || text(mr.customer),
      salesOrderRef: text(mr.sales_order_ref),
      projectId: text(mr.project_id),
      receiver,
      remarks: text(body.remarks),
      items: prepared,
      issuedBy: req.user?.name || req.user?.email || 'Store'
    };
    await client.query(
      `INSERT INTO store_issues (issue_number,issue_date,mr_number,job_card_number,sales_order_ref,project_id,
        receiver_name,receiver_employee_id,acknowledged,issued_by,issued_by_dept,remarks,status,version,payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'Issued',1,$13::jsonb)`,
      [issueNumber, payload.issueDate, mrNumber, jobCardNumber || null, payload.salesOrderRef || null,
        payload.projectId || null, receiver.name, receiver.employeeId, true, payload.issuedBy,
        text(req.user?.department, 'Store Department'), payload.remarks, JSON.stringify(payload)]
    );
    for (const line of prepared) {
      await client.query(
        `INSERT INTO store_issue_items (issue_number,line_number,material_id,material_name,quantity,unit,batch_no,lot_number,payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
        [issueNumber, line.lineNumber, line.materialId, line.materialName, line.currentIssueQty, line.unit,
          line.batchNo, line.lotNumber, JSON.stringify(line)]
      );
    }

    let fullyIssued = true;
    let anyIssued = false;
    for (const mrItem of mrItems) {
      const issued = num(mrItem.issued_qty) + num(prepared.find((line) => line.materialId === mrItem.material_id)?.currentIssueQty || 0);
      await client.query('UPDATE material_request_items SET issued_qty=$1 WHERE id=$2', [issued, mrItem.id]);
      if (issued < num(mrItem.required_qty)) fullyIssued = false;
      if (issued > 0) anyIssued = true;
    }
    const status = fullyIssued ? 'Fully Issued' : anyIssued ? 'Partially Issued' : mr.status;
    await client.query('UPDATE material_requests SET status=$1,version=version+1,updated_at=now(),updated_by=$2 WHERE mr_number=$3', [status, req.user?.email || 'System', mrNumber]);
    if (jobCardNumber) {
      const jobCard = await client.query(
        'SELECT job_card_number,payload,version FROM job_cards WHERE job_card_number=$1 AND deleted_at IS NULL FOR UPDATE',
        [jobCardNumber]
      );
      if (!jobCard.rowCount) throw conflict(`Linked Job Card ${jobCardNumber} does not exist in PostgreSQL.`);
      const payload = { ...(jobCard.rows[0].payload || {}),
        materialStatus: status,
        lastMaterialUpdate: new Date().toISOString()
      };
      await client.query(
        `UPDATE job_cards SET payload=$2::jsonb,version=version+1,updated_at=now(),updated_by=$3
         WHERE job_card_number=$1`,
        [jobCardNumber, JSON.stringify(payload), req.user?.email || 'System']
      );
      await auditIssue(client, req, jobCardNumber, 'JOB_CARD_MATERIAL_STATUS', null, payload,
        `Material status ${status} after Store Issue ${issueNumber}`);
    }
    await auditIssue(client, req, issueNumber, 'MATERIAL_ISSUE', null, payload, `Issued ${prepared.length} line(s) against ${mrNumber}`);
    await notifyEvent(client, req, {
      eventKey: `material-issue:${issueNumber}`,
      targetDepartment: normalizeDepartment(mr.department || payload.department || 'Production Department'),
      sourceDepartment: 'Store Department',
      type: 'material_issued',
      category: 'transfers',
      severity: 'info',
      title: 'Material Issued from Store',
      message: `Store Issue ${issueNumber} for Material Request ${mrNumber} was issued to ${receiver.name || receiver.employeeId}.`,
      referenceId: issueNumber,
      documentType: 'Store Issue',
      documentNumber: issueNumber,
      action: 'Receive issued material',
      actionRequired: 'Acknowledge receipt of issued material',
      navigationPath: '/production/material-requests',
      metadata: { issueNumber, mrNumber, projectId: payload.projectId, jobCardNumber, itemCount: prepared.length, receiver }
    });
    await client.query('COMMIT');
    res.status(201).json({ success: true, issueNumber, record: payload, stockMovements: prepared.map((line) => ({ itemCode: line.materialId, quantity: line.currentIssueQty })) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

const issueView = async (client, row) => {
  const items = (await client.query('SELECT * FROM store_issue_items WHERE issue_number=$1 ORDER BY line_number', [row.issue_number])).rows;
  const payload = row.payload || {};
  const linkedReference = (await client.query(
    `SELECT CASE WHEN so.so_number IS NOT NULL AND
        (NULLIF(mr.project_id,'') IS NULL OR NULLIF(so.project_id,'') IS NULL OR lower(mr.project_id)=lower(so.project_id)) AND
        (NULLIF(jc.project_id,'') IS NULL OR NULLIF(so.project_id,'') IS NULL OR lower(jc.project_id)=lower(so.project_id))
      THEN COALESCE(NULLIF(so.customer_po_number,''),NULLIF(jc.customer_po_number,''),'') ELSE '' END AS customer_po_number
       FROM material_requests mr
       LEFT JOIN job_cards jc ON jc.job_card_number=mr.job_card_number
       LEFT JOIN sales_orders so ON so.so_number=COALESCE(NULLIF(mr.sales_order_ref,''),NULLIF(jc.so_number,''))
      WHERE mr.mr_number=$1`, [row.mr_number]
  )).rows[0];
  return {
    ...payload, ...row, issueNumber: row.issue_number,
    poNumber: text(payload.poNumber || linkedReference?.customer_po_number),
    recordVersion: Number(row.version), items
  };
};

router.get('/issues', async (_req, res) => {
  const client = await getPool().connect();
  try {
    const rows = (await client.query('SELECT * FROM store_issues WHERE deleted_at IS NULL ORDER BY issue_date DESC,created_at DESC')).rows;
    const records = [];
    for (const row of rows) records.push(await issueView(client, row));
    res.json({ records });
  } finally { client.release(); }
});

router.get('/issues/:issueNumber', async (req, res) => {
  const client = await getPool().connect();
  try {
    const row = (await client.query('SELECT * FROM store_issues WHERE issue_number=$1 AND deleted_at IS NULL', [req.params.issueNumber])).rows[0];
    if (!row) throw notFound('Store Issue not found.');
    res.json({ record: await issueView(client, row) });
  } finally { client.release(); }
});

router.post('/issues/:issueNumber/acknowledge', requirePermission('material_issue.confirm'), async (req, res) => {
  const version = Number(req.body?.version);
  if (!Number.isInteger(version) || version < 1) throw badRequest('The current PostgreSQL version is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM store_issues WHERE issue_number=$1 AND deleted_at IS NULL FOR UPDATE', [req.params.issueNumber]);
    if (!current.rowCount) throw notFound('Store Issue not found.');
    if (Number(current.rows[0].version) !== version) throw conflict('Store Issue changed on the server. Reload before acknowledging.');
    const payload = { ...(current.rows[0].payload || {}), acknowledged: true, acknowledgedAt: new Date().toISOString(), acknowledgedBy: req.user?.email || '' };
    const saved = await client.query('UPDATE store_issues SET acknowledged=true,payload=$2::jsonb,version=version+1,updated_by=$3 WHERE issue_number=$1 RETURNING *', [req.params.issueNumber, JSON.stringify(payload), req.user?.email || 'System']);
    await auditIssue(client, req, req.params.issueNumber, 'ACKNOWLEDGED', current.rows[0], saved.rows[0], text(req.body?.remarks));
    await client.query('COMMIT');
    res.json({ record: await issueView(client, saved.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

router.post('/issues/:issueNumber/cancel', requireAdmin, async (req, res) => {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM store_issues WHERE issue_number=$1 AND deleted_at IS NULL FOR UPDATE', [req.params.issueNumber]);
    if (!current.rowCount) throw notFound('Store Issue not found.');
    if (!text(req.body?.reason)) throw badRequest('Cancellation reason is required.');
    const payload = { ...(current.rows[0].payload || {}), status: 'Cancelled', reason: text(req.body.reason) };
    const saved = await client.query('UPDATE store_issues SET status=$2,payload=$3::jsonb,version=version+1,updated_by=$4 WHERE issue_number=$1 RETURNING *', [req.params.issueNumber, 'Cancelled', JSON.stringify(payload), req.user?.email || 'System']);
    await auditIssue(client, req, req.params.issueNumber, 'CANCELLED', current.rows[0], saved.rows[0], text(req.body.reason));
    await client.query('COMMIT');
    res.json({ record: await issueView(client, saved.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

router.post('/returns', requirePermission('material_return.create'), async (req, res) => {
  const body = req.body || {};
  const issueNumber = text(body.issueNumber);
  const receiver = body.receiver || {};
  if (!text(receiver.name) || !receiver.acknowledged) throw badRequest('Return acknowledgement by the employee is required.');
  const returnItems = Array.isArray(body.returnItems || body.items) ? (body.returnItems || body.items) : [];
  if (!returnItems.length) throw badRequest('At least one return line is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const issue = (await client.query('SELECT * FROM store_issues WHERE issue_number=$1 AND deleted_at IS NULL FOR UPDATE', [issueNumber])).rows[0];
    if (!issue) throw notFound('Store Issue not found.');
    const issuedLines = (await client.query('SELECT * FROM store_issue_items WHERE issue_number=$1', [issueNumber])).rows;
    const priorReturns = await client.query(
      `SELECT ri.material_id, COALESCE(sum(ri.quantity),0) AS returned
        FROM store_return_items ri JOIN store_returns r ON r.return_number=ri.return_number
        WHERE r.issue_number=$1 AND r.deleted_at IS NULL GROUP BY ri.material_id`,
      [issueNumber]
    );
    const alreadyReturned = new Map(priorReturns.rows.map((row) => [row.material_id, num(row.returned)]));
    const prepared = [];
    for (const line of returnItems) {
      const materialId = text(line.materialId || line.itemCode);
      const quantity = num(line.quantity ?? line.quantityReturned);
      if (quantity <= 0) continue;
      const issuedLine = issuedLines.find((row) => row.material_id === materialId);
      if (!issuedLine) throw badRequest(`Material "${line.materialName || materialId}" was not part of Store Issue ${issueNumber}.`);
      const maxReturnable = Math.max(0, num(issuedLine.quantity) - (alreadyReturned.get(materialId) || 0));
      if (quantity > maxReturnable) throw badRequest(`Cannot return ${quantity} of "${issuedLine.material_name || materialId}" — only ${maxReturnable} can be returned.`);
      prepared.push({
        materialId,
        materialName: text(line.materialName || issuedLine.material_name),
        quantity,
        quantityReturned: quantity,
        unit: text(line.unit || issuedLine.unit, 'Nos'),
        batchNo: text(line.batchNo || issuedLine.batch_no),
        batchId: text(line.batchId || issuedLine.payload?.batchId || issuedLine.payload?.receiptBatchId),
        lotNumber: text(line.lotNumber || issuedLine.lot_number),
        reason: text(line.reason || line.returnReason)
      });
    }
    if (!prepared.length) throw badRequest('Enter a return quantity for at least one material.');

    const returnNumber = text(body.returnNumber) || await sequenceNext(client, 'SR', 'storeReturn', 'store_returns', 'return_number');
    const existingReturnResult = await client.query('SELECT * FROM store_returns WHERE return_number=$1 FOR UPDATE', [returnNumber]);
    const existingReturn = existingReturnResult.rows[0];
    const fingerprint = JSON.stringify({
      issueNumber,
      returnedBy: { name: receiver.name, employeeId: receiver.employeeId },
      lines: prepared.map((line) => ({ materialId: line.materialId, quantity: line.quantity }))
    });
    if (existingReturn) {
      const token = text(body.createToken);
      const previousToken = text(existingReturn.payload?.createToken);
      if (token && previousToken && token !== previousToken) throw conflict(`Store Return ${returnNumber} already exists for a different request.`);
      if (text(existingReturn.payload?.fingerprint) !== fingerprint) throw conflict(`Store Return ${returnNumber} already exists for a different request.`);
      await client.query('COMMIT');
      return res.json({ duplicate: true, returnNumber, record: existingReturn.payload, stockMovements: [] });
    }
    const payload = {
      returnNumber, fingerprint, createToken: text(body.createToken),
      returnDate: text(body.returnDate) || today(), issueNumber, mrNumber: text(issue.mr_number),
      returnedBy: receiver.name, returnedById: receiver.employeeId, receivedBy: text(body.receivedBy, req.user?.name || req.user?.email || 'Store'),
      reason: text(body.reason), acknowledged: true, items: prepared
    };
    await client.query(
      `INSERT INTO store_returns (return_number,return_date,issue_number,mr_number,returned_by,returned_by_id,received_by,reason,status,version,payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Received',1,$9::jsonb)`,
      [returnNumber, payload.returnDate, issueNumber, issue.mr_number || null, receiver.name,
        text(receiver.employeeId), payload.receivedBy, payload.reason, JSON.stringify(payload)]
    );
    for (const [index, line] of prepared.entries()) {
      await client.query(
        `INSERT INTO store_return_items (return_number,line_number,material_id,material_name,quantity,unit,payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
        [returnNumber, index + 1, line.materialId, line.materialName, line.quantity, line.unit, JSON.stringify(line)]
      );
      await postStockMovement(client, req, {
        ledgerId: `return-${returnNumber}-${index + 1}`,
        itemCode: line.materialId,
        materialName: line.materialName,
        movementType: 'RETURN',
        quantity: line.quantity,
        unit: line.unit,
        entryDate: payload.returnDate,
        sourceDocType: 'Store Return',
        sourceDocRef: returnNumber,
        batchNo: line.batchNo,
        batchId: line.batchId,
        lotNumber: line.lotNumber,
        reason: payload.reason || 'Store Return',
        payload: { ...line, issueNumber, mrNumber: issue.mr_number }
      });
    }
    await auditIssue(client, req, issueNumber, 'MATERIAL_RETURNED', null, payload, `Return ${returnNumber}`);
    await client.query('COMMIT');
    res.status(201).json({ success: true, returnNumber, record: payload });
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

router.get('/returns', async (_req, res) => {
  const result = await getPool().query('SELECT * FROM store_returns WHERE deleted_at IS NULL ORDER BY return_date DESC,created_at DESC');
  res.json({ records: result.rows.map((row) => ({ ...(row.payload || {}), ...row, returnNumber: row.return_number })) });
});

router.get('/audit', async (req, res) => {
  const issueNumber = text(req.query.issueNumber);
  const limit = Math.min(1000, Math.max(1, Number.parseInt(req.query.limit, 10) || 500));
  const result = await getPool().query(
    `SELECT id::text AS id,created_at,actor_email AS email,actor_role AS role,action,
            issue_number AS record_id,reason,before_values,after_values,'storeIssues' AS module
       FROM material_issue_audit
      WHERE ($1='' OR issue_number=$1)
     UNION ALL
     SELECT id::text AS id,created_at,email,role,action,record_id,reason,before_values,after_values,module
       FROM erp_audit_log
      WHERE module IN ('inventoryItems','stockTransfers','stockVerifications','storeClientEvents')
        AND ($1='' OR record_id=$1)
     ORDER BY created_at DESC LIMIT $2`,
    [issueNumber, limit]
  );
  res.json({
    records: result.rows.map((row) => {
      const after = row.after_values && typeof row.after_values === 'object' ? row.after_values : {};
      const timestamp = new Date(row.created_at);
      return {
        id: row.id,
        timestamp: row.created_at,
        date: timestamp.toLocaleDateString('en-IN'),
        time: timestamp.toLocaleTimeString('en-IN'),
        user: row.email || 'System',
        employeeId: '',
        department: row.module,
        action: after.clientAction ? `Client-reported: ${after.clientAction}` : row.action,
        reference: row.record_id,
        details: after.clientDetails || row.reason || JSON.stringify(after) || '',
        role: row.role,
        before: row.before_values,
        after
      };
    })
  });
});

router.post('/audit', async (req, res) => {
  const action = text(req.body?.action);
  const reference = text(req.body?.reference);
  const details = text(req.body?.details);
  if (!action) throw badRequest('Audit action is required.');
  const client = await getPool().connect();
  try {
    const saved = await client.query(
      `INSERT INTO erp_audit_log
       (user_id,email,role,module,record_id,record_label,action,reason,after_values)
       VALUES($1,$2,$3,'storeClientEvents',$4,$5,'CLIENT_REPORTED',$6,$7::jsonb)
       RETURNING id,created_at,email,role,module,record_id,action,reason,after_values`,
      [req.user?.id || '', req.user?.email || '', req.user?.role || req.user?.roleKey || '',
        reference || `client-event-${Date.now()}`, reference, details,
        JSON.stringify(safeAuditValues({ clientAction: action, clientDetails: details }))]
    );
    res.status(201).json({ record: saved.rows[0] });
  } finally { client.release(); }
});

export default router;

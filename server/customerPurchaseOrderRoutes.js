import express from 'express';
import multer from 'multer';
import { createHash, randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { requireAdmin, safeAuditValues } from './auth.js';
import { getFinancialYearInfo } from '../src/utils/financialYear.js';
import { isValidISODate } from '../shared/fieldValidation.js';

const router = express.Router();
const MAX_ATTACHMENT_BYTES = Number(process.env.MAX_FILE_BYTES) || 50 * 1024 * 1024;
const customerPoFileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 }
});
const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const notFound = (message) => Object.assign(new Error(message), { status: 404 });
const forbidden = (message) => Object.assign(new Error(message), { status: 403 });
const dateString = (value) => value instanceof Date
  ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
  : String(value || '').slice(0, 10);
const isoDate = isValidISODate;
const financialYear = (date) => getFinancialYearInfo(date);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const validateRecord = (record) => {
  const errors = [];
  if (!String(record?.poNumber || '').trim()) errors.push('PO No is required.');
  if (!isoDate(record?.poDate)) errors.push('PO Date must be a valid YYYY-MM-DD date.');
  if (!String(record?.customerName || '').trim()) errors.push('Customer Name is required.');
  if (!Array.isArray(record?.items) || record.items.length === 0) errors.push('At least one PO item is required.');
  (record?.items || []).forEach((item, index) => {
    const label = `Item ${index + 1}`;
    if (!finite(item?.quantity) || item.quantity <= 0) errors.push(`${label}: Quantity must be greater than zero.`);
    if (!finite(item?.deliveredQuantity) || item.deliveredQuantity < 0 || item.deliveredQuantity > item.quantity) errors.push(`${label}: Delivered Quantity must be between zero and Quantity.`);
    if (!finite(item?.balanceQuantity) || item.balanceQuantity < 0) errors.push(`${label}: Balance Quantity must be a non-negative number.`);
    if (!finite(item?.unitPrice) || item.unitPrice < 0) errors.push(`${label}: Price must be a non-negative number.`);
    if (!finite(item?.amount) || item.amount < 0) errors.push(`${label}: Amount must be a non-negative number.`);
    if (item?.poBalanceQuantityPrice != null && (!finite(item.poBalanceQuantityPrice) || item.poBalanceQuantityPrice < 0)) errors.push(`${label}: PO Balance Quantity Price must be non-negative.`);
    if (item?.dueDate != null && item.dueDate !== '' && !isoDate(item.dueDate)) errors.push(`${label}: Due Date must be a valid YYYY-MM-DD date.`);
  });
  if (record?.poBalanceValue != null && (!finite(record.poBalanceValue) || record.poBalanceValue < 0)) errors.push('PO Balance Quantity Price must be non-negative.');
  return errors;
};
const normalizeReference = (value) => String(value ?? '').trim().toLowerCase();
const customerIdentity = (details = {}) => ({
  id: normalizeReference(details.customerId || details.customer_id),
  code: normalizeReference(details.customerCode || details.customer_code),
  customerName: normalizeReference(details.customerName || details.contactPerson || details.contact_person),
  companyName: normalizeReference(details.companyName || details.company_name)
});
const validateCustomerPOReferences = async (queryable, payload, { allowConvertedQuotation = false } = {}) => {
  const projectId = String(payload?.poDetails?.projectId || '').trim();
  const quotationRef = String(payload?.poDetails?.quotationRef || '').trim();
  if (!quotationRef) return;
  if (!projectId) throw badRequest(`Quotation ${quotationRef} cannot be linked without a Project ID.`);

  const quotationResult = await queryable.query(
    `SELECT quotation_number,project_id,balance_status,payload FROM quotations
     WHERE lower(quotation_number)=lower($1) AND deleted_at IS NULL`,
    [quotationRef]
  );
  if (!quotationResult.rowCount) throw badRequest(`Quotation ${quotationRef} is not available in PostgreSQL.`);
  const quotation = quotationResult.rows[0];
  if (!allowConvertedQuotation && /^(converted|invoiced)\b/i.test(String(quotation.balance_status || ''))) {
    throw badRequest(`Quotation ${quotationRef} is already converted or invoiced and cannot supply a new Customer PO.`);
  }
  if (normalizeReference(quotation.project_id) !== normalizeReference(projectId)) {
    throw badRequest(`Quotation ${quotationRef} is not linked to Project ID ${projectId}.`);
  }

  const projectResult = await queryable.query(
    `SELECT data FROM module_records WHERE storage_key='projectRequests' AND lower(record_id)=lower($1)`,
    [projectId]
  );
  if (!projectResult.rowCount) throw badRequest(`Project ID ${projectId} is not available in PostgreSQL.`);
  const project = projectResult.rows[0].data || {};
  const projectCustomer = customerIdentity(project);
  const poCustomer = customerIdentity(payload?.customerDetails);
  const quoteCustomer = customerIdentity(quotation.payload?.customerDetails);
  if (projectCustomer.id && poCustomer.id && projectCustomer.id !== poCustomer.id) {
    throw badRequest(`Customer on Customer PO does not match Project ID ${projectId}.`);
  }
  if (projectCustomer.id && quoteCustomer.id && projectCustomer.id !== quoteCustomer.id) {
    throw badRequest(`Quotation ${quotationRef} does not belong to the customer linked to Project ID ${projectId}.`);
  }
  if (poCustomer.id && quoteCustomer.id && poCustomer.id !== quoteCustomer.id) {
    throw badRequest(`Quotation ${quotationRef} does not belong to the Customer on this Customer PO.`);
  }
  if (projectCustomer.code && poCustomer.code && projectCustomer.code !== poCustomer.code) {
    throw badRequest(`Customer code on Customer PO does not match Project ID ${projectId}.`);
  }
  if (projectCustomer.code && quoteCustomer.code && projectCustomer.code !== quoteCustomer.code) {
    throw badRequest(`Quotation ${quotationRef} does not belong to the customer linked to Project ID ${projectId}.`);
  }
  if (poCustomer.code && quoteCustomer.code && poCustomer.code !== quoteCustomer.code) {
    throw badRequest(`Quotation ${quotationRef} does not belong to the Customer on this Customer PO.`);
  }

  const projectName = project.companyName || project.customerName;
  const quoteCompany = quotation.payload?.customerDetails?.companyName ||
    quotation.payload?.customerDetails?.customerName || quotation.company_name || quotation.customer_name;
  const poCompany = payload?.customerDetails?.companyName ||
    payload?.customerDetails?.customerName;
  if (projectName && quoteCompany && normalizeReference(projectName) !== normalizeReference(quoteCompany) &&
    !quoteCustomer.id && !quoteCustomer.code) {
    throw badRequest(`Quotation ${quotationRef} customer does not match Project ID ${projectId}.`);
  }
  if (projectName && poCompany && normalizeReference(projectName) !== normalizeReference(poCompany) &&
    !poCustomer.id && !poCustomer.code) {
    throw badRequest(`Customer on Customer PO does not match Project ID ${projectId}.`);
  }
};
const sumAmount = (items) => items.reduce((sum, item) => sum + item.amount, 0);
const customerPoDocumentTypes = {
  '.pdf': { mimeTypes: ['application/pdf'], signature: 'pdf' },
  '.jpg': { mimeTypes: ['image/jpeg'], signature: 'jpeg' },
  '.jpeg': { mimeTypes: ['image/jpeg'], signature: 'jpeg' },
  '.png': { mimeTypes: ['image/png'], signature: 'png' },
  '.doc': { mimeTypes: ['application/msword', 'application/octet-stream'], signature: 'ole' },
  '.docx': {
    mimeTypes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip', 'application/octet-stream'],
    signature: 'docx'
  },
  '.xls': { mimeTypes: ['application/vnd.ms-excel', 'application/octet-stream'], signature: 'ole' },
  '.xlsx': {
    mimeTypes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip', 'application/octet-stream'],
    signature: 'xlsx'
  }
};
const safeCustomerPoFileName = (value) => String(value || 'customer-po-document')
  .replace(/[\\/\0-\x1f\x7f]/g, '_')
  .replace(/^\.+/, '')
  .trim()
  .slice(0, 240) || 'customer-po-document';
const validateCustomerPoAttachment = (file) => {
  if (!file?.buffer?.length) throw badRequest('Choose a Customer PO document to upload.');
  const fileName = safeCustomerPoFileName(file.originalname);
  const extension = fileName.match(/\.[^.]+$/)?.[0]?.toLowerCase() || '';
  const type = customerPoDocumentTypes[extension];
  if (!type) throw badRequest('Customer PO documents must be PDF, JPG, JPEG, PNG, DOC, DOCX, XLS, or XLSX.');
  const suppliedMimeType = String(file.mimetype || '').toLowerCase();
  if (!type.mimeTypes.includes(suppliedMimeType)) {
    throw badRequest('The document MIME type does not match its file extension.');
  }
  const content = file.buffer;
  const validSignature = type.signature === 'pdf'
    ? content.subarray(0, Math.min(content.length, 1024)).includes(Buffer.from('%PDF-')) &&
      content.subarray(Math.max(0, content.length - 1024)).includes(Buffer.from('%%EOF'))
    : type.signature === 'jpeg'
      ? content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff
      : type.signature === 'png'
        ? content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        : type.signature === 'ole'
          ? content.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
          : type.signature === 'docx'
            ? content.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && content.includes(Buffer.from('word/document.xml'))
            : content.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && content.includes(Buffer.from('xl/workbook.xml'));
  if (!validSignature) throw badRequest('The document content does not match its declared file type.');
  const mimeType = suppliedMimeType === 'application/octet-stream' || suppliedMimeType === 'application/zip'
    ? type.mimeTypes[0]
    : suppliedMimeType;
  return { fileName, mimeType };
};
const receiveCustomerPoFile = (req, res, next) => {
  customerPoFileUpload.single('file')(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      return next(Object.assign(new Error(`Customer PO documents cannot exceed ${MAX_ATTACHMENT_BYTES} bytes.`), { status: 413 }));
    }
    if (error instanceof multer.MulterError) return next(badRequest('The Customer PO document upload is invalid.'));
    next(error);
  });
};
const customerPoAttachmentView = (row) => ({
  id: row.id,
  fileName: row.original_file_name,
  mimeType: row.mime_type,
  sizeBytes: Number(row.file_size),
  uploadedBy: row.uploaded_by || '',
  uploadedAt: row.uploaded_at?.toISOString?.() || row.uploaded_at
});
const listCustomerPoAttachments = async (queryable, customerPoId) => {
  const result = await queryable.query(
    `SELECT id,original_file_name,mime_type,file_size,uploaded_by,uploaded_at
     FROM customer_purchase_order_attachments
     WHERE customer_po_id=$1 AND deleted_at IS NULL
     ORDER BY uploaded_at DESC,id`,
    [customerPoId]
  );
  return result.rows.map(customerPoAttachmentView);
};
const findActiveCustomerPo = async (queryable, poNumber, { forUpdate = false } = {}) => {
  const result = await queryable.query(
    `SELECT id,po_number FROM customer_purchase_orders
     WHERE lower(po_number)=lower($1) AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`,
    [poNumber]
  );
  if (!result.rowCount) throw notFound('Customer PO not found.');
  return result.rows[0];
};
const auditCustomerPoAttachment = async (client, req, poNumber, fileName, action, details) => {
  await client.query(
    `INSERT INTO erp_audit_log(user_id,email,role,module,record_id,record_label,action,reason,after_values)
     VALUES($1,$2,$3,'Customer PO Attachments',$4,$5,$6,$7,$8::jsonb)`,
    [String(req.user?.id || ''), String(req.user?.email || ''), String(req.user?.role || ''),
      poNumber, fileName, action, action === 'UPLOAD' ? 'Customer PO document uploaded' : 'Customer PO document removed after confirmation',
      JSON.stringify(details)]
  );
};
const containsExactReference = (value, target) => {
  if (typeof value === 'string') return value.trim().toLowerCase() === target.trim().toLowerCase();
  if (Array.isArray(value)) return value.some((item) => containsExactReference(item, target));
  if (value && typeof value === 'object') return Object.values(value).some((item) => containsExactReference(item, target));
  return false;
};
const toHistoricalPayload = (record, fy) => {
  const items = record.items.map((item) => ({
    serialNumber: item.serialNumber || '',
    itemName: item.description,
    itemDescription: item.description,
    quantity: item.quantity,
    deliveredQty: item.deliveredQuantity,
    balanceQty: item.balanceQuantity,
    unitPrice: item.unitPrice,
    amount: item.amount,
    poBalanceQuantityPrice: item.poBalanceQuantityPrice,
    unit: '-',
    gst: null
  }));
  const total = sumAmount(record.items);
  return {
    isLegacy: true,
    isHistorical: true,
    recordType: 'Historical',
    status: 'Archived (Pre-ERP)',
    dataSource: 'Excel Import',
    fyLabel: fy.fyLabel,
    fyCode: fy.fyCode,
    poDetails: {
      customerPoNumber: record.poNumber,
      customerPoDate: record.poDate,
      poStatus: 'Archived (Pre-ERP)',
      recordType: 'Historical',
      dataSource: 'Excel Import',
      poBalanceValue: record.poBalanceValue
    },
    customerDetails: { customerName: record.customerName, companyName: record.customerName },
    companyDetails: {},
    items,
    totals: { subtotal: total, taxableAmount: total, grandTotal: total, totalGST: null },
    amountInWords: record.amountInWords || '',
    amountINR: total,
    currency: 'INR'
  };
};
const toLivePayload = (payload) => ({
  ...payload,
  recordType: 'Live',
  dataSource: 'ERP',
  isLegacy: false,
  isHistorical: false
});
const headerValues = (record, payload, user, createToken = null) => {
  const poDate = payload.poDetails?.customerPoDate || record.poDate || record.date;
  const fy = financialYear(poDate);
  return [
    String(payload.poDetails?.customerPoNumber || record.poNumber || record.reference).trim(),
    poDate,
    String(payload.customerDetails?.customerName || payload.customerDetails?.companyName || record.customerName || record.company || 'Unknown Customer').trim(),
    payload.recordType || 'Live',
    payload.poDetails?.poStatus || record.status || 'Received',
    payload.dataSource || 'ERP',
    payload.fyLabel || fy.fyLabel,
    payload.fyCode || fy.fyCode,
    JSON.stringify({ ...payload, items: undefined }),
    String(user?.id || user?.email || ''), createToken
  ];
};
const insertHeaderAndItems = async (client, { record, payload, user, createToken = null }) => {
  const values = headerValues(record, payload, user, createToken);
  const result = await client.query(
    `INSERT INTO customer_purchase_orders
       (po_number,po_date,customer_name,record_type,status,data_source,fy_label,fy_code,header_data,created_by,create_token)
     VALUES ($1,$2::date,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
     RETURNING id`, values
  );
  const poId = result.rows[0].id;
  for (let index = 0; index < record.items.length; index += 1) {
    const item = record.items[index];
    const itemData = payload.items[index];
    await client.query(
      `INSERT INTO customer_purchase_order_items
         (customer_po_id,line_number,item_data,serial_number,description,quantity,delivered_quantity,balance_quantity,unit_price,amount,po_balance_quantity_price)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [poId, index + 1, JSON.stringify(itemData), item.serialNumber || '', item.description,
        item.quantity, item.deliveredQuantity, item.balanceQuantity, item.unitPrice, item.amount,
        item.poBalanceQuantityPrice ?? null]
    );
  }
  await client.query(
    `INSERT INTO erp_audit_log
       (user_id,email,role,module,record_id,record_label,action,reason,before_values,after_values)
     VALUES ($1,$2,$3,'Customer Purchase Orders',$4,$4,$5,$6,NULL,$7::jsonb)`,
    [user?.id || 'unknown', user?.email || '', user?.role || '', values[0],
      payload.recordType === 'Historical' ? 'CUSTOMER PURCHASE ORDER HISTORICAL EXCEL IMPORTED' : 'CUSTOMER PURCHASE ORDER CREATED',
      payload.dataSource || 'ERP', JSON.stringify(safeAuditValues(payload))]
  );
  return poId;
};
const normalizeText = (value) => String(value ?? '').trim().toLocaleLowerCase();
const normalizeNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(8) : '';
};
const sameItem = (stored, incoming) => normalizeText(stored?.description || stored?.itemName || stored?.itemDescription) === normalizeText(incoming.description) &&
  normalizeNumber(stored?.quantity) === normalizeNumber(incoming.quantity) &&
  normalizeNumber(stored?.deliveredQuantity ?? stored?.deliveredQty) === normalizeNumber(incoming.deliveredQuantity) &&
  normalizeNumber(stored?.balanceQuantity ?? stored?.balanceQty) === normalizeNumber(incoming.balanceQuantity) &&
  normalizeNumber(stored?.unitPrice) === normalizeNumber(incoming.unitPrice) &&
  normalizeNumber(stored?.amount) === normalizeNumber(incoming.amount);
const insertItem = async (client, { poId, lineNumber, item, itemData }) => {
  await client.query(
    `INSERT INTO customer_purchase_order_items
       (customer_po_id,line_number,item_data,serial_number,description,quantity,delivered_quantity,balance_quantity,unit_price,amount,po_balance_quantity_price)
     VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [poId, lineNumber, JSON.stringify(itemData), item.serialNumber || '', item.description,
      item.quantity, item.deliveredQuantity, item.balanceQuantity, item.unitPrice, item.amount,
      item.poBalanceQuantityPrice ?? null]
  );
};
const getRecord = async (queryable, poNumber) => {
  const header = await queryable.query('SELECT * FROM customer_purchase_orders WHERE lower(po_number)=lower($1) AND deleted_at IS NULL', [poNumber]);
  if (!header.rowCount) return null;
  const row = header.rows[0];
  const items = await queryable.query('SELECT item_data FROM customer_purchase_order_items WHERE customer_po_id=$1 ORDER BY line_number', [row.id]);
  const payload = { ...row.header_data, items: items.rows.map((item) => item.item_data) };
  const attachments = await listCustomerPoAttachments(queryable, row.id);
  const total = Number(payload.totals?.grandTotal ?? payload.totals?.subtotal ?? 0);
  return {
    id: row.id,
    version: Number(row.version || 1),
    date: dateString(row.po_date),
    reference: row.po_number,
    poNumber: row.po_number,
    customerName: row.customer_name,
    projectId: payload.poDetails?.projectId || '-',
    quotationRef: payload.poDetails?.quotationRef || '-',
    company: payload.customerDetails?.companyName || row.customer_name,
    dueDate: payload.poDetails?.deliveryDueDate || '-',
    total: `${payload.currency || 'INR'} ${total.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    amountINR: payload.amountINR ?? total,
    status: row.status,
    recordType: row.record_type,
    dataSource: row.data_source,
    isLegacy: row.record_type === 'Historical',
    fyLabel: row.fy_label,
    fyCode: row.fy_code,
    attachments,
    payload
  };
};
const getAllRecords = async () => {
  const result = await getPool().query(
    `SELECT header.*,
            COALESCE(jsonb_agg(item.item_data ORDER BY item.line_number) FILTER (WHERE item.id IS NOT NULL), '[]'::jsonb) AS items
     FROM customer_purchase_orders header
     LEFT JOIN customer_purchase_order_items item ON item.customer_po_id=header.id
     WHERE header.deleted_at IS NULL
     GROUP BY header.id ORDER BY header.po_date DESC,header.id DESC`
  );
  return result.rows.map((row) => {
    const payload = { ...row.header_data, items: row.items };
    const total = Number(payload.totals?.grandTotal ?? payload.totals?.subtotal ?? 0);
    return {
      id: row.id, version: Number(row.version || 1), date: dateString(row.po_date), reference: row.po_number, poNumber: row.po_number,
      customerName: row.customer_name, projectId: payload.poDetails?.projectId || '-',
      quotationRef: payload.poDetails?.quotationRef || '-',
      company: payload.customerDetails?.companyName || row.customer_name,
      dueDate: payload.poDetails?.deliveryDueDate || '-',
      total: `${payload.currency || 'INR'} ${total.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      amountINR: payload.amountINR ?? total, status: row.status, recordType: row.record_type,
      dataSource: row.data_source, isLegacy: row.record_type === 'Historical',
      fyLabel: row.fy_label, fyCode: row.fy_code, payload
    };
  });
};

router.get('/', async (_req, res, next) => {
  try {
    res.json({ records: await getAllRecords() });
  } catch (error) { next(error); }
});

router.get('/:poNumber/attachments', async (req, res) => {
  const customerPo = await findActiveCustomerPo(getPool(), req.params.poNumber);
  res.json({ attachments: await listCustomerPoAttachments(getPool(), customerPo.id) });
});

router.post('/:poNumber/attachments', receiveCustomerPoFile, async (req, res) => {
  const file = req.file;
  const { fileName, mimeType } = validateCustomerPoAttachment(file);
  const attachmentId = randomUUID();
  const fileId = randomUUID();
  const uploadedBy = String(req.user?.username || req.user?.email || req.user?.id || 'unknown').slice(0, 160);
  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const customerPo = await findActiveCustomerPo(client, req.params.poNumber, { forUpdate: true });
    await client.query(
      `INSERT INTO file_blobs
         (id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,'customer-po',$5::jsonb,$6,$7,$8,now(),now())`,
      [fileId, fileName, mimeType, file.size,
        JSON.stringify({ customerPoId: String(customerPo.id), attachmentId }), file.buffer, checksum, uploadedBy]
    );
    const saved = await client.query(
      `INSERT INTO customer_purchase_order_attachments
         (id,customer_po_id,file_id,original_file_name,mime_type,file_size,uploaded_by)
       VALUES($1,$2,$3,$4,$5,$6,$7)
       RETURNING id,original_file_name,mime_type,file_size,uploaded_by,uploaded_at`,
      [attachmentId, customerPo.id, fileId, fileName, mimeType, file.size, uploadedBy]
    );
    await auditCustomerPoAttachment(client, req, customerPo.po_number, fileName, 'UPLOAD', {
      attachmentId, mimeType, sizeBytes: file.size
    });
    await client.query('COMMIT');
    res.status(201).json({ attachment: customerPoAttachmentView(saved.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

router.get('/:poNumber/attachments/:attachmentId/content', async (req, res) => {
  const result = await getPool().query(
    `SELECT file.file_name,file.mime_type,file.size_bytes,file.content,file.checksum_sha256
     FROM customer_purchase_order_attachments attachment
     JOIN customer_purchase_orders customer_po ON customer_po.id=attachment.customer_po_id
     JOIN file_blobs file ON file.id=attachment.file_id
     WHERE lower(customer_po.po_number)=lower($1) AND customer_po.deleted_at IS NULL
       AND attachment.id=$2 AND attachment.deleted_at IS NULL AND file.scope='customer-po'`,
    [req.params.poNumber, req.params.attachmentId]
  );
  if (!result.rowCount) throw notFound('Customer PO attachment not found.');
  const file = result.rows[0];
  const content = Buffer.from(file.content);
  if (content.length !== Number(file.size_bytes) ||
      createHash('sha256').update(content).digest('hex') !== String(file.checksum_sha256 || '')) {
    throw Object.assign(new Error('Stored Customer PO attachment failed its integrity check.'), { status: 409 });
  }
  const fileName = safeCustomerPoFileName(file.file_name);
  const inline = file.mime_type === 'application/pdf' || file.mime_type.startsWith('image/');
  res.set({
    'Content-Type': file.mime_type,
    'Content-Length': String(content.length),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${fileName.replace(/["\\;]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.send(content);
});

router.delete('/:poNumber/attachments/:attachmentId', async (req, res) => {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const customerPo = await findActiveCustomerPo(client, req.params.poNumber, { forUpdate: true });
    const deleted = await client.query(
      `UPDATE customer_purchase_order_attachments
       SET deleted_at=now(),deleted_by=$3
       WHERE id=$1 AND customer_po_id=$2 AND deleted_at IS NULL
       RETURNING id,original_file_name,mime_type,file_size,uploaded_by,uploaded_at`,
      [req.params.attachmentId, customerPo.id, String(req.user?.username || req.user?.email || req.user?.id || 'unknown').slice(0, 160)]
    );
    if (!deleted.rowCount) throw notFound('Customer PO attachment not found.');
    await auditCustomerPoAttachment(client, req, customerPo.po_number, deleted.rows[0].original_file_name, 'DELETE', {
      attachmentId: deleted.rows[0].id,
      mimeType: deleted.rows[0].mime_type,
      sizeBytes: Number(deleted.rows[0].file_size)
    });
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

router.post('/next-number', async (_req, res, next) => {
  const now = new Date();
  const fy = financialYear(now);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('customer-po-sequence:' || $1))", [String(fy.startYear)]);
    const current = await client.query('SELECT last_number FROM customer_po_sequences WHERE fy_start_year=$1 FOR UPDATE', [fy.startYear]);
    const existing = await client.query(
      `SELECT COALESCE(max(substring(po_number from $2)::bigint),0) AS maximum
       FROM customer_purchase_orders WHERE po_number ~ $1`,
      [`^CPO-${fy.fyCompact}-[0-9]+$`, `CPO-${fy.fyCompact}-`.length + 1]
    );
    const next = Math.max(Number(current.rows[0]?.last_number || 0), Number(existing.rows[0]?.maximum || 0)) + 1;
    await client.query(
      `INSERT INTO customer_po_sequences (fy_start_year,last_number,updated_at) VALUES ($1,$2,now())
       ON CONFLICT (fy_start_year) DO UPDATE SET last_number=EXCLUDED.last_number,updated_at=now()`, [fy.startYear, next]
    );
    await client.query('COMMIT');
    res.json({ poNumber: `CPO-${fy.fyCompact}-${String(next).padStart(4, '0')}` });
  } catch (error) { await client.query('ROLLBACK'); next(error); }
  finally { client.release(); }
});

router.get('/:poNumber', async (req, res, next) => {
  try {
    const record = await getRecord(getPool(), req.params.poNumber);
    if (!record) return res.status(404).json({ error: 'Customer PO not found.' });
    res.json({ record });
  } catch (error) { next(error); }
});

router.post('/import', async (req, res, next) => {
  const records = req.body?.records;
  if (!Array.isArray(records) || records.length === 0) return res.status(400).json({ error: 'At least one grouped Customer PO is required.' });
  if (records.length > 5000) return res.status(413).json({ error: 'Imports are limited to 5,000 PO records.' });
  const pool = getPool();
  const outcomes = [];
  const encountered = new Set();
  for (const record of records) {
    const poNumber = String(record?.poNumber || '').trim();
    const key = poNumber.toLocaleLowerCase();
    if (key && encountered.has(key)) {
      outcomes.push({ poNumber, status: 'duplicate', errors: ['Duplicate PO No in this import request.'] });
      continue;
    }
    if (key) encountered.add(key);
    const errors = validateRecord(record);
    if (errors.length) {
      outcomes.push({ poNumber, status: 'invalid', errors });
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fy = financialYear(record.poDate);
      const payload = toHistoricalPayload(record, fy);
      const existingResult = await client.query(
        'SELECT * FROM customer_purchase_orders WHERE lower(po_number)=lower($1) FOR UPDATE', [poNumber]
      );
      if (existingResult.rowCount) {
        const existingHeader = existingResult.rows[0];
        if (existingHeader.deleted_at) {
          await client.query('ROLLBACK');
          outcomes.push({ poNumber, status: 'review', errors: ['This PO number belongs to a deleted record and is protected from import.'], newItems: 0, skippedItems: 0 });
          continue;
        }
        const headerConflicts = [];
        if (String(existingHeader.customer_name || '').trim().toLocaleLowerCase() !== String(record.customerName || '').trim().toLocaleLowerCase()) {
          headerConflicts.push(`Customer Name differs from existing PO header (${existingHeader.customer_name}).`);
        }
        if (dateString(existingHeader.po_date) !== record.poDate) {
          headerConflicts.push(`PO Date differs from existing PO header (${dateString(existingHeader.po_date)}).`);
        }
        if (headerConflicts.length) {
          await client.query('ROLLBACK');
          outcomes.push({ poNumber, status: 'review', errors: headerConflicts, newItems: 0, skippedItems: 0 });
          continue;
        }

        const existingItemsResult = await client.query(
          'SELECT item_data, line_number FROM customer_purchase_order_items WHERE customer_po_id=$1 ORDER BY line_number FOR UPDATE',
          [existingHeader.id]
        );
        const existingItems = existingItemsResult.rows.map((row) => row.item_data || {});
        let nextLineNumber = existingItemsResult.rows.reduce((next, row) => Math.max(next, Number(row.line_number) + 1), 1);
        const newItems = [];
        let skippedItems = 0;
        for (let index = 0; index < record.items.length; index += 1) {
          const incomingItem = record.items[index];
          if (existingItems.some((item) => sameItem(item, incomingItem)) || newItems.some((item) => sameItem(item.record, incomingItem))) {
            skippedItems += 1;
            continue;
          }
          newItems.push({ record: incomingItem, payload: payload.items[index] });
        }
        for (const item of newItems) {
          await insertItem(client, { poId: existingHeader.id, lineNumber: nextLineNumber++, item: item.record, itemData: item.payload });
        }
        if (newItems.length) {
          const oldHeaderData = existingHeader.header_data || {};
          const oldTotals = oldHeaderData.totals || {};
          const addedAmount = newItems.reduce((total, item) => total + item.record.amount, 0);
          const previousItemAmount = existingItems.reduce((total, item) => total + Number(item.amount || 0), 0);
          const updatedHeaderData = {
            ...oldHeaderData,
            totals: {
              ...oldTotals,
              subtotal: Number(oldTotals.subtotal ?? previousItemAmount) + addedAmount,
              taxableAmount: Number(oldTotals.taxableAmount ?? oldTotals.subtotal ?? previousItemAmount) + addedAmount,
              grandTotal: Number(oldTotals.grandTotal ?? oldTotals.subtotal ?? previousItemAmount) + addedAmount
            },
            amountINR: Number(oldHeaderData.amountINR ?? oldTotals.grandTotal ?? oldTotals.subtotal ?? previousItemAmount) + addedAmount
          };
          await client.query('UPDATE customer_purchase_orders SET header_data=$2::jsonb,updated_at=now() WHERE id=$1', [existingHeader.id, JSON.stringify(updatedHeaderData)]);
          await client.query(
            `INSERT INTO erp_audit_log
               (user_id,email,role,module,record_id,record_label,action,reason,before_values,after_values)
             VALUES ($1,$2,$3,'Customer Purchase Orders',$4,$4,$5,$6,$7::jsonb,$8::jsonb)`,
            [req.user?.id || 'unknown', req.user?.email || '', req.user?.role || '', existingHeader.po_number,
              'CUSTOMER PURCHASE ORDER ITEMS ADDED BY HISTORICAL EXCEL IMPORT',
              `Added ${newItems.length} item row(s); skipped ${skippedItems} identical item row(s).`,
              JSON.stringify(safeAuditValues({ customerName: existingHeader.customer_name, poDate: dateString(existingHeader.po_date) })),
              JSON.stringify(safeAuditValues(newItems.map((item) => item.payload)))]
          );
        }
        await client.query('COMMIT');
        outcomes.push({ poNumber, status: newItems.length ? 'existing_updated' : 'existing_unchanged', newItems: newItems.length, skippedItems,
          message: newItems.length ? `Added ${newItems.length} new item row(s); skipped ${skippedItems} identical item row(s).` : `Skipped ${skippedItems} item row(s) because identical items already exist.` });
      } else {
        const uniqueRecordItems = [];
        const uniquePayloadItems = [];
        let skippedItems = 0;
        for (let index = 0; index < record.items.length; index += 1) {
          if (uniqueRecordItems.some((item) => sameItem(item, record.items[index]))) {
            skippedItems += 1;
            continue;
          }
          uniqueRecordItems.push(record.items[index]);
          uniquePayloadItems.push(payload.items[index]);
        }
        const uniqueRecord = { ...record, items: uniqueRecordItems };
        const uniquePayload = { ...payload, items: uniquePayloadItems };
        const total = sumAmount(uniqueRecordItems);
        uniquePayload.totals = { ...uniquePayload.totals, subtotal: total, taxableAmount: total, grandTotal: total };
        uniquePayload.amountINR = total;
        await insertHeaderAndItems(client, { record: uniqueRecord, payload: uniquePayload, user: req.user });
        await client.query('COMMIT');
        outcomes.push({ poNumber, status: 'imported', newItems: uniqueRecordItems.length, skippedItems,
          message: skippedItems ? `Skipped ${skippedItems} identical item row(s) in the uploaded PO.` : undefined });
      }
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* keep the original database error */ }
      if (error.code === '23505') outcomes.push({ poNumber, status: 'duplicate', errors: ['PO No already exists in PostgreSQL.'] });
      else outcomes.push({ poNumber, status: 'failed', errors: ['Database rejected this PO; its header and item rows were rolled back.'] });
    } finally { client.release(); }
  }
  res.json({ outcomes,
    imported: outcomes.filter((item) => item.status === 'imported').length,
    newHeaders: outcomes.filter((item) => item.status === 'imported').length,
    existingHeaders: outcomes.filter((item) => item.status === 'existing_updated').length,
    newItems: outcomes.reduce((total, item) => total + Number(item.newItems || 0), 0),
    skippedItems: outcomes.reduce((total, item) => total + Number(item.skippedItems || 0), 0),
    conflicts: outcomes.filter((item) => item.status === 'review').length,
    invalid: outcomes.filter((item) => item.status === 'invalid').length,
    duplicates: outcomes.filter((item) => item.status === 'duplicate').length,
    failed: outcomes.filter((item) => ['invalid', 'failed', 'review'].includes(item.status)).length });
});

router.post('/', async (req, res, next) => {
  const record = req.body?.record;
  const payload = toLivePayload(record?.payload || {});
  const items = Array.isArray(payload.items) ? payload.items : [];
  const normalized = {
    poNumber: record?.reference || payload.poDetails?.customerPoNumber,
    poDate: payload.poDetails?.customerPoDate || record?.date,
    customerName: payload.customerDetails?.customerName || payload.customerDetails?.companyName || record?.company,
    items: items.map((item) => ({
      serialNumber: item.serialNumber || '', description: item.itemName || item.itemDescription || '',
      quantity: Number(item.quantity), deliveredQuantity: Number(item.deliveredQty || 0),
      balanceQuantity: Number(item.balanceQty ?? Math.max(0, Number(item.quantity) - Number(item.deliveredQty || 0))),
      unitPrice: Number(item.unitPrice), amount: Number(item.amount),
      dueDate: item.dueDate,
      poBalanceQuantityPrice: item.poBalanceQuantityPrice == null ? null : Number(item.poBalanceQuantityPrice)
    }))
  };
  const errors = validateRecord(normalized);
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  const createToken = String(req.body?.createToken || '').trim();
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(createToken)) return res.status(400).json({ error: 'A valid idempotency token is required.' });
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const priorToken = await client.query('SELECT po_number,deleted_at FROM customer_purchase_orders WHERE create_token=$1 FOR UPDATE', [createToken]);
    if (priorToken.rowCount) {
      if (priorToken.rows[0].deleted_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This create request belongs to a deleted Customer PO.' }); }
      const existing = await getRecord(client, priorToken.rows[0].po_number);
      await client.query('COMMIT');
      return res.json({ record: existing, duplicate: true });
    }
    const livePayload = { ...payload, items: payload.items };
    await validateCustomerPOReferences(client, livePayload);
    const id = await insertHeaderAndItems(client, { record: normalized, payload: livePayload, user: req.user, createToken });
    await client.query('COMMIT');
    const created = await getRecord(getPool(), normalized.poNumber);
    res.status(201).json({ record: created, id, duplicate: false });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') return res.status(409).json({ error: `Customer PO ${normalized.poNumber} already exists.` });
    next(error);
  } finally { client.release(); }
});

router.put('/:poNumber', async (req, res, next) => {
  const record = req.body?.record || {};
  const payload = toLivePayload(record?.payload || {});
  const poNumber = String(record?.reference || payload.poDetails?.customerPoNumber || '').trim();
  if (poNumber.toLowerCase() !== String(req.params.poNumber || '').trim().toLowerCase()) return res.status(400).json({ error: 'Customer PO number cannot be changed during edit.' });
  const items = Array.isArray(payload.items) ? payload.items : [];
  const normalized = {
    poNumber, poDate: payload.poDetails?.customerPoDate || record?.date,
    customerName: payload.customerDetails?.customerName || payload.customerDetails?.companyName || record?.company,
    items: items.map((item) => ({
      serialNumber: item.serialNumber || '', description: item.itemName || item.itemDescription || '',
      quantity: Number(item.quantity), deliveredQuantity: Number(item.deliveredQty || 0),
      balanceQuantity: Number(item.balanceQty ?? Math.max(0, Number(item.quantity) - Number(item.deliveredQty || 0))),
      unitPrice: Number(item.unitPrice), amount: Number(item.amount),
      dueDate: item.dueDate,
      poBalanceQuantityPrice: item.poBalanceQuantityPrice == null ? null : Number(item.poBalanceQuantityPrice)
    }))
  };
  const errors = validateRecord(normalized);
  const version = Number(req.body?.version);
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  if (!Number.isInteger(version) || version < 1) return res.status(400).json({ error: 'The PostgreSQL version last read is required.' });
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM customer_purchase_orders WHERE lower(po_number)=lower($1) AND deleted_at IS NULL FOR UPDATE', [poNumber]);
    if (!current.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Customer PO not found.' }); }
    if (Number(current.rows[0].version) !== version) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Customer PO changed on the server. Reload before editing.', current: await getRecord(getPool(), poNumber) }); }
    await validateCustomerPOReferences(client, payload, { allowConvertedQuotation: true });
    const values = headerValues(normalized, payload, req.user);
    await client.query(
      `UPDATE customer_purchase_orders SET po_date=$2::date,customer_name=$3,record_type=$4,status=$5,data_source=$6,fy_label=$7,fy_code=$8,header_data=$9::jsonb,version=version+1,updated_at=now()
       WHERE id=$1 AND version=$10`,
      [current.rows[0].id, values[1], values[2], values[3], values[4], values[5], values[6], values[7], values[8], version]
    );
    await client.query('DELETE FROM customer_purchase_order_items WHERE customer_po_id=$1', [current.rows[0].id]);
    for (let index = 0; index < normalized.items.length; index += 1) {
      await insertItem(client, { poId: current.rows[0].id, lineNumber: index + 1, item: normalized.items[index], itemData: payload.items[index] });
    }
    await client.query(
      `INSERT INTO erp_audit_log (user_id,email,role,module,record_id,record_label,action,before_values,after_values)
       VALUES ($1,$2,$3,'Customer Purchase Orders',$4,$4,'UPDATE',$5::jsonb,$6::jsonb)`,
      [req.user.id, req.user.email, req.user.role, poNumber, JSON.stringify(safeAuditValues(current.rows[0].header_data)), JSON.stringify(safeAuditValues(payload))]
    );
    await client.query('COMMIT');
    res.json({ record: await getRecord(getPool(), poNumber) });
  } catch (error) { await client.query('ROLLBACK'); next(error); }
  finally { client.release(); }
});

router.delete('/:poNumber', requireAdmin, async (req, res, next) => {
    const poNumber = String(req.params.poNumber || '').trim();
    const version = Number(req.body?.version);
    if (!Number.isInteger(version) || version < 1) return res.status(400).json({ error: 'The PostgreSQL version last read is required.' });
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const current = await client.query('SELECT * FROM customer_purchase_orders WHERE lower(po_number)=lower($1) AND deleted_at IS NULL FOR UPDATE', [poNumber]);
      if (!current.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Customer PO not found.' }); }
      if (Number(current.rows[0].version) !== version) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Customer PO changed on the server. Reload before deleting.' }); }
      const referencePattern = `%${poNumber}%`;
      const [salesOrders, deliveries, invoices, jobCards, linkedRecords] = await Promise.all([
        client.query('SELECT 1 FROM sales_orders WHERE lower(customer_po_number)=lower($1) AND deleted_at IS NULL LIMIT 1', [poNumber]),
        client.query('SELECT 1 FROM delivery_challans WHERE payload::text LIKE $1 AND deleted_at IS NULL LIMIT 1', [referencePattern]),
        client.query('SELECT 1 FROM customer_invoices WHERE payload::text LIKE $1 AND deleted_at IS NULL LIMIT 1', [referencePattern]),
        client.query('SELECT 1 FROM job_cards WHERE lower(customer_po_number)=lower($1) AND deleted_at IS NULL LIMIT 1', [poNumber]),
        client.query('SELECT data FROM module_records')
      ]);
      const isReferenced = salesOrders.rowCount || deliveries.rowCount || invoices.rowCount || jobCards.rowCount || linkedRecords.rows.some((row) => containsExactReference(row.data, poNumber));
      if (isReferenced) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Customer PO is referenced by another ERP record and cannot be moved to the Recycle Bin.' }); }
      const reason = String(req.body?.reason || '').trim();
      await client.query('UPDATE customer_purchase_orders SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_at=now() WHERE id=$1', [current.rows[0].id, req.user.email, reason]);
      await client.query(
        `INSERT INTO erp_audit_log (user_id,email,role,module,record_id,record_label,action,reason,before_values)
         VALUES ($1,$2,$3,'Customer Purchase Orders',$4,$4,'SOFT_DELETE',$5,$6::jsonb)`,
        [req.user.id, req.user.email, req.user.role, poNumber, reason, JSON.stringify(safeAuditValues(current.rows[0].header_data))]
      );
      await client.query('COMMIT');
      res.json({ deleted: poNumber, version: version + 1 });
    } catch (error) { await client.query('ROLLBACK'); next(error); }
    finally { client.release(); }
});

export default router;

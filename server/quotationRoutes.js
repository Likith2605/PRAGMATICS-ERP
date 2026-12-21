import express from 'express';
import { randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { requireAdmin, requireDepartmentPermission, safeAuditValues } from './auth.js';
import { amountInWords, convertToINR, isSupportedCurrencyCode, money } from '../src/utils/currency.js';
import { calculateTotals } from '../src/utils/calculations.js';
import { validateQuantityTiers } from '../src/utils/quotationPricing.js';
import { normalizeQuotationItems } from '../src/utils/quotationItems.js';
import { validateQuotationTemplate } from './quotationTemplateValidation.js';

const router = express.Router();
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const conflict = (message, current = null) => Object.assign(new Error(message), { status: 409, current });
const isIsoDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};
const validRecord = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw badRequest('Quotation data is required.');
  const details = payload.quotationDetails || {};
  const customer = payload.customerDetails || {};
  const number = String(details.quotationNumber || '').trim();
  if (!/^[A-Za-z0-9._/-]{1,80}$/.test(number)) throw badRequest('A valid quotation number is required.');
  if (!String(customer.customerName || customer.companyName || '').trim()) throw badRequest('Customer name is required.');
  if (!isIsoDate(details.quotationDate)) throw badRequest('Quotation date must use YYYY-MM-DD format.');
  const validUntil = String(details.validUntil || '').trim();
  if (validUntil && !isIsoDate(validUntil)) throw badRequest('Valid Until must use YYYY-MM-DD format.');
  if (validUntil && validUntil < String(details.quotationDate)) throw badRequest('Valid Until cannot be earlier than the Quotation Date.');
  if (!Array.isArray(payload.items) || payload.items.length === 0) throw badRequest('At least one quotation item is required.');
  for (const [itemIndex, item] of payload.items.entries()) {
    for (const [subIndex, subPart] of (Array.isArray(item?.subParts) ? item.subParts : []).entries()) {
      const mode = String(subPart?.entryMode || (subPart?.isManual ? 'manual' : '')).toLowerCase();
      if (mode === 'manual') {
        if (!String(subPart.subPartName || '').trim()) throw badRequest(`Quotation item ${itemIndex + 1}, sub-part ${subIndex + 1}: manual sub-part name is required.`);
        if (!(Number(subPart.quantity) > 0)) throw badRequest(`Quotation item ${itemIndex + 1}, sub-part ${subIndex + 1}: quantity must be greater than zero.`);
        if (subPart.inventoryItemCode || subPart.inventoryItemId) throw badRequest(`Quotation item ${itemIndex + 1}, sub-part ${subIndex + 1}: manual sub-parts cannot reference Inventory Item Master.`);
      } else if (mode === 'inventory') {
        if (!String(subPart.inventoryItemCode || '').trim()) throw badRequest(`Quotation item ${itemIndex + 1}, sub-part ${subIndex + 1}: an Inventory Item Master item is required.`);
        if (!(Number(subPart.quantity) > 0)) throw badRequest(`Quotation item ${itemIndex + 1}, sub-part ${subIndex + 1}: quantity must be greater than zero.`);
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(payload)) > 5 * 1024 * 1024) throw Object.assign(new Error('Quotation exceeds the record size limit.'), { status: 413 });
  return number;
};
const versionOf = (value) => Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const sum = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const dateColumnValue = (value) => {
  if (!value) return '';
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  return String(value).slice(0, 10);
};
const templateIdOf = (payload) => String(payload?.quotationDetails?.quotationTemplate || 'standard_part');
const normalizeQuotationPayload = (payload, templateConfig = null, templateVersion = null) => {
  const details = payload.quotationDetails || {};
  const template = String(details.quotationTemplate || 'standard_part');
  const snapshot = templateConfig || details.templateSnapshot || payload.templateSnapshot || null;
  return {
    ...payload,
    quotationDetails: {
      ...details,
      quotationTemplate: template,
      ...(snapshot ? { templateSnapshot: snapshot } : {}),
      ...(templateVersion ? { templateVersion } : {})
    },
    items: normalizeQuotationItems(payload.items, template)
  };
};
const prepareQuantityBasedPayload = (payload, config) => {
  if (config?.templateType !== 'quantity_based') return payload;
  const tierError = validateQuantityTiers(config.quantityTiers);
  if (tierError) throw badRequest(tierError);
  const items = payload.items.map((item, index) => {
    for (const column of config.columns.filter((field) => field.required && !['itemName', 'unitPrice', 'amount', 'quantity', 'selectedTier'].includes(field.id))) {
      if (!String(item?.[column.id] ?? '').trim()) throw badRequest(`Quotation item ${index + 1}: ${column.label} is required.`);
    }
    if (config.display?.tax !== false) {
      const gst = Number(item.gst);
      if (!Number.isFinite(gst) || gst < 0 || gst > 100) {
        throw badRequest(`Quotation item ${index + 1}: GST must be between 0 and 100.`);
      }
    }
    const tierPrices = item?.tierPrices && typeof item.tierPrices === 'object' ? item.tierPrices : {};
    for (const tier of config.quantityTiers) {
      const price = Number(tierPrices[tier.id]);
      if (!Number.isFinite(price) || price < 0) {
        throw badRequest(`Quotation item ${index + 1}: a valid unit price is required for ${tier.label}.`);
      }
    }
    return {
      ...item,
      quantity: '',
      unitPrice: '',
      amount: 0,
      gstAmount: 0,
      tierPrices
    };
  });
  const details = payload.quotationDetails || {};
  return { ...payload, items, totals: { subtotal: 0, discount: 0, taxableAmount: 0, totalGST: 0, cgst: 0, sgst: 0, igst: 0, taxMode: details.taxMode || 'intra', grandTotal: 0 } };
};
const templateDto = (row) => ({
  id: row.id,
  name: row.name,
  label: row.name,
  description: row.description,
  templateType: row.template_type,
  config: row.config,
  version: Number(row.version),
  active: Boolean(row.is_active),
  builtIn: Boolean(row.is_builtin),
  createdAt: row.created_at,
  updatedAt: row.updated_at
});
const templateIdFromName = (name) =>
  `${String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'quotation'}_${randomUUID().slice(0, 8)}`;
const hasAdminAccess = (user) => user?.roleKey === 'admin' || user?.role === 'Administrator';
const getTemplate = async (id, includeInactive = false) => {
  const result = await getPool().query(
    `SELECT * FROM quotation_templates WHERE id=$1${includeInactive ? '' : ' AND is_active=true'}`,
    [id]
  );
  return result.rows[0] || null;
};
const makeHistory = (row) => {
  const storedPayload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
  const templateId = row.template_id || templateIdOf(storedPayload);
  const storedDetails = storedPayload.quotationDetails || {};
  const payload = normalizeQuotationPayload({
    ...storedPayload,
    quotationDetails: {
      ...storedDetails,
      quotationTemplate: templateId,
      validUntil: dateColumnValue(row.valid_until) || String(storedDetails.validUntil || '')
    }
  }, row.template_snapshot || storedPayload.quotationDetails?.templateSnapshot || null, Number(row.template_version) || null);
  return {
    date: String(row.quotation_date).slice(0, 10),
    reference: row.quotation_number,
    projectId: row.project_id,
    company: row.company_name || row.customer_name || '-',
    total: money(sum(row.grand_total), row.currency),
    currency: row.currency,
    amountINR: convertToINR(sum(row.grand_total), row.currency, payload.quotationDetails?.exchangeRate),
    balanceStatus: row.balance_status,
    version: Number(row.version),
    payload: { ...payload, recordVersion: Number(row.version) }
  };
};
const audit = (client, req, { number, action, before = null, after = null, reason = '' }) => client.query(
  `INSERT INTO erp_audit_log (user_id,email,role,module,record_id,record_label,action,reason,before_values,after_values)
   VALUES ($1,$2,$3,'quotations',$4,$4,$5,$6,$7::jsonb,$8::jsonb)`,
  [req.user.id, req.user.email, req.user.role, number, action, reason,
    before == null ? null : JSON.stringify(safeAuditValues(before)),
    after == null ? null : JSON.stringify(safeAuditValues(after))]
);
const insertItems = async (client, number, items) => {
  for (const [index, item] of items.entries()) {
    await client.query(
      `INSERT INTO quotation_items (quotation_number,line_number,item_name,item_part_number,quantity,unit_price,line_amount,payload,tier_prices)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)`,
      [number, index + 1, String(item?.itemName || ''), String(item?.partNumber || ''), sum(item?.quantity),
        sum(item?.unitPrice), sum(item?.amount ?? item?.lineAmount), JSON.stringify(item), JSON.stringify(item?.tierPrices || {})]
    );
  }
};
const saveColumns = (payload, user) => {
  const details = payload.quotationDetails || {};
  const customer = payload.customerDetails || {};
  return [String(details.projectId || ''), String(customer.customerName || customer.companyName),
    String(customer.companyName || ''), String(details.quotationDate), String(details.currency || 'INR'),
    sum(payload.totals?.grandTotal), String(payload.balanceStatus || 'Pending'), JSON.stringify(payload), user,
    String(details.quotationTemplate || 'standard_part'), Number(details.templateVersion) || 1,
    JSON.stringify(details.templateSnapshot || {}), String(details.validUntil || '') || null];
};

router.get('/templates', async (req, res) => {
  const result = await getPool().query(
    `SELECT * FROM quotation_templates ${hasAdminAccess(req.user) ? '' : 'WHERE is_active=true'} ORDER BY is_builtin DESC,name`
  );
  res.json({ templates: result.rows.map(templateDto) });
});

router.get('/templates/:id', async (req, res) => {
  const template = await getTemplate(String(req.params.id || ''), hasAdminAccess(req.user));
  if (!template) return res.status(404).json({ error: 'Quotation template not found.' });
  res.json({ template: templateDto(template) });
});

router.post('/templates', requireAdmin, async (req, res) => {
  const definition = validateQuotationTemplate(req.body || {});
  const id = templateIdFromName(definition.name);
  const result = await getPool().query(
    `INSERT INTO quotation_templates (id,name,description,template_type,config,version,is_active,is_builtin,created_by,updated_by)
     VALUES ($1,$2,$3,$4,$5::jsonb,1,true,false,$6,$6) RETURNING *`,
    [id, definition.name, definition.description, definition.templateType, JSON.stringify(definition.config), req.user.email]
  );
  res.status(201).json({ template: templateDto(result.rows[0]) });
});

router.put('/templates/:id', requireAdmin, async (req, res) => {
  const id = String(req.params.id || '');
  const version = versionOf(req.body?.version);
  if (!version) throw badRequest('The current template version is required.');
  const current = await getTemplate(id, true);
  if (!current) throw Object.assign(new Error('Quotation template not found.'), { status: 404 });
  if (Number(current.version) !== version) throw conflict('Template changed on the server. Reload it before editing.', templateDto(current));

  const definition = validateQuotationTemplate(req.body || {});
  if (definition.templateType !== current.template_type) throw badRequest('A template type cannot be changed after creation; duplicate it to create another type.');
  if (current.is_builtin && ['standard_part', 'machine_equipment'].includes(id)) {
    const signature = (columns) => columns.map(({ id: columnId, label, type, secondary, main }) => ({ id: columnId, label, type, secondary: Boolean(secondary), main: Boolean(main) }));
    if (JSON.stringify(signature(definition.config.columns)) !== JSON.stringify(signature(current.config.columns))) {
      throw badRequest('The existing quotation column layout is protected. Duplicate this template to create a different layout.');
    }
  }

  const result = await getPool().query(
    `UPDATE quotation_templates SET name=$2,description=$3,config=$4::jsonb,version=version+1,updated_by=$5,updated_at=now()
     WHERE id=$1 AND version=$6 RETURNING *`,
    [id, definition.name, definition.description, JSON.stringify(definition.config), req.user.email, version]
  );
  if (!result.rowCount) throw conflict('Template changed on the server. Reload it before editing.', templateDto(current));
  res.json({ template: templateDto(result.rows[0]) });
});

router.post('/templates/:id/duplicate', requireAdmin, async (req, res) => {
  const source = await getTemplate(String(req.params.id || ''), true);
  if (!source) throw Object.assign(new Error('Quotation template not found.'), { status: 404 });
  const name = String(req.body?.name || `${source.name} Copy`).trim();
  const definition = validateQuotationTemplate({
    name,
    description: source.description,
    templateType: source.template_type,
    config: source.config
  });
  const id = templateIdFromName(definition.name);
  const result = await getPool().query(
    `INSERT INTO quotation_templates (id,name,description,template_type,config,version,is_active,is_builtin,created_by,updated_by)
     VALUES ($1,$2,$3,$4,$5::jsonb,1,false,false,$6,$6) RETURNING *`,
    [id, definition.name, definition.description, definition.templateType, JSON.stringify(definition.config), req.user.email]
  );
  res.status(201).json({ template: templateDto(result.rows[0]) });
});

router.patch('/templates/:id/status', requireAdmin, async (req, res) => {
  const id = String(req.params.id || '');
  const version = versionOf(req.body?.version);
  if (!version || typeof req.body?.active !== 'boolean') throw badRequest('A current template version and active state are required.');
  if (id === 'standard_part' && req.body.active === false) throw badRequest('The existing Standard Quotation template cannot be deactivated.');
  const result = await getPool().query(
    `UPDATE quotation_templates SET is_active=$2,version=version+1,updated_by=$3,updated_at=now()
     WHERE id=$1 AND version=$4 RETURNING *`,
    [id, req.body.active, req.user.email, version]
  );
  if (!result.rowCount) {
    const current = await getTemplate(id, true);
    if (!current) throw Object.assign(new Error('Quotation template not found.'), { status: 404 });
    throw conflict('Template changed on the server. Reload it before changing status.', templateDto(current));
  }
  res.json({ template: templateDto(result.rows[0]) });
});

router.post('/next-number', async (_req, res) => {
  const year = new Date().getFullYear();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('quotation-sequence:' || $1))", [String(year)]);
    const stored = await client.query('SELECT last_number FROM quotation_sequences WHERE sequence_year=$1 FOR UPDATE', [year]);
    const pattern = `QT${year}%`;
    const existing = await client.query(
      `SELECT COALESCE(max(substring(quotation_number from 7)::bigint),0) AS maximum
       FROM quotations WHERE quotation_number LIKE $1 AND quotation_number ~ $2`,
      [pattern, `^QT${year}[0-9]+$`]
    );
    const next = Math.max(Number(stored.rows[0]?.last_number || 0), Number(existing.rows[0]?.maximum || 0)) + 1;
    await client.query(
      `INSERT INTO quotation_sequences (sequence_year,last_number,updated_at) VALUES ($1,$2,now())
       ON CONFLICT (sequence_year) DO UPDATE SET last_number=EXCLUDED.last_number,updated_at=now()`, [year, next]
    );
    await client.query('COMMIT');
    res.json({ quotationNumber: `QT${year}${String(next).padStart(2, '0')}` });
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
});

router.get('/', async (_req, res) => {
  const result = await getPool().query('SELECT * FROM quotations WHERE deleted_at IS NULL ORDER BY quotation_date DESC, quotation_number DESC');
  res.json({ records: result.rows.map(makeHistory) });
});

router.get('/:number', async (req, res) => {
  const result = await getPool().query('SELECT * FROM quotations WHERE quotation_number=$1 AND deleted_at IS NULL', [String(req.params.number || '')]);
  if (!result.rowCount) return res.status(404).json({ error: 'Quotation not found.' });
  res.json({ record: makeHistory(result.rows[0]) });
});

router.post('/', async (req, res) => {
  const incomingPayload = req.body?.data;
  const number = validRecord(incomingPayload);
  const templateId = templateIdOf(incomingPayload);
  const templateRow = await getTemplate(templateId);
  if (!templateRow) throw badRequest('Select an active quotation template before saving.');
  const currencyCode = String(incomingPayload.quotationDetails?.currency || 'INR').trim().toUpperCase();
  if (!isSupportedCurrencyCode(currencyCode)) throw badRequest(`Unsupported ISO currency code: ${currencyCode}.`);
  const incomingSnapshot = incomingPayload.quotationDetails?.templateSnapshot;
  const effectiveConfig = templateRow.template_type === 'quantity_based' &&
    incomingSnapshot?.templateType === 'quantity_based' &&
    Array.isArray(incomingSnapshot.quantityTiers)
      ? incomingSnapshot
      : templateRow.config;
  let payload = normalizeQuotationPayload(incomingPayload, effectiveConfig, Number(templateRow.version));
  payload = prepareQuantityBasedPayload(payload, effectiveConfig);
  validRecord(payload);
  const token = String(req.body?.createToken || '').trim();
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(token)) throw badRequest('A valid idempotency token is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const priorToken = await client.query('SELECT * FROM quotations WHERE create_token=$1 FOR UPDATE', [token]);
    if (priorToken.rowCount) { await client.query('COMMIT'); return res.json({ record: makeHistory(priorToken.rows[0]), duplicate: true }); }
    await client.query("SELECT pg_advisory_xact_lock(hashtext('quotation:' || $1))", [number]);
    const exists = await client.query('SELECT * FROM quotations WHERE quotation_number=$1 FOR UPDATE', [number]);
    if (exists.rowCount) throw conflict(exists.rows[0].deleted_at ? 'This quotation number belongs to a deleted record and cannot be reused.' : 'This quotation number already exists.', makeHistory(exists.rows[0]));
    const [project, customer, company, date, currency, total, status, json, email, savedTemplateId, templateVersion, templateSnapshot, validUntil] = saveColumns(payload, req.user.email);
    const result = await client.query(
      `INSERT INTO quotations (quotation_number,project_id,customer_name,company_name,quotation_date,currency,grand_total,balance_status,payload,create_token,created_by,updated_by,template_id,template_version,template_snapshot,valid_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$11,$12,$13,$14::jsonb,$15) RETURNING *`,
      [number, project, customer, company, date, currency, total, status, json, token, email, savedTemplateId, templateVersion, templateSnapshot, validUntil]
    );
    await insertItems(client, number, payload.items);
    await audit(client, req, { number, action: 'CREATE', after: payload });
    await client.query('COMMIT');
    res.status(201).json({ record: makeHistory(result.rows[0]), duplicate: false });
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
});

router.put('/:number', requireDepartmentPermission('sales.quotation'), async (req, res) => {
  const number = String(req.params.number || '');
  const incomingPayload = req.body?.data;
  if (validRecord(incomingPayload) !== number) throw badRequest('Quotation number cannot be changed during edit.');
  const version = versionOf(req.body?.version);
  if (!version) throw badRequest('The version last read from PostgreSQL is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM quotations WHERE quotation_number=$1 AND deleted_at IS NULL FOR UPDATE', [number]);
    if (!current.rowCount) throw Object.assign(new Error('Quotation not found.'), { status: 404 });
    const currentRow = current.rows[0];
    if (Number(currentRow.version) !== version) throw conflict('Quotation changed on the server. Reload it before editing.', makeHistory(currentRow));
    const templateId = currentRow.template_id || templateIdOf(currentRow.payload);
    if (templateIdOf(incomingPayload) !== templateId) throw badRequest('The selected quotation template cannot be changed while editing.');
    const incomingTemplateVersion = versionOf(incomingPayload.quotationDetails?.templateVersion);
    let templateVersion = Number(currentRow.template_version) || 1;
    let templateConfig = currentRow.template_snapshot || incomingPayload.quotationDetails?.templateSnapshot || null;
    const incomingSnapshot = incomingPayload.quotationDetails?.templateSnapshot;
    if (String(templateId) === 'quantity_based_pricing' &&
        incomingSnapshot?.templateType === 'quantity_based' &&
        Array.isArray(incomingSnapshot.quantityTiers)) {
      templateConfig = incomingSnapshot;
    } else if (incomingTemplateVersion > templateVersion) {
      const currentTemplate = await getTemplate(templateId);
      if (!currentTemplate || Number(currentTemplate.version) !== incomingTemplateVersion) {
        throw conflict('The selected template version is no longer active. Reload the template before saving.');
      }
      templateVersion = Number(currentTemplate.version);
      templateConfig = currentTemplate.config;
    } else if (!templateConfig) {
      const catalogTemplate = await getTemplate(templateId, true);
      templateConfig = catalogTemplate?.config || incomingPayload.quotationDetails?.templateSnapshot || null;
    }
    if (!templateConfig) throw badRequest('The saved quotation template configuration is unavailable.');
    const validatedTemplate = validateQuotationTemplate({
      name: templateId === 'standard_part' ? 'Standard Quotation' : String(incomingPayload.quotationDetails.templateSnapshot?.name || 'Saved Quotation Template'),
      description: '',
      templateType: templateConfig.templateType,
      config: templateConfig
    });
    const currencyCode = String(incomingPayload.quotationDetails?.currency || 'INR').trim().toUpperCase();
    if (!isSupportedCurrencyCode(currencyCode)) throw badRequest(`Unsupported ISO currency code: ${currencyCode}.`);
    let payload = normalizeQuotationPayload(incomingPayload, validatedTemplate.config, templateVersion);
    payload = prepareQuantityBasedPayload(payload, validatedTemplate.config);
    validRecord(payload);
    const [project, customer, company, date, currency, total, status, json, , savedTemplateId, savedTemplateVersion, templateSnapshot, validUntil] = saveColumns(payload, req.user.email);
    const result = await client.query(
      `UPDATE quotations SET project_id=$2,customer_name=$3,company_name=$4,quotation_date=$5,currency=$6,grand_total=$7,balance_status=$8,payload=$9::jsonb,version=version+1,updated_by=$10,updated_at=now(),template_id=$11,template_version=$12,template_snapshot=$13::jsonb,valid_until=$15
       WHERE quotation_number=$1 AND version=$14 RETURNING *`,
      [number, project, customer, company, date, currency, total, status, json, req.user.email, savedTemplateId, savedTemplateVersion, templateSnapshot, version, validUntil]
    );
    await client.query('DELETE FROM quotation_items WHERE quotation_number=$1', [number]);
    await insertItems(client, number, payload.items);
    await audit(client, req, { number, action: 'UPDATE', before: current.rows[0].payload, after: payload });
    await client.query('COMMIT');
    res.json({ record: makeHistory(result.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
});

router.post('/:number/mark-invoiced', async (req, res) => {
  const number = String(req.params.number || '');
  const version = versionOf(req.body?.version);
  const invoiceNumber = String(req.body?.invoiceNumber || '').trim();
  if (!version || !/^[A-Za-z0-9._/-]{1,80}$/.test(invoiceNumber)) throw badRequest('A current quotation version and valid invoice number are required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM quotations WHERE quotation_number=$1 AND deleted_at IS NULL FOR UPDATE', [number]);
    if (!current.rowCount) throw Object.assign(new Error('Quotation not found.'), { status: 404 });
    if (Number(current.rows[0].version) !== version) throw conflict('Quotation changed on the server. Reload before marking invoiced.', makeHistory(current.rows[0]));
    const before = current.rows[0].payload;
    const payload = { ...before, balanceStatus: `Invoiced (${invoiceNumber})` };
    const result = await client.query(
      `UPDATE quotations SET balance_status=$2,payload=$3::jsonb,version=version+1,updated_by=$4,updated_at=now()
       WHERE quotation_number=$1 AND version=$5 RETURNING *`,
      [number, payload.balanceStatus, JSON.stringify(payload), req.user.email, version]
    );
    await audit(client, req, { number, action: 'MARK_INVOICED', before, after: payload, reason: invoiceNumber });
    await client.query('COMMIT');
    res.json({ record: makeHistory(result.rows[0]) });
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
});

router.delete('/:number', requireAdmin, async (req, res) => {
  const number = String(req.params.number || '');
  const version = versionOf(req.body?.version);
  if (!version) throw badRequest('The version last read from PostgreSQL is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM quotations WHERE quotation_number=$1 AND deleted_at IS NULL FOR UPDATE', [number]);
    if (!current.rowCount) throw Object.assign(new Error('Quotation not found.'), { status: 404 });
    if (Number(current.rows[0].version) !== version) throw conflict('Quotation changed on the server. Reload before deleting.', makeHistory(current.rows[0]));
    const reason = String(req.body?.reason || '').trim();
    const result = await client.query(
      `UPDATE quotations SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_at=now(),updated_by=$2 WHERE quotation_number=$1 RETURNING *`,
      [number, req.user.email, reason]
    );
    await audit(client, req, { number, action: 'SOFT_DELETE', before: current.rows[0].payload, reason });
    await client.query('COMMIT');
    res.json({ deleted: number, version: Number(result.rows[0].version) });
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
});

export default router;

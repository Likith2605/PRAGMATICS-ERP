import express from 'express';
import { createHash } from 'node:crypto';
import { getPool } from './database.js';
import { findChangedContactValidationError } from '../shared/fieldValidation.js';
import { requireAdmin, safeAuditValues } from './auth.js';
import { canAccessStateKey } from '../shared/stateAccess.js';
import { hasPermissionForRole, validateEmployeeAssignments, DEPARTMENT_ROLE_OPTIONS, normalizeDepartment } from './departmentAccess.js';
import { readDepartmentRoleCatalogs, validateEmployeeCatalogAssignments } from './departmentRoleCatalogStore.js';
import { requireCurrentResetEpoch } from './dataResetEpoch.js';

const router = express.Router();
router.use('/state', requireCurrentResetEpoch);
const MAX_RECORD_BYTES = Number(process.env.MAX_ERP_STATE_BYTES || 25 * 1024 * 1024);
// Modules that have moved to per-record storage (/api/records -> module_records)
// are rejected here so exactly ONE authority exists per module.
const moduleOwnedKeys = new Set([
    'inventoryItems', 'stockTransactions', 'productionDispatchRequests',
    'materialArrivals', 'qualityChecks', 'rejectionReports',
    'soMaterialAvailabilityChecks'
]);
const excludedKeys = new Set(['employees','erp_auth','departmentCatalog','roleCatalog','rolePermissions','currentQuotation','quotationHistory','quotationSequence','customerPOHistory','salesOrderHistory','deliveryChallanHistory','customerInvoiceHistory','customerInvoiceSequence','exportInvoiceHistory','exportInvoiceSequence','currentVendorEnquiry','currentVendorQuotation','vendorEnquiries','vendorQuotations','purchaseIndents','storePurchaseRequests','supplierInvoiceHistory','customerAdvanceHistory','supplierAdvanceHistory','companySettings','customerDirectory','customerMaster','vendorMaster','vendorMasterSequence','supplierMaster','machines','customUnits','deletedDefaultUnits','customInventoryCategories','deletedDefaultInventoryCategories','productionRequirements','productionRequirementSequence','productionRequirementsSequence','productionJobCards','jobCards','boms','bomMasterList','debitNotes','debitNoteSequence','materialReceipts','supplierPOHistory','projectRequests','projectRequestSequence','ballooning_projects','ballooning_drawings','ballooning_balloons','ballooning_characteristics','ballooning_inspections','ballooning_approvals','qc_server_settings','qc_server_session','qc_server_snapshot','erp_state_versions','erp_state_conflict_archive','__erp_state_last_snapshot__', ...moduleOwnedKeys]);
const RETIRED_INDENT_SOURCE = 'storeDirect';

const stateConflict = (key, row) => Object.assign(
    new Error(`ERP state key '${key}' changed on the server before this save; the current server copy was applied.`),
    {
        status: 409,
        current: {
            key,
            data: row?.data ?? null,
            version: Number(row?.version ?? 0),
            updatedAt: row?.updated_at?.toISOString() || null
        }
    }
);

const withStableCatalogIds = (key, value) => {
    if (!['departmentCatalog', 'roleCatalog'].includes(key) || !Array.isArray(value)) return value;
    const prefix = key === 'roleCatalog' ? 'role' : 'department';
    const used = new Set();
    return value.map((item, index) => {
        const currentId = String(item?.id ?? '').trim();
        if (currentId && !['undefined', 'null'].includes(currentId.toLowerCase()) && !used.has(currentId)) {
            used.add(currentId);
            return item;
        }
        const identity = key === 'roleCatalog'
            ? `${item?.department || ''}\u0000${item?.roleKey || ''}\u0000${item?.name || ''}`
            : String(item?.name || '');
        const root = `${prefix}-${createHash('sha256').update(identity).digest('hex').slice(0, 20)}`;
        let id = root;
        let suffix = 2;
        while (used.has(id)) id = `${root}-${suffix++}`;
        used.add(id);
        return { ...item, id };
    });
};
const catalogIdsChanged = (before, after) => JSON.stringify(before) !== JSON.stringify(after);

const isSyncableKey = (key) => {
    const value = String(key || '');
    return value
        && !value.startsWith('ballooning_')
        && !excludedKeys.has(value)
        && !value.startsWith('erpDailySnapshots')
        && !value.startsWith('erpBackupAuditLogs');
};

const recordIdentity = (value) => {
    if (!value || typeof value !== 'object') return JSON.stringify(value);
    if (value.departmentId != null && value.roleId != null) return `departmentId:roleId:${String(value.departmentId)}:${String(value.roleId)}`;
    for (const field of ['id','reference','number','quotationNumber','enquiryNumber','indentNumber','poNumber','soNumber','invoiceNumber','employeeId','machineId','itemCode','vendorId','seq','name']) {
        if (value[field] !== undefined && value[field] !== null && String(value[field]) !== '') return `${field}:${String(value[field])}`;
    }
    return JSON.stringify(value);
};
const removedEntries = (before, after) => {
    if (!Array.isArray(before) || !Array.isArray(after)) return [];
    const remaining = new Set(after.map(recordIdentity));
    return before.filter((record) => !remaining.has(recordIdentity(record)));
};
const statusTransitions = (before, after, path = '') => {
    if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return [];
    if (Array.isArray(before) && Array.isArray(after)) {
        const current = new Map(after.map((item) => [recordIdentity(item), item]));
        return before.flatMap((item) => statusTransitions(item, current.get(recordIdentity(item)), path));
    }
    if (Array.isArray(before) || Array.isArray(after)) return [];
    const changes = [];
    for (const [key, value] of Object.entries(after)) {
        const prior = before[key];
        const field = key.toLowerCase();
        const statusAction = field === 'status' && String(prior ?? '') !== String(value ?? '') && /cancel|reverse|deactivat|inactive|void/i.test(String(value));
        const deactivation = ['active','isactive','enabled'].includes(field) && prior === true && value === false;
        const sensitiveTimestamp = ['cancelledat','canceledat','reversedat','deactivatedat','voidedat'].includes(field) && !prior && Boolean(value);
        if (statusAction || deactivation || sensitiveTimestamp) changes.push({ path: `${path}.${key}`, before: prior, after: value });
        else if (value && prior && typeof value === 'object' && typeof prior === 'object') changes.push(...statusTransitions(prior, value, `${path}.${key}`));
    }
    return changes;
};
const enforceSensitiveTransitions = async (req, key, previous, next, reasons = {}) => {
    const changes = statusTransitions(previous, next);
    if (!changes.length) return;
    if (req.user?.roleKey !== 'admin' && req.user?.role !== 'Administrator') {
        const error = new Error('Administrator access is required for cancellation, reversal, or deactivation.'); error.status = 403; throw error;
    }
    const reason = String(reasons[key] || reasons.default || '').trim();
    if (!reason) { const error = new Error(`A reason is required for controlled status changes in '${key}'.`); error.status = 400; throw error; }
    return reason;
};
const enforceAndAuditRemovals = async (req, key, previous, next, reasons = {}) => {
    const removed = removedEntries(previous, next);
    if (!removed.length) return;
    if (req.user?.roleKey !== 'admin' && req.user?.role !== 'Administrator') {
        const error = new Error('Administrator access is required to permanently delete ERP records.'); error.status = 403; throw error;
    }
    if (['employees','machines'].includes(key)) {
        const error = new Error(`${key} records must be deactivated; permanent deletion is not permitted.`); error.status = 409; throw error;
    }
    const entries = removed.map((record) => {
        const recordId = recordIdentity(record).replace(/^[^:]+:/, '');
        const reason = String(reasons[recordId] || reasons[key] || '').trim();
        return { record, recordId, reason };
    });
    const missing = entries.find((entry) => !entry.reason);
    if (missing) { const error = new Error(`A deletion reason is required for ${key} record '${missing.recordId}'.`); error.status = 400; throw error; }
    return entries;
};

const validateRecords = (records) => {
    if (!records || typeof records !== 'object' || Array.isArray(records)) {
        const error = new Error('records must be an object');
        error.status = 400;
        throw error;
    }
    const filtered = {};
    for (const [key, value] of Object.entries(records)) {
        if (!isSyncableKey(key)) {
            const error = new Error(`ERP state key '${key}' is excluded from generic synchronization.`);
            error.status = 400;
            throw error;
        }
        const serialized = JSON.stringify(value);
        if (serialized.length > MAX_RECORD_BYTES) {
            const error = new Error(`ERP record '${key}' exceeds the configured size limit`);
            error.status = 413;
            throw error;
        }
        filtered[key] = value;
    }
    return filtered;
};
const withoutEmployeePasswords = (records) => {
    const safe = { ...(records || {}) };
    if (Array.isArray(safe.employees)) safe.employees = safe.employees.map(({ password, ...employee }) => employee);
    return safe;
};
const stateKeyAllowed = (req, key, mode) => req.user?.roleKey === 'admin' || req.user?.role === 'Administrator' || canAccessStateKey(key, (permission) => hasPermissionForRole(req.user?.roleKey, permission, req.user?.rolePermissions), mode);
const validateEmployeeList = (employees) => {
    if (!Array.isArray(employees)) return 'Employee records must be a list.';
    const ids = new Set();
    const emails = new Set();
    for (const employee of employees) {
        const assignmentError = validateEmployeeAssignments(employee);
        if (assignmentError) return `${employee?.employeeId || employee?.name || 'Employee'}: ${assignmentError}`;
        const id = String(employee?.employeeId || '').trim().toLowerCase();
        const email = String(employee?.email || '').trim().toLowerCase();
        if (id && ids.has(id)) return `Employee ID '${employee.employeeId}' is assigned to more than one account.`;
        if (email && emails.has(email)) return `Login ID '${email}' is assigned to more than one account.`;
        if (id) ids.add(id);
        if (email) emails.add(email);
    }
    return null;
};
const validateEmployeeAssignmentReferences = async (employees, executor = getPool()) => {
    for (const employee of employees) {
        const error = await validateEmployeeCatalogAssignments(employee, executor);
        if (error) return `${employee.employeeId || employee.name}: ${error}`;
    }
    return null;
};
const validateMasterCatalog = (key, value) => {
    if (!['departmentCatalog','roleCatalog'].includes(key)) return null;
    if (!Array.isArray(value)) return `${key} must be a list.`;
    const names = new Set(); const codes = new Set(); const roleKeys = new Set(); const ids = new Set();
    for (const item of value) {
        const name = String(item?.name || '').trim(); const code = String(item?.code || '').trim().toLowerCase();
        const id = String(item?.id || '').trim();
        if (!name) return 'Name is required.';
        if (!id || ['undefined', 'null'].includes(id.toLowerCase())) return 'A stable catalog ID is required.';
        if (ids.has(id)) return `Duplicate catalog ID '${id}'.`;
        ids.add(id);
        if (key === 'departmentCatalog' && new Set(['Admin', ...Object.keys(DEPARTMENT_ROLE_OPTIONS)]).has(normalizeDepartment(name))) return `Built-in department '${name}' cannot be stored or deleted as a custom department.`;
        const scope = key === 'roleCatalog' ? String(item.department || '').toLowerCase() : '';
        const nameKey = `${scope}:${name.toLowerCase()}`; const codeKey = `${scope}:${code}`;
        if (names.has(nameKey)) return `Duplicate ${key === 'roleCatalog' ? 'role' : 'department'} name '${name}'.`;
        if (code && codes.has(codeKey)) return `Duplicate code '${item.code}'.`;
        names.add(nameKey); if (code) codes.add(codeKey);
        if (key === 'roleCatalog' && (!scope || !String(item.roleKey || '').trim())) return 'Role department and role key are required.';
        const roleKey = String(item.roleKey || '').trim().toLowerCase(); const roleIdentity = `${scope}:${roleKey}`;
        if (key === 'roleCatalog' && roleKeys.has(roleIdentity)) return `Duplicate role key '${item.roleKey}' in department '${item.department}'.`;
        if (key === 'roleCatalog') roleKeys.add(roleIdentity);
        if (key === 'roleCatalog' && (DEPARTMENT_ROLE_OPTIONS[item.department] || []).some((builtin) => builtin.roleKey === item.roleKey || builtin.role.toLowerCase() === name.toLowerCase())) return `Built-in role '${name}' cannot be stored or deleted as a custom role.`;
    }
    return null;
};

const auditStateChanges = async (client, req, key, before, after, reason = '') => {
    const changes = [];
    if (Array.isArray(before) && Array.isArray(after)) {
        const oldById = new Map(before.map((record) => [recordIdentity(record), record]));
        const newById = new Map(after.map((record) => [recordIdentity(record), record]));
        for (const [identity, record] of newById) {
            const prior = oldById.get(identity);
            if (prior === undefined || JSON.stringify(prior) !== JSON.stringify(record)) changes.push({ id: identity.replace(/^[^:]+:/, ''), label: record?.name || record?.itemName || record?.number || identity, action: prior === undefined ? 'CREATE' : 'UPDATE', before: prior, after: record });
        }
    } else if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
        changes.push({ id: key, label: key, action: before == null ? 'CREATE' : 'UPDATE', before, after });
    }
    for (const change of changes) await client.query(
        `INSERT INTO erp_audit_log (user_id,email,role,module,record_id,record_label,action,reason,before_values,after_values)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)`,
        [req.user.id, req.user.email, req.user.role, key, change.id, String(change.label), statusTransitions(change.before, change.after).length ? 'CONTROLLED_STATUS_CHANGE' : change.action, reason,
            change.before == null ? null : JSON.stringify(safeAuditValues(change.before)),
            change.after == null ? null : JSON.stringify(safeAuditValues(change.after))]
    );
};
const auditRemovedRecords = async (client, req, key, entries) => {
    for (const entry of entries || []) await client.query(
        `INSERT INTO erp_audit_log (user_id,email,role,module,record_id,record_label,action,reason,before_values)
         VALUES ($1,$2,$3,$4,$5,$6,'DELETE',$7,$8::jsonb)`,
        [req.user.id, req.user.email, req.user.role, key, entry.recordId,
            entry.record?.name || entry.record?.itemName || entry.record?.number || entry.recordId,
            entry.reason, JSON.stringify(safeAuditValues(entry.record))]
    );
};
const revokeDeactivatedEmployeeSessions = async (client, key, before, after) => {
    if (key !== 'employees' || !Array.isArray(before) || !Array.isArray(after)) return;
    const current = new Map(after.map((employee) => [recordIdentity(employee), employee]));
    for (const oldEmployee of before) {
        const next = current.get(recordIdentity(oldEmployee));
        if (oldEmployee?.active !== false && next?.active === false && next.email) {
            await client.query('UPDATE erp_sessions SET revoked_at=now() WHERE lower(email)=lower($1) AND revoked_at IS NULL', [next.email]);
        }
    }
};

// Keep the old Store Direct rows as immutable history while rejecting any new
// row that tries to use their retired source marker. This applies equally to
// whole-state sync and the per-key API.
const preserveRetiredIndentHistory = (value, previousValue) => {
    if (!Array.isArray(value)) return { error: 'Purchase Indents must be saved as a list.' };
    const historical = (Array.isArray(previousValue) ? previousValue : [])
        .filter((entry) => entry?.sourceType === RETIRED_INDENT_SOURCE);
    const byNumber = new Map(historical.map((entry) => [String(entry.indentNumber || ''), entry]));
    const newRetired = value.find((entry) =>
        entry?.sourceType === RETIRED_INDENT_SOURCE && !byNumber.has(String(entry.indentNumber || ''))
    );
    if (newRetired) {
        return { error: 'This Purchase Indent source has been retired; new records cannot use it.' };
    }
    const current = value.filter((entry) => !byNumber.has(String(entry?.indentNumber || '')));
    return { value: [...current, ...historical] };
};

router.get('/state', async(req, res) => {
    const result = await getPool().query('SELECT storage_key, data, updated_at, version FROM erp_state ORDER BY storage_key');
    const visible = result.rows.filter((row) => isSyncableKey(row.storage_key) && stateKeyAllowed(req, row.storage_key, 'read'));
    const records = Object.fromEntries(visible.map((row) => [row.storage_key, row.data]));
    const versions = Object.fromEntries(visible.map((row) => [row.storage_key, Number(row.version)]));
    res.json({
        records: withoutEmployeePasswords(records),
        versions,
        updatedAt: visible.at(-1)?.updated_at?.toISOString() || null
    });
});

const upsertState = async(req, res) => {
    const records = validateRecords(req.body?.records);
    const versions = req.body?.versions && typeof req.body.versions === 'object' ? req.body.versions : {};
    const keys = Object.keys(records);
    const invalidVersion = keys.find((key) => versions[key] !== undefined && !Number.isFinite(Number(versions[key])));
    if (invalidVersion) return res.status(400).json({ error: `Invalid version for ERP state key '${invalidVersion}'.` });
    for (const key of keys) records[key] = withStableCatalogIds(key, records[key]);
    const forbidden = keys.find((key) => !stateKeyAllowed(req, key, 'write'));
    if (forbidden) return res.status(403).json({ error: `Your selected department role cannot access '${forbidden}'.` });
    const previousResult = keys.length
        ? await getPool().query('SELECT storage_key, data FROM erp_state WHERE storage_key = ANY($1::text[])', [keys])
        : { rows: [] };
    const previousByKey = new Map(previousResult.rows.map((row) => [row.storage_key, row.data]));
    const removalsByKey = new Map();
    const statusReasonsByKey = new Map();
    for (const [key, value] of Object.entries(records)) {
        const masterError = validateMasterCatalog(key, value);
        if (masterError) return res.status(400).json({ error: masterError });
        if (key === 'employees' && JSON.stringify(previousByKey.get(key) ?? null) !== JSON.stringify(value) && req.user?.roleKey !== 'admin' && req.user?.role !== 'Administrator') return res.status(403).json({ error: 'Only an Administrator can manage Employee records.' });
        if (key === 'employees') {
            const employeeError = validateEmployeeList(value);
            if (employeeError) return res.status(400).json({ error: employeeError });
        }
        statusReasonsByKey.set(key, await enforceSensitiveTransitions(req, key, previousByKey.get(key), value, req.body?.reasons || {}));
        removalsByKey.set(key, await enforceAndAuditRemovals(req, key, previousByKey.get(key), value, req.body?.reasons || {}));
    }
    if (Object.hasOwn(records, 'purchaseIndents')) {
        const preserved = preserveRetiredIndentHistory(records.purchaseIndents, previousByKey.get('purchaseIndents'));
        if (preserved.error) return res.status(400).json({ error: preserved.error });
        records.purchaseIndents = preserved.value;
    }
    for (const [key, value] of Object.entries(records)) {
        // Customer master values are free-form imported data: repeated or
        // non-standard phone/GST/email values must not block synchronisation.
        if (key === 'customerDirectory') continue;
        const validationError = findChangedContactValidationError(value, previousByKey.get(key));
        if (validationError) return res.status(400).json({ error: validationError });
    }
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        for (const key of keys) {
            if (versions[key] === undefined) continue;
            const locked = await client.query('SELECT data, version, updated_at FROM erp_state WHERE storage_key=$1 FOR UPDATE', [key]);
            const currentVersion = Number(locked.rows[0]?.version ?? 0);
            if (currentVersion !== Number(versions[key])) throw stateConflict(key, locked.rows[0]);
        }
        for (const [key, value] of Object.entries(records)) {
            await auditRemovedRecords(client, req, key, removalsByKey.get(key));
            await auditStateChanges(client, req, key, previousByKey.get(key), value, statusReasonsByKey.get(key));
            await revokeDeactivatedEmployeeSessions(client, key, previousByKey.get(key), value);
            await client.query(
                `INSERT INTO erp_state (storage_key, data, updated_at, version)
         VALUES ($1, $2::jsonb, now(), 1)
         ON CONFLICT (storage_key) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), version = erp_state.version + 1`, [key, JSON.stringify(value)]
            );
        }
        await client.query('COMMIT');
        const savedVersions = keys.length
            ? await getPool().query('SELECT storage_key, version FROM erp_state WHERE storage_key = ANY($1::text[])', [keys])
            : { rows: [] };
        res.json({
            success: true,
            savedKeys: keys.length,
            versions: Object.fromEntries(savedVersions.rows.map((row) => [row.storage_key, Number(row.version)]))
        });
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
};

router.put('/state', upsertState);
router.post('/state', upsertState);

router.get('/state/:key', async(req, res) => {
    const { key } = req.params;
    if (['departmentCatalog', 'roleCatalog'].includes(key)) {
        if (!stateKeyAllowed(req, key, 'read')) return res.status(403).json({ error: 'Your selected department role cannot access this ERP data.' });
        const catalogs = await readDepartmentRoleCatalogs();
        const data = key === 'departmentCatalog' ? catalogs.departments : catalogs.roles;
        return res.json({ key, data, updatedAt: null, authoritative: 'department-role-catalog-api' });
    }
    if (!isSyncableKey(key)) return res.status(400).json({ error: 'Invalid or excluded ERP state key' });
    if (!stateKeyAllowed(req, key, 'read')) return res.status(403).json({ error: 'Your selected department role cannot access this ERP data.' });
    let result = await getPool().query('SELECT storage_key, data, updated_at, version FROM erp_state WHERE storage_key = $1', [key]);
    if (!result.rowCount) return res.status(404).json({ error: `Record '${key}' not found` });
    let data = result.rows[0].data;
    if (['departmentCatalog', 'roleCatalog'].includes(key)) {
        const normalized = withStableCatalogIds(key, data);
        if (catalogIdsChanged(data, normalized)) {
            const client = await getPool().connect();
            try {
                await client.query('BEGIN');
                const locked = await client.query('SELECT data FROM erp_state WHERE storage_key=$1 FOR UPDATE', [key]);
                data = withStableCatalogIds(key, locked.rows[0]?.data || []);
                await client.query('UPDATE erp_state SET data=$2::jsonb,updated_at=now() WHERE storage_key=$1', [key, JSON.stringify(data)]);
                await client.query('COMMIT');
                result = { ...result, rows: [{ ...result.rows[0], data, updated_at: new Date() }] };
            } catch (error) { await client.query('ROLLBACK'); throw error; }
            finally { client.release(); }
        }
    }
    res.json({ key: result.rows[0].storage_key, data: key === 'employees' && Array.isArray(data) ? data.map(({ password, ...employee }) => employee) : data, version: Number(result.rows[0].version), updatedAt: result.rows[0].updated_at?.toISOString() });
});

router.put('/state/:key', async(req, res) => {
    const { key } = req.params;
    if (['departmentCatalog', 'roleCatalog'].includes(key)) {
        if (!stateKeyAllowed(req, key, 'write')) return res.status(403).json({ error: 'Your selected department role cannot modify this ERP data.' });
        return res.status(409).json({ error: 'Whole-catalog replacement is disabled. Use the versioned /api/organization-catalogs record API.' });
    }
    if (!isSyncableKey(key)) return res.status(400).json({ error: 'Invalid or excluded ERP state key' });
    if (!stateKeyAllowed(req, key, 'write')) return res.status(403).json({ error: 'Your selected department role cannot modify this ERP data.' });
    const expectedVersion = req.body?.version;
    if (expectedVersion !== undefined && !Number.isFinite(Number(expectedVersion))) {
        return res.status(400).json({ error: `Invalid version for ERP state key '${key}'.` });
    }
    let value = req.body?.data !== undefined ? req.body.data : req.body;
    value = withStableCatalogIds(key, value);
    const previousResult = await getPool().query('SELECT data FROM erp_state WHERE storage_key = $1', [key]);
    if (key === 'employees' && JSON.stringify(previousResult.rows[0]?.data ?? null) !== JSON.stringify(value) && req.user?.roleKey !== 'admin' && req.user?.role !== 'Administrator') return res.status(403).json({ error: 'Only an Administrator can manage Employee records.' });
    if (key === 'employees') {
        const employeeError = validateEmployeeList(value);
        if (employeeError) return res.status(400).json({ error: employeeError });
        const assignmentReferenceError = await validateEmployeeAssignmentReferences(value);
        if (assignmentReferenceError) return res.status(400).json({ error: assignmentReferenceError });
    }
    const masterError = validateMasterCatalog(key, value);
    if (masterError) return res.status(400).json({ error: masterError });
    const statusReason = await enforceSensitiveTransitions(req, key, previousResult.rows[0]?.data, value, req.body?.reasons || {});
    const removals = await enforceAndAuditRemovals(req, key, previousResult.rows[0]?.data, value, req.body?.reasons || {});
    if (key === 'purchaseIndents') {
        const preserved = preserveRetiredIndentHistory(value, previousResult.rows[0]?.data);
        if (preserved.error) return res.status(400).json({ error: preserved.error });
        value = preserved.value;
    }
    const validationError = key === 'customerDirectory'
        ? null
        : findChangedContactValidationError(value, previousResult.rows[0]?.data);
    if (validationError) return res.status(400).json({ error: validationError });
    const serialized = JSON.stringify(value);
    if (serialized.length > MAX_RECORD_BYTES) {
        return res.status(413).json({ error: `ERP record '${key}' exceeds the configured size limit` });
    }
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const locked = await client.query('SELECT data, version, updated_at FROM erp_state WHERE storage_key=$1 FOR UPDATE', [key]);
        const currentVersion = Number(locked.rows[0]?.version ?? 0);
        if (expectedVersion !== undefined && currentVersion !== Number(expectedVersion)) throw stateConflict(key, locked.rows[0]);
        await auditRemovedRecords(client, req, key, removals);
        await auditStateChanges(client, req, key, previousResult.rows[0]?.data, value, statusReason);
        await revokeDeactivatedEmployeeSessions(client, key, previousResult.rows[0]?.data, value);
        const result = await client.query(
            `INSERT INTO erp_state (storage_key, data, updated_at, version)
             VALUES ($1, $2::jsonb, now(), 1)
             ON CONFLICT (storage_key) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), version = erp_state.version + 1
             RETURNING storage_key, updated_at, version`, [key, serialized]
        );
        await client.query('COMMIT');
        res.json({ success: true, key: result.rows[0].storage_key, version: Number(result.rows[0].version), updatedAt: result.rows[0].updated_at?.toISOString() });
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
});

router.delete('/state/employees/:employeeId', requireAdmin, async(_req, res) =>
    res.status(409).json({ error: 'Employee records are managed through the versioned /api/employees API.' })
);

router.delete('/state/:key', requireAdmin, async(req, res) => {
    const { key } = req.params;
    if (!isSyncableKey(key)) return res.status(400).json({ error: 'Invalid or excluded ERP state key' });
    return res.status(409).json({ error: 'ERP module state cannot be removed as a whole. Use the record-specific controlled action so dependencies and audit history are preserved.' });
});

export default router;
export { router };

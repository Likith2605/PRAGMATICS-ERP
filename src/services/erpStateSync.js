import { authHeaders, isAdmin } from '../utils/auth.js';
import { hasPermission } from '../utils/permissions.js';
import { canAccessStateKey } from '../../shared/stateAccess.js';
import { stableDepartmentId, stableRoleId } from '../../shared/roleIdentity.js';
import { notifyBusinessDataResetEpochChange, reconcileBusinessDataResetEpoch } from './dataResetEpoch.js';
import {
    getDepartment, getRole, deleteDepartment as deleteDepartmentApi, deleteRole as deleteRoleApi,
    updateDepartment, listDepartments, listRoles,
    getRolePermissions as getCatalogRolePermissions, saveRolePermissions as saveCatalogRolePermissions
} from './departmentRoleCatalogApi.js';

const getApiBase = () => {
    if (typeof window !== 'undefined' && window.location) {
        if (window.location.port === '5173') {
            return `http://${window.location.hostname || 'localhost'}:3001/api`;
        }
        return '/api';
    }
    return String(import.meta.env?.VITE_API_BASE_URL || 'http://localhost:3001/api');
};

const API_BASE = String(getApiBase()).replace(/\/$/, '');
const SYNC_INTERVAL_MS = 1500;
const LOCAL_ONLY_KEYS = new Set([
    'erp_auth',
    // Employee Master uses /api/employees; browser values are never
    // synchronized as live state.
    'employees',
    // Department, role, and scoped permission records use dedicated catalog APIs.
    // Their previous browser values are excluded from generic state sync.
    'departmentCatalog',
    'roleCatalog',
    'rolePermissions',
    'currentQuotation',
    // Quotation records are owned by /api/quotations; browser history is
    // excluded from generic state sync.
    'quotationHistory',
    'quotationSequence',
    // Customer PO transactions are owned by /api/customer-purchase-orders;
    // previous browser mirror copies are excluded from generic state sync.
    'customerPOHistory',
    'salesOrderHistory',
    'deliveryChallanHistory',
    'customerInvoiceHistory',
    'customerInvoiceSequence',
    'exportInvoiceHistory',
    'exportInvoiceSequence',
    'currentVendorEnquiry',
    'currentVendorQuotation',
    // Vendor Enquiries and Vendor Quotations are now owned by /api/procurement.
    // Their browser copies are refreshed only from confirmed database results.
    'vendorEnquiries',
    'vendorQuotations',
    // Purchase Indents are owned by the versioned /api/procurement routes.
    // The old browser copy is never mirrored back to the server.
    'purchaseIndents',
    // Purchase Requests use their own versioned API; browser copies are
    // never mirrored back to the server.
    'storePurchaseRequests',
    // Supplier Invoices are persisted through /api/procurement; the browser
    // list is only a server-confirmed display cache.
    'supplierInvoiceHistory',
    // Advances are owned by /api/advances. Browser values are never
    // an authority or a mirror.
    'customerAdvanceHistory',
    'supplierAdvanceHistory',
    // Master records are owned by /api/masters. These browser values are
    // excluded from generic state sync.
    'companySettings',
    'customerDirectory',
    'customerMaster',
    'vendorMaster',
    'vendorMasterSequence',
    'supplierMaster',
    'machines',
    // Units and Inventory Categories are now owned by /api/masters/uoms and
    // /api/masters/inventoryCategories. Browser arrays are never mirrored
    // back to the server.
    'customUnits',
    'deletedDefaultUnits',
    'customInventoryCategories',
    'deletedDefaultInventoryCategories',
    // Production Requirements are owned by /api/production/requirements.
    // Sequence aliases and browser snapshots are not generic sync authorities.
    'productionRequirements',
    'productionRequirementSequence',
    'productionRequirementsSequence',
    'productionJobCards',
    'jobCards',
    // BOM records are owned by /api/bom. Browser keys and snapshots
    // are not synchronization authorities.
    'boms',
    'bomMasterList',
    // Material Receipts are owned by /api/material-receipts: the browser list
    // is a server-confirmed display cache only.
    'materialReceipts',
    // Purchase Orders are owned by /api/procurement/purchase-orders.
    'supplierPOHistory',
    // Debit Notes are owned by /api/debit-notes. Browser copies are excluded
    // from generic synchronization.
    'debitNotes',
    'debitNoteSequence',
    // Enquiries use the versioned /api/enquiries backend. Browser copies are
    // never mirrored back to the server.
    'projectRequests',
    'projectRequestSequence',
    'projectRequests_localConflictArchive',
    // Retired browser backup/audit keys are excluded from state sync.
    'erpDailySnapshots',
    'erpBackupAuditLogs',
    'erp_record_versions', // per-record sync bookkeeping (recordsSync.js)
    // Ballooning records are owned by /api/ballooning. Browser keys are
    // never mirrored back to the server.
    'ballooning_projects',
    'ballooning_drawings',
    'ballooning_balloons',
    'ballooning_characteristics',
    'ballooning_inspections',
    'ballooning_approvals',
    // External QualityApp connection settings, session token and pull snapshot.
    // The snapshot is an unverified external cache, not ERP business state.
    'qc_server_settings',
    'qc_server_session',
    'qc_server_snapshot',
    // Whole-key optimistic-concurrency bookkeeping and reviewable conflicts.
    'erp_state_versions',
    'erp_state_conflict_archive',
    '__erp_state_last_snapshot__'
]);

// Modules that graduated to per-record storage (/api/records): the generic
// mirror must not touch them (one authority per module), but their local
// changes still dispatch events so recordsSync.js can push them.
const MODULE_OWNED_KEYS = new Set([
    'inventoryItems', 'stockTransactions', 'productionDispatchRequests',
    'materialArrivals', 'qualityChecks', 'rejectionReports',
    'soMaterialAvailabilityChecks'
]);

const isSyncableKey = (key) => {
    const value = String(key || '');
    return value
        && !value.startsWith('ballooning_')
        && !LOCAL_ONLY_KEYS.has(value)
        && !MODULE_OWNED_KEYS.has(value);
};
const canSyncWriteKey = (key) => isAdmin() || canAccessStateKey(key, hasPermission, 'write');

/** Keys whose local changes should trigger *some* sync (mirror or records). */
const isTrackedKey = (key) => {
    const value = String(key || '');
    return value && !LOCAL_ONLY_KEYS.has(value);
};

const serializableValue = (_key, value) => value;

/** true for [] and {} — values that carry no information. */
const isEmptyValue = (value) =>
    Array.isArray(value) ?
        value.length === 0 :
        Boolean(value) && typeof value === 'object' && Object.keys(value).length === 0;

const localRecords = () => {
    const records = {};
    for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (!isSyncableKey(key) || !canSyncWriteKey(key)) continue;
        try {
            const raw = localStorage.getItem(key);
            if (raw !== null) records[key] = serializableValue(key, JSON.parse(raw));
        } catch {
            /* Ignore non-JSON browser values. */
        }
    }
    return records;
};

const request = async(path, options = {}) => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 10000);
    try {
        const response = await fetch(`${API_BASE}${path}`, {
            ...options,
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) }
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(payload.error || `ERP sync failed (${response.status})`);
            error.status = response.status;
            error.current = payload.current;
            error.code = payload.code;
            if (payload.code === 'RESET_EPOCH_MISMATCH') {
                await reconcileBusinessDataResetEpoch(payload.resetEpoch);
                notifyBusinessDataResetEpochChange();
            }
            throw error;
        }
        return payload;
    } finally {
        window.clearTimeout(timer);
    }
};

/* ------------------------------------------------------------------ */
/* Sync status — drives the on-screen connection banner                */
/*                                                                     */
/*   connected : null = not attempted yet, true/false after each try    */
/*   pending   : local keys changed since PostgreSQL last confirmed     */
/*   lastSyncAt: ISO timestamp of the last successful server write      */
/* ------------------------------------------------------------------ */

const pendingKeys = new Set();
const status = {
    connected: null,
    lastSyncAt: null,
    lastError: null
};
let lastWarnAt = 0;
let permissionBlocked = false;

const emitStatus = () => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent('erp-sync-status', {
        detail: { ...status, pending: pendingKeys.size }
    }));
};

export const getSyncStatus = () => ({ ...status, pending: pendingKeys.size });

const setStatus = (patch) => {
    Object.assign(status, patch);
    emitStatus();
};

const warnThrottled = (message) => {
    const now = Date.now();
    if (now - lastWarnAt > 10000) {
        lastWarnAt = now;
        console.warn(message);
    }
};

const markSynced = (sentKeys) => {
    for (const key of sentKeys) pendingKeys.delete(key);
    permissionBlocked = false;
    setStatus({ connected: true, permissionDenied: false, lastSyncAt: new Date().toISOString(), lastError: null });
};

const markUnsynced = (error) => {
    const denied = error?.status === 401 || error?.status === 403;
    permissionBlocked = denied;
    setStatus({ connected: denied ? true : false, permissionDenied: denied, lastError: error?.message || 'Unknown sync error' });
};

let isHydrating = false;
const VERSION_KEY = 'erp_state_versions';
const CONFLICT_KEY = 'erp_state_conflict_archive';

const readJsonKey = (key, fallback) => {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
};
const writeJsonKey = (key, value) => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* bookkeeping is best-effort */ }
};
const getStateVersions = () => readJsonKey(VERSION_KEY, {});
const setStateVersions = (versions) => writeJsonKey(VERSION_KEY, versions || {});
const snapshotObject = () => readJsonKey('__erp_state_last_snapshot__', {});
const setSnapshotObject = (records) => writeJsonKey('__erp_state_last_snapshot__', records || {});

/** Only send versions we actually know; older callers without a version are
 *  accepted during rollout, but this client always sends one after hydration. */
const versionsFor = (keys) => {
    const known = getStateVersions();
    const versions = {};
    for (const key of keys) {
        const version = known[key];
        if (version !== undefined && Number.isFinite(Number(version))) versions[key] = Number(version);
    }
    return versions;
};
const changedRecords = (records) => {
    const baseline = snapshotObject();
    return Object.fromEntries(Object.entries(records || {}).filter(
        ([key, value]) => JSON.stringify(baseline[key]) !== JSON.stringify(value)
    ));
};

const archiveConflict = (key, localValue, current) => {
    const archive = readJsonKey(CONFLICT_KEY, {});
    archive[key] = {
        local: localValue ?? null,
        server: current?.data ?? null,
        version: Number(current?.version ?? 0),
        at: new Date().toISOString()
    };
    writeJsonKey(CONFLICT_KEY, archive);
};
const emitStateConflict = (key, current) => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent('erp-state-conflict', {
        detail: { key, conflicts: [{ key, ...current }] }
    }));
};
/** Adopt the server copy on a version conflict, preserve the rejected local
 *  value in a reviewable archive, and surface the conflict to the user. */
const applyStateConflict = (key, current) => {
    if (!key || !current || current.data === undefined || current.data === null) return null;
    const localValue = readJsonKey(key, null);
    archiveConflict(key, localValue, current);
    const priorHydrating = isHydrating;
    isHydrating = true;
    try { localStorage.setItem(key, JSON.stringify(current.data)); }
    finally { isHydrating = priorHydrating; }
    if (Number.isFinite(Number(current.version))) {
        setStateVersions({ ...getStateVersions(), [key]: Number(current.version) });
    }
    pendingKeys.delete(key);
    emitStateConflict(key, current);
    return key;
};

const hydrate = (records, versions = {}) => {
    isHydrating = true;
    try {
        const local = localRecords();
        const baseline = snapshotObject();
        const conflicts = [];
        Object.entries(records || {}).forEach(([key, value]) => {
            if (!isSyncableKey(key)) return;
            const locallyChanged = Object.hasOwn(local, key)
                && JSON.stringify(local[key]) !== JSON.stringify(baseline[key]);
            const differs = JSON.stringify(local[key]) !== JSON.stringify(value);
            if (locallyChanged && differs) {
                archiveConflict(key, local[key], { data: value, version: versions[key] });
                conflicts.push({ key, data: value, version: versions[key] });
            }
            // Fail-safe: an empty server copy ([] / {}) must never wipe local
            // work — e.g. a fresh browser that seeded empty defaults, or a
            // device that never held this module's data. The local copy is
            // kept and re-uploaded by syncERPState below.
            if (isEmptyValue(value)) {
                try {
                    const localRaw = localStorage.getItem(key);
                    if (localRaw !== null && !isEmptyValue(JSON.parse(localRaw))) return;
                } catch {
                    /* local unparsable — adopt the server value */
                }
            }
            localStorage.setItem(key, JSON.stringify(value));
        });
        const mergedVersions = { ...getStateVersions(), ...(versions || {}) };
        setStateVersions(mergedVersions);
        if (conflicts.length && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('erp-state-conflict', {
                detail: {
                    conflicts: conflicts.map(({ key, data, version }) => ({ key, data, version }))
                }
            }));
        }
        window.dispatchEvent(new CustomEvent('erp-state-hydrated'));
    } finally {
        isHydrating = false;
    }
};

let inFlight = false;
let lastSnapshot = '';
// Serialize writes in this tab so direct saves cannot race bulk synchronization
// with the same optimistic version. Other tabs still use server 409 reconciliation.
let stateWriteQueue = Promise.resolve();
const serializeStateWrite = (operation) => {
    const next = stateWriteQueue.then(operation, operation);
    stateWriteQueue = next.catch(() => {});
    return next;
};
const REASON_KEY = 'erp_state_action_reasons';
const actionReasons = () => { try { return JSON.parse(localStorage.getItem(REASON_KEY) || '{}'); } catch { return {}; } };
const recordKey = (item) => {
    if (!item || typeof item !== 'object') return JSON.stringify(item);
    for (const field of ['id','reference','number','quotationNumber','enquiryNumber','indentNumber','poNumber','soNumber','invoiceNumber','employeeId','machineId','itemCode','seq','name']) if (item[field] != null) return `${field}:${item[field]}`;
    return JSON.stringify(item);
};
const stateMutationReasons = (snapshot, current) => {
    let before = {};
    try { before = JSON.parse(snapshot || '{}'); } catch { /* no baseline */ }
    const savedReasons = actionReasons();
    const reasons = {};
    for (const [key, next] of Object.entries(current)) {
        // Master catalog deletes use dedicated Admin APIs and retain their own audit entries.
        if (key === 'roleCatalog' || key === 'departmentCatalog') continue;
        const prior = before[key];
        if (!Array.isArray(prior) || !Array.isArray(next)) continue;
        const nextById = new Map(next.map((item) => [recordKey(item), item]));
        const deleted = prior.filter((item) => !nextById.has(recordKey(item)));
        const controlled = prior.some((item) => {
            const updated = nextById.get(recordKey(item));
            return updated && String(item?.status || '') !== String(updated?.status || '') && /cancel|reverse|deactivat|inactive|void/i.test(String(updated?.status || ''));
        });
        if (!deleted.length && !controlled) continue;
        if (savedReasons[key]) { reasons[key] = savedReasons[key]; continue; }
        const suppliedReason = prior.map((item) => nextById.get(recordKey(item))).filter(Boolean)
            .find((item) => /cancel|reverse|deactivat|inactive|void/i.test(String(item?.status || '')) && (item.cancelReason || item.cancellationReason || item.reversalReason || item.deactivationReason || item.actionReason));
        if (suppliedReason) {
            reasons[key] = String(suppliedReason.cancelReason || suppliedReason.cancellationReason || suppliedReason.reversalReason || suppliedReason.deactivationReason || suppliedReason.actionReason).trim();
            savedReasons[key] = reasons[key];
            continue;
        }
        if (!isAdmin()) continue;
        const reason = window.prompt(`Reason for the Admin deletion or controlled status change in ${key}:`)?.trim();
        if (reason) { reasons[key] = reason; savedReasons[key] = reason; }
    }
    localStorage.setItem(REASON_KEY, JSON.stringify(savedReasons));
    return reasons;
};
const clearStateReasons = (reasons) => {
    const all = actionReasons();
    for (const key of Object.keys(reasons)) delete all[key];
    localStorage.setItem(REASON_KEY, JSON.stringify(all));
};

/** Version-checked bulk write. On 409 the server copy is adopted and the local
 *  value is archived; the conflicting key is returned so the caller leaves any
 *  other keys pending for the next pass. */
const putStateRecords = async (records, reasons) => {
    const keys = Object.keys(records || {});
    if (!keys.length) return null;
    try {
        const result = await serializeStateWrite(async () => {
            try {
                const saved = await request('/state', {
                    method: 'PUT',
                    body: JSON.stringify({ records, versions: versionsFor(keys), reasons })
                });
                if (saved?.versions) setStateVersions({ ...getStateVersions(), ...saved.versions });
                return null;
            } catch (error) {
                if (error.status === 409 && error.current?.key) return applyStateConflict(error.current.key, error.current);
                throw error;
            }
        });
        return result;
    } catch (error) {
        if (error.status === 409 && error.current?.key) {
            return applyStateConflict(error.current.key, error.current);
        }
        throw error;
    }
};
const rememberSnapshot = () => {
    const records = localRecords();
    lastSnapshot = JSON.stringify(records);
    setSnapshotObject(records);
    return records;
};

export const syncERPState = async({ force = false } = {}) => {
    if (inFlight || (permissionBlocked && !force)) return false;
    inFlight = true;
    try {
        const remote = await request('/state');
        const remoteRecords = remote.records || {};
        const remoteVersions = remote.versions || {};
        const local = localRecords();
        const reasons = stateMutationReasons(lastSnapshot, local);
        let conflictedKey = null;

        if (Object.keys(remoteRecords).length) {
            hydrate(remoteRecords, remoteVersions);
            // Push keys the server has never seen, plus keys where the server
            // only holds an empty placeholder ([] / {}) but the browser has
            // real records — so local work always converges back to PostgreSQL.
            // Known keys carry their server version for optimistic concurrency.
            const missingInRemote = {};
            for (const [k, v] of Object.entries(local)) {
                if (!isSyncableKey(k)) continue;
                const remoteHoldsRealData = k in remoteRecords && !isEmptyValue(remoteRecords[k]);
                if (!remoteHoldsRealData && !isEmptyValue(v)) {
                    missingInRemote[k] = v;
                } else if (!(k in remoteRecords)) {
                    missingInRemote[k] = v;
                }
            }
            conflictedKey = await putStateRecords(missingInRemote, reasons);
            markSynced(Object.keys(missingInRemote).filter((key) => key !== conflictedKey));
        } else if (Object.keys(local).length) {
            conflictedKey = await putStateRecords(local, reasons);
            markSynced(Object.keys(local).filter((key) => key !== conflictedKey));
        } else {
            setStateVersions(remoteVersions);
            markSynced([]);
        }
        rememberSnapshot();
        clearStateReasons(reasons);
        return true;
    } catch (error) {
        // Server unreachable: everything local is unconfirmed — count it as pending.
        const local = localRecords();
        for (const key of Object.keys(local)) pendingKeys.add(key);
        markUnsynced(error);
        if (error.name !== 'AbortError') warnThrottled(`ERP PostgreSQL sync unavailable; changes are queued locally. (${error.message})`);
        return false;
    } finally {
        inFlight = false;
    }
};

export const flushERPState = async() => {
    if (permissionBlocked) return false;
    const local = localRecords();
    const records = changedRecords(local);
    const sentKeys = Object.keys(records);
    if (!sentKeys.length || inFlight) return false;
    const reasons = stateMutationReasons(lastSnapshot, records);
    try {
        inFlight = true;
        const conflictedKey = await putStateRecords(records, reasons);
        rememberSnapshot();
        clearStateReasons(reasons);
        markSynced(sentKeys.filter((key) => key !== conflictedKey));
        return true;
    } catch (error) {
        markUnsynced(error);
        if (error.name !== 'AbortError') warnThrottled(`ERP PostgreSQL flush failed: ${error.message}`);
        return false;
    } finally {
        inFlight = false;
    }
};

export const saveERPRecord = async(key, value, options = {}) => {
    const withError = options.withError === true;
    if (['departmentCatalog', 'roleCatalog', 'rolePermissions'].includes(key)) {
        const error = 'Department and role catalogs must be changed through their record-specific API.';
        return withError ? { ok: false, error } : false;
    }
    if (!isSyncableKey(key)) return withError ? { ok: false, error: 'This record key cannot be synchronised.' } : false;
    pendingKeys.add(key);
    emitStatus();
    try {
        const result = await serializeStateWrite(async () => {
            try {
                return await request(`/state/${encodeURIComponent(key)}`, {
                    method: 'PUT',
                    body: JSON.stringify({ data: value, version: versionsFor([key])[key], reasons: stateMutationReasons(lastSnapshot, { [key]: value }) })
                });
            } catch (error) {
                if (error.status === 409 && error.current?.key) return { conflictKey: applyStateConflict(key, error.current) };
                throw error;
            }
        });
        if (result?.conflictKey) {
            setStatus({ connected: true, lastError: null });
            return withError ? { ok: true, conflicted: true, key: result.conflictKey } : true;
        }
        if (Number.isFinite(Number(result?.version))) {
            setStateVersions({ ...getStateVersions(), [key]: Number(result.version) });
        }
        pendingKeys.delete(key);
        clearStateReasons({ [key]: true });
        setStatus({ connected: true, lastSyncAt: new Date().toISOString(), lastError: null });
        return withError ? { ok: true, conflicted: false, error: null } : true;
    } catch (error) {
        if (error.status === 409 && error.current?.key) {
            const conflictedKey = applyStateConflict(key, error.current);
            setStatus({ connected: true, lastError: null });
            return withError ? { ok: true, conflicted: true, key: conflictedKey } : true;
        }
        markUnsynced(error);
        warnThrottled(`Direct save for '${key}' failed: ${error.message}`);
        return withError ? { ok: false, error: error.message || 'Database save failed.' } : false;
    }
};

export const deleteCustomRole = async(id) => {
    if (!id || !String(id).trim() || ['undefined', 'null'].includes(String(id).trim().toLowerCase())) return { success: false, error: 'Cannot delete role: a valid role ID is missing.' };
    try {
        const record = await getRole(id);
        const reason = window.prompt(`Reason for deleting role "${record.name}":`)?.trim();
        if (!reason) return { success: false, error: 'A deletion reason is required.' };
        const result = await deleteRoleApi(id, record.version, reason);
        return { success: true, ...result };
    } catch (error) {
        return { success: false, error: error.message };
    }
};

export const deleteCustomDepartment = async(id) => {
    if (!id || !String(id).trim() || ['undefined', 'null'].includes(String(id).trim().toLowerCase())) return { success: false, error: 'Cannot delete department: a valid department ID is missing.' };
    try {
        const record = await getDepartment(id);
        const reason = window.prompt(`Reason for deleting department "${record.name}":`)?.trim();
        if (!reason) return { success: false, error: 'A deletion reason is required.' };
        const result = await deleteDepartmentApi(id, record.version, reason);
        return { success: true, ...result };
    } catch (error) {
        return { success: false, error: error.message };
    }
};

export const deactivateCustomDepartment = async(id) => {
    if (!id || !String(id).trim() || ['undefined', 'null'].includes(String(id).trim().toLowerCase())) return { success: false, error: 'Cannot deactivate department: a valid department ID is missing.' };
    try {
        const record = await getDepartment(id);
        const reason = window.prompt(`Reason for deactivating department "${record.name}":`)?.trim();
        if (!reason) return { success: false, error: 'A deactivation reason is required.' };
        const result = await updateDepartment(id, { name: record.name, active: false }, record.version, reason);
        return { success: true, ...result };
    } catch (error) {
        return { success: false, error: error.message };
    }
};

/** Fetch the current shared value for a module from PostgreSQL. */
export const getERPRecord = async(key) => {
    if (key === 'departmentCatalog') return listDepartments({ includeDeleted: true });
    if (key === 'roleCatalog') return listRoles({ includeDeleted: true });
    const payload = await request(`/state/${encodeURIComponent(key)}`);
    return payload.data;
};

/** Admin-only, department-scoped permission update; resolves only after PostgreSQL confirms it. */
export const saveRolePermissions = async({ department, roleKey, permissions }) => {
    if (!isAdmin()) return { success: false, error: 'Administrator access is required.' };
    try {
        const [departments, roles] = await Promise.all([
            getERPRecord('departmentCatalog'),
            getERPRecord('roleCatalog')
        ]);
        const departmentId = stableDepartmentId(department, departments);
        const roleId = stableRoleId(department, roleKey, roles, departments);
        const current = await getCatalogRolePermissions(departmentId, roleId);
        const response = await saveCatalogRolePermissions({ departmentId, roleId, permissions, version: current.version });
        setStatus({ connected: true, permissionDenied: false, lastSyncAt: new Date().toISOString(), lastError: null });
        return { success: true, ...response };
    } catch (error) {
        return { success: false, error: error.message, status: error.status };
    }
};

export const getRolePermissions = async(departmentId, roleId) => getCatalogRolePermissions(departmentId, roleId);

export const deleteERPRecord = async(key) => {
    if (!isSyncableKey(key)) return false;
    try {
        await request(`/state/${encodeURIComponent(key)}`, { method: 'DELETE' });
        pendingKeys.delete(key);
        emitStatus();
        return true;
    } catch (error) {
        markUnsynced(error);
        warnThrottled(`Direct delete for '${key}' failed: ${error.message}`);
        return false;
    }
};

let storageHookInstalled = false;
/** Set while the mirror is running; used by flushErpStateSync. */
let activeTriggerSync = null;

/**
 * Push every pending local record to PostgreSQL immediately and resolve only
 * once the server has answered. Screens use this so a success message is shown
 * only after the server confirmed the transaction, never after a local write.
 * Returns { ok, pending, error? } — `pending` is 0 when the server confirmed
 * everything this browser still holds.
 */
export const flushErpStateSync = async() => {
    if (!activeTriggerSync) return { ok: true, pending: 0 };
    await activeTriggerSync();
    // A first pass can be skipped while another push is in flight; run once
    // more when changes are still queued so callers observe the final state.
    if (pendingKeys.size > 0) await activeTriggerSync();
    return pendingKeys.size === 0 ?
        { ok: true, pending: 0 } :
        { ok: false, pending: pendingKeys.size, error: status.lastError || 'The server has not confirmed this change yet.' };
};

export const installStorageHook = () => {
    if (storageHookInstalled || typeof window === 'undefined' || !window.localStorage) return;
    storageHookInstalled = true;

    const originalSetItem = localStorage.setItem.bind(localStorage);
    const originalRemoveItem = localStorage.removeItem.bind(localStorage);

    localStorage.setItem = (key, value) => {
        originalSetItem(key, value);
        if (!isHydrating && isTrackedKey(key)) {
            if (isSyncableKey(key)) {
                pendingKeys.add(key);
                emitStatus();
            }
            window.dispatchEvent(new CustomEvent('erp-state-change', { detail: { key } }));
        }
    };

    localStorage.removeItem = (key) => {
        originalRemoveItem(key);
        if (!isHydrating && isTrackedKey(key)) {
            if (isSyncableKey(key)) {
                pendingKeys.add(key);
                emitStatus();
                deleteERPRecord(key).catch(() => {});
            }
            window.dispatchEvent(new CustomEvent('erp-state-change', { detail: { key, removed: true } }));
        }
    };
};

export const startERPStateMirror = () => {
    installStorageHook();
    let debounceTimer = null;
    const runSync = async() => {
        if (permissionBlocked) return;
        const local = localRecords();
        const records = changedRecords(local);
        const sentKeys = Object.keys(records);
        if (!sentKeys.length || inFlight) return;
        const reasons = stateMutationReasons(lastSnapshot, records);
        try {
            inFlight = true;
            const conflictedKey = await putStateRecords(records, reasons);
            rememberSnapshot();
            clearStateReasons(reasons);
            markSynced(sentKeys.filter((key) => key !== conflictedKey));
        } catch (error) {
            markUnsynced(error);
            if (error.name !== 'AbortError') warnThrottled(`ERP PostgreSQL write unavailable; ${pendingKeys.size} change(s) remain queued. ${error.message}`);
        } finally {
            inFlight = false;
        }
    };
    /* Serialised so an immediate flush (below) can never race the debounced or
     * interval-triggered push for the same key. */
    let syncChain = Promise.resolve();
    const triggerSync = () => {
        syncChain = syncChain.then(runSync, runSync);
        return syncChain;
    };
    activeTriggerSync = triggerSync;

    const intervalTimer = window.setInterval(triggerSync, SYNC_INTERVAL_MS);

    const onStateChanged = () => {
        if (debounceTimer) window.clearTimeout(debounceTimer);
        debounceTimer = window.setTimeout(triggerSync, 150);
    };

    const onUnloadOrHide = () => {
        const records = changedRecords(localRecords());
        const keys = Object.keys(records);
        if (!keys.length) return;
        try {
            const reasons = stateMutationReasons(lastSnapshot, records);
            // Keepalive cannot read a 409 response, so the baseline is NOT
            // advanced here. The next load re-reads the server version and
            // surfaces any conflict instead of optimistically claiming success.
            const body = JSON.stringify({ records, versions: versionsFor(keys), reasons });
            fetch(`${API_BASE}/state`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body, keepalive: true }).catch(() => {});
        } catch {
            /* ignore unload failure */
        }
    };

    window.addEventListener('erp-state-change', onStateChanged);
    window.addEventListener('beforeunload', onUnloadOrHide);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') onUnloadOrHide();
    });

    return () => {
        window.clearInterval(intervalTimer);
        if (debounceTimer) window.clearTimeout(debounceTimer);
        window.removeEventListener('erp-state-change', onStateChanged);
        window.removeEventListener('beforeunload', onUnloadOrHide);
    };
};

export const getERPStateApiBase = () => API_BASE;
export const resetERPStateSyncBaseline = () => {
    permissionBlocked = false;
    rememberSnapshot();
};

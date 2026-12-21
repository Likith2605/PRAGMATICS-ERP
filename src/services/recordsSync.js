import { authHeaders } from '../utils/auth.js';
import { hasPermission, isAdmin } from '../utils/permissions.js';
import { hasInitialQualityCheckApprovalValues, hasQualityCheckApprovalChanges, isPendingQualityCheckData } from '../../shared/qualityCheckPermissions.js';
import { notifyBusinessDataResetEpochChange, reconcileBusinessDataResetEpoch } from './dataResetEpoch.js';

/**
 * Per-record sync engine (Phase 2: true multi-user safety).
 *
 * Owns the module lists that graduated from the generic erp_state mirror to
 * the versioned `module_records` table via /api/records:
 *
 *   localStorage stays the fast working copy the pages read/write as before,
 *   but here only CHANGED records are pushed (diff sync) together with the
 *   version each device last saw. The server accepts a write only when that
 *   version is still current — otherwise it returns the server copy as a
 *   conflict, which is adopted locally and announced via events so the UI can
 *   tell the user instead of silently losing work.
 *
 * Events dispatched:
 *   erp-records-synced   { key, saved, deleted, conflicts }
 *   erp-records-status   { key, pending, lastSyncAt, lastError, connected }
 *   erp-records-conflict { key, conflicts:[{id, data, ...}] }
 */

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

// Must match RECORD_KEYS in server/moduleRecordsRoutes.js
const MODULE_KEYS = [
    'inventoryItems', 'stockTransactions', 'productionDispatchRequests',
    'materialArrivals', 'qualityChecks', 'rejectionReports'
];
// Workflow ledgers historically used business numbers instead of `id`.
// Normalize them to a stable record id before diffing so each inspection,
// arrival and rejection is its own versioned PostgreSQL row.
const RECORD_ID_FIELDS = {
    materialArrivals: 'arrivalNumber',
    qualityChecks: 'qcNumber',
    rejectionReports: 'rejectionNumber'
};
const normalizeRecord = (key, record) => {
    if (!record || typeof record !== 'object' || record.id || !RECORD_ID_FIELDS[key]) return record;
    const id = record[RECORD_ID_FIELDS[key]];
    return id ? { ...record, id: String(id) } : record;
};
// These ledgers/history lists are never deleted by omitting an id from a
// browser cache. Cancellation/reversal is a reasoned status update made through
// the owning workflow; a missing id means the cache is stale, not that the
// PostgreSQL record should be removed. Keep this in sync with
// CONTROLLED_WORKFLOW_DELETE_KEYS in server/moduleRecordsRoutes.js.
const CONTROLLED_WORKFLOW_KEYS = new Set([
    'stockTransactions', 'productionDispatchRequests',
    'materialArrivals', 'qualityChecks', 'rejectionReports',
    'soMaterialAvailabilityChecks'
]);
const WORKFLOW_API_OWNED_KEYS = new Set(['productionDispatchRequests']);
const VERSIONS_STORAGE_KEY = 'erp_record_versions';
const RETRY_INTERVAL_MS = 2000;
const SAVE_DEBOUNCE_MS = 250;
const REQUEST_TIMEOUT_MS = 10000;

/* ------------------------------------------------------------------ */
/* Local state                                                         */
/* ------------------------------------------------------------------ */

// lastSynced[key] = Map(recordId -> JSON string as last confirmed by server)
const lastSynced = new Map();
// versions[key] = { recordId: version }  (persisted to survive reloads)
let versions = {};
// keys with a save waiting (offline or in-flight debounce)
const pendingSaves = new Set();
const inFlight = new Set();
const statusBy = {};
const failedPulls = new Set();
// Rejected controlled-workflow deletes are kept for manual review. They are
// never retried as permanent deletes and are never reported as confirmed.
const rejectedOperations = new Map();
const permissionDeniedKeys = new Set();
let pullInFlight = false;

const loadVersions = () => {
    try {
        versions = JSON.parse(localStorage.getItem(VERSIONS_STORAGE_KEY) || '{}') || {};
    } catch {
        versions = {};
    }
};

const persistVersions = () => {
    try {
        localStorage.setItem(VERSIONS_STORAGE_KEY, JSON.stringify(versions));
    } catch {
        /* quota — versions rebuild from server on next pull */
    }
};

const versionsFor = (key) => {
    if (!versions[key]) versions[key] = {};
    return versions[key];
};

const readLocalArray = (key) => {
    try {
        const parsed = JSON.parse(localStorage.getItem(key) || '[]');
        return Array.isArray(parsed) ? parsed.map((record) => normalizeRecord(key, record)) : [];
    } catch {
        return [];
    }
};

const writeLocalArray = (key, array) => {
    localStorage.setItem(key, JSON.stringify(array));
};

const getUpdatedBy = () => {
    try {
        const auth = JSON.parse(localStorage.getItem('erp_auth') || 'null');
        return String(auth?.user?.name || auth?.user?.username || auth?.username || 'unknown').slice(0, 120);
    } catch {
        return 'unknown';
    }
};

const emit = (name, detail) => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(name, { detail }));
};

const setStatus = (key, patch) => {
    statusBy[key] = { ...(statusBy[key] || {}), pending: 0, ...patch };
    emit('erp-records-status', { key, ...statusBy[key] });
};

// Leave records untouched when the selected department cannot access them.
// A later department switch can resume synchronization without data loss.
const canReadModule = (key) => isAdmin() || (key === 'productionDispatchRequests'
    ? hasPermission('job_card.view') || hasPermission('delivery.view')
    : key === 'stockTransactions'
        ? hasPermission('inventory.transaction.view') || hasPermission('material_issue.view')
        : key === 'materialArrivals'
            ? hasPermission('receipt.view') || hasPermission('material_issue.view')
            : key === 'qualityChecks'
            ? hasPermission('production.qc.view') || hasPermission('receipt.view')
                : key === 'rejectionReports'
                    ? hasPermission('rejection.view') || hasPermission('receipt.view')
                    : hasPermission('inventory.view'));
const writePermissionHint = (key) => key === 'qualityChecks'
    ? 'production.qc.manage (or receipt.create for pending Quality Checks)'
    : 'the permission required for this record operation';
const permissionError = (key) => Object.assign(
    new Error(`Requires permission: ${writePermissionHint(key)}.`),
    { status: 403 }
);
const canStoreWriteQualityChecks = (records) => records.every(({ id, data }) => {
    if (!isPendingQualityCheckData(data)) return false;
    const baseline = lastSynced.get('qualityChecks')?.get(String(id));
    if (!baseline) return !hasInitialQualityCheckApprovalValues(data);
    let before;
    try { before = JSON.parse(baseline); } catch { return false; }
    return !hasQualityCheckApprovalChanges(before, data);
});
const canWriteModule = (key) => {
    if (key === 'productionDispatchRequests') return false;
    if (isAdmin()) return true;
    return key === 'stockTransactions'
        ? ['inventory.adjust','material_issue.create','material_return.create','receipt.create','production.entry.create'].some(hasPermission)
        : key === 'materialArrivals'
            ? ['arrival.create','receipt.create','material_issue.confirm'].some(hasPermission)
            : key === 'qualityChecks'
                ? hasPermission('production.qc.manage') || hasPermission('receipt.create')
                : key === 'rejectionReports'
                    ? hasPermission('rejection.forward') || hasPermission('receipt.create')
                    : hasPermission('inventory.adjust');
};
const isPermissionError = (error) => error?.status === 401 || error?.status === 403;
const markPermissionDenied = (key, error) => {
    permissionDeniedKeys.add(key);
    pendingSaves.delete(key);
    setStatus(key, {
        permissionDenied: true,
        connected: true,
        lastError: error?.message || permissionError(key).message,
        pending: 0
    });
};
const clearPermissionDenials = () => {
    for (const key of permissionDeniedKeys) {
        permissionDeniedKeys.delete(key);
        setStatus(key, { permissionDenied: false, lastError: null });
    }
};

const request = async(path, options = {}) => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch(`${API_BASE}${path}`, {
            ...options,
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) }
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(payload.error || `Records request failed (${response.status})`);
            error.status = response.status;
            if (payload.code) error.code = payload.code;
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
/* Pull: server -> localStorage (startup + periodic refresh)           */
/* ------------------------------------------------------------------ */

/**
 * Merges the server's records into the local working copy.
 * Rules:
 *   - server record wins for ids it holds (other devices' newer saves),
 *   - local-only ids are KEPT (unsynced work — pushed on next save),
 *   - an id we had synced (version known) that vanished server-side was
 *     deleted elsewhere -> removed locally.
 * An empty server list never wipes local work.
 */
const mergeServerRecords = (key, serverRecords) => {
    const versionMap = versionsFor(key);
    const local = readLocalArray(key);
    const localById = new Map(local.map((record) => [String(record?.id ?? ''), record]));
    const serverIds = new Set();

    const merged = serverRecords.map((record) => {
        const id = String(record.id);
        serverIds.add(id);
        versionMap[id] = record.version;
        return normalizeRecord(key, record.data);
    });

    // Records deleted on another device (we knew a version, server dropped it)
    for (const [id, record] of localById) {
        if (WORKFLOW_API_OWNED_KEYS.has(key)) continue;
        if (id && !serverIds.has(id) && versionMap[id] !== undefined) continue; // dropped
        if (id && !serverIds.has(id)) merged.push(record); // never synced — keep
    }

    const serverJsonById = new Map(serverRecords.map((record) => [String(record.id), JSON.stringify(normalizeRecord(key, record.data))]));
    lastSynced.set(key, serverJsonById);

    if (merged.length || readLocalArray(key).length) writeLocalArray(key, merged);
    persistVersions();
    return merged.length;
};

/** Pulls module keys from the server. Safe while offline (keeps local). */
export const pullRecordsFromServer = async(keys = MODULE_KEYS) => {
    if (pullInFlight) return;
    const requested = Array.isArray(keys) ? keys.filter((key) => MODULE_KEYS.includes(key)) : MODULE_KEYS;
    if (!requested.length) return;
    pullInFlight = true;
    if (!versions || Object.keys(versions).length === 0) loadVersions();
    try {
        for (const key of requested) {
            if (!canReadModule(key)) {
                failedPulls.delete(key);
                permissionDeniedKeys.delete(key);
                setStatus(key, {
                    accessSkipped: true,
                    permissionDenied: false,
                    connected: true,
                    lastError: null,
                    pending: 0
                });
                continue;
            }
            try {
                const payload = await request(`/records/${encodeURIComponent(key)}`);
                mergeServerRecords(key, Array.isArray(payload.records) ? payload.records : []);
                failedPulls.delete(key);
                if (WORKFLOW_API_OWNED_KEYS.has(key)) {
                    pendingSaves.delete(key);
                    permissionDeniedKeys.delete(key);
                }
                setStatus(key, {
                    connected: true,
                    accessSkipped: false,
                    permissionDenied: false,
                    lastSyncAt: new Date().toISOString(),
                    pending: 0,
                    ...(statusBy[key]?.manualReviewRequired ? {} : { lastError: null })
                });
                // Local records the server has never seen (first run after a
                // cache rebuild, or work done while offline) are pushed right away.
                const versionMap = versionsFor(key);
                const hasUnsynced = readLocalArray(key).some((record) => {
                    const id = String(record?.id ?? '');
                    return id && versionMap[id] === undefined;
                });
                if (hasUnsynced && !WORKFLOW_API_OWNED_KEYS.has(key)) scheduleSave(key);
            } catch (error) {
                const denied = isPermissionError(error);
                if (denied) failedPulls.delete(key); else failedPulls.add(key);
                setStatus(key, { permissionDenied: denied, connected: denied ? true : false, lastError: error.message, pending: pendingSaves.has(key) ? 1 : 0 });
            }
        }
    } finally {
        pullInFlight = false;
    }
};

/* ------------------------------------------------------------------ */
/* Save: diff local -> server (per record, with versions)              */
/* ------------------------------------------------------------------ */

/** Ids the server confirmed but the current browser cache no longer holds.
 *  For controlled-workflow keys this is a stale cache signal, never a delete. */
const missingSyncedIds = (key, local) => {
    const synced = lastSynced.get(key);
    if (!synced || !CONTROLLED_WORKFLOW_KEYS.has(key)) return [];
    const seen = new Set(local.map((record) => String(record?.id ?? '')).filter(Boolean));
    return [...synced.keys()].filter((id) => id && !seen.has(id));
};

const computeDiff = (key, local) => {
    const synced = lastSynced.get(key) || new Map();
    const versionMap = versionsFor(key);
    const records = [];
    const deletes = [];
    const seen = new Set();

    for (const record of local) {
        const id = String(record?.id ?? '');
        if (!id) continue;
        seen.add(id);
        const json = JSON.stringify(record);
        if (synced.get(id) !== json) {
            records.push({ id, data: record, version: Number(versionMap[id] || 0) });
        }
    }
    // A missing id in a ledger/history cache is never a permanent-delete
    // request. Reconcile from the server instead of replaying the illegal PUT.
    if (!CONTROLLED_WORKFLOW_KEYS.has(key)) {
        for (const [id] of synced) {
            if (!seen.has(id)) deletes.push({ id, version: Number(versionMap[id] || 0) });
        }
    }
    const syncableRecords = key === 'qualityChecks'
        ? filterReceiptQualityCheckResultsFromModuleSync(records)
        : records;
    return { records: syncableRecords, deletes };
};

export const filterReceiptQualityCheckResultsFromModuleSync = (records) =>
    records.filter(({ data }) => !data?.receiptNumber || isPendingQualityCheckData(data));

const deletionReasonsFor = (key) => {
    try {
        return JSON.parse(localStorage.getItem('erp_record_delete_reasons') || '{}')?.[key] || {};
    } catch { return {}; }
};
const clearDeletionReasons = (key, ids) => {
    try {
        const all = JSON.parse(localStorage.getItem('erp_record_delete_reasons') || '{}');
        const reasons = all?.[key] || {};
        for (const id of ids) delete reasons[id];
        all[key] = reasons;
        localStorage.setItem('erp_record_delete_reasons', JSON.stringify(all));
    } catch { /* leave deletion audit metadata untouched */ }
};

/** Applies the server response: versions up, conflicts adopted locally. */
const applySaveResult = (key, local, payload, sentRecords, sentDeletes) => {
    const versionMap = versionsFor(key);
    const synced = lastSynced.get(key) || new Map();
    let array = [...local];

    for (const saved of payload.saved || []) {
        versionMap[saved.id] = saved.version;
    }
    const deletedIds = new Set(payload.deleted || []);
    for (const id of deletedIds) {
        delete versionMap[id];
        synced.delete(id);
    }
    clearDeletionReasons(key, [...deletedIds]);
    array = array.filter((record) => !deletedIds.has(String(record?.id ?? '')));

    const conflicts = payload.conflicts || [];
    if (conflicts.length) {
        const conflictById = new Map(conflicts.map((conflict) => [String(conflict.id), conflict]));
        array = array.map((record) => {
            const conflict = conflictById.get(String(record?.id ?? ''));
            return conflict ? conflict.data : record;
        });
        for (const conflict of conflicts) {
            const id = String(conflict.id);
            versionMap[id] = conflict.version;
            synced.set(id, JSON.stringify(conflict.data));
        }
    }

    // Confirmed records become the new sync baseline
    for (const sent of sentRecords) {
        if (!conflicts.some((conflict) => String(conflict.id) === sent.id)) {
            synced.set(sent.id, JSON.stringify(sent.data));
        }
    }
    lastSynced.set(key, synced);
    persistVersions();
    writeLocalArray(key, array);
    return conflicts;
};

export const saveRecordsToServer = async(key) => {
    if (!MODULE_KEYS.includes(key) || inFlight.has(key)) return false;
    if (WORKFLOW_API_OWNED_KEYS.has(key)) {
        pendingSaves.delete(key);
        permissionDeniedKeys.delete(key);
        await pullRecordsFromServer([key]);
        return true;
    }
    if (permissionDeniedKeys.has(key)) return false;
    if (!canWriteModule(key)) {
        markPermissionDenied(key, permissionError(key));
        return false;
    }

    let local = readLocalArray(key);
    // If a cache filter or storage reset dropped ids that the server already
    // confirmed, heal the cache before diffing. The authoritative row stays
    // untouched; only the local working copy is rebuilt.
    if (missingSyncedIds(key, local).length) {
        await pullRecordsFromServer([key]);
        local = readLocalArray(key);
    }

    const { records, deletes } = computeDiff(key, local);
    if (key === 'qualityChecks' && !isAdmin() && !hasPermission('production.qc.manage') &&
        !canStoreWriteQualityChecks(records)) {
        markPermissionDenied(key, Object.assign(
            new Error('Requires permission: production.qc.manage to approve or change Quality Check results.'),
            { status: 403 }
        ));
        return false;
    }
    if (records.length === 0 && deletes.length === 0) {
        pendingSaves.delete(key);
        // A retained rejected operation keeps its review notice until explicitly acknowledged.
        setStatus(key, { pending: 0, connected: true, ...(statusBy[key]?.manualReviewRequired ? {} : { lastError: null }) });
        return true;
    }
    inFlight.add(key);
    setStatus(key, { pending: records.length + deletes.length });
    try {
        const payload = await request(`/records/${encodeURIComponent(key)}`, {
            method: 'PUT',
            body: JSON.stringify({ records, deletes, reasons: deletionReasonsFor(key), updatedBy: getUpdatedBy() })
        });
        pendingSaves.delete(key);
        const conflicts = applySaveResult(key, local, payload, records, deletes);
        setStatus(key, {
            connected: true,
            permissionDenied: false,
            lastSyncAt: new Date().toISOString(),
            pending: 0,
            ...(statusBy[key]?.manualReviewRequired ? {} : { lastError: null })
        });
        emit('erp-records-synced', { key, saved: (payload.saved || []).length, deleted: (payload.deleted || []).length, conflicts: conflicts.length });
        if (conflicts.length) {
            console.warn(`[${key}] ${conflicts.length} record(s) were changed by another user — the server copy was applied.`);
            emit('erp-records-conflict', { key, conflicts });
        }
        // A conflict adopt re-wrote localStorage: check whether more changes remain
        const nextLocal = readLocalArray(key);
        const followUp = computeDiff(key, nextLocal);
        if (missingSyncedIds(key, nextLocal).length) pullRecordsFromServer([key]);
        if (followUp.records.length || followUp.deletes.length) scheduleSave(key);
        return true;
    } catch (error) {
        const denied = isPermissionError(error);
        const protectedDelete = error?.status === 409 && (
            error.code === 'PROTECTED_DELETE' ||
            /must be reversed or cancelled through its controlled workflow/i.test(error.message || '')
        );
        if (denied || protectedDelete) pendingSaves.delete(key);
        else pendingSaves.add(key); // only transient failures are auto-retried

        if (protectedDelete) {
            rejectedOperations.set(key, {
                key,
                at: new Date().toISOString(),
                code: error.code || 'PROTECTED_DELETE',
                error: error.message,
                records,
                deletes
            });
            // Do not mark the rejected change as synced. Rebuild only the local
            // cache from the authoritative server; the rejected operation is
            // retained above for review.
            pullRecordsFromServer([key]);
            setStatus(key, {
                permissionDenied: false,
                connected: true,
                manualReviewRequired: true,
                rejectedCount: deletes.length || records.length,
                lastError: `${error.message} The server record was retained; refresh and use the controlled workflow.`,
                pending: 0
            });
        } else {
            if (denied) markPermissionDenied(key, error);
            else setStatus(key, {
                    permissionDenied: false,
                    connected: false,
                    manualReviewRequired: false,
                    lastError: error.message,
                    pending: records.length + deletes.length
                });
        }
        return false;
    } finally {
        inFlight.delete(key);
    }
};

/** Atomically create a module record. A duplicate id is returned as a conflict. */
export const createRecordOnServer = async(key, record) => {
    if (!MODULE_KEYS.includes(key)) throw new Error(`Unsupported shared record key '${key}'.`);
    if (permissionDeniedKeys.has(key)) throw permissionError(key);
    if (!canWriteModule(key)) throw permissionError(key);
    const normalized = normalizeRecord(key, record);
    const id = String(normalized?.id || '');
    if (!id) throw new Error('A shared record needs an id.');
    let payload;
    try {
        payload = await request(`/records/${encodeURIComponent(key)}`, {
            method: 'PUT',
            body: JSON.stringify({ records: [{ id, data: normalized, version: 0 }], deletes: [], updatedBy: getUpdatedBy() })
        });
    } catch (error) {
        if (isPermissionError(error)) markPermissionDenied(key, error);
        throw error;
    }
    if (!(payload.saved || []).some((saved) => String(saved.id) === id)) {
        await pullRecordsFromServer();
        throw new Error(`A record with id '${id}' already exists.`);
    }
    await pullRecordsFromServer();
    return normalized;
};

/** Update a record using the server version as a compare-and-swap guard. */
export const updateRecordOnServer = async(key, id, update) => {
    if (!MODULE_KEYS.includes(key)) throw new Error(`Unsupported shared record key '${key}'.`);
    if (permissionDeniedKeys.has(key)) throw permissionError(key);
    if (!canWriteModule(key)) throw permissionError(key);
    const recordId = String(id || '');
    let remote;
    try {
        remote = await request(`/records/${encodeURIComponent(key)}`);
    } catch (error) {
        if (isPermissionError(error)) markPermissionDenied(key, error);
        throw error;
    }
    const current = (remote.records || []).find((record) => String(record.id) === recordId);
    if (!current) throw new Error(`Shared record '${recordId}' was not found.`);
    const next = typeof update === 'function' ? update(current.data) : update;
    let payload;
    try {
        payload = await request(`/records/${encodeURIComponent(key)}`, {
            method: 'PUT',
            body: JSON.stringify({ records: [{ id: recordId, data: next, version: current.version }], deletes: [], updatedBy: getUpdatedBy() })
        });
    } catch (error) {
        if (isPermissionError(error)) markPermissionDenied(key, error);
        throw error;
    }
    if (!(payload.saved || []).some((saved) => String(saved.id) === recordId)) {
        await pullRecordsFromServer();
        throw new Error(`Shared record '${recordId}' changed in another session. Refresh and retry.`);
    }
    await pullRecordsFromServer();
    return next;
};

/** Flushes every queued key (used by the banner's "Retry now" + on unload). */
export const flushRecords = async() => {
    const keys = new Set([...pendingSaves, ...MODULE_KEYS].filter(canWriteModule));
    let ok = true;
    for (const key of keys) {
        const result = await saveRecordsToServer(key);
        ok = ok && result;
    }
    return ok;
};

export const getRecordsStatus = (key) => ({
    ...(statusBy[key] || { pending: 0 }),
    rejectedOperation: rejectedOperations.has(key) ? { ...rejectedOperations.get(key) } : null
});
export const getModuleRecordKeys = () => [...MODULE_KEYS];

/** Explicitly acknowledge a rejected controlled-workflow operation. The
 *  rejection is never cleared by a successful save or an automatic retry. */
export const acknowledgeRejectedOperation = (key) => {
    if (!rejectedOperations.delete(key)) return false;
    setStatus(key, { manualReviewRequired: false, rejectedCount: 0, lastError: null });
    return true;
};

/* ------------------------------------------------------------------ */
/* Wiring: watch for local changes to module keys                      */
/* ------------------------------------------------------------------ */

const debounceTimers = {};

const scheduleSave = (key) => {
    if (WORKFLOW_API_OWNED_KEYS.has(key)) {
        pendingSaves.delete(key);
        pullRecordsFromServer([key]);
        return;
    }
    if (debounceTimers[key]) window.clearTimeout(debounceTimers[key]);
    debounceTimers[key] = window.setTimeout(() => {
        delete debounceTimers[key];
        saveRecordsToServer(key);
    }, SAVE_DEBOUNCE_MS);
};

let started = false;

export const startRecordsSync = () => {
    if (started || typeof window === 'undefined') return;
    started = true;
    loadVersions();

    window.addEventListener('erp-department-changed', () => {
        // Reconcile retained local edits before pulling server snapshots, so a
        // department switch cannot replace an unsent local change.
        clearPermissionDenials();
        Promise.all(MODULE_KEYS.filter(canWriteModule).map((key) => saveRecordsToServer(key)))
            .finally(() => pullRecordsFromServer());
    });

    window.addEventListener('erp-auth-permissions-updated', () => {
        clearPermissionDenials();
        Promise.all(MODULE_KEYS.filter(canWriteModule).map((key) => saveRecordsToServer(key)))
            .finally(() => pullRecordsFromServer());
    });

    // Any local write to a module key (pages, console scripts, other tabs'
    // storage events are not captured) triggers a debounced diff save.
    window.addEventListener('erp-state-change', (event) => {
        const key = event.detail?.key;
        if (key && MODULE_KEYS.includes(key)) scheduleSave(key);
    });

    // Periodic retry for keys queued by an outage
    window.setInterval(() => {
        if (failedPulls.size) pullRecordsFromServer();
        for (const key of pendingSaves) {
            if (!inFlight.has(key)) saveRecordsToServer(key);
        }
    }, RETRY_INTERVAL_MS);

    // Last-chance flush when the tab is hidden or closed
    const flushOnHide = () => {
        if (pendingSaves.size === 0) return;
        for (const key of pendingSaves) {
            if (!canWriteModule(key) || permissionDeniedKeys.has(key)) continue;
            const local = readLocalArray(key);
            const { records, deletes } = computeDiff(key, local);
            if (records.length === 0 && deletes.length === 0) continue;
            if (key === 'qualityChecks' && !isAdmin() && !hasPermission('production.qc.manage') &&
                !canStoreWriteQualityChecks(records)) {
                markPermissionDenied(key, Object.assign(
                    new Error('Requires permission: production.qc.manage to approve or change Quality Check results.'),
                    { status: 403 }
                ));
                continue;
            }
            const body = JSON.stringify({ records, deletes, reasons: deletionReasonsFor(key), updatedBy: getUpdatedBy() });
            try {
                if (navigator?.sendBeacon) {
                    fetch(`${API_BASE}/records/${encodeURIComponent(key)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body, keepalive: true }).catch(() => {});
                } else {
                    fetch(`${API_BASE}/records/${encodeURIComponent(key)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body, keepalive: true }).catch(() => {});
                }
            } catch {
                /* ignore unload failure */
            }
        }
    };
    window.addEventListener('beforeunload', flushOnHide);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushOnHide();
    });
};

export { MODULE_KEYS as RECORD_MODULE_KEYS };

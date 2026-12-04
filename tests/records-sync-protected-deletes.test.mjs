/** Client-side regression tests for protected record synchronization. */
let checks = 0;
let failures = 0;
const check = (condition, label, detail = '') => {
    if (condition) {
        checks += 1;
        console.log(`PASS ${label}`);
    } else {
        failures += 1;
        console.error(`FAIL ${label}${detail ? ` — ${detail}` : ''}`);
    }
};

class MemoryStorage {
    constructor(seed = {}) {
        this.map = new Map(Object.entries(seed));
    }
    get length() { return this.map.size; }
    key(index) { return [...this.map.keys()][index] ?? null; }
    getItem(key) { return this.map.has(String(key)) ? this.map.get(String(key)) : null; }
    setItem(key, value) { this.map.set(String(key), String(value)); }
    removeItem(key) { this.map.delete(String(key)); }
    clear() { this.map.clear(); }
}

let fetchCalls = [];
let fetchResponses = [];
let windowListeners = new Map();
const installGlobals = (seed = {}) => {
    fetchCalls = [];
    fetchResponses = [];
    windowListeners = new Map();
    const storage = new MemoryStorage({
        erp_auth: JSON.stringify({
            isLoggedIn: true, roleKey: 'admin', role: 'Administrator',
            email: 'admin@example.test', username: 'Administrator', token: 'test-token'
        }),
        ...seed
    });
    globalThis.localStorage = storage;
    globalThis.window = {
        location: { port: '3001', hostname: 'localhost', href: 'http://localhost:3001/' },
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        addEventListener: (name, listener) => {
            const listeners = windowListeners.get(name) || [];
            listeners.push(listener);
            windowListeners.set(name, listeners);
        },
        removeEventListener: () => {},
        dispatchEvent: () => true
    };
    globalThis.CustomEvent = class CustomEvent {
        constructor(type, options = {}) {
            this.type = type;
            this.detail = options.detail;
        }
    };
    Object.defineProperty(globalThis, 'navigator', { value: { sendBeacon: () => true }, configurable: true });
    globalThis.document = { visibilityState: 'visible', addEventListener: () => {} };
    globalThis.fetch = async(url, options = {}) => {
        fetchCalls.push({
            url: String(url),
            method: String(options.method || 'GET'),
            body: options.body ? JSON.parse(options.body) : null
        });
        const next = fetchResponses.shift();
        if (!next) throw new Error(`Unexpected fetch: ${options.method || 'GET'} ${url}`);
        return {
            ok: next.status >= 200 && next.status < 300,
            status: next.status,
            json: async() => next.body
        };
    };
    return storage;
};

const respond = (status, body) => fetchResponses.push({ status, body });
const record = (id, extra = {}) => ({ id, qcNumber: id, status: 'Approved', ...extra });

let moduleSequence = 0;
const freshRecordsSync = async() => {
    moduleSequence += 1;
    return import(`../src/services/recordsSync.js?protected-delete-test=${moduleSequence}`);
};

try {
    // A protected record missing from the local cache is a stale cache, not a
    // permanent delete. The client re-pulls the authoritative row.
    {
        const storage = installGlobals({ qualityChecks: '[]' });
        const sync = await freshRecordsSync();
        respond(200, { key: 'qualityChecks', records: [{ id: 'QC-1', version: 1, data: record('QC-1') }] });
        await sync.pullRecordsFromServer(['qualityChecks']);
        check(JSON.parse(storage.getItem('qualityChecks')).some((row) => row.id === 'QC-1'), 'Server-confirmed QC is present in the local cache');

        // Simulate a legacy restore/cache filter dropping the QC id.
        storage.setItem('qualityChecks', '[]');
        fetchCalls = [];
        respond(200, { key: 'qualityChecks', records: [{ id: 'QC-1', version: 1, data: record('QC-1') }] });
        await sync.saveRecordsToServer('qualityChecks');
        const putCalls = fetchCalls.filter((call) => call.method === 'PUT');
        check(putCalls.length === 0, 'Stale QC cache does not send a protected-delete PUT');
        check(JSON.parse(storage.getItem('qualityChecks')).some((row) => row.id === 'QC-1'), 'Stale QC cache is healed from PostgreSQL');
        const status = sync.getRecordsStatus('qualityChecks');
        check(!status.lastError && status.pending === 0, 'Healed QC cache has no error or pending change', JSON.stringify(status));
    }

    // A controlled-workflow 409 is terminal, retained for review, and never
    // presented as a confirmed save or retried as an offline outage.
    {
        installGlobals({ stockTransactions: '[]' });
        const sync = await freshRecordsSync();
        respond(200, { key: 'stockTransactions', records: [{ id: 'TX-1', version: 1, data: { id: 'TX-1', status: 'Posted' } }] });
        await sync.pullRecordsFromServer(['stockTransactions']);
        localStorage.setItem('stockTransactions', JSON.stringify([{ id: 'TX-1', status: 'Cancelled', cancelReason: 'mistake' }]));
        fetchCalls = [];
        respond(409, { error: 'This record type must be reversed or cancelled through its controlled workflow; permanent deletion is not allowed.', code: 'PROTECTED_DELETE' });
        respond(200, { key: 'stockTransactions', records: [{ id: 'TX-1', version: 1, data: { id: 'TX-1', status: 'Posted' } }] });
        const saved = await sync.saveRecordsToServer('stockTransactions');
        check(saved === false, 'Protected-workflow rejection is not reported as a successful save');
        const status = sync.getRecordsStatus('stockTransactions');
        check(status.manualReviewRequired === true, 'Protected-workflow rejection is flagged for manual review');
        check(status.pending === 0 && status.connected === true, 'Protected-workflow rejection is not left in the retry queue');
        check(Boolean(status.rejectedOperation && status.rejectedOperation.error), 'Rejected operation is retained with its server error');
        check(fetchCalls.filter((call) => call.method === 'PUT').length === 1, 'Protected-workflow rejection is not automatically replayed');
        respond(200, { key: 'stockTransactions', records: [{ id: 'TX-1', version: 1, data: { id: 'TX-1', status: 'Posted' } }] });
        await sync.pullRecordsFromServer(['stockTransactions']);
        const afterPull = sync.getRecordsStatus('stockTransactions');
        check(afterPull.manualReviewRequired === true && Boolean(afterPull.lastError), 'Manual-review notice survives the reconciliation pull');
        check(sync.acknowledgeRejectedOperation('stockTransactions') === true, 'Rejected operation can be explicitly acknowledged');
        check(!sync.getRecordsStatus('stockTransactions').manualReviewRequired, 'Explicit acknowledgement clears only the review flag');
    }

    // Transient failures stay queued; a later successful response clears them.
    {
        installGlobals({ qualityChecks: '[]' });
        const sync = await freshRecordsSync();
        respond(200, { key: 'qualityChecks', records: [{ id: 'QC-2', version: 1, data: record('QC-2') }] });
        await sync.pullRecordsFromServer(['qualityChecks']);
        localStorage.setItem('qualityChecks', JSON.stringify([record('QC-2', { remarks: 'edited' })]));
        fetchCalls = [];
        respond(500, { error: 'Temporary database failure' });
        const failed = await sync.saveRecordsToServer('qualityChecks');
        check(failed === false, 'Transient failure is reported as failed');
        const failedStatus = sync.getRecordsStatus('qualityChecks');
        check(failedStatus.pending === 1 && failedStatus.connected === false, 'Transient failure remains queued for retry', JSON.stringify(failedStatus));
        check(failedStatus.lastError === 'Temporary database failure', 'Transient failure keeps the server error');

        respond(200, { key: 'qualityChecks', saved: [{ id: 'QC-2', version: 2 }], deleted: [], conflicts: [] });
        const retried = await sync.saveRecordsToServer('qualityChecks');
        check(retried === true, 'Retry after transient failure succeeds');
        const successStatus = sync.getRecordsStatus('qualityChecks');
        check(successStatus.pending === 0 && successStatus.connected === true && !successStatus.lastError, 'Successful retry clears the queue and error', JSON.stringify(successStatus));
        check(JSON.parse(localStorage.getItem('erp_record_versions')).qualityChecks['QC-2'] === 2, 'Successful retry persists the confirmed server version');
    }

    // A Store Manager can write pending QC records but cannot finalize one;
    // a denied write is shown once and is not left in the retry queue.
    {
        const storage = installGlobals({
            erp_auth: JSON.stringify({
                isLoggedIn: true, roleKey: 'store_manager', role: 'Store Manager',
                department: 'Store Department', token: 'store-token'
            }),
            qualityChecks: '[]'
        });
        const sync = await freshRecordsSync();
        const pending = { id: 'QC-STORE-1', qcNumber: 'QC-STORE-1', status: 'Pending Quality Check', items: [{ acceptedQty: 0, rejectedQty: 0 }] };
        respond(200, { key: 'qualityChecks', records: [{ id: pending.id, version: 1, data: pending }] });
        await sync.pullRecordsFromServer(['qualityChecks']);
        storage.setItem('qualityChecks', JSON.stringify([{ ...pending, status: 'Approved', items: [{ acceptedQty: 1, rejectedQty: 0 }] }]));
        fetchCalls = [];
        const result = await sync.saveRecordsToServer('qualityChecks');
        check(result === false, 'Store QC approval is not reported as saved');
        check(fetchCalls.filter((call) => call.method === 'PUT').length === 0, 'Store QC approval is blocked before sending');
        const deniedStatus = sync.getRecordsStatus('qualityChecks');
        check(deniedStatus.pending === 0 && deniedStatus.permissionDenied, 'Denied Store QC approval is not counted as queued');
        check(/Requires permission: production\.qc\.manage/.test(deniedStatus.lastError), 'Denied Store QC approval names the missing permission');
        await sync.saveRecordsToServer('qualityChecks');
        check(fetchCalls.filter((call) => call.method === 'PUT').length === 0, 'Denied QC key is not retried automatically');
    }

    {
        const storage = installGlobals({
            erp_auth: JSON.stringify({
                isLoggedIn: true, roleKey: 'store_manager', role: 'Store Manager',
                department: 'Store Department', token: 'store-token'
            }),
            qualityChecks: '[]'
        });
        const sync = await freshRecordsSync();
        const pending = { id: 'QC-STORE-PENDING', qcNumber: 'QC-STORE-PENDING', status: 'Pending Quality Check', items: [{ acceptedQty: 0, rejectedQty: 0 }] };
        respond(200, { key: 'qualityChecks', records: [{ id: pending.id, version: 1, data: pending }] });
        await sync.pullRecordsFromServer(['qualityChecks']);
        storage.setItem('qualityChecks', JSON.stringify([{ ...pending, status: 'Under Inspection', remarks: 'Inspection started' }]));
        respond(200, { key: 'qualityChecks', saved: [{ id: pending.id, version: 2 }], deleted: [], conflicts: [] });
        const saved = await sync.saveRecordsToServer('qualityChecks');
        check(saved === true, 'Store Manager can sync a pending QC update');
        check(fetchCalls.some((call) => call.method === 'PUT' && call.url.endsWith('/records/qualityChecks')),
            'Pending QC update is sent to the shared-record API');
        check(sync.getRecordsStatus('qualityChecks').pending === 0, 'Confirmed pending QC update is not left queued');
    }

    // beforeunload must not bypass module permissions, and direct helpers must
    // refuse unauthorized writes before making even a read request.
    {
        const storage = installGlobals({ qualityChecks: '[]' });
        const sync = await freshRecordsSync();
        const existing = record('QC-UNLOAD-1');
        respond(200, { key: 'qualityChecks', records: [{ id: existing.id, version: 1, data: existing }] });
        await sync.pullRecordsFromServer(['qualityChecks']);
        storage.setItem('qualityChecks', JSON.stringify([record(existing.id, { remarks: 'offline change' })]));
        respond(500, { error: 'Temporary database failure' });
        await sync.saveRecordsToServer('qualityChecks');
        sync.startRecordsSync();
        storage.setItem('erp_auth', JSON.stringify({
            isLoggedIn: true, roleKey: 'sales_employee', role: 'Sales Employee',
            department: 'Sales Department', token: 'sales-token'
        }));
        fetchCalls = [];
        for (const listener of windowListeners.get('beforeunload') || []) listener();
        let createDenied = false;
        let updateDenied = false;
        try { await sync.createRecordOnServer('qualityChecks', record('QC-SALES-CREATE')); }
        catch (error) { createDenied = /Requires permission:/.test(error.message); }
        try { await sync.updateRecordOnServer('qualityChecks', 'QC-UNLOAD-1', { ...existing, remarks: 'forbidden' }); }
        catch (error) { updateDenied = /Requires permission:/.test(error.message); }
        check(fetchCalls.length === 0, 'Unauthorized visibility/unload flush and direct helpers make no server requests');
        check(createDenied && updateDenied, 'Direct create/update helpers return a permission-specific error');
    }

    // Browser archive restore utility must not exist; PostgreSQL owns records.
    {
        const { existsSync } = await import('node:fs');
        check(existsSync(new URL('../src/utils/backupManager.js', import.meta.url)) === false,
            'Browser archive restore utility is removed');
        check(!fetchCalls.some((call) => call.url.includes('/legacy/import') || call.url.includes('/legacy/preview')),
            'Protected sync never calls a legacy import endpoint');
    }

    console.log(`\nProtected record sync regression: ${checks} passed, ${failures} failed.`);
    process.exit(failures === 0 ? 0 : 1);
} catch (error) {
    console.error(error);
    process.exit(1);
}

import assert from 'node:assert/strict';
import {
    classifyErpStateKey,
    findTruncateCascadeRisks
} from '../scripts/reset-business-data.js';
import { createResetEpochGuard } from '../server/dataResetEpoch.js';
import {
    DATA_RESET_EPOCH_KEY,
    reconcileBusinessDataResetEpoch
} from '../src/services/dataResetEpoch.js';

class MemoryStorage {
    values = new Map();
    get length() { return this.values.size; }
    key(index) { return [...this.values.keys()][index] ?? null; }
    getItem(key) { return this.values.get(key) ?? null; }
    setItem(key, value) { this.values.set(String(key), String(value)); }
    clear() { this.values.clear(); }
}

const storage = new MemoryStorage();
storage.setItem('erp_auth', JSON.stringify({ token: 'keep-this-token' }));
storage.setItem('uiPreferences', JSON.stringify({ density: 'compact' }));
storage.setItem('theme', 'dark');
storage.setItem('projectRequests', JSON.stringify([{ projectId: 'old' }]));
storage.setItem('erp_record_versions', JSON.stringify({ stockTransactions: {} }));
storage.setItem(DATA_RESET_EPOCH_KEY, 'old-epoch');

const cachedDocuments = new Map([['old-drawing', new Blob(['old document'])]]);
let indexedDbClosed = false;
const workflowDb = {
    objectStoreNames: { contains: () => true },
    transaction() {
        const tx = {
            objectStore() {
                return {
                    clear() {
                        cachedDocuments.clear();
                        queueMicrotask(() => tx.oncomplete?.());
                    }
                };
            },
            oncomplete: null,
            onerror: null,
            onabort: null
        };
        return tx;
    },
    close() { indexedDbClosed = true; }
};
globalThis.indexedDB = {
    open(name, version) {
        assert.equal(name, 'WorkflowFilesDB');
        assert.equal(version, 1);
        const request = { result: workflowDb, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
            request.onupgradeneeded?.();
            request.onsuccess?.();
        });
        return request;
    }
};

assert.equal(await reconcileBusinessDataResetEpoch('new-epoch', storage), true);
assert.equal(storage.getItem('erp_auth'), JSON.stringify({ token: 'keep-this-token' }));
assert.equal(storage.getItem('uiPreferences'), JSON.stringify({ density: 'compact' }));
assert.equal(storage.getItem('theme'), 'dark');
assert.equal(storage.getItem('projectRequests'), null);
assert.equal(storage.getItem('erp_record_versions'), null);
assert.equal(storage.getItem(DATA_RESET_EPOCH_KEY), 'new-epoch');
assert.equal(cachedDocuments.size, 0);
assert.equal(indexedDbClosed, true);
assert.equal(await reconcileBusinessDataResetEpoch('new-epoch', storage), false);

assert.equal(classifyErpStateKey('termsAndConditionsTemplates'), 'KEEP');
assert.equal(classifyErpStateKey('customerInvoiceHistory'), 'DELETE');
assert.equal(classifyErpStateKey('unknownUnclassifiedKey'), 'UNCLASSIFIED');
assert.deepEqual(
    findTruncateCascadeRisks(
        ['transaction_parent'],
        [
            { parent_table: 'transaction_parent', child_table: 'transaction_child' },
            { parent_table: 'transaction_child', child_table: 'kept_master' }
        ]
    ),
    ['transaction_child', 'kept_master']
);

const staleResponse = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
};
let staleWritePassed = false;
await createResetEpochGuard(async () => 'current-epoch')(
    { get: () => 'old-epoch' },
    staleResponse,
    () => { staleWritePassed = true; }
);
assert.equal(staleWritePassed, false);
assert.equal(staleResponse.statusCode, 409);
assert.equal(staleResponse.body.code, 'RESET_EPOCH_MISMATCH');
assert.equal(staleResponse.body.resetEpoch, 'current-epoch');

console.log('Business reset safety and client-cache tests passed.');

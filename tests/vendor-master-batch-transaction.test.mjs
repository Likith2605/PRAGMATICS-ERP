import assert from 'node:assert/strict';
import { CONFIG, handleVendorBatchCreate } from '../server/masterRoutes.js';

const createMockPool = ({ failVendorCode = '', existing = [] } = {}) => {
  const state = {
    vendors: new Map(existing.map((record) => [record.id, { ...record }])),
    idempotency: new Map(),
    audits: []
  };
  let beforeTransaction = null;
  const client = {
    async query(sql, params = []) {
      const statement = sql.replace(/\s+/g, ' ').trim();
      if (statement === 'BEGIN') {
        beforeTransaction = {
          vendors: new Map([...state.vendors].map(([key, value]) => [key, { ...value }])),
          idempotency: new Map([...state.idempotency].map(([key, value]) => [key, { ...value }])),
          audits: [...state.audits]
        };
        return { rowCount: null, rows: [] };
      }
      if (statement === 'COMMIT') {
        beforeTransaction = null;
        return { rowCount: null, rows: [] };
      }
      if (statement === 'ROLLBACK') {
        if (beforeTransaction) {
          state.vendors = beforeTransaction.vendors;
          state.idempotency = beforeTransaction.idempotency;
          state.audits = beforeTransaction.audits;
          beforeTransaction = null;
        }
        return { rowCount: null, rows: [] };
      }
      if (statement === 'LOCK TABLE vendors IN SHARE ROW EXCLUSIVE MODE') return { rowCount: null, rows: [] };
      if (/^INSERT INTO master_idempotency/.test(statement)) {
        const [token, kind, recordId, action, requestHash] = params;
        if (state.idempotency.has(token)) return { rowCount: 0, rows: [] };
        state.idempotency.set(token, { kind, record_id: recordId, action, request_hash: requestHash, response: {} });
        return { rowCount: 1, rows: [{ token }] };
      }
      if (/^SELECT request_hash,response,record_id FROM master_idempotency/.test(statement)) {
        const previous = state.idempotency.get(params[0]);
        return { rowCount: previous ? 1 : 0, rows: previous ? [previous] : [] };
      }
      if (/^UPDATE master_idempotency SET response=/.test(statement)) {
        const existing = state.idempotency.get(params[0]);
        if (existing) existing.response = JSON.parse(params[1]);
        return { rowCount: existing ? 1 : 0, rows: [] };
      }
      if (/^SELECT \* FROM vendors WHERE id=/.test(statement)) {
        const vendor = state.vendors.get(params[0]);
        return { rowCount: vendor ? 1 : 0, rows: vendor ? [vendor] : [] };
      }
      const duplicate = statement.match(/^SELECT id AS id, deleted_at FROM vendors WHERE lower\((vendor_code|name)\)=/);
      if (duplicate) {
        const column = duplicate[1];
        const matches = [...state.vendors.values()]
          .filter((record) => String(record[column] || '').trim().toLowerCase() === params[0]);
        return { rowCount: matches.length, rows: matches.map((record) => ({ id: record.id, deleted_at: record.deleted_at })) };
      }
      if (/^INSERT INTO vendors/.test(statement)) {
        const columns = statement.match(/INSERT INTO vendors \(([^)]+)\)/i)[1].split(',').map((column) => column.trim());
        const slots = statement.match(/VALUES \(([^)]+)\)/i)[1].split(',').map((slot) => Number(slot.match(/\$(\d+)/)[1]) - 1);
        const record = Object.fromEntries(columns.map((column, index) => [column, params[slots[index]]]));
        if (record.vendor_code === failVendorCode) {
          const error = new Error('test unique conflict');
          error.code = '23505';
          throw error;
        }
        record.payload = JSON.parse(record.payload);
        record.version = 1;
        record.deleted_at = null;
        record.deleted_by = '';
        record.delete_reason = '';
        record.source_key = '';
        record.legacy_id = '';
        state.vendors.set(record.id, record);
        return { rowCount: 1, rows: [record] };
      }
      if (/^INSERT INTO erp_audit_log/.test(statement)) {
        state.audits.push(params);
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL in vendor batch transaction test: ${statement}`);
    },
    release() {}
  };
  return { state, poolProvider: () => ({ connect: async () => client }) };
};

const request = {
  user: { id: 'vendor-import-test', email: 'buyer@example.invalid', role: 'Buyer' },
  get: () => '',
  body: {
    createToken: 'vendor-batch-test-001',
    data: [
      { rowNumber: 2, data: { name: 'Vendor One', vendorCode: 'V-1', product: 'Custom service' } },
      { rowNumber: 3, data: { name: 'Vendor Two', vendorCode: 'V-2', email: 'two@example.invalid' } }
    ]
  }
};

const invoke = async (mockPool, req = request) => {
  const response = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  await handleVendorBatchCreate(req, response, CONFIG.vendors, mockPool.poolProvider);
  return response;
};

const successfulPool = createMockPool();
const created = await invoke(successfulPool);
assert.equal(created.statusCode, 201);
assert.equal(created.body.imported, 2);
assert.equal(successfulPool.state.vendors.size, 2);
assert.equal(successfulPool.state.audits.length, 2);
assert.equal([...successfulPool.state.vendors.values()][0].status, 'Active');
assert.equal([...successfulPool.state.vendors.values()][0].payload.product, 'Custom service');

const replay = await invoke(successfulPool);
assert.equal(replay.body.idempotentReplay, true);
assert.equal(successfulPool.state.vendors.size, 2);
assert.equal(successfulPool.state.audits.length, 2);

const failingPool = createMockPool({ failVendorCode: 'V-2' });
await assert.rejects(invoke(failingPool), /Excel row 3: A vendor with this code or name already exists/);
assert.equal(failingPool.state.vendors.size, 0, 'later database failure rolls back prior vendor inserts');
assert.equal(failingPool.state.idempotency.size, 0, 'idempotency claims roll back');
assert.equal(failingPool.state.audits.length, 0, 'audit rows roll back with vendor rows');

const duplicateRequest = {
  ...request,
  body: {
    ...request.body,
    createToken: 'vendor-batch-duplicate-01',
    data: [
      { rowNumber: 5, data: { name: 'Repeated', vendorCode: 'V-X' } },
      { rowNumber: 6, data: { name: 'Other', vendorCode: 'v-x' } }
    ]
  }
};
const duplicatePool = createMockPool();
await assert.rejects(invoke(duplicatePool, duplicateRequest), /Excel row 6: Vendor Code "v-x" is duplicated/);
assert.equal(duplicatePool.state.vendors.size, 0);

const invalidPanRequest = {
  ...request,
  body: {
    ...request.body,
    createToken: 'vendor-batch-pan-0001',
    data: [{ rowNumber: 8, data: { name: 'Bad PAN', pan: 'not-a-pan' } }]
  }
};
const invalidPanPool = createMockPool();
await assert.rejects(invoke(invalidPanPool, invalidPanRequest), /Excel row 8: PAN must contain/);
assert.equal(invalidPanPool.state.vendors.size, 0);

const invalidStatusRequest = {
  ...request,
  body: {
    ...request.body,
    createToken: 'vendor-batch-status-01',
    data: [{ rowNumber: 9, data: { name: 'Bad Status', status: 'Paused' } }]
  }
};
const invalidStatusPool = createMockPool();
await assert.rejects(invoke(invalidStatusPool, invalidStatusRequest), /Excel row 9: Status must be Active or Inactive/);
assert.equal(invalidStatusPool.state.vendors.size, 0);

const existingPool = createMockPool({
  existing: [{ id: 'existing-vendor', vendor_code: 'V-OLD', name: 'Old Vendor', deleted_at: null }]
});
const conflictRequest = {
  ...request,
  body: {
    ...request.body,
    createToken: 'vendor-batch-existing-1',
    data: [{ rowNumber: 10, data: { name: 'Replacement Name', vendorCode: 'v-old' } }]
  }
};
await assert.rejects(invoke(existingPool, conflictRequest), /vendor code 'v-old' is already used by another active record/);
assert.equal(existingPool.state.vendors.size, 1, 'existing vendors remain untouched');

console.log('Vendor batch transaction checks passed: atomic commit, rollback, idempotent retry, duplicate detection, and PAN validation.');

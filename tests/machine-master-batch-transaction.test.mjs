import assert from 'node:assert/strict';
import { CONFIG, handleMachineBatchCreate } from '../server/masterRoutes.js';

const createMockPool = ({ failMachineId = '' } = {}) => {
  const state = { machines: new Map(), idempotency: new Map(), audits: [] };
  let beforeTransaction = null;
  const client = {
    async query(sql, params = []) {
      const statement = sql.replace(/\s+/g, ' ').trim();
      if (statement === 'BEGIN') {
        beforeTransaction = {
          machines: new Map(state.machines),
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
          state.machines = beforeTransaction.machines;
          state.idempotency = beforeTransaction.idempotency;
          state.audits = beforeTransaction.audits;
          beforeTransaction = null;
        }
        return { rowCount: null, rows: [] };
      }
      if (/^SELECT \* FROM department_catalog/.test(statement) ||
          /^SELECT \* FROM role_catalog/.test(statement) ||
          /^SELECT \* FROM role_permission_catalog/.test(statement)) {
        return { rowCount: 0, rows: [] };
      }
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
      if (/^SELECT \* FROM machines WHERE machine_id=/.test(statement)) {
        const machine = state.machines.get(params[0]);
        return { rowCount: machine ? 1 : 0, rows: machine ? [machine] : [] };
      }
      if (/^SELECT machine_id FROM machines WHERE upper\(machine_id\)=/.test(statement)) {
        const machine = [...state.machines.values()].find((record) => record.machine_id.toUpperCase() === params[0]);
        return { rowCount: machine ? 1 : 0, rows: machine ? [{ machine_id: machine.machine_id }] : [] };
      }
      if (/^INSERT INTO machines/.test(statement)) {
        const columns = statement.match(/INSERT INTO machines \(([^)]+)\)/i)[1].split(',').map((column) => column.trim());
        const slots = statement.match(/VALUES \(([^)]+)\)/i)[1].split(',').map((slot) => Number(slot.match(/\$(\d+)/)[1]) - 1);
        const record = Object.fromEntries(columns.map((column, index) => [column, params[slots[index]]]));
        if (record.machine_id === failMachineId) {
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
        state.machines.set(record.machine_id, record);
        return { rowCount: 1, rows: [record] };
      }
      if (/^INSERT INTO erp_audit_log/.test(statement)) {
        state.audits.push(params);
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL in batch transaction test: ${statement}`);
    },
    release() {}
  };
  return { state, poolProvider: () => ({ connect: async () => client }) };
};

const request = {
  user: { id: 'test-admin', email: 'admin@example.invalid', role: 'Administrator' },
  get: () => '',
  body: {
    createToken: 'machine-batch-test-001',
    data: [
      { rowNumber: 2, data: { machineId: 'BATCH-1', name: 'Batch Machine One', department: 'Production Department', status: 'Active' } },
      { rowNumber: 3, data: { machineId: 'BATCH-2', name: 'Batch Machine Two', department: 'Production Department', status: 'Inactive' } }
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
  await handleMachineBatchCreate(req, response, CONFIG.machines, mockPool.poolProvider);
  return response;
};

const successfulPool = createMockPool();
const created = await invoke(successfulPool);
assert.equal(created.statusCode, 201);
assert.equal(created.body.imported, 2);
assert.equal(successfulPool.state.machines.size, 2);
assert.equal(successfulPool.state.audits.length, 2, 'audit entries commit with the machine rows');
assert.equal(successfulPool.state.machines.get('BATCH-1').payload.rowNumber, undefined, 'Excel row metadata is not persisted');

const replay = await invoke(successfulPool);
assert.equal(replay.body.idempotentReplay, true, 'retrying the same batch is idempotent');
assert.equal(successfulPool.state.machines.size, 2, 'batch retry does not create duplicates');
assert.equal(successfulPool.state.audits.length, 2);

const failingPool = createMockPool({ failMachineId: 'BATCH-2' });
await assert.rejects(invoke(failingPool), /Excel row 3: A machine with this ID already exists/);
assert.equal(failingPool.state.machines.size, 0, 'later-row conflict rolls back earlier machine inserts');
assert.equal(failingPool.state.idempotency.size, 0, 'idempotency claims roll back with failed batch');
assert.equal(failingPool.state.audits.length, 0, 'audit rows roll back with failed batch');

const invalidRequest = {
  ...request,
  body: {
    ...request.body,
    createToken: 'machine-batch-invalid-01',
    data: [{ rowNumber: 7, data: { machineId: 'BAD-STATUS', name: 'Bad status', department: 'Production Department', status: 'Paused' } }]
  }
};
const invalidPool = createMockPool();
await assert.rejects(invoke(invalidPool, invalidRequest), /Excel row 7: Status must be Active or Inactive/);
assert.equal(invalidPool.state.machines.size, 0, 'server-side validation rejects invalid import rows');

console.log('Machine Master batch transaction checks passed: atomic commit, rollback, idempotent retry, and server validation.');

import assert from 'node:assert/strict';
import {
  resolveRouteMachine,
  routingOperationKey,
  setRouteMachine,
  syncOperationMachinesFromRouting,
  updateRouteMachineById
} from '../src/utils/routeCard.js';

const machine = (machineId, name, status = 'Active') => ({
  id: machineId,
  machineId,
  name,
  type: 'CNC',
  workCenter: `Work Center ${machineId}`,
  location: 'Production',
  department: 'Production Department',
  status
});

const processes = [
  { id: 'route-op-10', process: 'Turning / Facing (CNC / Lathe)', operatorId: 'EMP-10', status: 'In Progress', notes: 'Keep turning notes' },
  { id: 'route-op-20', process: 'Milling / Grinding', operatorId: 'EMP-20', status: 'Pending', notes: 'Keep milling notes' },
  { id: 'route-op-30', process: 'Drilling / Reaming / Tapping', operatorId: 'EMP-30', status: 'Pending' },
  { id: 'route-op-40', process: 'Wire Cutting / Sparking (EDM)', operatorId: 'EMP-40', status: 'Completed' },
  { id: 'route-op-50', process: 'Deburring / Chamfering', operatorId: 'EMP-50', status: 'Pending' },
  { id: 'route-op-60', process: 'Heat Treatment', operatorId: 'EMP-60', status: 'Pending' }
].map((process, index) => setRouteMachine({
  ...process,
  operationKey: routingOperationKey(process.process),
  inputQty: String(index + 1),
  outputQty: String(index),
  remarks: `note-${index}`
}, machine(`M-${index + 1}`, `Machine ${index + 1}`)));

const sectionOperations = {
  turning: { status: 'In Progress', operatorId: 'EMP-10', operator: 'Operator 10', notes: 'Turning parameters' },
  millingGrinding: { status: 'Pending', operatorId: 'EMP-20', operator: 'Operator 20', notes: 'Milling parameters' },
  setupApproval: { approved: false, approvedBy: 'Inspector' }
};

const synced = syncOperationMachinesFromRouting(processes, sectionOperations);
assert.equal(synced.turning.routingOperationId, 'route-op-10');
assert.equal(synced.turning.machineId, 'M-1');
assert.equal(synced.turning.machineName, 'Machine 1');
assert.equal(synced.millingGrinding.routingOperationId, 'route-op-20');
assert.equal(synced.millingGrinding.machineId, 'M-2');
assert.equal(synced.millingGrinding.machine, 'M-2 - Machine 2');
assert.equal(synced.millingGrinding.operatorId, 'EMP-20');
assert.equal(synced.millingGrinding.notes, 'Milling parameters');
assert.equal(synced.setupApproval.approvedBy, 'Inspector');
assert.deepEqual(processes.map((process) => process.machineId), ['M-1', 'M-2', 'M-3', 'M-4', 'M-5', 'M-6']);

const changed = updateRouteMachineById(processes, 'route-op-20', machine('M-20', 'Replacement Mill'));
assert.deepEqual(
  changed.map((process) => process.machineId),
  ['M-1', 'M-20', 'M-3', 'M-4', 'M-5', 'M-6'],
  'Changing Operation 20 leaves every other operation machine untouched'
);
assert.equal(changed[1].operatorId, 'EMP-20');
assert.equal(changed[1].status, 'Pending');
assert.equal(changed[1].inputQty, '2');
assert.equal(changed[1].remarks, 'note-1');
const changedDetails = syncOperationMachinesFromRouting(changed, synced);
assert.equal(changedDetails.millingGrinding.machineId, 'M-20');
assert.equal(changedDetails.turning.machineId, 'M-1');

const cleared = updateRouteMachineById(changed, 'route-op-20', null);
const clearedDetails = syncOperationMachinesFromRouting(cleared, changedDetails);
assert.equal(cleared[1].machineId, '');
assert.equal(clearedDetails.millingGrinding.machineId, '');
assert.equal(clearedDetails.millingGrinding.machine, '');
assert.equal(resolveRouteMachine('', null, [], 'ready'), null);
assert.equal(resolveRouteMachine('M-3', machine('M-3', 'Inactive machine', 'Inactive'), [machine('M-3', 'Inactive machine', 'Inactive')], 'ready').status, 'Inactive');
assert.equal(resolveRouteMachine('M-9', machine('M-9', 'Saved machine'), [], 'ready').status, 'Deleted / unavailable');
assert.equal(resolveRouteMachine('M-9', null, [], 'ready').name, 'Machine details unavailable');

console.log('Production routing machine synchronization tests passed (six independent operation IDs).');

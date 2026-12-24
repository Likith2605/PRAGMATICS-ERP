import assert from 'node:assert/strict';
import { consumablesEmployeeRecordId, filterConsumablesEmployees } from '../src/utils/consumablesEmployeeSearch.js';

const employees = [
  { employee_id: 'EMP-101', name: 'Anita Kumar', department: 'Stores', active: true },
  { employee_id: 'EMP-202', name: 'Rahul Das', department: 'Production', active: true },
  { employee_id: 'EMP-303', name: 'Inactive User', department: 'Stores', active: false },
  { name: 'Missing Identifier', active: true }
];

assert.equal(filterConsumablesEmployees(employees, 'Anita')[0]?.employee_id, 'EMP-101');
assert.equal(filterConsumablesEmployees(employees, 'emp-202')[0]?.name, 'Rahul Das');
assert.equal(consumablesEmployeeRecordId(filterConsumablesEmployees(employees, 'EMP-101')[0]), 'EMP-101');
assert.equal(filterConsumablesEmployees(employees, '').length, 2, 'only active employees with record IDs are selectable');
console.log('Consumables employee name and ID search checks passed.');

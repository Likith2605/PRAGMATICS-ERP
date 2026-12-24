import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchesMaterialRequestFilters } from '../src/utils/materialRequestFilters.js';

const rows = [
  {
    mrNumber: 'MR-1001', jobCardNumber: 'JC-101', projectId: 'PROJECT-A', projectName: 'North Plant',
    partName: 'Bearing Cover', customer: 'Aster Works', requestedBy: 'Riya',
    store_type: 'REGULAR_STORE', status: 'Submitted', items: [{ itemCode: 'BRG-7', materialName: 'Bearing Steel' }]
  },
  {
    mrNumber: 'MR-2002', jobCardNumber: 'JC-202', projectId: 'PROJECT-B', projectName: 'South Line',
    partName: 'Drive Shaft', customer: 'Beacon Ltd', requestedBy: 'Omar',
    store_type: 'PROJECT_STORE', status: 'Approved', items: [{ itemCode: 'SHAFT-9', materialName: 'Alloy Bar' }]
  },
  {
    mrNumber: 'MR-3003', jobCardNumber: 'JC-303', projectId: 'PROJECT-C', projectName: 'Assembly Bay',
    partName: 'Seal Kit', customer: 'Cedar Engineering', requestedBy: 'Nina',
    store_type: 'CONSUMABLES_STORE', status: 'Draft', items: [{ itemCode: 'SEAL-3', materialName: 'Nitrile Seal' }]
  }
];

for (const term of ['MR-2002', 'JC-101', 'PROJECT-C', 'North Plant', 'BRG-7', 'Bearing Steel', 'Beacon Ltd']) {
  assert.equal(rows.filter((row) => matchesMaterialRequestFilters(row, { search: term })).length, 1, `search matches ${term}`);
}
assert.deepEqual(rows.filter((row) => matchesMaterialRequestFilters(row, { project: 'PROJECT-B' })).map((row) => row.mrNumber), ['MR-2002']);
assert.deepEqual(rows.filter((row) => matchesMaterialRequestFilters(row, { storeType: 'CONSUMABLES_STORE' })).map((row) => row.mrNumber), ['MR-3003']);
assert.deepEqual(rows.filter((row) => matchesMaterialRequestFilters(row, { status: 'Submitted' })).map((row) => row.mrNumber), ['MR-1001']);
assert.deepEqual(rows.filter((row) => matchesMaterialRequestFilters(row, { search: 'shaft', project: 'PROJECT-B', storeType: 'PROJECT_STORE', status: 'Approved' })).map((row) => row.mrNumber), ['MR-2002']);
assert.deepEqual(rows.filter((row) => matchesMaterialRequestFilters(row, {})), rows, 'clear shows all material requests');
const css = readFileSync(new URL('../src/pages/production-material-request-filters.css', import.meta.url), 'utf8');
assert.match(css, /@media \(max-width: 640px\)/, 'toolbar includes a mobile layout breakpoint');
assert.match(css, /flex-wrap: wrap/, 'toolbar wraps on narrow screens');
console.log('Production Material Request search and filter checks passed.');

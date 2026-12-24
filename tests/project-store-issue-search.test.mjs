import assert from 'node:assert/strict';
import { filterProjectStoreIssues } from '../src/utils/projectStoreIssueSearch.js';

const issues = [
  {
    issue_number: 'PSI-1001',
    project_id: 'PROJECT-A',
    project_name: 'North Plant Upgrade',
    job_card_number: 'JC-410',
    receiver_name: 'Mira Shah',
    receiver_employee_id: 'EMP-410',
    items: [{ materialName: 'Bearing Housing', itemCode: 'BRG-20' }]
  },
  {
    issue_number: 'PSI-2002',
    project_id: 'PROJECT-B',
    project_name: 'South Line Revamp',
    job_card_number: 'JC-520',
    receiver_name: 'Dev Rao',
    receiver_employee_id: 'EMP-520',
    items: [{ materialName: 'Drive Shaft', itemCode: 'SHAFT-9' }]
  }
];

for (const query of ['PSI-1001', 'PROJECT-B', 'North Plant', 'JC-520', 'Mira Shah', 'EMP-520', 'Bearing Housing', 'BRG-20']) {
  assert.equal(filterProjectStoreIssues(issues, query).length, 1, `search should match ${query}`);
}
assert.equal(filterProjectStoreIssues(issues, '').length, 2, 'clearing search should restore issues from all projects');
assert.equal(filterProjectStoreIssues(null, 'PSI').length, 0, 'missing records should be safe');
console.log('Project Store issue universal search checks passed.');

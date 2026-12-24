import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { searchProjectStoreProjects } from '../src/utils/projectStoreProjectSearch.js';

const projects = [
  { project_id: 'PRJ-1042', project_name: 'Hydraulic Test Bench', customer_name: 'Apex Industries', sales_order_number: 'SO-7781' },
  { project_id: 'PRJ-2098', project_name: 'Valve Assembly', customer_name: 'Northwind Works', sales_order_number: 'SO-8842' }
];

for (const [query, expectedId] of [
  ['1042', 'PRJ-1042'],
  ['hydraulic', 'PRJ-1042'],
  ['apex ind', 'PRJ-1042'],
  ['7781', 'PRJ-1042']
]) {
  assert.deepEqual(searchProjectStoreProjects(projects, query).map((project) => project.project_id), [expectedId], `search by ${query}`);
}

assert.deepEqual(searchProjectStoreProjects(projects, 'no such project'), []);
assert.deepEqual(searchProjectStoreProjects(projects, '   '), []);

const selectorSource = await readFile(new URL('../src/components/ProjectStoreProjectSelector.jsx', import.meta.url), 'utf8');
const routeSource = await readFile(new URL('../server/projectStoreRoutes.js', import.meta.url), 'utf8');
assert.match(selectorSource, /onChange\(project\.project_id\)/, 'selection stores the project ID');
assert.match(selectorSource, /onChange\(''\)/, 'clearing resets the selected project');
assert.match(routeSource, /job\.customer_name/);
assert.match(routeSource, /job\.so_number AS sales_order_number/);

console.log('Project Store project selector search checks passed.');

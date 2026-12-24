import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source=await readFile(new URL('../src/components/Sidebar.jsx',import.meta.url),'utf8');
assert.match(source,/\{ label: 'Employees', path: '\/employees', perm: 'employee\.view' \}/);
assert.match(source,/\{ label: 'Reports Home', path: '\/reports', perm: \['reports\.view', 'purchase\.reports\.view'\]/);
assert.doesNotMatch(source,/\{ label: 'Users', path: '\/vyavastha\/profile'/);
assert.doesNotMatch(source,/\{ label: 'Skill Matrix', path: '\/vyavastha\/skill-matrix'/);
assert.doesNotMatch(source,/\{ label: 'Administrative Reports', path: '\/vyavastha\/reports'/);
console.log('Vyavastha sidebar cleanup checks passed.');

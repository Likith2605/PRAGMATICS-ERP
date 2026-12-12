import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const route = await readFile(new URL('../server/ballooningRoutes.js', import.meta.url), 'utf8');
const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const api = await readFile(new URL('../src/services/ballooningApi.js', import.meta.url), 'utf8');
const workspace = await readFile(new URL('../src/pages/ballooning/DrawingWorkspace.jsx', import.meta.url), 'utf8');
const vite = await readFile(new URL('../vite.config.js', import.meta.url), 'utf8');

assert.match(server, /app\.use\('\/api\/ballooning', requireDepartmentPermission\('ballooning\.view', 'ballooning\.manage'\), ballooningRouter\)/);
assert.match(server, /app\.use\('\/api', authenticateRequest\)/);
assert.match(route, /router\.get\('\/drawings\/:id\/file'/);
assert.match(route, /if \(!result\.rowCount\) throw notFound\('Drawing not found'\)/);
assert.match(route, /'Content-Type': contentType/);
assert.match(route, /'Content-Disposition': `inline; filename=/);
assert.match(route, /return res\.end\(file\.content\)/);
assert.match(route, /createReadStream\(file\.filePath\)/);
assert.match(route, /Drawing file not found on disk/);

assert.match(api, /return '\/api\/ballooning'/);
assert.doesNotMatch(api, /http:\/\/localhost:3001\/api\/ballooning/);
assert.match(vite, /host: process\.env\.VITE_HOST \|\| '0\.0\.0\.0'/);
assert.match(vite, /'\/api':\s*\{[\s\S]*target: `http:\/\/127\.0\.0\.1:\$\{process\.env\.PORT \|\| 3001\}`/);
assert.match(workspace, /httpHeaders:\s*authHeaders\(\)/);
assert.match(workspace, /setPdfLoadAttempt\(\(attempt\) => attempt \+ 1\)/);
assert.match(workspace, /fetch\(drawingUrl, \{ headers: authHeaders\(\) \}\)/);
assert.match(workspace, /URL\.revokeObjectURL\(objectUrl\)/);

console.log('Ballooning PDF loading checks passed.');

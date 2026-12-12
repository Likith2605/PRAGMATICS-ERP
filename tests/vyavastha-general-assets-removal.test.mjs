import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [page, app, sidebar, server, api] = await Promise.all([
  readFile('src/pages/VyavasthaModulePage.jsx', 'utf8'),
  readFile('src/App.jsx', 'utf8'),
  readFile('src/components/Sidebar.jsx', 'utf8'),
  readFile('server.js', 'utf8'),
  readFile('server/vyavasthaRoutes.js', 'utf8')
]);

assert.doesNotMatch(sidebar, /label: 'Assets', path: '\/vyavastha\/assets'/);
for (const [label, path] of [
  ['IT Assets', '/vyavastha/it-assets'],
  ['Machinery Assets', '/vyavastha/assets/machinery'],
  ['Equipment Assets', '/vyavastha/equipment-assets']
]) assert.ok(sidebar.includes(`label: '${label}', path: '${path}'`), `${label} sidebar link must remain.`);

assert.doesNotMatch(page, /'assets',\s*'Assets'/);
assert.doesNotMatch(page, /kind === 'assets'/);
assert.doesNotMatch(page, /tab === 'assets'/);
assert.match(page, /navigate\('\/vyavastha\/it-assets', \{ replace: true \}\)/);
assert.match(app, /path="\/vyavastha\/assets" element={<Navigate to="\/vyavastha\/it-assets" replace \/>/);
assert.match(app, /path="\/vyavastha" element={<Navigate to="\/vyavastha\/it-assets" replace \/>/);
assert.match(server, /app\.use\('\/api\/it-assets'/);
assert.match(server, /app\.use\('\/api\/machinery-assets'/);
assert.match(server, /app\.use\('\/api\/equipment-assets'/);
assert.match(api, /router\.get\('\/assets'/);
assert.match(api, /router\.post\('\/assets'/);

console.log('Vyavastha general Assets page removal checks passed.');

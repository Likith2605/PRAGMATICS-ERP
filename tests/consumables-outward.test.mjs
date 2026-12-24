import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [page, form, register, api] = await Promise.all([
  readFile(new URL('../src/pages/ConsumablesStorePage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/components/ConsumablesOutwardForm.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/components/ConsumablesOutwardRegister.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../server/consumablesRoutes.js', import.meta.url), 'utf8')
]);

assert.doesNotMatch(page, /\bprLoadedId\b/, 'purchase request edit state no longer uses the reported undefined identifier');
assert.match(page, /loadedPurchaseRequestId/, 'purchase request hydration uses its declared state');
assert.match(form, /Issue Material to Employee/, 'outward form has the requested employee issue title');
assert.match(form, /\+ Add Material/, 'outward form supports multiple material rows');
assert.match(form, /line\.quantity > available\(item\)/, 'frontend prevents issue quantity beyond available stock');
assert.match(form, /Save and Issue Material/, 'outward form exposes an explicit save and issue action');
assert.match(form, /Select Employee \*/, 'outward form uses one employee selection field');
assert.match(form, /Search employee name or employee ID\.\.\./, 'employee selection searches by name or employee ID');
assert.doesNotMatch(form, /<select aria-label="Employee selection"/, 'duplicate native employee selector is removed');
assert.match(form, /onClick=\{\(\) => selectEmployee\(employee\)\}/, 'choosing a search result updates the selected employee state');
assert.match(form, /if\s*\(!employeeChoice\s*\|\|\s*!selectedEmployee\s*\|\|\s*employeeKey\(selectedEmployee\)\s*!==\s*employeeChoice\)/, 'save validates the selected employee record ID');
assert.match(form, /employeeId: employeeKey\(selectedEmployee\)/, 'save payload sends the selected employee record ID');
assert.match(form, /value=\{selectedEmployee \? employeeKey\(selectedEmployee\) : ''\} \/>/, 'Employee ID is read-only and derived from the selected master record');
assert.match(form, /setDepartment\(nextEmployee\?text\(nextEmployee\.department\):''\)/, 'department follows the selected employee record');
assert.match(api, /SELECT employee_id,name,department,active FROM employees/, 'employee lookup returns the persisted Employee ID and department');
assert.match(api, /employee\.employee_id,employee\.name,employee\.department/, 'saved outward record uses employee master fields');
assert.match(register, /Filter by department/, 'outward register filters by department');
assert.match(register, /Date &amp; Time/, 'outward register shows transaction date and time');

const outwardRoute = api.slice(api.indexOf("router.post('/outward-documents'"), api.indexOf("router.get('/my-pending-outward'"));
assert.match(outwardRoute, /await c\.query\('BEGIN'\)/, 'outward write starts a transaction');
assert.match(outwardRoute, /pg_advisory_xact_lock/, 'outward write serializes retries using an idempotency lock');
assert.match(outwardRoute, /JOIN consumables_stock s USING\(item_code\)/, 'outward validates items against Consumables stock only');
assert.match(outwardRoute, /FOR UPDATE OF s/, 'outward locks Consumables balances before checking availability');
assert.match(outwardRoute, /if\(line\.quantity>available/, 'outward rejects insufficient stock');
assert.match(outwardRoute, /UPDATE consumables_stock SET quantity=\$2/, 'outward deducts from the Consumables balance');
assert.match(outwardRoute, /INSERT INTO consumables_outward_lines/, 'outward persists its line details');
assert.match(outwardRoute, /'OUTWARD'/, 'outward creates stock movement history');
assert.match(outwardRoute, /await c\.query\('COMMIT'\)/, 'outward commits its record, lines and deductions together');
assert.match(outwardRoute, /if\(previous\.rowCount\).*duplicate:true/s, 'idempotent retries return the saved outward without deducting stock again');

console.log('Consumables outward workflow checks passed.');

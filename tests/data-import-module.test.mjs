import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const catalogUrl = new URL('../server/csvImportCatalog.js', import.meta.url);
const utilsUrl = new URL('../server/csvImportUtils.js', import.meta.url);
const { IMPORT_FIELD_DEFINITIONS } = await import(catalogUrl.href);
const { parseCsvText, csvTemplate } = await import(utilsUrl.href);

assert.deepEqual(
  Object.fromEntries(Object.entries(IMPORT_FIELD_DEFINITIONS).map(([type, fields]) => [type, fields.length])),
  { employees: 25, 'it-assets': 14, 'machinery-assets': 17, 'equipment-assets': 21, customers: 14, vendors: 14 },
  'all six old import catalogs retain their exact field counts'
);

for (const field of ['calibrationRange', 'certificateNumber', 'calibratedOn', 'calibrationDueDate']) {
  assert.ok(IMPORT_FIELD_DEFINITIONS['equipment-assets'].some((entry) => entry.name === field),
    `equipment catalog includes ${field}`);
}

for (const type of Object.keys(IMPORT_FIELD_DEFINITIONS)) {
  const template = csvTemplate(IMPORT_FIELD_DEFINITIONS[type]);
  assert.ok(template.includes('\n'), `${type} template has header and sample rows`);
  const parsed = parseCsvText(template);
  assert.equal(parsed.headers.length, IMPORT_FIELD_DEFINITIONS[type].length, `${type} template has every catalog column`);
}

const parsed = parseCsvText('\uFEFFname,firmName,gstNumber\n"ACME, India","ACME Pvt Ltd",29ABCDE1234F1Z5\n');
assert.equal(parsed.headers[0], 'name');
assert.equal(parsed.records[0].name, 'ACME, India');
assert.equal(parsed.records[0].gstNumber, '29ABCDE1234F1Z5');

const routeSource = await readFile(new URL('../server/vyavasthaRoutes.js', import.meta.url), 'utf8');
assert.match(routeSource, /router\.get\('\/import\/field-definitions\/:entityType'/);
assert.match(routeSource, /router\.get\('\/import\/template\/:entityType'/);
assert.match(routeSource, /router\.post\('\/import\/:entityType'/);
assert.match(routeSource, /BEGIN/);
assert.match(routeSource, /COMMIT/);
assert.match(routeSource, /ROLLBACK/);
assert.match(routeSource, /vyavastha_import_jobs/);
assert.match(routeSource, /erp_audit_log/);

const pageSource = await readFile(new URL('../src/pages/DataImportPage.jsx', import.meta.url), 'utf8');
assert.match(pageSource, /Data Import/);
assert.match(pageSource, /Review Import/);
assert.match(pageSource, /Confirm Import/);
assert.match(pageSource, /10 \* 1024 \* 1024/);

const appSource = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
assert.match(appSource, /path="\/vyavastha\/import".*DataImportPage/s);

console.log('Data Import catalog, CSV parser, route, and UI checks passed.');

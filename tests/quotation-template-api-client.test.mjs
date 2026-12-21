import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createQuotation, listQuotationTemplates, serializeQuotationPayload } from '../src/services/quotationApi.js';

globalThis.localStorage = { getItem: () => null };
globalThis.window = { location: { port: '5173', hostname: 'localhost' } };
let requestedUrl = '';
globalThis.fetch = async (url) => {
  requestedUrl = String(url);
  return new Response(JSON.stringify({ templates: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
};

assert.deepEqual(await listQuotationTemplates(), []);
assert.equal(requestedUrl, 'http://localhost:3001/api/quotations/templates',
  'template listing uses the dedicated listing endpoint');

globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Quotation not found.' }), {
  status: 404,
  headers: { 'Content-Type': 'application/json' }
});
await assert.rejects(listQuotationTemplates(), (error) => {
  assert.match(error.message, /template-list API returned 404/);
  assert.match(error.message, /active Express server may be stale/);
  assert.equal(error.status, 404);
  return true;
});

globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Sales quotation permission is required.' }), {
  status: 403,
  headers: { 'Content-Type': 'application/json' }
});
await assert.rejects(listQuotationTemplates(), /Permission denied while loading quotation templates/);

globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Database unavailable.' }), {
  status: 503,
  headers: { 'Content-Type': 'application/json' }
});
await assert.rejects(listQuotationTemplates(), (error) => {
  assert.match(error.message, /Quotation template service\/database failure/);
  assert.equal(error.status, 503);
  return true;
});

class FakeReactEvent { constructor(target) { this.target = target; this.currentTarget = target; } }
class FakeDocumentReference { constructor() { this.path = 'customers/test'; } }
const button = { nodeType: 1, tagName: 'BUTTON' };
const fiber = { stateNode: button };
button[`__reactFiber$${'test'}`] = fiber;
fiber.return = { stateNode: button };
const cyclicPayload = {
  companyDetails: { companyName: 'Serializable Company' },
  customerDetails: { customerName: 'Serializable Customer' },
  quotationDetails: { quotationNumber: 'QT20260001', quotationDate: new Date('2026-12-16T12:00:00Z'), rateDate: '' },
  items: [{ itemName: '', quantity: '', unitPrice: '', gst: '18', inventoryItemSnapshot: { itemCode: 'IT-1' }, clickEvent: new FakeReactEvent(button), sourceElement: button, firebaseReference: new FakeDocumentReference() }]
};
cyclicPayload.circular = cyclicPayload;
const serialized = serializeQuotationPayload(cyclicPayload);
const cleaned = JSON.parse(serialized);
assert.equal(cleaned.quotationDetails.quotationDate, '2026-12-16');
assert.equal(cleaned.items[0].inventoryItemSnapshot.itemCode, 'IT-1');
assert.equal(cleaned.items[0].clickEvent, undefined);
assert.equal(cleaned.items[0].sourceElement, undefined);
assert.equal(cleaned.items[0].firebaseReference, undefined);
assert.equal(cleaned.circular, undefined);

let submittedBody;
globalThis.fetch = async (_url, options) => {
  submittedBody = JSON.parse(options.body);
  return new Response(JSON.stringify({ record: { reference: 'QT20260001' } }), {
    status: 201, headers: { 'Content-Type': 'application/json' }
  });
};
await createQuotation(cyclicPayload, 'create-token-1234');
assert.equal(submittedBody.data.customerDetails.customerName, 'Serializable Customer');
assert.equal(submittedBody.data.items[0].clickEvent, undefined);
assert.equal(submittedBody.data.quotationDetails.quotationDate, '2026-12-16');

const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const database = await readFile(new URL('../server/database.js', import.meta.url), 'utf8');
const quotationRoutes = await readFile(new URL('../server/quotationRoutes.js', import.meta.url), 'utf8');
const dev = await readFile(new URL('../scripts/dev.js', import.meta.url), 'utf8');
const templateForm = await readFile(new URL('../src/components/QuotationForm.jsx', import.meta.url), 'utf8');
const templateRecoveryMigration = await readFile(new URL('../migrations/105_quotation_template_restart_repair.sql', import.meta.url), 'utf8');
const templateSeedMigration = await readFile(new URL('../migrations/100_quotation_default_templates_seed.sql', import.meta.url), 'utf8');
assert.match(server, /quotationTemplates:\s*hasGetRoute\(quotationRouter,\s*'\/templates'\)/);
assert.match(server, /await ensureQuotationTemplates\(\)/,
  'quotation templates are repaired during startup even when general migrations are disabled');
assert.match(server, /quotationTemplatesReady\s*= true/,
  'health readiness is published only after quotation-template initialization completes');
assert.match(server, /quotationTemplatesReady/,
  'health includes the quotation-template readiness capability');
assert.match(database, /export const ensureQuotationTemplates = async/,
  'quotation template startup repair is implemented in the PostgreSQL layer');
assert.match(database, /ERP_TEST_MODE === '1'\s*\?\s*process\.env\.ERP_TEST_DATABASE_URL\s*:\s*process\.env\.DATABASE_URL/,
  'runtime database selection uses ERP_TEST_DATABASE_URL only in test mode and DATABASE_URL otherwise');
assert.match(database, /await client\.query\(sql\)/,
  'quotation-template initialization executes against the selected PostgreSQL pool');
assert.match(templateRecoveryMigration, /ON CONFLICT \(id\) DO NOTHING/,
  'template recovery inserts only missing built-in templates');
assert.doesNotMatch(templateRecoveryMigration, /DO UPDATE/,
  'template recovery does not overwrite administrator changes');
assert.match(templateSeedMigration, /ON CONFLICT \(id\) DO NOTHING/,
  'the default template seed preserves existing administrator status and configuration');
assert.doesNotMatch(templateSeedMigration, /DO UPDATE/,
  'the default template seed does not activate or overwrite existing templates');
assert.match(quotationRoutes, /WHERE is_active=true/,
  'non-administrator template listing filters inactive PostgreSQL rows');
assert.match(quotationRoutes, /templates: result\.rows\.map\(templateDto\)/,
  'template API responds with the templates array expected by the frontend');
assert.match(templateForm, /quotationTemplates\.filter\(\(template\) => template\.active\)/,
  'the quotation form only offers active templates');
assert.match(templateForm, /selectableQuotationTemplates\.length === 0/,
  'an empty active-template list gets an actionable message');
assert.match(templateForm, /onClick=\{\(\) => handleConfirmTemplate\(templateConfirmModal\)\}/,
  'users can confirm their selected template');
assert.match(templateForm, /disabled=\{!isTemplateConfirmed\}/,
  'quotation item entry remains disabled until template confirmation');
assert.match(templateForm, /<h3>Item Details<\/h3>/,
  'Item Details is available after template confirmation');
assert.match(dev, /'quotationTemplates'/);
assert.match(dev, /'quotationTemplatesReady'/,
  'development startup rejects a reused backend that has not completed template initialization');

console.log('Quotation template API client and stale-server checks passed.');

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const page = await readFile(new URL('../src/pages/CustomerPurchaseOrderPage.jsx', import.meta.url), 'utf8');
const service = await readFile(new URL('../src/services/customerPurchaseOrderApi.js', import.meta.url), 'utf8');
const routes = await readFile(new URL('../server/customerPurchaseOrderRoutes.js', import.meta.url), 'utf8');

assert.doesNotMatch(page, /reserveNextCustomerPONumber/);
assert.doesNotMatch(service, /reserveNextCustomerPONumber|\/next-number/);
assert.doesNotMatch(page, /data\.customerPoNumber/);
assert.doesNotMatch(page, /Customer PO ID:|Auto-generated, editable/);
assert.ok((page.match(/customerPoNumber:\s*''/g) || []).length >= 3, 'initial, from-Quotation, and new-PO states leave the number blank');
assert.match(page, /required\s+placeholder="Enter customer's PO number"/);
assert.match(page, /const customerPoNumber = String\(poDetails\.customerPoNumber \|\| ''\)\.trim\(\)/);
assert.match(page, /poDetails:\s*savedPoDetails/);
assert.ok(page.includes("err.status === 409 && /^Customer PO .+ already exists\\.$/i.test(err.message || '')"));
assert.match(page, /formError && <div role="alert" className="error-message">\{formError\}<\/div>/);
assert.match(routes, /router\.post\('\/next-number'/, 'the existing server reservation route remains available');

console.log('PASS Customer PO number is manually entered, trimmed, and duplicate conflicts render inline');

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'vite';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(String(key)) ?? null,
  setItem: (key, value) => storage.set(String(key), String(value)),
  removeItem: (key) => storage.delete(String(key))
};
globalThis.window = { location: { port: '3000', hostname: 'localhost' } };

let responseBody = {};
globalThis.fetch = async () => ({ ok: true, json: async () => responseBody });

const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
try {
  const pageSource = await readFile(new URL('../src/pages/DeliveryChallanPage.jsx', import.meta.url), 'utf8');
  assert.match(pageSource, /const \[storeType, setStoreType\] = useState\('regular'\)/,
    'store type state uses plain JavaScript syntax in the JSX module');
  assert.doesNotMatch(pageSource, /useState\s*</,
    'a TypeScript generic in JSX would be parsed as operators and produce numeric state output');
  const transformedPage = await vite.transformRequest('/src/pages/DeliveryChallanPage.jsx');
  assert.ok(transformedPage?.code.includes('useState("regular")'),
    'Vite serves the corrected state initialization');

  const challans = await vite.ssrLoadModule('/src/services/deliveryChallanApi.js');
  const invoices = await vite.ssrLoadModule('/src/services/customerInvoiceApi.js');
  const salesOrders = await vite.ssrLoadModule('/src/services/salesOrderApi.js');

  responseBody = { records: [{ reference: 'DC-1', payload: { items: [{ quantity: 1 }] } }] };
  assert.equal((await challans.listDeliveryChallans()).length, 1, 'Delivery Challan records remain an array');
  responseBody = { records: 1 };
  assert.deepEqual(await challans.listDeliveryChallans(), [], 'numeric records response is rejected as a collection');
  assert.deepEqual(await invoices.listCustomerInvoices(), [], 'numeric invoice records response is rejected as a collection');
  assert.deepEqual(await salesOrders.listSalesOrders(), [], 'numeric Sales Order records response is rejected as a collection');

  responseBody = { invoiceNumber: 'INV-1', items: [{ lineNumber: 1 }, { lineNumber: 2 }] };
  assert.equal((await challans.getInvoiceItems('INV-1')).length, 2, 'invoice line arrays retain multiple lines');
  responseBody = { invoiceNumber: 'INV-1', items: 1 };
  assert.deepEqual(await challans.getInvoiceItems('INV-1'), [], 'numeric invoice items response is not iterated as lines');
  console.log('Delivery Challan invoice, records, and malformed response shape checks passed.');
} finally {
  await vite.close();
}

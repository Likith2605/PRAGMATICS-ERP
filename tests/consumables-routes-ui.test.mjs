import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { tmpdir } from 'node:os';
import { LIVE_SERVER_ISOLATION_SCRIPT } from './helpers/liveServerIsolation.mjs';
import { buildIsolatedApiMockScript } from './helpers/isolatedApiMock.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\//, '').replace(/\/$/, '');
const DIST = join(ROOT, 'dist');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 4340;
const DEBUG_PORT = 9340;

const server = createServer((request, response) => {
  const url = decodeURIComponent((request.url || '/').split('?')[0]);
  let file = join(DIST, normalize(url).replace(/^([/\\])+/, ''));
  if (!existsSync(file) || url === '/') file = join(DIST, 'index.html');
  try {
    const body = readFileSync(file);
    response.writeHead(200, { 'Content-Type': {
      '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml'
    }[extname(file)] || 'application/octet-stream' });
    response.end(body);
  } catch {
    response.writeHead(404).end('not found');
  }
});
await new Promise((resolve) => server.listen(PORT, resolve));

const initialState = {
  stock: [{ item_code: 'CON-1', material_name: 'Cutting Oil', category: 'Oil', quantity: 4, minimum_quantity: 10, reorder_level: 10, unit: 'Litres' }],
  requests: [{ id: 'REQ-1', request_number: 'CPR-1', request_date: '2026-12-17', department: 'Maintenance', status: 'SUBMITTED', requested_by: 'Test User', items: [], payload: {} }],
  movements: [{ id: 'MOV-1', created_at: '2026-12-17T10:00:00Z', movement_type: 'INWARD', item_code: 'CON-1', quantity: 10, balance_after: 14, reference: 'CIN-1' }],
  reorder: [{ item_code: 'CON-1', material_name: 'Cutting Oil', available: 4, minimum: 10, open_request_count: 0, open_requested_quantity: 0, indent_outstanding_quantity: 0, po_outstanding_quantity: 0, suggested: 6, unit: 'Litres' }],
  outwards: [{ id: 'OUT-1', outward_number: 'CO-1', issue_date: '2026-12-17', employee_name: 'Test Employee', employee_id: 'EMP-1', department: 'Maintenance', purpose: 'Maintenance', acknowledgement_status: 'PENDING' }],
  purchaseOrders: [{ poNumber: 'CPO-1', vendorName: 'Test Vendor', items: [] }]
};

const handleRequest = async ({ state, path, method }) => {
  if (path === '/api/health') return { body: { ready: true } };
  if (path === '/api/auth/me') return { body: { user: { isLoggedIn: true, roleKey: 'admin', department: 'Admin' } } };
  if (path === '/api/consumables/stock') return { body: { records: state.stock } };
  if (path === '/api/consumables/requests') return { body: { records: state.requests } };
  if (path === '/api/consumables/movements') return { body: { records: state.movements } };
  if (path === '/api/consumables/reorder-alerts') return { body: { records: state.reorder } };
  if (path === '/api/consumables/outward-documents') return { body: { records: state.outwards } };
  if (path === '/api/consumables/purchase-orders') return { body: { records: state.purchaseOrders } };
  if (path === '/api/consumables/purchase-orders/CPO-1/lines') {
    return { body: { record: { items: [{ key: 'line-1', itemCode: 'CON-1', description: 'Cutting Oil', orderedQuantity: 10, previouslyReceived: 0, outstanding: 10, unit: 'Litres' }] } } };
  }
  if (path === '/api/consumables/employees') return { body: { records: [{ employee_id: 'EMP-1', name: 'Test Employee', department: 'Maintenance' }] } };
  if (path === '/api/inventory/items') return { body: { records: state.stock } };
  if (path === '/api/masters/machines') return { body: { records: [] } };
  if (path === '/api/consumables/reports/inward') return { body: { records: [] } };
  if (path === '/api/consumables/outward-reports/date') return { body: { records: [] } };
  if (method === 'GET') return { body: { records: [], items: [], entries: [] } };
  return { body: {} };
};

const profile = mkdtempSync(join(tmpdir(), 'consumables-ui-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
  '--window-size=1600,1100', 'about:blank'
], { stdio: 'ignore' });

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
let ws;
let messageId = 0;
const pending = new Map();
const pageErrors = [];
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++messageId;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});

try {
  let target;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
      target = (await response.json()).find((entry) => entry.type === 'page');
      if (target) break;
    } catch {}
    await sleep(250);
  }
  if (!target) throw new Error('Chrome DevTools endpoint never became available');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => { ws.onopen = resolve; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const callback = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) callback.reject(new Error(message.error.message));
      else callback.resolve(message.result);
    }
    if (message.method === 'Runtime.exceptionThrown') {
      pageErrors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || '');
    }
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
${LIVE_SERVER_ISOLATION_SCRIPT}
${buildIsolatedApiMockScript(initialState, handleRequest)}
      (() => {
        localStorage.setItem('erp_auth', JSON.stringify({
          isLoggedIn: true, token: 'isolated-test-token', username: 'Admin',
          email: 'admin@pragmatic.test', roleKey: 'admin', department: 'Admin'
        }));
      })();
    `
  });

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };

  const routes = [
    ['/store/consumables/dashboard', 'Consumables Store Dashboard'],
    ['/store/consumables/inventory', 'Consumables Inventory'],
    ['/store/consumables/raise-request', 'Raise Consumables Purchase Request'],
    ['/store/consumables/requests', 'Consumables Purchase Requests'],
    ['/store/consumables/inward', 'Material Inward Register'],
    ['/store/consumables/inward/post', 'Post Material Inward'],
    ['/store/consumables/outward', 'Material Outward Register'],
    ['/store/consumables/adjustments', 'Consumables Stock Adjustment'],
    ['/store/consumables/reorder-alerts', 'Low Stock and Reorder Alerts'],
    ['/store/consumables/movements', 'Stock Movement History'],
    ['/store/consumables/reports', 'Consumables Reports']
  ];

  for (const [path, heading] of routes) {
    await send('Page.navigate', { url: `http://127.0.0.1:${PORT}${path}` });
    await sleep(1400);
    const text = await evaluate('document.body.innerText');
    const auth = await evaluate('localStorage.getItem("erp_auth")');
    if (!text.includes(heading)) throw new Error(`${path} did not render ${heading}: ${text.slice(0, 300)} auth=${auth}`);
    if (text.includes('Consumables Store Dashboard') && heading !== 'Consumables Store Dashboard') {
      throw new Error(`${path} incorrectly rendered the Dashboard fallback`);
    }
  }

  if (pageErrors.length) throw new Error(`Browser runtime errors: ${pageErrors.join(' | ')}`);
  console.log(`Consumables route browser checks passed: ${routes.length} routes.`);
} finally {
  if (ws) ws.close();
  chrome.kill();
  await sleep(250);
  server.close();
  rmSync(profile, { recursive: true, force: true });
}

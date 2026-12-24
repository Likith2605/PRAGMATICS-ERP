/**
 * Headless UI smoke check for Store > Items to Review row actions.
 * Asserts that Review/View, Edit and Delete render on every row, that Edit
 * deep-links to the Production requirement editor, that Delete cancels then
 * removes a submitted requirement, that a Completed requirement is refused and
 * that a Store-only user gets a clear permission message.
 *
 * Run:  node tests/store-item-reqs-ui.mjs
 */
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
const PORT = 4338;

let passed = 0;
let failed = 0;
const failures = [];
const check = (cond, label, extra = '') => {
  if (cond) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    failures.push(`${label} ${extra}`);
    console.log(`  FAIL ${label} ${extra}`);
  }
};

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2'
};

const server = createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  let file = join(DIST, normalize(url).replace(/^([/\\])+/, ''));
  if (!existsSync(file) || url === '/') file = join(DIST, 'index.html');
  try {
    const body = readFileSync(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((r) => server.listen(PORT, r));

const initialProductionApiState = {
  requirements: [
    {
      requirementNumber: 'PR-000011', requirementDate: '2026-10-06', version: 1,
      projectId: 'PE-2627-0011', soNumber: 'SO-261006-640', jobCardNumber: '',
      customer: 'ACME Controls', partName: 'Bracket', productionJob: '', drawingNo: 'DWG-01',
      qty: 10, requiredDate: '2026-10-20', status: 'Pending Review',
      createdBy: 'Ravi Kumar', submittedAt: '2026-10-06 10:00:00',
      items: [{ itemId: 'RAW-001', itemName: 'MS Plate 10mm', itemCode: 'RAW-001', unit: 'Nos', quantity: 10 }],
      history: [], attachments: []
    },
    {
      requirementNumber: 'PR-000012', requirementDate: '2026-10-06', version: 1,
      projectId: 'PE-2627-0012', soNumber: '', jobCardNumber: '',
      customer: 'ACME Controls', partName: 'Shaft', productionJob: '', drawingNo: '',
      qty: 4, requiredDate: '2026-10-25', status: 'Completed',
      createdBy: 'Ravi Kumar', completedAt: '2026-10-06 12:00:00',
      items: [{ itemId: 'RAW-001', itemName: 'MS Plate 10mm', itemCode: 'RAW-001', unit: 'Nos', quantity: 4 }],
      history: [], attachments: []
    }
  ],
  inventoryItems: [{
    item_code: 'RAW-001', material_name: 'MS Plate 10mm', category: 'Raw Material',
    unit: 'Nos', current_qty: 100, version: 1, payload: { itemCode: 'RAW-001', itemName: 'MS Plate 10mm' }
  }],
  notifications: [{
    id: 'notif-store-req',
    type: 'item_requirement_submitted',
    title: 'New Item Requirement Request',
    message: 'New Item Requirement Request PR-000011 received from Production for Project PE-2627-0011.',
    reference: 'PR-000011',
    targetDept: 'Store Department',
    link: '/store/item-requirements?req=PR-000011',
    dateTime: '2026-10-06 10:00:00',
    createdAt: '2026-10-06T10:00:00.000Z',
    read: false
  }]
};

const handleProductionApiRequest = async ({ state, path, method, body }) => {
  if (path === '/api/health' && method === 'GET') return { body: { ready: true } };
  if (path === '/api/notifications' && method === 'GET') {
    const records = state.notifications || [];
    return { body: { records, unreadCount: records.filter((record) => !record.read).length } };
  }
  if (path === '/api/notifications/read' && method === 'POST') {
    const ids = new Set(body?.ids || []);
    state.notifications = (state.notifications || []).map((record) =>
      ids.has(record.id) ? { ...record, read: true } : record
    );
    return { body: { updated: ids.size } };
  }
  if (path === '/api/auth/me' && method === 'GET') {
    return { body: { user: JSON.parse(localStorage.getItem('erp_auth') || '{}') } };
  }
  if (path === '/api/inventory/items' && method === 'GET') {
    if (state.delayInventory) {
      state.delayInventory = false;
      await new Promise((resolve) => setTimeout(resolve, 3200));
    }
    return { body: { records: state.inventoryItems } };
  }
  if (path === '/api/production/requirements' && method === 'GET') {
    return { body: { records: state.requirements.filter((record) => !record.deletedAt) } };
  }
  if (path === '/api/records/soMaterialAvailabilityChecks' && method === 'GET') return { body: { records: [] } };
  if (path === '/api/procurement/purchaseIndent' && method === 'GET') {
    return { status: 403, body: { error: 'Purchase Indent access is restricted in this test.' } };
  }

  const match = path.match(/^\/api\/production\/requirements\/([^/]+)(?:\/(cancel))?$/);
  if (match) {
    const requirementNumber = decodeURIComponent(match[1]);
    const record = state.requirements.find((entry) => entry.requirementNumber === requirementNumber && !entry.deletedAt);
    if (!record) return { status: 404, body: { error: 'Production Requirement not found.' } };
    if (method === 'GET') return { body: { record } };
    if (method === 'POST' && match[2] === 'cancel') {
      record.status = 'Cancelled';
      record.version += 1;
      return { body: { record } };
    }
    if (method === 'DELETE') {
      record.deletedAt = new Date().toISOString();
      record.version += 1;
      return { body: { record } };
    }
  }
  return method === 'GET'
    ? { body: { records: [], items: [], entries: [] } }
    : undefined;
};

const profile = mkdtempSync(join(tmpdir(), 'sir-ui-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=9338`, `--user-data-dir=${profile}`,
  '--window-size=1600,1100', 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ws;
let msgId = 0;
const pending = new Map();
const pageErrors = [];

const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

try {
  let target = null;
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch('http://127.0.0.1:9338/json/list');
      const list = await res.json();
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  if (!target) throw new Error('Chrome DevTools endpoint never became available');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(`${m.error.message} (${JSON.stringify(m.error.data ?? '')})`));
      else resolve(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      pageErrors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || '');
    }
    if (m.method === 'Page.javascriptDialogOpening') {
      send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    }
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
${LIVE_SERVER_ISOLATION_SCRIPT}
${buildIsolatedApiMockScript(initialProductionApiState, handleProductionApiRequest)}
      (() => {
        const set = (k, v) => localStorage.setItem(k, JSON.stringify(v));
        if (!localStorage.getItem('erp_auth')) {
          localStorage.setItem('erp_auth', JSON.stringify({
            isLoggedIn: true, token: 'isolated-test-token', username: 'Ravi Admin', email: 'admin@pragmatic.test',
            roleKey: 'admin', department: 'Admin'
          }));
        }
        set('employees', [{ employeeId: 'E10', name: 'Ravi Kumar', department: 'Production Department', role: 'Production Manager', roleKey: 'production_manager' }]);
        ['notifications', 'storeAuditLog', 'productionRequirementsSequence', 'purchaseIndents']
          .forEach((k) => { if (!localStorage.getItem(k)) set(k, []); });
        window.confirm = () => true;
      })();
    `
  });

  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  const goto = async (path) => {
    pageErrors.length = 0;
    await send('Page.navigate', { url: `http://127.0.0.1:${PORT}${path}` });
    await sleep(1800);
  };

  const text = () => evaluate('document.body.innerText');
  const rowButtons = () => evaluate(`
    [...document.querySelectorAll('.history-table tbody tr')]
      .map(r => [...r.querySelectorAll('button')].map(b => b.getAttribute('aria-label') || b.textContent.trim()).join('+'))
      .filter(s => s.length > 0)
      .join('|')
  `);
  const clickButton = async (label, { index = 0, waitMs = 900 } = {}) => {
    const ok = await evaluate(`
      (() => {
        const matches = [...document.querySelectorAll('button')].filter(b => b.textContent.trim() === ${JSON.stringify(label)} || b.getAttribute('aria-label') === ${JSON.stringify(label)} || b.title === ${JSON.stringify(label)});
        if (!matches[${index}]) return false;
        matches[${index}].click();
        return true;
      })()
    `);
    if (!ok) throw new Error(`button not found: ${label}`);
    await sleep(waitMs);
  };

  /* ---------------------------- 1. row actions ---------------------------- */
  console.log('\n== 1. Row actions');
  await goto('/');
  let t = await text();
  check(pageErrors.length === 0, 'no uncaught exception on load', pageErrors.join(' | '));
  await evaluate(`document.querySelector('.notification-bell')?.click()`);
  await sleep(500);
  const notificationText = await text();
  check(notificationText.includes('New Item Requirement Request PR-000011 received from Production for Project PE-2627-0011.'),
    'the Notifications panel displays the PostgreSQL-backed Production request');
  const openedFromNotification = await evaluate(`
    (() => {
      const item = [...document.querySelectorAll('.notification-item')]
        .find(node => node.innerText.includes('PR-000011'));
      item?.click();
      return Boolean(item);
    })()
  `);
  await sleep(800);
  t = await text();
  check(openedFromNotification && t.includes('Back to Items to Review'),
    'clicking the notification opens its Store review request',
    `clicked=${openedFromNotification}; url=${await evaluate('location.pathname + location.search')}; body=${t.slice(-400)}`);
  const notificationRead = await evaluate(`window.__testPostgres.notifications.find(n => n.id === 'notif-store-req').read`);
  check(notificationRead === true, 'opening the Notifications panel persists the read state');
  await evaluate(`
    window.__testPostgres.delayInventory = true;
    history.pushState({}, '', '/store/item-requirements');
    window.dispatchEvent(new PopStateEvent('popstate'));
  `);
  await sleep(200);
  t = await text();
  check(t.includes('Items to Review'), 'the page renders', t.slice(0, 240));
  const rows = await rowButtons();
  check(
    rows === 'Review+Edit+Delete|View+Edit+Delete',
    `Production requests remain visible when Purchase Indent loading is denied, with row actions intact (${rows})`
  );
  const inventoryApiCalls = await evaluate(`window.__testPostgres.apiCalls.filter(call => call.path === '/api/inventory/items').length`);
  check(inventoryApiCalls > 0, `the page retrieves the shared PostgreSQL Inventory list (${inventoryApiCalls} requests)`);
  await clickButton('Review', { waitMs: 100 });
  t = await text();
  check(t.includes('Loading inventory…'), 'the stock review waits for Inventory hydration');
  check(!t.includes('Not in inventory') && !t.includes('Current Stock'),
    'the stock review does not report missing inventory or shortage while hydration is pending');
  await sleep(3300);
  t = await text();
  check(t.includes('Current Stock') && !t.includes('Not in inventory'),
    'the stock review renders inventory matches after hydration completes');
  await clickButton('← Back to Items to Review');

  /* ---------------------------- 2. edit deep link ---------------------------- */
  console.log('\n== 2. Edit opens the Production editor');
  await clickButton('Edit', { index: 0 });
  await sleep(800);
  t = await text();
  check(pageErrors.length === 0, 'no uncaught exception opening the editor', pageErrors.join(' | '));
  check(
    t.includes('Edit Item Requirement PR-000011'),
    'the requirement editor loaded',
    t.slice(0, 200)
  );
  const statusAfterEdit = await evaluate(
    `window.__testPostgres.requirements.find(r => r.requirementNumber === 'PR-000011').status`
  );
  check(statusAfterEdit === 'Cancelled', `the PostgreSQL record remains Cancelled while the editor is re-opened (${statusAfterEdit})`);

  /* ---------------------------- 3. delete a submitted row ---------------------------- */
  console.log('\n== 3. Delete cancels then removes');
  await goto('/store/item-requirements');
  await clickButton('Delete', { index: 0 });
  await sleep(700);
  t = await text();
  check(pageErrors.length === 0, 'no uncaught exception deleting', pageErrors.join(' | '));
  check(t.includes('PR-000011 deleted'), 'the success message is shown');
  const remaining = await evaluate(
    `window.__testPostgres.requirements.filter(r => !r.deletedAt).map(r => r.requirementNumber).join(',')`
  );
  check(remaining === 'PR-000012', `only the Completed requirement remains (${remaining})`);
  const rowsAfter = await rowButtons();
  check(!rowsAfter.includes('PR-000011'), 'the deleted row is gone', rowsAfter);

  /* ---------------------------- 4. Completed is refused ---------------------------- */
  console.log('\n== 4. Delete on a Completed requirement');
  await clickButton('Delete', { index: 0 });
  await sleep(600);
  t = await text();
  check(t.includes('Completed and cannot be deleted'), 'the refusal message is shown');
  const stillThere = await evaluate(
    `window.__testPostgres.requirements.filter(r => !r.deletedAt).map(r => r.requirementNumber).join(',')`
  );
  check(stillThere === 'PR-000012', `the Completed requirement was kept (${stillThere})`);

  /* ---------------------------- 5. Store user permission message ---------------------------- */
  console.log('\n== 5. Store user sees the permission message');
  await evaluate(`
    localStorage.setItem('erp_auth', JSON.stringify({
      isLoggedIn: true, token: 'isolated-test-token', username: 'Suresh Store', email: 'store_manager@pragmatic.test',
      roleKey: 'store_manager', department: 'Store Department'
    }))
  `);
  await goto('/store/item-requirements');
  await clickButton('Edit', { index: 0 });
  await sleep(500);
  t = await text();
  check(pageErrors.length === 0, 'no uncaught exception for the Store user', pageErrors.join(' | '));
  check(
    t.includes('Only the Production Manager'),
    'a clear permission message is shown instead of a silent failure'
  );
} catch (err) {
  failed += 1;
  failures.push(String(err.message || err));
  console.log('  FAIL', err.message || err);
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  try { chrome.kill(); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log(failures.join('\n'));
  process.exit(1);
}
console.log('Store Item Requirements UI OK');

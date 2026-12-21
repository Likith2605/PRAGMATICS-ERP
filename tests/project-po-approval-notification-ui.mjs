/**
 * Headless UI regression for the Project PO Purchase Indent approval notice.
 * A Purchase user sees the durable unread notification in the existing
 * top-right panel, opening it updates the unread count, clicking it opens the
 * exact Project Store indent (never the Regular Store list), and the approved
 * indent offers the Vendor Enquiry hand-off.
 *
 * Run after `npm run build`: node tests/project-po-approval-notification-ui.mjs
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
const PORT = 4341;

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
await new Promise((resolve) => server.listen(PORT, resolve));

const projectIndentNumber = 'IND-PRJ-009';
const regularIndentNumber = 'IND-REG-004';
const approvalDate = '2026-12-20T10:00:00.000Z';
const projectIndent = {
  indentNumber: projectIndentNumber,
  indentDate: '2026-12-20',
  purchaseType: 'PROJECT_PO',
  sourceType: 'productionProjectRequirement',
  sourceProductionRequirementNumber: 'PRJ-REQ-001',
  requirementNumber: 'PRJ-REQ-001',
  status: 'Submitted',
  soNumber: 'SO-261006-640',
  projectId: 'PE-2627-0011',
  customer: 'ACME Controls Pvt Ltd',
  reason: 'Project material shortage',
  storeRemarks: 'Please approve',
  purchaseRemarks: '',
  adminApprovedAt: approvalDate,
  adminApprovedBy: 'Ravi Admin',
  adminApprovedByEmpId: 'ADMIN-1',
  adminApprovedRemarks: 'Approved for vendor enquiry',
  poNumber: '',
  createdAt: '2026-12-20 09:00:00',
  updatedAt: approvalDate,
  createdBy: 'Mani Purchase',
  createdByDept: 'Purchase Department',
  items: [{
    lineId: 'line-1',
    itemPartNo: 'PART-001',
    materialCode: 'PART-001',
    materialName: 'SS 304 Sheet',
    materialDescription: 'SS 304 Sheet 2mm',
    unit: 'Nos',
    requiredQty: 10,
    purchaseQty: 10,
    shortageQty: 10,
    availableQty: 0
  }],
  additionalRequirements: [],
  clarifications: [],
  history: [{ action: 'Indent approved by Admin', by: 'Ravi Admin', at: '2026-12-20 10:00:00', note: 'Approved' }],
  version: 2,
  recordVersion: 2
};
const regularIndent = {
  ...projectIndent,
  indentNumber: regularIndentNumber,
  purchaseType: 'REGULAR_PO',
  sourceType: 'productionRequirement',
  sourceProductionRequirementNumber: 'REQ-REG-001',
  requirementNumber: 'REQ-REG-001',
  adminApprovedAt: '',
  adminApprovedBy: '',
  adminApprovedByEmpId: '',
  adminApprovedRemarks: ''
};

const initialState = {
  notifications: [{
    id: 'notif-project-po-approved',
    type: 'project_po_purchase_indent_approved',
    title: 'Project PO Purchase Indent Approved – Vendor Enquiry Required',
    message: `Project Purchase Indent ${projectIndentNumber} for Project PE-2627-0011 has been approved by Admin. You can now proceed with Vendor Enquiry. Sales Order: SO-261006-640. Customer: ACME Controls Pvt Ltd. Approval Status: Approved by Admin. Approval Date: ${approvalDate}.`,
    reference: projectIndentNumber,
    targetDept: 'Purchase Department',
    link: `/store/project/purchase-indents?indent=${encodeURIComponent(projectIndentNumber)}`,
    dateTime: '20/12/2026, 10:00:00',
    createdAt: approvalDate,
    read: false
  }],
  purchaseIndents: [projectIndent, regularIndent]
};

const handleApiRequest = async ({ state, path, method, body }) => {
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
  const singleRead = path.match(/^\/api\/notifications\/([^/]+)\/read$/);
  if (singleRead && method === 'POST') {
    const id = decodeURIComponent(singleRead[1]);
    state.notifications = (state.notifications || []).map((record) =>
      record.id === id ? { ...record, read: true } : record
    );
    return { body: { updated: true } };
  }
  if (path === '/api/auth/me' && method === 'GET') {
    return { body: { user: JSON.parse(localStorage.getItem('erp_auth') || '{}') } };
  }
  if (path === '/api/procurement/purchaseIndent' && method === 'GET') {
    return { body: { records: state.purchaseIndents || [] } };
  }
  const indentMatch = path.match(/^\/api\/procurement\/purchaseIndent\/([^/]+)$/);
  if (indentMatch && method === 'GET') {
    const id = decodeURIComponent(indentMatch[1]);
    const record = (state.purchaseIndents || []).find((entry) => entry.indentNumber === id);
    return record ? { body: { record } } : { status: 404, body: { error: 'Purchase Indent not found.' } };
  }
  return method === 'GET'
    ? { body: { records: [], items: [], entries: [] } }
    : { body: {} };
};

const profile = mkdtempSync(join(tmpdir(), 'prj-po-notif-ui-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=9341', `--user-data-dir=${profile}`,
  '--window-size=1600,1100', 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      const res = await fetch('http://127.0.0.1:9341/json/list');
      const list = await res.json();
      target = list.find((entry) => entry.type === 'page');
      if (target) break;
    } catch { /* Chrome is still starting */ }
    await sleep(250);
  }
  if (!target) throw new Error('Chrome DevTools endpoint never became available');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => { ws.onopen = resolve; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message} (${JSON.stringify(message.error.data ?? '')})`));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      pageErrors.push(
        message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || ''
      );
    }
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
${LIVE_SERVER_ISOLATION_SCRIPT}
${buildIsolatedApiMockScript(initialState, handleApiRequest)}
      (() => {
        const set = (key, value) => localStorage.setItem(key, JSON.stringify(value));
        localStorage.setItem('erp_auth', JSON.stringify({
          isLoggedIn: true,
          token: 'isolated-test-token',
          username: 'Mani Purchase',
          email: 'mani@pragmatic.test',
          roleKey: 'purchase_manager',
          department: 'Purchase Department'
        }));
        set('employees', [{
          employeeId: 'E30', name: 'Mani Purchase', department: 'Purchase Department',
          role: 'Purchase Manager', roleKey: 'purchase_manager'
        }]);
        ['notifications', 'storeAuditLog', 'purchaseIndents'].forEach((key) => {
          if (!localStorage.getItem(key)) set(key, []);
        });
        window.confirm = () => true;
      })();
    `
  });

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  };
  const goto = async (path) => {
    pageErrors.length = 0;
    await send('Page.navigate', { url: `http://127.0.0.1:${PORT}${path}` });
    await sleep(1800);
  };
  const text = () => evaluate('document.body.innerText');
  const waitForText = async (needle, timeoutMs = 6000) => {
    const start = Date.now();
    let seen = '';
    while (Date.now() - start < timeoutMs) {
      seen = await text();
      if (seen.includes(needle)) return seen;
      await sleep(250);
    }
    return seen;
  };
  const waitFor = async (expression, timeoutMs = 6000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await evaluate(expression)) return true;
      await sleep(200);
    }
    return false;
  };

  console.log('\n== 1. Purchase notification badge and panel');
  await goto('/');
  const bellReady = await waitFor(`Boolean(document.querySelector('.app-header .notification-bell'))`);
  check(bellReady && pageErrors.length === 0, 'headless app loads without uncaught errors', pageErrors.join(' | '));
  check(await evaluate(`document.querySelector('.app-header .notification-badge')?.innerText === '1'`),
    'the Purchase user sees one unread notification in the global top-right bell');
  await evaluate(`document.querySelector('.app-header .notification-bell')?.click()`);
  await sleep(700);
  let bodyText = await waitForText('Project PO Purchase Indent Approved');
  check(bodyText.includes('Project PO Purchase Indent Approved – Vendor Enquiry Required'),
    'the existing Notifications panel displays the Project PO approval title');
  check(bodyText.includes(`Project Purchase Indent ${projectIndentNumber} for Project PE-2627-0011 has been approved by Admin`),
    'the notification message identifies the approved Project PO indent and project');
  const badgeCleared = await waitFor(`!document.querySelector('.app-header .notification-badge')`);
  const notificationStateAfterOpen = await evaluate(`({
    read: window.__testPostgres.notifications[0].read,
    unread: window.__testPostgres.notifications.filter(n => !n.read).length,
    recentCalls: window.__testPostgres.apiCalls.slice(-5)
  })`);
  check(badgeCleared && notificationStateAfterOpen.read === true,
    'opening the panel persists read state and immediately clears the unread count',
    JSON.stringify({ badgeCleared, notificationStateAfterOpen }));

  console.log('\n== 2. Click opens the exact Project Store indent');
  const clicked = await evaluate(`
    (() => {
      const item = [...document.querySelectorAll('.notification-item')]
        .find((node) => node.innerText.includes(${JSON.stringify(projectIndentNumber)}));
      if (!item) return false;
      item.click();
      return true;
    })()
  `);
  await sleep(1000);
  const locationAfterClick = await evaluate('location.pathname + location.search');
  bodyText = await waitForText(projectIndentNumber);
  check(clicked && locationAfterClick === `/store/project/purchase-indents?indent=${encodeURIComponent(projectIndentNumber)}`,
    `clicking the notification navigates to the Project Store indent route (${locationAfterClick})`);
  check(bodyText.includes('Indent Details') &&
        bodyText.includes('Approved by Ravi Admin') &&
        bodyText.includes('Project PO'),
    'the exact Project PO indent detail is open, not the Regular Store list',
    bodyText.slice(0, 400));
  check(!bodyText.includes(regularIndentNumber),
    'a Regular Store indent is not opened by the Project PO notification');
  const vendorEnquiryButton = await evaluate(`
    [...document.querySelectorAll('button')].some((button) =>
      button.textContent.trim() === 'Create Vendor Enquiry' && !button.disabled
    )
  `);
  check(vendorEnquiryButton,
    'the approved Project PO indent offers an enabled Create Vendor Enquiry action to Purchase');
  check(pageErrors.length === 0, 'no uncaught exception opening the notification link', pageErrors.join(' | '));

  console.log('\n== 3. Vendor Enquiry hand-off');
  await evaluate(`
    [...document.querySelectorAll('button')]
      .find((button) => button.textContent.trim() === 'Create Vendor Enquiry')?.click()
  `);
  await sleep(900);
  const vendorUrl = await evaluate('location.pathname + location.search');
  check(vendorUrl.startsWith('/vendor-enquiry'),
    `Create Vendor Enquiry navigates to the existing Vendor Enquiry workflow (${vendorUrl})`);
  check(pageErrors.length === 0, 'no uncaught exception leaving the indent for Vendor Enquiry', pageErrors.join(' | '));
} catch (error) {
  failed += 1;
  failures.push(String(error.message || error));
  console.log('  FAIL', error.message || error);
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
console.log('Project PO approval notification UI OK');

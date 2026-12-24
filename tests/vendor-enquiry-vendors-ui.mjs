/**
 * Headless UI regression for the compact Vendors to Invite table.
 * Verifies adding, editing, single deletion, Select All/bulk removal, vendor
 * specific terms/remarks, independent material quantities and the submitted
 * Vendor Enquiry payload.
 *
 * Run after `npm run build`: node tests/vendor-enquiry-vendors-ui.mjs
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
const PORT = 4342;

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

const indentNumber = 'IND-ENQ-UI-001';
const indent = {
  indentNumber,
  indentDate: '2026-12-20',
  status: 'Submitted',
  sourceType: 'productionRequirement',
  sourceLabel: 'Production Requirement',
  adminApprovedAt: '2026-12-20T10:00:00.000Z',
  adminApprovedBy: 'Ravi Admin',
  projectId: 'PE-2627-0099',
  soNumber: 'SO-261006-640',
  customer: 'ACME Controls Pvt Ltd',
  requiredDate: '2026-12-31',
  createdBy: 'Mani Purchase',
  createdByDept: 'Purchase Department',
  items: [
    {
      materialCode: 'MAT-A',
      materialName: 'Steel Sheet',
      description: 'Steel Sheet 2mm',
      unit: 'Nos',
      requiredQty: 10,
      purchaseQty: 10,
      shortageQty: 10
    },
    {
      materialCode: 'MAT-B',
      materialName: 'Copper Wire',
      description: 'Copper Wire 1.5sqmm',
      unit: 'Kg',
      requiredQty: 20,
      purchaseQty: 20,
      shortageQty: 20
    }
  ]
};

const initialState = {
  purchaseIndents: [indent],
  vendorEnquiries: [],
  notifications: []
};

const handleApiRequest = async ({ state, path, method, body }) => {
  if (path === '/api/health' && method === 'GET') return { body: { ready: true } };
  if (path === '/api/notifications' && method === 'GET') {
    return { body: { records: state.notifications || [], unreadCount: 0 } };
  }
  if (path === '/api/auth/me' && method === 'GET') {
    return { body: { user: JSON.parse(localStorage.getItem('erp_auth') || '{}') } };
  }
  if (path === '/api/procurement/purchaseIndent' && method === 'GET') {
    return { body: { records: state.purchaseIndents || [] } };
  }
  if (path === '/api/procurement/vendorEnquiry' && method === 'GET') {
    return { body: { records: state.vendorEnquiries || [] } };
  }
  if (path === '/api/procurement/vendorQuotation' && method === 'GET') {
    return { body: { records: [] } };
  }
  if (path === '/api/procurement/vendor-enquiries/vendors' && method === 'GET') {
    return { body: { records: [] } };
  }
  if (path === '/api/purchase-requests' && method === 'GET') {
    return { body: { records: [] } };
  }
  if (path === '/api/procurement/vendor-enquiries/from-indent' && method === 'POST') {
    state.submissions = [...(state.submissions || []), body];
    const groups = body?.data?.groups || [];
    state.vendorEnquiries = [
      ...(state.vendorEnquiries || []),
      ...groups.map((group, index) => ({
        enquiryNumber: `VE-UI-${index + 1}`,
        indentNumber: body.data.indentNumber,
        status: 'Draft',
        vendors: [group.vendor],
        items: group.allocations || [],
        termsAndConditions: group.termsAndConditions || '',
        remarks: group.remarks || ''
      }))
    ];
    return {
      status: 201,
      body: {
        records: state.vendorEnquiries.filter((record) => String(record.enquiryNumber).startsWith('VE-UI-'))
      }
    };
  }
  return method === 'GET'
    ? { body: { records: [], items: [], entries: [] } }
    : { body: {} };
};

const profile = mkdtempSync(join(tmpdir(), 'vendor-enq-ui-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=9342', `--user-data-dir=${profile}`,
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
      const res = await fetch('http://127.0.0.1:9342/json/list');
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
        ['notifications', 'storeAuditLog', 'vendorEnquiries', 'vendorQuotations'].forEach((key) => {
          if (!localStorage.getItem(key)) set(key, []);
        });
        window.alert = (message) => { window.__lastAlert = String(message || ''); };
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
  const waitFor = async (expression, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await evaluate(expression)) return true;
      await sleep(200);
    }
    return false;
  };
  const setInput = async (selector, value) => evaluate(`
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()
  `);
  const clickButton = async (rootSelector, text) => evaluate(`
    (() => {
      const root = document.querySelector(${JSON.stringify(rootSelector)});
      if (!root) return false;
      const button = [...root.querySelectorAll('button')]
        .find((candidate) => candidate.textContent.trim() === ${JSON.stringify(text)} || candidate.getAttribute('aria-label') === ${JSON.stringify(text)} || candidate.title === ${JSON.stringify(text)});
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  const clickRowButton = async (vendorName, text) => evaluate(`
    (() => {
      const row = [...document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr')]
        .find((candidate) => candidate.textContent.includes(${JSON.stringify(vendorName)}));
      if (!row) return false;
      const button = [...row.querySelectorAll('button')]
        .find((candidate) => candidate.textContent.trim() === ${JSON.stringify(text)} || candidate.getAttribute('aria-label') === ${JSON.stringify(text)} || candidate.title === ${JSON.stringify(text)});
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  const clickLabel = async (label) => evaluate(`
    (() => {
      const input = document.querySelector(${JSON.stringify(`input[aria-label="${label}"]`)});
      if (!input) return false;
      input.click();
      return true;
    })()
  `);
  const readRows = async () => evaluate(`
    [...document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr')]
      .map((row) => ({
        text: row.textContent,
        cells: [...row.querySelectorAll('td')].map((cell) => cell.textContent.trim()),
        checked: Boolean(row.querySelector('input[type="checkbox"]')?.checked)
      }))
  `);

  console.log('\n== 1. Compact Vendors to Invite table shell');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/vendor-enquiry` });
  await sleep(2000);
  const indentListed = await waitFor(`document.body.innerText.includes(${JSON.stringify(indentNumber)})`);
  check(indentListed && pageErrors.length === 0, 'approved indent is available on Vendor Enquiries',
    pageErrors.join(' | '));
  const openedForm = await evaluate(`
    (() => {
      const row = [...document.querySelectorAll('tr')]
        .find((candidate) => candidate.textContent.includes(${JSON.stringify(indentNumber)}));
      const button = row && [...row.querySelectorAll('button')]
        .find((candidate) => candidate.textContent.trim() === 'Create Enquiry');
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  const formReady = await waitFor(`document.body.innerText.includes('Vendors to Invite')`);
  check(openedForm && formReady, 'Create Enquiry opens the Vendor Enquiry form');
  check(await evaluate(`
    JSON.stringify([...document.querySelectorAll('.vendor-enquiry-vendors-table thead th')]
      .map((th) => th.textContent.trim())) ===
      JSON.stringify(['', 'Sl.No', 'Vendor Name', 'Contact Person', 'Email', 'Phone', 'Enquiry Quantity', 'Actions'])
  `), 'table exposes the required eight columns in order');
  check(await evaluate(`
    [...document.querySelectorAll('.vendor-enquiry-vendors-actions button')]
      .map((button) => button.textContent.trim()).join('|') ===
      'Download Template|Import Vendors|Add Vendor'
  `), 'Download Template, Import Vendors and Add Vendor sit in the section top-right actions');
  check(await evaluate(`document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr').length === 0 &&
    document.body.innerText.includes('No vendors added yet')`), 'empty table starts compact with no dummy vendor rows');

  console.log('\n== 2. Add multiple vendors through the modal');
  await clickButton('.vendor-enquiry-vendors-actions', 'Add Vendor');
  check(await waitFor(`Boolean(document.querySelector('[role="dialog"]'))`), 'Add Vendor opens the compact modal');
  check(await evaluate(`document.querySelector('.vendor-enquiry-modal details')?.open === false`),
    'Vendor-specific terms and remarks are collapsed by default');
  await setInput('#vendor-modal-name', 'Alpha Metals');
  await setInput('#vendor-modal-contact', 'Asha Rao');
  await setInput('#vendor-modal-email', 'alpha@example.test');
  await setInput('#vendor-modal-phone', '9876543210');
  await setInput('#vendor-modal-qty-1', '4');
  await clickLabel('Select Copper Wire');
  check(await evaluate(`!document.querySelector('#vendor-modal-qty-2')`),
    'unselecting a material preserves only the other selected material');
  await clickButton('[role="dialog"]', 'Save Vendor');
  const alphaAdded = await waitFor(`!document.querySelector('[role="dialog"]') &&
    document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr').length === 1`);
  const rowsAfterAlpha = await readRows();
  check(alphaAdded && rowsAfterAlpha[0].cells[1] === '1' &&
    rowsAfterAlpha[0].cells[2] === 'Alpha Metals' &&
    rowsAfterAlpha[0].cells[6] === '4 Nos',
  'saved vendor appears as one compact table row with its own enquiry quantity',
  JSON.stringify(rowsAfterAlpha));

  await clickButton('.vendor-enquiry-vendors-actions', 'Add Vendor');
  await waitFor(`Boolean(document.querySelector('[role="dialog"]'))`);
  await setInput('#vendor-modal-name', 'Beta Alloys');
  await setInput('#vendor-modal-contact', 'Bala');
  await setInput('#vendor-modal-email', 'beta@example.test');
  await setInput('#vendor-modal-phone', '9876543211');
  await setInput('#vendor-modal-qty-1', '6');
  await setInput('#vendor-modal-qty-2', '12');
  await clickButton('[role="dialog"]', 'Save Vendor');
  const betaAdded = await waitFor(`!document.querySelector('[role="dialog"]') &&
    document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr').length === 2`);
  const rowsAfterBeta = await readRows();
  check(betaAdded && rowsAfterBeta[1].cells[6] === '6 Nos, 12 Kg',
    'second vendor stores both material quantities independently',
    JSON.stringify(rowsAfterBeta));

  console.log('\n== 3. Individual deletion, Select All and bulk removal');
  await clickButton('.vendor-enquiry-vendors-actions', 'Add Vendor');
  await waitFor(`Boolean(document.querySelector('[role="dialog"]'))`);
  await setInput('#vendor-modal-name', 'Gamma Tools');
  await clickButton('[role="dialog"]', 'Save Vendor');
  await waitFor(`!document.querySelector('[role="dialog"]') &&
    document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr').length === 3`);
  const deletedGamma = await clickRowButton('Gamma Tools', 'Delete');
  const afterSingleDelete = await waitFor(`document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr').length === 2`);
  check(deletedGamma && afterSingleDelete && !(await evaluate(`document.body.innerText.includes('Gamma Tools')`)),
    'Delete removes only the selected vendor row');

  await clickButton('.vendor-enquiry-vendors-actions', 'Add Vendor');
  await waitFor(`Boolean(document.querySelector('[role="dialog"]'))`);
  await setInput('#vendor-modal-name', 'Delta Supplies');
  await clickButton('[role="dialog"]', 'Save Vendor');
  await waitFor(`!document.querySelector('[role="dialog"]') &&
    document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr').length === 3`);
  await evaluate(`document.querySelector('input[aria-label="Select all vendors"]').click()`);
  await sleep(200);
  const allChecked = (await readRows()).every((row) => row.checked);
  const removeEnabled = await evaluate(`!document.querySelector('.vendor-enquiry-vendors-bulk button').disabled`);
  await evaluate(`document.querySelector('input[aria-label="Select all vendors"]').click()`);
  await sleep(200);
  const allUnchecked = (await readRows()).every((row) => !row.checked);
  check(allChecked && removeEnabled && allUnchecked, 'Select All toggles every vendor and Remove Selected enables');
  await clickLabel('Select Delta Supplies');
  await clickButton('.vendor-enquiry-vendors-bulk', 'Remove Selected');
  const afterBulkDelete = await waitFor(`document.querySelectorAll('.vendor-enquiry-vendors-table tbody tr').length === 2`);
  const rowsAfterBulk = await readRows();
  check(afterBulkDelete && rowsAfterBulk.some((row) => row.text.includes('Alpha Metals')) &&
    rowsAfterBulk.some((row) => row.text.includes('Beta Alloys')) &&
    !rowsAfterBulk.some((row) => row.text.includes('Delta Supplies')),
  'Remove Selected deletes only checked vendors', JSON.stringify(rowsAfterBulk));

  console.log('\n== 4. Edit vendor without losing prior information');
  await clickRowButton('Alpha Metals', 'Edit');
  await waitFor(`Boolean(document.querySelector('[role="dialog"]'))`);
  const editPrefill = await evaluate(`({
    title: document.querySelector('#vendor-enquiry-modal-title')?.textContent,
    name: document.querySelector('#vendor-modal-name')?.value,
    contact: document.querySelector('#vendor-modal-contact')?.value,
    email: document.querySelector('#vendor-modal-email')?.value,
    phone: document.querySelector('#vendor-modal-phone')?.value,
    qty1: document.querySelector('#vendor-modal-qty-1')?.value,
    qty2Present: Boolean(document.querySelector('#vendor-modal-qty-2')),
    steelChecked: Boolean(document.querySelector('input[aria-label="Select Steel Sheet"]')?.checked),
    copperChecked: Boolean(document.querySelector('input[aria-label="Select Copper Wire"]')?.checked),
    detailsOpen: document.querySelector('.vendor-enquiry-modal details')?.open
  })`);
  check(editPrefill.title === 'Edit Vendor' && editPrefill.name === 'Alpha Metals' &&
    editPrefill.contact === 'Asha Rao' && editPrefill.email === 'alpha@example.test' &&
    editPrefill.phone === '9876543210' && editPrefill.qty1 === '4' &&
    editPrefill.steelChecked && !editPrefill.copperChecked && !editPrefill.qty2Present &&
    editPrefill.detailsOpen === false,
  'Edit opens prefilled with prior contact details, selected materials and collapsed terms',
  JSON.stringify(editPrefill));
  await setInput('#vendor-modal-contact', 'Asha Updated');
  await setInput('#vendor-modal-qty-1', '5');
  await clickLabel('Select Copper Wire');
  await waitFor(`Boolean(document.querySelector('#vendor-modal-qty-2'))`);
  await setInput('#vendor-modal-qty-2', '3');
  await evaluate(`document.querySelector('.vendor-enquiry-modal details').open = true`);
  await setInput('#vendor-modal-terms', 'Vendor Alpha special terms');
  await setInput('#vendor-modal-remarks', 'Alpha-specific packing note');
  await clickButton('[role="dialog"]', 'Save Vendor');
  const alphaSaved = await waitFor(`!document.querySelector('[role="dialog"]')`);
  const rowsAfterEdit = await readRows();
  const alphaRow = rowsAfterEdit.find((row) => row.text.includes('Alpha Metals'));
  const betaRow = rowsAfterEdit.find((row) => row.text.includes('Beta Alloys'));
  check(alphaSaved && alphaRow?.cells[3] === 'Asha Updated' &&
    alphaRow?.cells[6] === '5 Nos, 3 Kg' &&
    betaRow?.cells[6] === '6 Nos, 12 Kg',
  'edit updates Alpha only and leaves Beta quantities untouched', JSON.stringify(rowsAfterEdit));
  check(await evaluate(`document.body.innerText.includes('Remarks')`),
    'main Remarks section remains unchanged');

  console.log('\n== 5. Submit saves vendor-specific quantities');
  await clickButton('.vendor-enquiry-sticky-actions', 'Create Vendor Enquiries');
  const submitted = await waitFor(`(window.__testPostgres.submissions || []).length === 1`, 10000);
  const payload = await evaluate(`window.__testPostgres.submissions?.[0] || null`);
  const groups = payload?.data?.groups || [];
  const alphaGroup = groups.find((group) => group.vendor?.name === 'Alpha Metals');
  const betaGroup = groups.find((group) => group.vendor?.name === 'Beta Alloys');
  const allocationMap = (group) => Object.fromEntries((group?.allocations || [])
    .map((line) => [line.sourceLineNumber, line.enquiryQty]));
  check(submitted && groups.length === 2 &&
    groups[0].vendor.name === 'Alpha Metals' && groups[1].vendor.name === 'Beta Alloys',
  'submit sends the two remaining vendors in table order', JSON.stringify(groups));
  check(JSON.stringify(allocationMap(alphaGroup)) === JSON.stringify({ 1: 5, 2: 3 }) &&
    JSON.stringify(allocationMap(betaGroup)) === JSON.stringify({ 1: 6, 2: 12 }),
  'submitted allocations preserve each vendor material quantity independently',
  JSON.stringify(groups.map(allocationMap)));
  check(alphaGroup?.termsAndConditions === 'Vendor Alpha special terms' &&
    alphaGroup?.remarks === 'Alpha-specific packing note' &&
    betaGroup?.termsAndConditions === '' && betaGroup?.remarks === '',
  'vendor-specific terms and remarks survive editing and submission');
  check(pageErrors.length === 0, 'no uncaught browser exceptions', pageErrors.join(' | '));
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
console.log('Vendor Enquiry Vendors to Invite UI OK');

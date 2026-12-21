/**
 * Headless UI regression for saving Vendor Quotations.
 *
 * Verifies validation, duplicate-click protection while saving, confirmation
 * message with the saved reference, navigation back to /vendor-quotations,
 * refreshed listing data, both create and edit flows, and failure handling that
 * preserves the entered form values.
 *
 * Run after `npm run build`: node tests/vendor-quotation-save-navigation-ui.mjs
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { LIVE_SERVER_ISOLATION_SCRIPT } from './helpers/liveServerIsolation.mjs';
import { buildIsolatedApiMockScript } from './helpers/isolatedApiMock.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 4351;
const DEBUG_PORT = 9351;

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

const enquiryNumber = 'VE-VQ-NAV-001';
const draftEnquiryNumber = 'VE-VQ-NAV-002';
const createdNumber = 'VQ-TEST-001';
const draftNumber = 'VQ-DRAFT-001';

const makeEnquiry = (overrides = {}) => ({
  enquiryNumber,
  prNumber: 'PR-VQ-NAV-001',
  indentNumber: 'PI-VQ-NAV-001',
  soNumber: 'SO-VQ-NAV-001',
  projectId: 'PE-2627-0101',
  customer: 'ACME Controls Pvt Ltd',
  purchaseType: 'REGULAR_PO',
  requiredDate: '2026-12-31',
  status: 'Sent',
  version: 1,
  vendors: [{
    vendorId: 'V101',
    name: 'Alpha Metals',
    contactPerson: 'Asha Rao',
    email: 'alpha@example.test',
    phone: '9876543210',
    status: 'Sent'
  }],
  items: [{
    sourceLineNumber: 1,
    materialId: 'M1',
    materialCode: 'MAT-A',
    materialName: 'Steel Sheet',
    description: 'Steel Sheet 2mm',
    specification: '2mm CR',
    unit: 'Nos',
    enquiryQty: 10,
    requiredQty: 10,
    allocatedQty: 10,
    shortageQty: 10
  }],
  ...overrides
});

const draftEnquiry = makeEnquiry({
  enquiryNumber: draftEnquiryNumber,
  prNumber: 'PR-VQ-NAV-002',
  indentNumber: 'PI-VQ-NAV-002',
  status: 'Quotations Received',
  vendors: [{
    vendorId: 'V102',
    name: 'Beta Alloys',
    contactPerson: 'Bala',
    email: 'beta@example.test',
    phone: '9876543211',
    status: 'Quotation Received'
  }]
});

const draftQuotation = {
  quotationNumber: draftNumber,
  enquiryNumber: draftEnquiryNumber,
  indentNumber: 'PI-VQ-NAV-002',
  soNumber: 'SO-VQ-NAV-001',
  projectId: 'PE-2627-0101',
  customer: 'ACME Controls Pvt Ltd',
  vendorId: 'V102',
  vendorName: 'Beta Alloys',
  vendorContact: 'Bala',
  vendorEmail: 'beta@example.test',
  quotationDate: '2026-12-19',
  items: [{
    sourceLineNumber: 1,
    materialId: 'M1',
    materialCode: 'MAT-A',
    materialName: 'Steel Sheet',
    description: 'Steel Sheet 2mm',
    unit: 'Nos',
    quotedQty: 10,
    requiredQty: 10,
    unitPrice: 100,
    discount: 0,
    taxPct: 0,
    taxAmount: 0,
    discountAmount: 0,
    totalPrice: 1000,
    deliveryDays: 5,
    deliveryDate: '',
    paymentTerms: '30 days'
  }],
  subtotal: 1000,
  totalAmount: 1000,
  discountAmount: 0,
  taxAmount: 0,
  totalWithTax: 1000,
  deliveryDays: 5,
  deliveryDate: '',
  paymentTerms: '30 days',
  validity: '30 days',
  otherTerms: '',
  remarks: 'Draft quotation',
  status: 'Draft',
  version: 1,
  activeRevisionNumber: 0
};

const initialState = {
  vendorEnquiries: [makeEnquiry(), draftEnquiry],
  vendorQuotations: [draftQuotation],
  notifications: [],
  vendors: [],
  nextQuotationNumber: createdNumber
};

const handleApiRequest = async ({ state, path, method, body }) => {
  if (path === '/api/health' && method === 'GET') return { body: { ready: true } };
  if (path === '/api/notifications' && method === 'GET') {
    return { body: { records: state.notifications || [], unreadCount: 0 } };
  }
  if (path === '/api/auth/me' && method === 'GET') {
    return { body: { user: JSON.parse(localStorage.getItem('erp_auth') || '{}') } };
  }
  if (path === '/api/masters/vendors' && method === 'GET') {
    return { body: { records: state.vendors || [] } };
  }
  if (path === '/api/procurement/vendorEnquiry' && method === 'GET') {
    return { body: { records: state.vendorEnquiries || [] } };
  }
  if (path === '/api/procurement/vendorEnquiry' && method === 'POST') {
    return { status: 201, body: { record: body?.data || {} } };
  }
  if (path.startsWith('/api/procurement/vendorEnquiry/') && method === 'PUT') {
    const id = decodeURIComponent(path.split('/').pop());
    state.enquiryUpdateCalls = (state.enquiryUpdateCalls || 0) + 1;
    const current = (state.vendorEnquiries || []).find((row) => row.enquiryNumber === id);
    if (!current) return { status: 404, body: { error: 'Enquiry not found.' } };
    const updated = {
      ...current,
      ...(body?.data || {}),
      version: Number(current.version || 1) + 1
    };
    state.vendorEnquiries = state.vendorEnquiries.map((row) => row.enquiryNumber === id ? updated : row);
    return { body: { record: updated } };
  }
  if (path === '/api/procurement/vendorQuotation' && method === 'GET') {
    state.quotationListCalls = (state.quotationListCalls || 0) + 1;
    return { body: { records: state.vendorQuotations || [] } };
  }
  if (path === '/api/procurement/sequences/vendorQuotation/next' && method === 'GET') {
    state.sequenceCalls = (state.sequenceCalls || 0) + 1;
    return { body: { number: state.nextQuotationNumber || createdNumber } };
  }
  if (path === '/api/procurement/vendorQuotation' && method === 'POST') {
    state.quotationCreateCalls = (state.quotationCreateCalls || 0) + 1;
    if (state.createDelayMs) await new Promise((resolve) => setTimeout(resolve, state.createDelayMs));
    if (state.failNextCreate) {
      state.failNextCreate = false;
      return { status: 500, body: { error: state.createErrorMessage || 'PostgreSQL rejected vendor quotation.' } };
    }
    const record = {
      ...(body?.data || {}),
      version: 1,
      activeRevisionNumber: 0,
      createdBy: 'Mani Purchase'
    };
    state.vendorQuotations = [
      record,
      ...(state.vendorQuotations || []).filter((row) => row.quotationNumber !== record.quotationNumber)
    ];
    return { status: 201, body: { record } };
  }
  if (/^\/api\/procurement\/vendorQuotation\/[^/]+$/.test(path) && method === 'PUT') {
    const id = decodeURIComponent(path.split('/').pop());
    state.quotationUpdateCalls = (state.quotationUpdateCalls || 0) + 1;
    if (state.updateDelayMs) await new Promise((resolve) => setTimeout(resolve, state.updateDelayMs));
    if (state.failNextUpdate) {
      state.failNextUpdate = false;
      return { status: 500, body: { error: state.updateErrorMessage || 'PostgreSQL rejected vendor quotation update.' } };
    }
    const current = (state.vendorQuotations || []).find((row) => row.quotationNumber === id);
    if (!current) return { status: 404, body: { error: 'Quotation not found.' } };
    const updated = {
      ...current,
      ...(body?.data || {}),
      quotationNumber: id,
      version: Number(current.version || 1) + 1,
      activeRevisionNumber: Number(current.activeRevisionNumber || 0)
    };
    state.vendorQuotations = state.vendorQuotations.map((row) => row.quotationNumber === id ? updated : row);
    return { body: { record: updated } };
  }
  return method === 'GET'
    ? { body: { records: [], items: [], entries: [], documents: [] } }
    : { body: {} };
};

const profile = mkdtempSync(join(tmpdir(), 'vq-save-nav-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
  '--window-size=1600,1100', 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ws;
let msgId = 0;
const pending = new Map();
const pageErrors = [];

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

try {
  let target = null;
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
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
        ['notifications', 'storeAuditLog', 'vendorEnquiries', 'vendorQuotations', 'supplierPOHistory', 'purchaseOrders', 'purchaseIndents'].forEach((key) => {
          if (!localStorage.getItem(key)) set(key, []);
        });
        window.__alerts = [];
        window.alert = (message) => {
          window.__alerts.push(String(message || ''));
          window.__lastAlert = String(message || '');
        };
        window.confirm = () => true;
        window.prompt = () => 'test';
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
  const waitFor = async (expression, timeoutMs = 10000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await evaluate(expression)) return true;
      await sleep(150);
    }
    return false;
  };
  const setInput = async (selectorOrExpression, value) => evaluate(`
    (() => {
      const el = ${selectorOrExpression};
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
        .find((candidate) => candidate.textContent.trim() === ${JSON.stringify(text)});
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  const findFormButton = (text) => `
    [...document.querySelectorAll('button')]
      .find((button) => button.textContent.trim() === ${JSON.stringify(text)})
  `;
  const unitPriceSelector = `document.querySelectorAll('.vq-items-table tbody tr')[0]?.querySelectorAll('input')[2]`;
  const vendorNameSelector = `document.querySelector('.vendor-quotation-page .vendor-autocomplete input')`;

  console.log('\n== 1. Open Vendor Quotation from Vendor Enquiry with location state');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/vendor-enquiry` });
  const enquiryVisible = await waitFor(`document.body.innerText.includes(${JSON.stringify(enquiryNumber)})`);
  check(enquiryVisible && pageErrors.length === 0, 'seeded Vendor Enquiry is listed', pageErrors.join(' | '));
  const openedFromEnquiry = await evaluate(`
    (() => {
      const row = [...document.querySelectorAll('tr')]
        .find((candidate) => candidate.textContent.includes(${JSON.stringify(enquiryNumber)}));
      const button = row && [...row.querySelectorAll('button')]
        .find((candidate) => candidate.textContent.trim() === '+ VQ');
      if (!button) return false;
      button.click();
      return true;
    })()
  `);
  const formOpened = await waitFor(`document.body.innerText.includes('Receive Vendor Quotation')`);
  check(openedFromEnquiry && formOpened, 'Receive Vendor Quotation form opens with Vendor Enquiry location state');
  check(await evaluate(`location.pathname === '/vendor-quotations'`), 'form route is /vendor-quotations');
  check(await evaluate(`${vendorNameSelector}?.value === 'Alpha Metals'`), 'selected enquiry vendor is prefilled');

  console.log('\n== 2. Required-field validation keeps the form open');
  const validationClicked = await clickButton('.vendor-quotation-page', 'Save Vendor Quotation');
  await sleep(150);
  const validationState = await evaluate(`({
    path: location.pathname,
    heading: document.querySelector('.vendor-quotation-page h1')?.textContent || '',
    alert: window.__alerts[window.__alerts.length - 1] || '',
    error: document.querySelector('.vq-save-message')?.textContent || '',
    createCalls: window.__testPostgres.quotationCreateCalls || 0
  })`);
  check(validationClicked && validationState.heading === 'Receive Vendor Quotation' &&
    validationState.alert === 'Enter unit price for at least one material.' &&
    validationState.error === 'Enter unit price for at least one material.' &&
    validationState.createCalls === 0,
  'missing unit price is rejected before any save request', JSON.stringify(validationState));

  console.log('\n== 3. Backend failure keeps entered data on the form');
  await setInput(unitPriceSelector, '125');
  await evaluate(`window.__testPostgres.failNextCreate = true`);
  const failedSaveClicked = await clickButton('.vendor-quotation-page', 'Save Vendor Quotation');
  const failureShown = await waitFor(`(document.querySelector('.vq-save-message')?.textContent || '').includes('PostgreSQL rejected vendor quotation.')`);
  const failureState = await evaluate(`({
    path: location.pathname,
    heading: document.querySelector('.vendor-quotation-page h1')?.textContent || '',
    vendor: ${vendorNameSelector}?.value || '',
    price: ${unitPriceSelector}?.value || '',
    alert: window.__alerts[window.__alerts.length - 1] || '',
    error: document.querySelector('.vq-save-message')?.textContent || '',
    buttonText: ${findFormButton('Save Vendor Quotation')}?.textContent.trim() || '',
    disabled: Boolean(${findFormButton('Save Vendor Quotation')}?.disabled),
    createCalls: window.__testPostgres.quotationCreateCalls || 0,
    savedRows: (window.__testPostgres.vendorQuotations || []).length
  })`);
  check(failedSaveClicked && failureShown && failureState.heading === 'Receive Vendor Quotation' &&
    failureState.vendor === 'Alpha Metals' && failureState.price === '125' &&
    failureState.alert === 'PostgreSQL rejected vendor quotation.' &&
    failureState.error === 'PostgreSQL rejected vendor quotation.' &&
    failureState.buttonText === 'Save Vendor Quotation' && !failureState.disabled &&
    failureState.createCalls === 1 && failureState.savedRows === 1,
  'failed save shows actual error, keeps form data and does not navigate or add a quotation',
  JSON.stringify(failureState));

  console.log('\n== 4. Successful create navigates back, refreshes the list and survives stale enquiry state');
  await evaluate(`window.__testPostgres.createDelayMs = 500`);
  const listCallsBeforeCreate = await evaluate(`window.__testPostgres.quotationListCalls || 0`);
  const doubleClick = await evaluate(`
    (() => {
      const button = ${findFormButton('Save Vendor Quotation')};
      if (!button) return false;
      button.click();
      button.click();
      return true;
    })()
  `);
  const savingState = await waitFor(`(() => {
    const button = ${findFormButton('Saving...')};
    return Boolean(button && button.disabled);
  })()`, 1500);
  check(doubleClick && savingState, 'Save button is disabled and shows Saving... while the request is pending');
  const createNavigated = await waitFor(`
    location.pathname === '/vendor-quotations' &&
    !document.body.innerText.includes('Receive Vendor Quotation') &&
    document.body.innerText.includes(${JSON.stringify(createdNumber)})
  `, 12000);
  const createState = await evaluate(`({
    path: location.pathname,
    alerts: window.__alerts || [],
    banner: document.querySelector('.vq-save-success')?.textContent || '',
    createCalls: window.__testPostgres.quotationCreateCalls || 0,
    sequenceCalls: window.__testPostgres.sequenceCalls || 0,
    listCalls: window.__testPostgres.quotationListCalls || 0,
    listRows: [...document.querySelectorAll('.vq-history-table tbody tr')].map((row) => row.textContent),
    saved: (window.__testPostgres.vendorQuotations || []).find((q) => q.quotationNumber === ${JSON.stringify(createdNumber)}) || null
  })`);
  const createAlert = createState.alerts[createState.alerts.length - 1] || '';
  const createdRow = createState.listRows.find((text) => text.includes(createdNumber)) || '';
  check(createNavigated && createState.path === '/vendor-quotations' &&
    createAlert === `Vendor Quotation ${createdNumber} saved successfully.` &&
    createState.banner === `Vendor Quotation ${createdNumber} saved successfully.`,
  'success confirmation includes the saved quotation reference', JSON.stringify({ createAlert, banner: createState.banner }));
  check(createState.listCalls > listCallsBeforeCreate && createdRow.includes('Alpha Metals') &&
    createdRow.includes('1250.00') && createState.saved?.totalAmount === 1250,
  'listing is reloaded after confirmation and contains the saved quotation', JSON.stringify({ calls: createState.listCalls, before: listCallsBeforeCreate, createdRow }));
  check(createState.createCalls === 2 && createState.sequenceCalls === 2,
    'repeated clicks during save do not create duplicate quotations', JSON.stringify({ createCalls: createState.createCalls, sequenceCalls: createState.sequenceCalls }));

  console.log('\n== 5. Edit flow confirms update, navigates back and refreshes the list');
  const editOpened = await evaluate(`
    (() => {
      const row = [...document.querySelectorAll('.vq-history-table tbody tr')]
        .find((candidate) => candidate.textContent.includes(${JSON.stringify(draftNumber)}));
      const select = row && row.querySelector('select');
      if (!select) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, 'edit');
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()
  `);
  const editFormReady = await waitFor(`document.body.innerText.includes('Edit Vendor Quotation')`);
  check(editOpened && editFormReady, 'Edit Draft Quotation opens the existing form');
  check(await evaluate(`${unitPriceSelector}?.value === '100' && ${vendorNameSelector}?.value === 'Beta Alloys'`),
    'edit form loads existing quotation values');
  await setInput(unitPriceSelector, '120');
  await evaluate(`window.__testPostgres.failNextUpdate = true`);
  const failedUpdateClicked = await clickButton('.vendor-quotation-page', 'Update Vendor Quotation');
  const failedUpdateShown = await waitFor(`(document.querySelector('.vq-save-message')?.textContent || '').includes('PostgreSQL rejected vendor quotation update.')`);
  const failedUpdateState = await evaluate(`({
    path: location.pathname,
    heading: document.querySelector('.vendor-quotation-page h1')?.textContent || '',
    vendor: ${vendorNameSelector}?.value || '',
    price: ${unitPriceSelector}?.value || '',
    error: document.querySelector('.vq-save-message')?.textContent || '',
    buttonText: ${findFormButton('Update Vendor Quotation')}?.textContent.trim() || '',
    disabled: Boolean(${findFormButton('Update Vendor Quotation')}?.disabled),
    updateCalls: window.__testPostgres.quotationUpdateCalls || 0,
    saved: (window.__testPostgres.vendorQuotations || []).find((q) => q.quotationNumber === ${JSON.stringify(draftNumber)}) || null
  })`);
  check(failedUpdateClicked && failedUpdateShown && failedUpdateState.path === '/vendor-quotations' &&
    failedUpdateState.heading === 'Edit Vendor Quotation' &&
    failedUpdateState.vendor === 'Beta Alloys' && failedUpdateState.price === '120' &&
    failedUpdateState.error === 'PostgreSQL rejected vendor quotation update.' &&
    failedUpdateState.buttonText === 'Update Vendor Quotation' && !failedUpdateState.disabled &&
    failedUpdateState.updateCalls === 1 && failedUpdateState.saved?.totalAmount === 1000,
  'failed edit shows actual error and keeps entered data on the form', JSON.stringify(failedUpdateState));
  await evaluate(`window.__testPostgres.updateDelayMs = 400`);
  const listCallsBeforeEdit = await evaluate(`window.__testPostgres.quotationListCalls || 0`);
  const updateClicked = await clickButton('.vendor-quotation-page', 'Update Vendor Quotation');
  const updateSaving = await waitFor(`(() => {
    const button = ${findFormButton('Saving...')};
    return Boolean(button && button.disabled);
  })()`, 1500);
  const editNavigated = await waitFor(`
    location.pathname === '/vendor-quotations' &&
    !document.body.innerText.includes('Edit Vendor Quotation') &&
    document.body.innerText.includes(${JSON.stringify(draftNumber)})
  `, 12000);
  const editState = await evaluate(`({
    path: location.pathname,
    alerts: window.__alerts || [],
    banner: document.querySelector('.vq-save-success')?.textContent || '',
    updateCalls: window.__testPostgres.quotationUpdateCalls || 0,
    listCalls: window.__testPostgres.quotationListCalls || 0,
    listRows: [...document.querySelectorAll('.vq-history-table tbody tr')].map((row) => row.textContent),
    saved: (window.__testPostgres.vendorQuotations || []).find((q) => q.quotationNumber === ${JSON.stringify(draftNumber)}) || null
  })`);
  const editAlert = editState.alerts[editState.alerts.length - 1] || '';
  const updatedRow = editState.listRows.find((text) => text.includes(draftNumber)) || '';
  check(updateClicked && updateSaving, 'edit Save button disables and shows Saving... while updating');
  check(editNavigated && editState.path === '/vendor-quotations' &&
    editAlert === `Vendor Quotation ${draftNumber} updated successfully.` &&
    editState.banner === `Vendor Quotation ${draftNumber} updated successfully.`,
  'edit success message includes the quotation reference and returns to the listing',
  JSON.stringify({ alert: editAlert, banner: editState.banner, path: editState.path }));
  check(editState.updateCalls === 2 && editState.listCalls > listCallsBeforeEdit &&
    updatedRow.includes('Beta Alloys') && updatedRow.includes('1200.00') &&
    editState.saved?.totalAmount === 1200 && editState.saved?.status === 'Draft',
  'updated quotation values appear in the refreshed listing', JSON.stringify({ updatedRow, saved: editState.saved }));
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
console.log('Vendor Quotation save navigation UI OK');

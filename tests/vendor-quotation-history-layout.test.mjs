import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 4347;
const DEBUG_PORT = 9347;
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2'
};
const indexHtml = readFileSync(join(DIST, 'index.html'), 'utf8');
const stylesheet = indexHtml.match(/href="([^"]+\.css)"/)?.[1];
if (!stylesheet) throw new Error('Production stylesheet was not found in dist/index.html');

const fixture = `<!doctype html>
<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${stylesheet}"></head>
<body><main class="page-section vendor-quotation-page">
<div class="vq-table-wrapper"><table class="history-table vq-history-table">
<thead><tr><th>Quotation</th><th>Enquiry / Indent</th><th>Sales Order / Project</th><th>Vendor</th><th class="vq-count-cell">Items</th><th class="vq-total-cell">Total</th><th class="vq-delivery-cell">Delivery</th><th>Status</th><th>PO</th><th>Action</th></tr></thead>
<tbody><tr>
<td class="vq-quotation-cell"><strong class="vq-id-value">VQ-261202-003</strong><small class="vq-secondary-text">2026-12-02</small></td>
<td class="vq-id-cell"><span>VE-261202-223</span><small class="vq-secondary-text">PI-261202-118</small></td>
<td class="vq-id-cell"><span>SO-261202-223</span><small class="vq-secondary-text">PE-2627-0003</small></td>
<td class="vq-vendor-cell"><span class="vq-vendor-name">A very long vendor name that wraps within two lines only</span></td>
<td class="vq-count-cell">2</td><td class="vq-total-cell">₹ 123456.78</td><td class="vq-delivery-cell">2 days</td>
<td><span class="status-badge">Received</span><small class="vq-secondary-text vq-status-note">Awaiting Admin approval</small></td>
<td class="vq-id-value">PO-261202-223</td><td class="vq-action-cell"><div class="vq-action-stack">
<button class="button-secondary button-small">View Purchase Order</button><select class="action-select"><option>Action</option></select>
</div></td></tr></tbody></table></div></main></body></html>`;

let passed = 0;
let failed = 0;
const check = (condition, label, details = '') => {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label} ${details}`);
  }
};

const server = createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  if (url === '/__vendor-quotation-layout') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(fixture);
    return;
  }
  const file = join(DIST, normalize(url).replace(/^([/\\])+/, ''));
  try {
    const body = readFileSync(existsSync(file) && url !== '/' ? file : join(DIST, 'index.html'));
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'text/html' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((resolve) => server.listen(PORT, resolve));

const profile = mkdtempSync(join(tmpdir(), 'vq-layout-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
  '--window-size=1600,1200', 'about:blank'
], { stdio: 'ignore' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ws;
let nextMessageId = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextMessageId;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
};

try {
  let target;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
      target = (await response.json()).find((entry) => entry.type === 'page');
      if (target) break;
    } catch { /* Chrome is starting. */ }
    await sleep(250);
  }
  if (!target) throw new Error('Chrome DevTools endpoint never became available');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => { ws.onopen = resolve; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/__vendor-quotation-layout` });
  await sleep(900);

  for (const width of [1366, 1920, 800]) {
    await send('Emulation.setDeviceMetricsOverride', {
      width, height: 1200, deviceScaleFactor: 1, mobile: false
    });
    await sleep(150);
    const layout = await evaluate(`(() => {
      const table = document.querySelector('.vq-history-table');
      const wrapper = table.closest('.vq-table-wrapper');
      const action = table.querySelector('.vq-action-cell');
      const button = action.querySelector('button').getBoundingClientRect();
      const select = action.querySelector('select').getBoundingClientRect();
      const actionRect = action.getBoundingClientRect();
      const ids = [...table.querySelectorAll('.vq-id-cell > *')];
      return {
        headers: table.tHead.rows[0].cells.length,
        tableLayout: getComputedStyle(table).tableLayout,
        minWidth: parseFloat(getComputedStyle(table).minWidth),
        overflowX: getComputedStyle(wrapper).overflowX,
        wrapperContainsTable: wrapper.scrollWidth >= table.scrollWidth,
        needsHorizontalScroll: wrapper.scrollWidth > wrapper.clientWidth,
        stickyAction: getComputedStyle(action).position === 'sticky',
        actionMinWidth: parseFloat(getComputedStyle(action).minWidth),
        controlsStacked: button.bottom <= select.top,
        controlsSameWidth: Math.abs(button.width - select.width) < 1,
        selectInsideCell: select.left >= actionRect.left && select.right <= actionRect.right,
        idsStayOnOneLine: ids.length === 4 && ids.every(el => getComputedStyle(el).whiteSpace === 'nowrap'),
        totalAlignment: getComputedStyle(table.querySelector('.vq-total-cell')).textAlign,
        countAlignment: getComputedStyle(table.querySelector('.vq-count-cell')).textAlign
      };
    })()`);

    check(layout.headers === 10, `${width}px: 10 history columns`, JSON.stringify(layout));
    check(layout.tableLayout === 'auto' && layout.minWidth >= 1100, `${width}px: table uses auto layout and a readable minimum width`, JSON.stringify(layout));
    check(layout.overflowX === 'auto' && layout.wrapperContainsTable, `${width}px: wrapper can scroll without clipping columns`, JSON.stringify(layout));
    check(layout.stickyAction && layout.actionMinWidth >= 200, `${width}px: sticky Action column has at least 200px`, JSON.stringify(layout));
    check(layout.controlsStacked && layout.controlsSameWidth && layout.selectInsideCell, `${width}px: PO action controls stack without overflow`, JSON.stringify(layout));
    check(layout.idsStayOnOneLine, `${width}px: stacked IDs do not wrap`, JSON.stringify(layout));
    check(layout.totalAlignment === 'right' && layout.countAlignment === 'center', `${width}px: numeric headers and cells align correctly`, JSON.stringify(layout));
    if (width === 800) {
      check(layout.needsHorizontalScroll, '800px: narrow viewport uses horizontal scrolling', JSON.stringify(layout));
    }
  }
} catch (error) {
  failed += 1;
  console.log('  FAIL', error.message || error);
} finally {
  try { ws?.close(); } catch { /* Ignore cleanup errors. */ }
  try { chrome.kill(); } catch { /* Ignore cleanup errors. */ }
  try { server.close(); } catch { /* Ignore cleanup errors. */ }
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* Ignore cleanup errors. */ }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

/**
 * Ballooning API adapter test (no framework required).
 * Run:  node tests/ballooning.test.mjs
 *
 * PostgreSQL is the only business-record authority. This suite verifies that
 * the client keeps the REST contract used by the pages and that transport
 * failures fail closed instead of silently creating LocalStorage records.
 */

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(String(k)) ? mem.get(String(k)) : null),
  setItem: (k, v) => mem.set(String(k), String(v)),
  removeItem: (k) => mem.delete(String(k)),
  clear: () => mem.clear(),
  key: (i) => [...mem.keys()][i] ?? null,
  get length() { return mem.size; }
};

const AUTH_KEY = 'erp_auth';
mem.set(AUTH_KEY, JSON.stringify({ token: 'test-token', activeDepartment: 'Production Department', isLoggedIn: true }));
const storageAfterAuth = new Map(mem);

const calls = [];
let fetchImpl = async () => ({ ok: true, json: async () => ({ status: 'ok' }) });
globalThis.fetch = async (url, options) => {
  calls.push({ url: String(url), options });
  return fetchImpl(url, options);
};

const api = (await import('../src/services/ballooningApi.js')).default;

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
const section = (name) => console.log(`\n== ${name}`);
const expectThrowsAsync = async (fn, pattern, label) => {
  try {
    await fn();
  } catch (error) {
    check(pattern.test(String(error.message)), label, `-> "${error.message}"`);
    return error;
  }
  check(false, label, 'expected a rejection');
  return null;
};

section('remote contract');
const health = await api.get('/health');
check(health.status === 'ok', 'GET /health returns the server payload');
check(calls[0]?.url.endsWith('/api/ballooning/health'), 'request targets the PostgreSQL ballooning API', calls[0]?.url);
check(calls[0]?.options?.method === 'GET', 'GET method is preserved');
check(calls[0]?.options?.headers?.Authorization === 'Bearer test-token', 'auth token is forwarded');
check(calls[0]?.options?.headers?.['X-ERP-Department'] === 'Production Department', 'active department is forwarded');

const created = await api.post('/projects', { drawingNumber: 'DWG-1' });
check(created.status === 'ok', 'POST returns the server payload');
check(calls[1]?.options?.method === 'POST' && calls[1]?.options?.headers?.['Content-Type'] === 'application/json', 'JSON POST body and header are preserved');

const form = new FormData();
form.append('drawing', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'DWG-1.pdf');
await api.upload('/projects/p1/drawing', form);
check(calls[2]?.options?.body === form && !calls[2]?.options?.headers?.['Content-Type'], 'upload sends FormData without overriding its multipart boundary');

section('remote errors fail closed');
fetchImpl = async () => ({ ok: false, status: 403, json: async () => ({ error: 'Forbidden for this department role' }) });
const forbidden = await expectThrowsAsync(() => api.get('/projects'), /Forbidden for this department role/, 'HTTP authorization errors are thrown');
check(forbidden?.status === 403, 'HTTP status is preserved on authorization errors');

fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({ error: 'Project not found' }) });
await expectThrowsAsync(() => api.get('/projects/missing'), /Project not found/, 'HTTP 404 errors are thrown');

section('transport failures never create business records');
fetchImpl = async () => { throw new TypeError('Failed to fetch'); };
const unavailable = await expectThrowsAsync(() => api.post('/projects', { drawingNumber: 'DWG-OFFLINE' }), /Ballooning server is unavailable\. The change was not saved\./, 'transport failure is explicit and user-readable');
check(unavailable?.code === 'BALLOONING_API_UNAVAILABLE', 'transport failure exposes a stable error code');
check(unavailable?.cause instanceof TypeError, 'original transport error is retained as cause');
check(mem.size === storageAfterAuth.size && [...mem].every(([key, value]) => storageAfterAuth.get(key) === value), 'no LocalStorage value is written by a failed remote request');
check(![...mem.keys()].some((key) => String(key).startsWith('ballooning_')), 'no ballooning business key is created by the adapter');

section('summary');
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('\nFailures:');
  failures.forEach((failure) => console.log(` - ${failure}`));
  process.exit(1);
}

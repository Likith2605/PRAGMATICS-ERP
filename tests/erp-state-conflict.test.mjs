/**
 * Guarded Stage 5 integration suite for whole-key ERP state conflict control.
 * Requires ERP_TEST_DATABASE_URL pointing to vyavastha_test; refuses all other
 * database identities and never reads DATABASE_URL.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') {
  throw new Error('Refusing ERP state conflict tests outside vyavastha_test.');
}
const pg = (await import('pg')).default;
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing database writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_STATE_CONFLICT_TEST_PORT || 3356);
const base = `http://127.0.0.1:${port}`;
const key = `stage5-conflict-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
let server;
let token = '';
let checks = 0;
const check = (ok, message) => { assert.ok(ok, message); checks += 1; console.log(`PASS ${message}`); };
const call = async (path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}`, 'X-ERP-Department': 'Admin' } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};

try {
  const foreign = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) }).then(() => true).catch(() => false);
  if (foreign) throw new Error(`Port ${port} is already serving a server; refusing to test against a foreign process.`);
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete childEnv.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: 'ignore' });
  let ready = false;
  for (let n = 0; n < 100; n += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '055_erp_state_version')) { ready = true; break; }
    } catch { /* isolated server is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(ready, 'isolated server applied migration 055 and became ready');

  const login = await call('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
  });
  assert.equal(login.status, 200, `Admin test login: ${JSON.stringify(login.body)}`);
  token = login.body.token;

  const created = await call(`/api/state/${encodeURIComponent(key)}`, {
    method: 'PUT', body: JSON.stringify({ data: { label: 'Initial', revision: 1 } })
  });
  check(created.status === 200 && Number(created.body.version) === 1, 'legacy versionless write creates version 1');

  const listed = await call('/api/state');
  check(Number(listed.body.versions?.[key]) === 1, 'GET /api/state exposes a version map for whole keys');

  const second = await call(`/api/state/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify({ data: { label: 'Fresh', revision: 2 }, version: 1 })
  });
  check(second.status === 200 && Number(second.body.version) === 2, 'version-checked write advances the version');

  const stale = await call(`/api/state/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify({ data: { label: 'Stale', revision: 99 }, version: 1 })
  });
  check(stale.status === 409 && stale.body.current?.version === 2 && stale.body.current?.data?.label === 'Fresh', 'stale single-key write returns the current server copy');
  const afterStale = await call(`/api/state/${encodeURIComponent(key)}`);
  check(afterStale.body.data?.label === 'Fresh' && Number(afterStale.body.version) === 2, 'stale single-key write does not overwrite PostgreSQL');

  const bulkStale = await call('/api/state', {
    method: 'PUT',
    body: JSON.stringify({ records: { [key]: { label: 'Bulk stale', revision: 100 } }, versions: { [key]: 1 } })
  });
  check(bulkStale.status === 409 && bulkStale.body.current?.version === 2, 'stale bulk write returns a 409 conflict');
  const afterBulk = await call(`/api/state/${encodeURIComponent(key)}`);
  check(afterBulk.body.data?.label === 'Fresh' && Number(afterBulk.body.version) === 2, 'stale bulk write does not overwrite PostgreSQL');

  const fresh = await call('/api/state', {
    method: 'PUT',
    body: JSON.stringify({ records: { [key]: { label: 'Bulk fresh', revision: 3 } }, versions: { [key]: 2 } })
  });
  check(fresh.status === 200 && Number(fresh.body.versions?.[key]) === 3, 'current bulk version advances and returns the new version');

  const excludedBallooning = await call('/api/state/ballooning_projects', { method: 'PUT', body: JSON.stringify({ data: [] }) });
  const excludedQuality = await call('/api/state/qc_server_snapshot', { method: 'PUT', body: JSON.stringify({ data: {} }) });
  const excludedBookkeeping = await call('/api/state/erp_state_versions', { method: 'PUT', body: JSON.stringify({ data: {} }) });
  check([excludedBallooning, excludedQuality, excludedBookkeeping].every((result) => result.status === 400), 'ballooning, QualityApp cache and sync bookkeeping keys are excluded from generic state writes');

  console.log(`ERP state conflict handling: ${checks} checks passed.`);
} finally {
  if (server) server.kill();
  try { await pool.query('DELETE FROM erp_state WHERE storage_key=$1', [key]); } catch (error) { console.error('Fixture cleanup error:', error.message); }
  await pool.end();
}

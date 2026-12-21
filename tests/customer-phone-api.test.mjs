import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') throw new Error('Refusing customer phone tests outside vyavastha_test.');
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') throw new Error('Refusing customer phone test writes outside vyavastha_test.');

const prefix = `CUSTOMER-PHONE-${Date.now()}-`;
const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, ERP_RUN_STARTUP_MIGRATIONS: '1', PORT: String(port) },
  stdio: 'ignore'
});
let token = '';
let checks = 0;
const check = (condition, message) => { assert.ok(condition, message); checks += 1; console.log(`PASS: ${message}`); };
const jsonRequest = async (path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}`, 'X-ERP-Department': 'Admin' } : {}), ...(options.headers || {}) }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};

try {
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '102_customer_international_phone_fields')) { ready = true; break; }
    } catch { /* isolated API is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(ready, 'API starts with the customer international-phone migration applied');
  const login = await jsonRequest('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' }) });
  token = login.body.token || '';
  check(login.status === 200 && Boolean(token), 'administrator authenticates against isolated PostgreSQL API');

  const fixtures = [
    { id: `${prefix}IN`, companyName: `${prefix}India`, customerName: 'India Contact', countryIso: 'IN', countryCode: '+91', nationalNumber: '9000000001' },
    { id: `${prefix}AE`, companyName: `${prefix}UAE`, customerName: 'UAE Contact', countryIso: 'AE', countryCode: '+971', nationalNumber: '501234567' },
    { id: `${prefix}LEGACY`, companyName: `${prefix}Legacy`, customerName: 'Legacy Contact', phone: '9000000002' }
  ];
  const creates = await Promise.all(fixtures.map((data, index) => jsonRequest('/api/masters/customers', {
    method: 'POST', body: JSON.stringify({ data, createToken: `${prefix}CREATE-${index}` })
  })));
  check(creates.every((result) => result.status === 201), 'India, UAE, and legacy phone customer records create successfully');
  check(creates[0].body.record.phone === '+919000000001' && creates[1].body.record.phone === '+971501234567', 'country code is saved once and phone is normalized to E.164');
  check(creates[2].body.record.phone === '9000000002' && !creates[2].body.record.countryCode, 'legacy national-only number remains unchanged and unassigned');

  const rows = await pool.query('SELECT phone,country_code,national_number,country_iso FROM customers WHERE id=ANY($1::text[]) ORDER BY id', [fixtures.map((entry) => entry.id)]);
  check(rows.rowCount === 3 && rows.rows.find((row) => row.country_iso === 'IN')?.national_number === '9000000001' && rows.rows.find((row) => row.country_iso === 'AE')?.national_number === '501234567', 'separate country and national number values persist in PostgreSQL');

  const reopened = await jsonRequest(`/api/masters/customers/${encodeURIComponent(fixtures[1].id)}`);
  check(reopened.status === 200 && reopened.body.record.countryCode === '+971' && reopened.body.record.nationalNumber === '501234567', 'customer retrieval returns structured international phone data');
  const updated = await jsonRequest(`/api/masters/customers/${encodeURIComponent(fixtures[0].id)}`, {
    method: 'PUT', body: JSON.stringify({ version: 1, idempotencyToken: `${prefix}UPDATE`, data: { ...fixtures[0], nationalNumber: '9876543210' } })
  });
  check(updated.status === 200 && updated.body.record.phone === '+919876543210', 'editing an existing customer preserves country code and updates its national number');
} finally {
  server.kill();
  await pool.query('DELETE FROM customers WHERE id LIKE $1', [`${prefix}%`]);
  await pool.query("DELETE FROM erp_audit_log WHERE module='Master Data: Customers' AND record_id LIKE $1", [`${prefix}%`]);
  await pool.end();
}
console.log(`PASS: ${checks} customer phone PostgreSQL API checks.`);

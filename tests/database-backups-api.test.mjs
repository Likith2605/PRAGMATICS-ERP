import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, '')) !== 'vyavastha_test') {
  throw new Error('Refusing PostgreSQL backup tests outside vyavastha_test.');
}
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) {
  throw new Error('ERP Admin test credentials are required.');
}

const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing database-writing tests: current_database() is not exactly vyavastha_test.');
}

const freePort = () => new Promise((resolve, reject) => {
  const listener = createServer();
  listener.once('error', reject);
  listener.listen(0, '127.0.0.1', () => {
    const { port: selected } = listener.address();
    listener.close((error) => error ? reject(error) : resolve(selected));
  });
});

const testRoot = await mkdtemp(join(tmpdir(), 'erp-postgres-backup-test-'));
const backupDirectory = join(testRoot, 'nested', 'store');
const suffix = randomUUID();
let assertions = 0;

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
  assertions += 1;
  console.log(`PASS ${message}`);
};
const json = (method, body) => ({ method, body: JSON.stringify(body) });
const api = async (path, options = {}, auth = '', baseUrl = '', department = 'Admin') => {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) {
    headers.Authorization = `Bearer ${auth}`;
    if (department) headers['X-ERP-Department'] = department;
  }
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  return { status: response.status, body: await response.json().catch(() => ({})), response };
};
const startServer = async (envOverrides = {}) => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    ERP_TEST_MODE: '1',
    ERP_TEST_DATABASE_URL: databaseUrl,
    ERP_POSTGRES_BACKUP_DIR: backupDirectory,
    ERP_BACKUP_RETENTION_COUNT: '2',
    ERP_ALLOW_POSTGRES_RESTORE: 'true',
    ERP_POSTGRES_RESTORE_MAINTENANCE_CONFIRMED: 'true',
    PORT: String(port),
    ...envOverrides
  };
  delete env.DATABASE_URL;
  const child = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready) return { base, child };
    } catch { /* Wait for the isolated test server to start. */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill();
  throw new Error('Isolated PostgreSQL backup test server did not become ready.');
};
const stopServer = async (child) => {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
};
const loginAdmin = async (base) => (await api('/api/auth/login', json('POST', {
  email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin'
}), '', base)).body.token;

let mainServer;
let badServer;
let diskServer;
let token = '';
let tokens = [];
const employee = {
  id: `backup-emp-${suffix}`,
  employeeId: `backup-emp-${suffix}`,
  name: 'Backup Authorization Employee',
  email: `backup-emp-${suffix}@example.test`,
  password: `Backup-${suffix}-Pass!`,
  role: 'Sales Employee',
  roleKey: 'sales_employee',
  department: 'Sales Department',
  active: true,
  departmentAssignments: [{ department: 'Sales Department', role: 'Sales Employee', roleKey: 'sales_employee' }]
};

try {
  mainServer = await startServer();
  const base = mainServer.base;
  assert((await api('/api/database-backups/status', {}, '', base)).status === 401, 'Backup status rejects unauthenticated reads');
  token = await loginAdmin(base);
  tokens.push(token);
  assert(Boolean(token), 'Admin session authenticates');

  const status = await api('/api/database-backups/status', {}, token, base);
  assert(status.status === 200 && /^[a-f0-9]{64}$/i.test(status.body.identityFingerprint), 'Backup status returns only a database identity fingerprint');
  assert(!JSON.stringify(status.body).includes('vyavastha'), 'Database identity is never exposed as a database name');
  assert(status.body.backupDirectoryConfigured && status.body.storage?.healthy, 'Missing nested backup directory is created and reported healthy');
  assert(status.body.storage.freeBytes > 0 && status.body.storage.totalBytes > 0, 'Storage health reports usable disk space');
  assert(!JSON.stringify(status.body).includes(backupDirectory), 'Filesystem paths are not exposed to the frontend');
  assert(status.body.retentionCount === 2, 'Configured retention count is reported');
  assert(status.body.restoreEnabled === false, 'Restore remains disabled in test mode despite the enable flags');

  // Non-admin authorization is enforced through the existing ERP roles.
  const employeeCreated = await api('/api/employees', json('POST', { data: employee, createToken: `backup-employee-${suffix}` }), token, base);
  assert(employeeCreated.status === 201, 'Non-admin employee fixture is created through the authoritative API');
  const employeeLogin = await api('/api/auth/login', json('POST', { email: employee.email, password: employee.password, portal: 'employee' }), '', base, '');
  const employeeToken = employeeLogin.body?.token || '';
  tokens.push(employeeToken);
  assert(Boolean(employeeToken), 'Non-admin employee authenticates');
  assert((await api('/api/database-backups/status', {}, employeeToken, base, '')).status === 403, 'Backup status is denied to non-Admin roles');
  assert((await api('/api/database-backups', {}, employeeToken, base, '')).status === 403, 'Backup history is denied to non-Admin roles');
  assert((await api('/api/database-backups', json('POST', {}), employeeToken, base, '')).status === 403, 'Backup creation is denied to non-Admin roles');

  const created = await api('/api/database-backups', json('POST', {}), token, base);
  assert(created.status === 201 && created.body.backup?.integrityStatus === 'VERIFIED', 'A full isolated PostgreSQL dump is created and structurally verified');
  const backupA = created.body.backup;
  assert(Number(backupA.byteSize) > 0, 'Backup metadata records a non-empty artifact and size');
  assert(/^[a-f0-9]{64}$/i.test(backupA.sha256), 'Backup metadata records a SHA-256 checksum');
  assert(backupA.filename === `${backupA.id}.dump`, 'Backup metadata exposes only a safe filename');
  assert(backupA.identityFingerprint === status.body.identityFingerprint, 'Backup records the database identity fingerprint');
  assert(backupA.status === 'COMPLETED', 'Backup status is not marked successful before verification');

  const onDisk = await readFile(join(backupDirectory, backupA.filename));
  assert(onDisk.length === Number(backupA.byteSize), 'Published backup file matches the recorded size');
  assert(createHash('sha256').update(onDisk).digest('hex') === backupA.sha256, 'Published backup file matches the recorded SHA-256');

  const listing = await api('/api/database-backups', {}, token, base);
  assert(listing.status === 200 && listing.body.records.some((entry) => entry.id === backupA.id), 'Backup history lists the generated backup');
  const listed = listing.body.records.find((entry) => entry.id === backupA.id);
  assert(listed.filename && listed.verificationStatus === 'VERIFIED' && listed.identityFingerprint, 'History renders filename, verification status and identity');

  const verification = await api(`/api/database-backups/${backupA.id}/verify`, json('POST', {}), token, base);
  assert(verification.status === 200 && verification.body.backup.integrityStatus === 'VERIFIED'
    && verification.body.backup.verifiedBy === process.env.ERP_ADMIN_EMAIL,
  'Integrity API verifies checksum/archive structure and records the verifying Admin');
  assert((await api(`/api/database-backups/${backupA.id}/verify`, json('POST', {}), employeeToken, base, '')).status === 403, 'Backup verification is denied to non-Admin roles');

  const download = await fetch(`${base}/api/database-backups/${backupA.id}/download`, {
    headers: { Authorization: `Bearer ${token}`, 'X-ERP-Department': 'Admin' }
  });
  assert(download.status === 200 && (await download.arrayBuffer()).byteLength === Number(backupA.byteSize), 'Authorized download returns the exact backup artifact');
  assert((await fetch(`${base}/api/database-backups/${backupA.id}/download`)).status === 401, 'Unauthenticated download is rejected');
  const employeeDownload = await fetch(`${base}/api/database-backups/${backupA.id}/download`, {
    headers: { Authorization: `Bearer ${employeeToken}`, 'X-ERP-Department': 'Sales Department' }
  });
  assert(employeeDownload.status === 403, 'Unauthorized download is rejected for non-Admin roles');
  assert((await api('/api/database-backups/not-a-uuid/download', {}, token, base)).status === 400, 'Invalid backup IDs are rejected before filesystem access');

  // Retention removes only older verified backups and logs each cleanup.
  const second = await api('/api/database-backups', json('POST', {}), token, base);
  assert(second.status === 201, 'A second backup is created within the retention limit');
  const beforeRetention = await api('/api/database-backups', {}, token, base);
  const verifiedBefore = beforeRetention.body.records.filter((entry) => entry.verificationStatus === 'VERIFIED');
  assert(verifiedBefore.length === 2, 'Verified backups accumulate up to the retention limit');
  assert(beforeRetention.body.records.some((entry) => entry.id === backupA.id), 'The older verified backup is still present at the retention limit');
  const third = await api('/api/database-backups', json('POST', {}), token, base);
  assert(third.status === 201, 'A further backup can be created beyond the retention limit');
  const retained = await api('/api/database-backups', {}, token, base);
  const retainedIds = retained.body.records.map((entry) => entry.id);
  assert(!retainedIds.includes(backupA.id), 'Retention removes the oldest verified backup');
  assert(retainedIds.includes(third.body.backup.id), 'Retention keeps the newest verified backup');
  assert(retainedIds.filter((id) => id).length >= 2, 'Retention never leaves fewer than the configured verified backups');
  assert((await api(`/api/database-backups/${backupA.id}/download`, {}, token, base)).status === 404, 'A retained backup is no longer downloadable');

  // Two simultaneous requests must not corrupt either artifact.
  const [firstConcurrent, secondConcurrent] = await Promise.all([
    api('/api/database-backups', json('POST', {}), token, base),
    api('/api/database-backups', json('POST', {}), token, base)
  ]);
  const statuses = [firstConcurrent.status, secondConcurrent.status].sort();
  assert(statuses[0] === 201 && statuses[1] === 409, 'Concurrent backup requests are serialized instead of corrupting files');
  const concurrentFailure = firstConcurrent.status === 409 ? firstConcurrent : secondConcurrent;
  assert(concurrentFailure.body.code === 'BACKUP_BUSY', 'A rejected concurrent backup returns an actionable error code');
  const retry = await api('/api/database-backups', json('POST', {}), token, base);
  assert(retry.status === 201, 'A backup rejected as busy can be retried safely');
  const afterConcurrent = await api('/api/database-backups', {}, token, base);
  for (const entry of afterConcurrent.body.records.filter((row) => row.verificationStatus === 'VERIFIED')) {
    assert(/^[a-f0-9]{64}$/i.test(entry.sha256), `Concurrent backup ${entry.id} retained a valid checksum`);
  }

  const auditLog = await readFile(join(backupDirectory, 'backup-audit.log'), 'utf8');
  assert(auditLog.includes('RETENTION_DELETE') && auditLog.includes(backupA.id), 'Retention cleanup is recorded in the audit log');
  assert(auditLog.includes('CREATE') && auditLog.includes('VERIFY') && auditLog.includes('DOWNLOAD'), 'Backup, verification and download operations are audited');

  // An orphaned artifact without metadata is never served as a valid backup.
  const orphanId = randomUUID();
  await writeFile(join(backupDirectory, `${orphanId}.dump`), 'incomplete');
  const afterOrphan = await api('/api/database-backups', {}, token, base);
  assert(!afterOrphan.body.records.some((entry) => entry.id === orphanId), 'Incomplete artifacts are excluded from backup history');
  assert((await api(`/api/database-backups/${orphanId}/download`, {}, token, base)).status === 404, 'Incomplete artifacts cannot be downloaded');
  await rm(join(backupDirectory, `${orphanId}.dump`));

  // Tampering is detected and permanently recorded as failed.
  const currentHistory = await api('/api/database-backups', {}, token, base);
  const targetId = currentHistory.body.records.find((entry) => entry.verificationStatus === 'VERIFIED')?.id;
  assert(Boolean(targetId), 'A verified backup remains available for the tamper test');
  await writeFile(join(backupDirectory, `${targetId}.dump`), `tampered-${suffix}`);
  const tampered = await api(`/api/database-backups/${targetId}/verify`, json('POST', {}), token, base);
  assert(tampered.status === 409 && tampered.body.code === 'BACKUP_CHECKSUM_MISMATCH', 'Modified backup is rejected by checksum verification');
  const failedHistory = await api('/api/database-backups', {}, token, base);
  assert(failedHistory.body.records.find((entry) => entry.id === targetId)?.integrityStatus === 'FAILED', 'Backup history records failed integrity status');
  const failedDownload = await api(`/api/database-backups/${targetId}/download`, {}, token, base);
  assert(failedDownload.status === 409 && failedDownload.body.code === 'BACKUP_INTEGRITY_FAILED', 'A backup that failed verification cannot be downloaded');

  // Restore stays denied in test mode for both Admin and non-Admin users.
  const restorePayload = json('POST', {
    confirmation: `RESTORE ${targetId}`,
    identityFingerprint: status.body.identityFingerprint,
    reason: 'Confirm test-mode safety guard'
  });
  const adminRestore = await api(`/api/database-backups/${targetId}/restore`, restorePayload, token, base);
  assert(adminRestore.status === 403 && adminRestore.body.code === 'RESTORE_DISABLED', 'Restore is denied in test mode and is not executed');
  assert(/POSTGRES_BACKUP_RESTORE\.md/.test(adminRestore.body.error), 'Restore denial points to the documented recovery procedure');
  assert((await api(`/api/database-backups/${targetId}/restore`, restorePayload, employeeToken, base, '')).status === 403, 'Restore is denied to non-Admin roles');
  assert((await api(`/api/database-backups/${targetId}/delete`, json('POST', { confirmation: `DELETE ${targetId}`, reason: 'test' }), employeeToken, base, '')).status === 403, 'Backup deletion is denied to non-Admin roles');

  const after = await pool.query('SELECT current_database() AS name');
  assert(after.rows[0]?.name === 'vyavastha_test', 'All test database access remains restricted to vyavastha_test');

  // A non-directory path must produce a meaningful 503, not a generic 500.
  const invalidPath = join(testRoot, 'not-a-directory');
  await writeFile(invalidPath, 'occupied');
  badServer = await startServer({ ERP_POSTGRES_BACKUP_DIR: invalidPath });
  const badBase = badServer.base;
  const badStatus = await api('/api/database-backups/status', {}, token, badBase);
  assert(badStatus.status === 200 && badStatus.body.backupDirectoryConfigured && !badStatus.body.storage?.healthy,
    'An invalid backup directory is reported as unhealthy with a safe message');
  const badList = await api('/api/database-backups', {}, token, badBase);
  assert(badList.status === 503 && badList.body.code === 'BACKUP_STORAGE_UNWRITABLE', 'Storage errors return a meaningful 503 instead of Internal server error');
  const badCreate = await api('/api/database-backups', json('POST', {}), token, badBase);
  assert(badCreate.status === 503 && badCreate.body.code === 'BACKUP_STORAGE_UNWRITABLE', 'Backup creation refuses an unusable storage directory');

  // Insufficient free space is rejected before a temporary file is created.
  diskServer = await startServer({ ERP_BACKUP_MIN_FREE_BYTES: '9007199254740991' });
  const noSpace = await api('/api/database-backups', json('POST', {}), token, diskServer.base);
  assert(noSpace.status === 503 && noSpace.body.code === 'BACKUP_STORAGE_FULL', 'Insufficient disk space blocks backup creation with an actionable error');
  const diskStatus = await api('/api/database-backups/status', {}, token, diskServer.base);
  assert(diskStatus.body.storage.healthy === false, 'Storage health reports insufficient disk space');

  console.log(`RESULT: ${assertions} passed, 0 failed; no restore operation was executed.`);
} finally {
  await stopServer(mainServer?.child);
  await stopServer(badServer?.child);
  await stopServer(diskServer?.child);
  for (const sessionToken of tokens.filter(Boolean)) {
    await pool.query('UPDATE erp_sessions SET revoked_at=now() WHERE token_hash=$1', [createHash('sha256').update(sessionToken).digest('hex')]).catch(() => {});
  }
  await pool.end();
  await rm(testRoot, { recursive: true, force: true });
}

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants } from 'node:fs';
import {
  access, appendFile, mkdir, readFile, readdir, rename, stat, statfs, unlink, writeFile
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { getPool } from './database.js';
import { requireAdmin, requireDepartmentPermission } from './auth.js';

const router = express.Router();
const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_BACKUP_DIR = join(projectRoot, 'server-backups', 'postgresql');
const AUDIT_FILENAME = 'backup-audit.log';
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const text = (value) => String(value ?? '').trim();
const bad = (message, code) => Object.assign(new Error(message), { status: 400, expose: true, code });
const forbidden = (message, code) => Object.assign(new Error(message), { status: 403, expose: true, code });
const notFound = () => Object.assign(new Error('PostgreSQL backup not found.'), { status: 404, expose: true });
const conflict = (message, code) => Object.assign(new Error(message), { status: 409, expose: true, code });
const unavailable = (message, code) => Object.assign(new Error(message), { status: 503, expose: true, code });

const restoreEnabled = () => process.env.NODE_ENV === 'production'
  && process.env.ERP_TEST_MODE !== '1'
  && process.env.ERP_ALLOW_POSTGRES_RESTORE === 'true'
  && process.env.ERP_POSTGRES_RESTORE_MAINTENANCE_CONFIRMED === 'true';

const retentionCount = () => {
  const configured = Number(process.env.ERP_BACKUP_RETENTION_COUNT);
  return Number.isSafeInteger(configured) && configured >= 1 ? configured : 10;
};

const minimumFreeBytes = () => {
  const configured = Number(process.env.ERP_BACKUP_MIN_FREE_BYTES);
  return Number.isSafeInteger(configured) && configured >= 0 ? configured : 64 * 1024 * 1024;
};

// Backup files are always kept outside web-served directories. The default is
// relative to the server installation, never to a client machine, and can be
// overridden by ERP_POSTGRES_BACKUP_DIR without touching database credentials.
const backupDirectory = () => {
  const configured = text(process.env.ERP_POSTGRES_BACKUP_DIR);
  const target = resolve(configured || DEFAULT_BACKUP_DIR);
  const protectedRoots = ['public', 'dist', 'src', 'node_modules', '.git']
    .map((name) => resolve(projectRoot, name));
  if (protectedRoots.some((root) => target === root || target.startsWith(`${root}${sep}`))) {
    throw unavailable('Backup storage must be outside web-served and source directories.');
  }
  const relativeToProject = relative(projectRoot, target);
  if (!configured && (relativeToProject === '' || relativeToProject.startsWith('..') || isAbsolute(relativeToProject))) {
    throw unavailable('The default backup storage directory is invalid.');
  }
  return target;
};

const runtimeDatabaseUrl = () => process.env.ERP_TEST_MODE === '1'
  ? process.env.ERP_TEST_DATABASE_URL
  : process.env.DATABASE_URL;

// Credentials are passed to child processes through the environment only. They
// never appear in command-line arguments, logs or API responses.
const connectionOptions = () => {
  const connectionString = runtimeDatabaseUrl();
  if (!connectionString) {
    throw unavailable('PostgreSQL connection is not configured for backup operations.', 'BACKUP_DB_NOT_CONFIGURED');
  }
  let url;
  try { url = new URL(connectionString); } catch {
    throw unavailable('PostgreSQL connection configuration is invalid.', 'BACKUP_DB_INVALID');
  }
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env.ERP_TEST_DATABASE_URL;
  env.PGHOST = url.hostname;
  env.PGPORT = url.port || '5432';
  env.PGUSER = decodeURIComponent(url.username);
  env.PGPASSWORD = decodeURIComponent(url.password);
  env.PGDATABASE = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  env.PGAPPNAME = 'erp-postgresql-backup';
  const sslMode = url.searchParams.get('sslmode');
  if (sslMode) env.PGSSLMODE = sslMode;
  else if (process.env.DATABASE_SSL === 'true') env.PGSSLMODE = 'require';
  return env;
};

const findTool = async (name) => {
  const override = text(process.env[`ERP_${name.toUpperCase()}_PATH`]);
  if (override) return override;
  if (process.platform === 'win32') {
    const root = join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL');
    try {
      const versions = (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
      for (const version of versions) {
        const candidate = join(root, version, 'bin', `${name}.exe`);
        try { await access(candidate, constants.X_OK); return candidate; } catch { /* Try the next version. */ }
      }
    } catch { /* Fall back to the executable available on PATH. */ }
  }
  return name;
};

const runTool = async (name, args, { captureOutput = false } = {}) => {
  const executable = await findTool(name);
  const env = connectionOptions();
  return new Promise((resolvePromise, rejectPromise) => {
    let captured = '';
    let settled = false;
    let child;
    try {
      child = spawn(executable, args, {
        env,
        shell: false,
        stdio: ['ignore', captureOutput ? 'pipe' : 'ignore', 'ignore']
      });
    } catch {
      rejectPromise(unavailable('PostgreSQL backup utility could not be started.', 'BACKUP_TOOL_UNAVAILABLE'));
      return;
    }
    if (captureOutput) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (captured.length < 2048) captured += chunk.slice(0, 2048 - captured.length);
      });
    }
    child.on('error', () => {
      if (settled) return;
      settled = true;
      rejectPromise(unavailable('PostgreSQL backup utility is unavailable on the server.', 'BACKUP_TOOL_UNAVAILABLE'));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        rejectPromise(Object.assign(
          new Error(`PostgreSQL ${name} operation failed (exit ${code}).`),
          { status: 500, expose: true, code: 'BACKUP_TOOL_FAILED' }
        ));
        return;
      }
      resolvePromise(captured);
    });
  });
};

let toolsValidatedAt = 0;
const validateBackupTools = async () => {
  if (toolsValidatedAt && Date.now() - toolsValidatedAt < 60_000) return;
  for (const name of ['pg_dump', 'pg_restore']) {
    let output = '';
    try { output = await runTool(name, ['--version'], { captureOutput: true }); } catch {
      throw unavailable('PostgreSQL backup utilities (pg_dump and pg_restore) are unavailable on the server.', 'BACKUP_TOOL_UNAVAILABLE');
    }
    const match = String(output).match(/(\d+)(?:\.(\d+))?/);
    if (!match || Number(match[1]) < 10) {
      throw unavailable('A supported PostgreSQL backup utility version (10 or newer) is required.', 'BACKUP_TOOL_VERSION');
    }
  }
  toolsValidatedAt = Date.now();
};

const ensureBackupDirectory = async () => {
  const directory = backupDirectory();
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await access(directory, constants.R_OK | constants.W_OK);
  } catch {
    throw unavailable('Backup storage directory could not be created or is not writable.', 'BACKUP_STORAGE_UNWRITABLE');
  }
  try {
    const usage = await statfs(directory);
    const freeBytes = usage.bavail * usage.bsize;
    if (freeBytes < minimumFreeBytes()) {
      throw unavailable('Insufficient free disk space for a PostgreSQL backup.', 'BACKUP_STORAGE_FULL');
    }
  } catch (error) {
    if (error.status) throw error;
    throw unavailable('Backup storage health could not be determined.', 'BACKUP_STORAGE_UNKNOWN');
  }
  return directory;
};

const identity = async () => {
  const result = await getPool().query(
    `SELECT current_database() AS database_name,
            COALESCE(inet_server_addr()::text,'local') AS server_address,
            COALESCE(inet_server_port(),0) AS server_port`
  );
  const row = result.rows[0];
  return createHash('sha256')
    .update(`${row.database_name}\0${row.server_address}\0${row.server_port}`)
    .digest('hex');
};

const fileFor = (id, suffix) => {
  if (!idPattern.test(String(id || ''))) throw bad('A valid backup ID is required.', 'BACKUP_INVALID_ID');
  return join(backupDirectory(), `${id}${suffix}`);
};

const readMetadata = async (id) => {
  let metadata;
  try {
    metadata = JSON.parse(await readFile(fileFor(id, '.meta.json'), 'utf8'));
  } catch (error) {
    if (error?.status) throw error;
    if (error?.code === 'ENOENT') throw notFound();
    throw Object.assign(new Error('Backup metadata could not be read.'), { status: 500, expose: true });
  }
  if (metadata?.id !== id || !/^[a-f0-9]{64}$/i.test(String(metadata.sha256))
    || !Number.isSafeInteger(Number(metadata.byteSize)) || Number(metadata.byteSize) < 1) {
    throw bad('Backup metadata is invalid.', 'BACKUP_INVALID_METADATA');
  }
  return metadata;
};

const hashFile = async (filename) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
};

const writeMetadata = async (metadata) => {
  const directory = backupDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = fileFor(metadata.id, '.meta.json');
  const temporary = fileFor(metadata.id, `.meta-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(metadata, null, 2), { flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
  } finally {
    try { await unlink(temporary); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
};

const audit = async (action, actor, details = {}) => {
  try {
    const directory = backupDirectory();
    await appendFile(
      join(directory, AUDIT_FILENAME),
      `${JSON.stringify({ at: new Date().toISOString(), action, actor: actor || 'system', ...details })}\n`,
      { mode: 0o600 }
    );
  } catch (error) {
    // Auditing must never destroy a verified backup, but a failure must be visible.
    console.error('PostgreSQL backup audit write failed:', error.message);
  }
};

const publicMetadata = (metadata) => ({
  id: metadata.id,
  filename: `${metadata.id}.dump`,
  createdAt: metadata.createdAt,
  createdBy: metadata.createdBy,
  byteSize: Number(metadata.byteSize),
  sha256: metadata.sha256,
  integrityStatus: metadata.integrityStatus || metadata.verificationStatus || 'UNKNOWN',
  verificationStatus: metadata.verificationStatus || metadata.integrityStatus || 'UNKNOWN',
  status: metadata.status || 'COMPLETED',
  verifiedAt: metadata.verifiedAt || null,
  verifiedBy: metadata.verifiedBy || '',
  identityFingerprint: metadata.identityFingerprint,
  preRestore: Boolean(metadata.preRestore),
  lastRestoreAt: metadata.lastRestoreAt || null,
  lastRestoreBy: metadata.lastRestoreBy || ''
});

let activeOperation = null;
const activeDownloads = new Set();
const beginOperation = (type, targetId = '') => {
  if (activeOperation) {
    throw conflict(`Another backup operation (${activeOperation.type}) is in progress.`, 'BACKUP_BUSY');
  }
  activeOperation = { type, targetId, startedAt: new Date().toISOString() };
};
const endOperation = () => { activeOperation = null; };

const applyRetention = async (actor) => {
  let names;
  try { names = await readdir(backupDirectory()); } catch { return []; }
  const candidates = [];
  for (const name of names) {
    const match = name.match(/^([0-9a-f-]{36})\.meta\.json$/i);
    if (!match || !idPattern.test(match[1])) continue;
    try {
      const metadata = await readMetadata(match[1]);
      if (metadata.integrityStatus === 'VERIFIED' && !metadata.preRestore) candidates.push(metadata);
    } catch { /* Ignore unreadable metadata; it is retained for investigation. */ }
  }
  candidates.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const keep = retentionCount();
  if (candidates.length <= keep) return [];
  const removed = [];
  for (const metadata of candidates.slice(keep)) {
    if (activeDownloads.has(metadata.id) || activeOperation?.targetId === metadata.id) continue;
    await unlink(fileFor(metadata.id, '.dump')).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
    await unlink(fileFor(metadata.id, '.meta.json')).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
    removed.push(metadata.id);
    await audit('RETENTION_DELETE', actor, { backupId: metadata.id, retentionCount: keep });
  }
  return removed;
};

const performCreateBackup = async (actor, preRestore = false) => {
  await validateBackupTools();
  await ensureBackupDirectory();
  const id = randomUUID();
  const directory = backupDirectory();
  const temporary = join(directory, `${id}.dump.part-${randomUUID()}`);
  const target = fileFor(id, '.dump');
  try {
    await access(target).then(
      () => { throw conflict('A backup with this identifier already exists.', 'BACKUP_EXISTS'); },
      (error) => { if (error?.code !== 'ENOENT') throw error; }
    );
    await runTool('pg_dump', [
      '--format=custom', '--no-owner', '--no-acl', '--no-password', '--file', temporary
    ]);
    const fileStat = await stat(temporary);
    if (!fileStat.size) throw Object.assign(new Error('PostgreSQL produced an empty backup file.'), { status: 500, expose: true });
    await runTool('pg_restore', ['--list', '--no-password', temporary], { captureOutput: true });
    const checksum = await hashFile(temporary);
    await rename(temporary, target);
    const metadata = {
      id,
      createdAt: new Date().toISOString(),
      createdBy: actor,
      byteSize: fileStat.size,
      sha256: checksum,
      integrityStatus: 'VERIFIED',
      verificationStatus: 'VERIFIED',
      status: 'COMPLETED',
      verifiedAt: new Date().toISOString(),
      verifiedBy: 'server',
      identityFingerprint: await identity(),
      preRestore
    };
    await writeMetadata(metadata);
    await audit('CREATE', actor, { backupId: id, byteSize: fileStat.size, preRestore });
    await applyRetention(actor);
    return metadata;
  } catch (error) {
    try { await unlink(temporary); } catch (unlinkError) {
      if (unlinkError?.code !== 'ENOENT') console.error('Temporary backup cleanup failed:', unlinkError.message);
    }
    await audit('CREATE_FAILED', actor, { backupId: id, error: error.message });
    throw error;
  }
};

const createBackup = async (actor, preRestore = false) => {
  beginOperation('backup');
  try { return await performCreateBackup(actor, preRestore); }
  finally { endOperation(); }
};

const verifyBackup = async (metadata, verifiedBy = 'server') => {
  const filename = fileFor(metadata.id, '.dump');
  const fileStat = await stat(filename).catch((error) => {
    if (error?.code === 'ENOENT') throw notFound();
    throw error;
  });
  try {
    const checksum = await hashFile(filename);
    if (Number(fileStat.size) !== Number(metadata.byteSize) || checksum !== metadata.sha256) {
      throw conflict('Backup integrity check failed: size or SHA-256 checksum differs from its metadata.', 'BACKUP_CHECKSUM_MISMATCH');
    }
    await runTool('pg_restore', ['--list', '--no-password', filename], { captureOutput: true });
  } catch (error) {
    if (error.status !== 503) {
      await writeMetadata({
        ...metadata,
        integrityStatus: 'FAILED',
        verificationStatus: 'FAILED',
        status: 'FAILED',
        verifiedAt: new Date().toISOString(),
        verifiedBy
      });
      await audit('VERIFY_FAILED', verifiedBy, { backupId: metadata.id, error: error.message });
    }
    throw error;
  }
  const updated = {
    ...metadata,
    integrityStatus: 'VERIFIED',
    verificationStatus: 'VERIFIED',
    status: 'COMPLETED',
    verifiedAt: new Date().toISOString(),
    verifiedBy
  };
  await writeMetadata(updated);
  await audit('VERIFY', verifiedBy, { backupId: metadata.id });
  return updated;
};

router.get('/status', requireDepartmentPermission('backup.view'), async (_req, res) => {
  const explicitlyConfigured = Boolean(text(process.env.ERP_POSTGRES_BACKUP_DIR));
  let storage = {
    configured: explicitlyConfigured,
    healthy: false,
    writable: false,
    freeBytes: 0,
    totalBytes: 0,
    message: 'Backup storage is not configured.'
  };
  try {
    await ensureBackupDirectory();
    const usage = await statfs(backupDirectory());
    storage = {
      configured: true,
      healthy: true,
      writable: true,
      freeBytes: usage.bavail * usage.bsize,
      totalBytes: usage.blocks * usage.bsize
    };
  } catch (error) {
    storage.message = error.message;
  }
  res.json({
    identityFingerprint: await identity(),
    backupDirectoryConfigured: storage.configured,
    storage,
    restoreEnabled: restoreEnabled(),
    retentionCount: retentionCount()
  });
});

router.get('/', requireDepartmentPermission('backup.view'), async (_req, res) => {
  const directory = await ensureBackupDirectory();
  let files;
  try { files = await readdir(directory); } catch {
    throw unavailable('Backup history could not be read from the backup storage directory.', 'BACKUP_HISTORY_UNREADABLE');
  }
  const ids = files
    .map((name) => name.match(/^([0-9a-f-]{36})\.meta\.json$/i)?.[1])
    .filter((id) => id && idPattern.test(id));
  const records = await Promise.all(ids.map(async (id) => publicMetadata(await readMetadata(id))));
  records.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  res.json({ records, retentionCount: retentionCount() });
});

router.post('/', requireAdmin, async (req, res) => {
  const metadata = await createBackup(req.user.email);
  res.status(201).json({ backup: publicMetadata(metadata) });
});

router.get('/:id/download', requireAdmin, async (req, res) => {
  const metadata = await readMetadata(req.params.id);
  if (metadata.integrityStatus === 'FAILED' || metadata.verificationStatus === 'FAILED') {
    throw conflict('This backup failed integrity verification and cannot be downloaded.', 'BACKUP_INTEGRITY_FAILED');
  }
  const filename = fileFor(metadata.id, '.dump');
  await stat(filename).catch((error) => { if (error?.code === 'ENOENT') throw notFound(); throw error; });
  if (activeDownloads.has(metadata.id)) {
    throw conflict('This backup is already being downloaded.', 'BACKUP_DOWNLOAD_BUSY');
  }
  activeDownloads.add(metadata.id);
  await audit('DOWNLOAD', req.user.email, { backupId: metadata.id });
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="erp-postgres-backup-${metadata.id}.dump"`);
  const stream = createReadStream(filename);
  stream.on('error', (error) => {
    activeDownloads.delete(metadata.id);
    if (!res.headersSent) res.status(500).json({ error: 'Backup download failed.' });
    else res.destroy(error);
  });
  res.on('close', () => activeDownloads.delete(metadata.id));
  stream.pipe(res);
});

router.post('/:id/verify', requireAdmin, async (req, res) => {
  if (activeOperation?.type === 'restore') {
    throw conflict('A restore is in progress; integrity verification is temporarily unavailable.', 'BACKUP_BUSY');
  }
  const metadata = await readMetadata(req.params.id);
  const verified = await verifyBackup(metadata, req.user.email);
  res.json({ backup: publicMetadata(verified) });
});

router.post('/:id/delete', requireAdmin, async (req, res) => {
  const metadata = await readMetadata(req.params.id);
  if (text(req.body?.confirmation) !== `DELETE ${metadata.id}` || !text(req.body?.reason)) {
    throw bad('Explicit backup ID confirmation and reason are required for deletion.', 'BACKUP_DELETE_CONFIRMATION');
  }
  if (metadata.preRestore) {
    throw conflict('A pre-restore safety backup cannot be deleted.', 'BACKUP_PRE_RESTORE_PROTECTED');
  }
  if (activeDownloads.has(metadata.id) || activeOperation) {
    throw conflict('This backup is in use and cannot be deleted.', 'BACKUP_BUSY');
  }
  const directory = backupDirectory();
  const verifiedCount = (await readdir(directory))
    .filter((name) => /^[0-9a-f-]{36}\.meta\.json$/i.test(name))
    .length;
  if (verifiedCount <= 1) {
    throw conflict('The only recorded backup cannot be deleted.', 'BACKUP_LAST_PROTECTED');
  }
  await unlink(fileFor(metadata.id, '.dump')).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
  await unlink(fileFor(metadata.id, '.meta.json')).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
  await audit('DELETE', req.user.email, { backupId: metadata.id, reason: text(req.body.reason) });
  res.json({ deleted: true, backupId: metadata.id });
});

router.post('/:id/restore', requireAdmin, async (req, res) => {
  if (!restoreEnabled()) {
    throw forbidden(
      'PostgreSQL restore is disabled outside an explicitly enabled production recovery window. See docs/POSTGRES_BACKUP_RESTORE.md.',
      'RESTORE_DISABLED'
    );
  }
  beginOperation('restore', req.params.id);
  try {
    const metadata = await readMetadata(req.params.id);
    const currentIdentity = await identity();
    if (metadata.identityFingerprint !== currentIdentity) {
      throw conflict('Backup database identity does not match the currently connected database.', 'RESTORE_IDENTITY_MISMATCH');
    }
    if (text(req.body?.confirmation) !== `RESTORE ${metadata.id}`
      || text(req.body?.identityFingerprint) !== currentIdentity
      || !text(req.body?.reason)
      || text(req.body.reason).length > 1000) {
      throw bad('Explicit backup ID, database identity confirmation and restore reason are required.', 'RESTORE_CONFIRMATION');
    }
    const verified = await verifyBackup(metadata);
    const safetyBackup = await performCreateBackup(req.user.email, true);
    const restoreAudit = {
      requestedAt: new Date().toISOString(),
      requestedBy: req.user.email,
      reason: text(req.body.reason),
      targetBackupId: verified.id,
      safetyBackupId: safetyBackup.id,
      identityFingerprint: currentIdentity,
      status: 'IN_PROGRESS'
    };
    const auditFile = fileFor(verified.id, `.restore-${randomUUID()}.json`);
    await writeFile(auditFile, JSON.stringify(restoreAudit, null, 2), { flag: 'wx', mode: 0o600 });
    await audit('RESTORE_STARTED', req.user.email, restoreAudit);
    try {
      await runTool('pg_restore', [
        '--clean', '--if-exists', '--exit-on-error', '--single-transaction',
        '--no-owner', '--no-acl', '--no-password', fileFor(verified.id, '.dump')
      ]);
      const restoredIdentity = await identity();
      await getPool().query('SELECT 1');
      if (restoredIdentity !== currentIdentity) {
        throw Object.assign(
          new Error('Post-restore database identity changed unexpectedly.'),
          { status: 500, expose: true, code: 'RESTORE_VERIFICATION_FAILED' }
        );
      }
      restoreAudit.status = 'SUCCEEDED';
      restoreAudit.completedAt = new Date().toISOString();
      restoreAudit.verifiedAt = new Date().toISOString();
      await writeFile(auditFile, JSON.stringify(restoreAudit, null, 2), { mode: 0o600 });
      await audit('RESTORE_SUCCEEDED', req.user.email, restoreAudit);
      res.json({ restored: true, backupId: verified.id, safetyBackupId: safetyBackup.id });
    } catch (error) {
      restoreAudit.status = 'FAILED';
      restoreAudit.completedAt = new Date().toISOString();
      restoreAudit.error = error.message;
      await writeFile(auditFile, JSON.stringify(restoreAudit, null, 2), { mode: 0o600 });
      await audit('RESTORE_FAILED', req.user.email, restoreAudit);
      throw Object.assign(
        new Error(`Restore failed. Recovery backup ${safetyBackup.id} was created first. See docs/POSTGRES_BACKUP_RESTORE.md. ${error.message}`),
        { status: 500, expose: true, code: 'RESTORE_FAILED' }
      );
    }
  } finally {
    endOperation();
  }
});

export default router;

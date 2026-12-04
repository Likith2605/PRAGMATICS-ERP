import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ballooningDrawingFileId,
  resolveLegacyDrawingPath,
  sha256,
  verifyDrawingContent
} from '../server/ballooningDrawingStorage.js';

const route = await readFile(new URL('../server/ballooningRoutes.js', import.meta.url), 'utf8');
const migration = await readFile(new URL('../migrations/057_ballooning_drawing_file_blobs.sql', import.meta.url), 'utf8');
const importer = await readFile(new URL('../scripts/import-ballooning-drawings.mjs', import.meta.url), 'utf8');
const backupRoutes = await readFile(new URL('../server/databaseBackupRoutes.js', import.meta.url), 'utf8');
const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const dev = await readFile(new URL('../scripts/dev.js', import.meta.url), 'utf8');
const digest = sha256(Buffer.from('drawing bytes'));

assert.equal(ballooningDrawingFileId('drawing-1'), 'ballooning-drawing-drawing-1');
assert.equal(verifyDrawingContent(Buffer.from('drawing bytes'), 13, digest), digest);
assert.throws(() => verifyDrawingContent(Buffer.from('drawing'), 13, digest), /size integrity check/);
assert.throws(() => verifyDrawingContent(Buffer.from('drawing bytes'), 13, '0'.repeat(64)), /SHA-256 integrity check/);
assert.match(route, /storage: multer\.memoryStorage\(\)/);
assert.match(route, /INSERT INTO file_blobs/);
assert.match(route, /'ballooning-drawing'/);
assert.match(route, /\/drawings\/:id\/file/);
assert.match(route, /resolveLegacyDrawingPath\(storageDir, drawing\.storage_name\)/);
assert.match(migration, /file_id text REFERENCES file_blobs\(id\) ON DELETE RESTRICT/);
assert.match(migration, /ALTER COLUMN storage_name DROP NOT NULL/);
assert.match(importer, /--confirm-backup/);
assert.match(importer, /--confirm-drawings-copy/);
assert.match(importer, /verifyDrawingContent\(stored\.rows\[0\]\.content/);
assert.match(importer, /INSERT INTO file_checksum_verifications/);
assert.ok(importer.indexOf('verifyDrawingContent(stored.rows[0].content') <
  importer.indexOf('UPDATE ballooning_drawings'), 'The importer verifies stored bytes before marking a drawing migrated.');
assert.match(importer, /Disk files will not be deleted or modified/);
assert.match(server, /ballooningDrawingFilesPostgres/);
assert.match(dev, /ballooningDrawingFilesPostgres/);
assert.match(backupRoutes, /runTool\('pg_dump', \[/);
assert.doesNotMatch(backupRoutes, /--exclude-table(?:-data)?[= ]+file_blobs/);

const temporaryRoot = await mkdtemp(join(tmpdir(), 'ballooning-drawings-'));
try {
  const drawingsDir = join(temporaryRoot, 'drawings');
  await mkdir(drawingsDir);
  await writeFile(join(drawingsDir, 'existing.pdf'), 'original drawing');
  await writeFile(join(temporaryRoot, 'outside.pdf'), 'outside file');
  assert.equal(await resolveLegacyDrawingPath(drawingsDir, 'existing.pdf'), await realpath(join(drawingsDir, 'existing.pdf')));
  await assert.rejects(resolveLegacyDrawingPath(drawingsDir, '../outside.pdf'), /outside the configured drawings directory/);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

console.log('Ballooning drawing PostgreSQL storage checks passed.');

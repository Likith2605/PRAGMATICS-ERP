import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import {
  ballooningDrawingFileId,
  resolveLegacyDrawingPath,
  sha256,
  verifyDrawingContent
} from '../server/ballooningDrawingStorage.js';

const apply = process.argv.includes('--apply');
if (apply && (!process.argv.includes('--confirm-backup') || !process.argv.includes('--confirm-drawings-copy'))) {
  throw new Error('Apply requires --confirm-backup and --confirm-drawings-copy after verified copies have been made.');
}

const databaseUrl = process.env.ERP_TEST_MODE === '1'
  ? process.env.ERP_TEST_DATABASE_URL
  : process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('A database URL is required; refusing to infer a database target.');

const storageRoot = join(process.env.FILE_STORAGE_DIR || join(process.cwd(), 'storage'), 'drawings');
const pool = new pg.Pool({ connectionString: databaseUrl });

try {
  const identity = await pool.query('SELECT current_database() AS name');
  const expectedDatabase = process.env.ERP_TEST_DATABASE_NAME || 'vyavastha_test';
  if (process.env.ERP_TEST_MODE === '1' && identity.rows[0]?.name !== expectedDatabase) {
    throw new Error(`Refusing test-mode import: current_database() must be exactly ${expectedDatabase}.`);
  }
  console.log(`Ballooning drawing import target: ${identity.rows[0]?.name}; mode: ${apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(`Disk source: ${storageRoot}`);
  console.log('Disk files will not be deleted or modified.');

  const pending = await pool.query(
    `SELECT id,project_id,file_name,drawing_no,storage_name
       FROM ballooning_drawings
      WHERE file_id IS NULL AND storage_name IS NOT NULL
      ORDER BY id`
  );
  let imported = 0;
  for (const drawing of pending.rows) {
    const diskPath = await resolveLegacyDrawingPath(storageRoot, drawing.storage_name);
    const content = await readFile(diskPath);
    const checksum = sha256(content);
    if (!content.length) throw new Error(`Drawing '${drawing.id}' is empty; it was not marked migrated.`);
    console.log(`${apply ? 'IMPORT' : 'CHECK'} ${drawing.id}: ${content.length} bytes sha256=${checksum}`);
    if (!apply) continue;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        'SELECT id,project_id,file_name,drawing_no,storage_name,file_id FROM ballooning_drawings WHERE id=$1 FOR UPDATE',
        [drawing.id]
      );
      if (!current.rowCount) throw new Error(`Drawing '${drawing.id}' disappeared during import.`);
      if (current.rows[0].file_id) {
        await client.query('ROLLBACK');
        continue;
      }

      const fileId = ballooningDrawingFileId(drawing.id);
      await client.query(
        `INSERT INTO file_blobs
          (id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by,created_at,updated_at)
         VALUES($1,$2,'application/octet-stream',$3,'ballooning-drawing',$4::jsonb,$5,$6,'ballooning-drawing-import',now(),now())
         ON CONFLICT(id) DO NOTHING`,
        [fileId, drawing.file_name, content.length,
          JSON.stringify({ projectId: drawing.project_id, drawingId: drawing.id, drawingNo: drawing.drawing_no, importedFromDisk: true }),
          content, checksum]
      );
      const stored = await client.query(
        'SELECT scope,size_bytes,content,checksum_sha256 FROM file_blobs WHERE id=$1 FOR UPDATE',
        [fileId]
      );
      if (!stored.rowCount || stored.rows[0].scope !== 'ballooning-drawing') {
        throw new Error(`Drawing '${drawing.id}' conflicts with a non-Ballooning file blob.`);
      }
      const storedChecksum = verifyDrawingContent(stored.rows[0].content, stored.rows[0].size_bytes, checksum);
      if (stored.rows[0].checksum_sha256 && stored.rows[0].checksum_sha256 !== storedChecksum) {
        throw new Error(`Drawing '${drawing.id}' has a conflicting stored SHA-256; it was not marked migrated.`);
      }
      if (!stored.rows[0].checksum_sha256) {
        await client.query('UPDATE file_blobs SET checksum_sha256=$2 WHERE id=$1 AND checksum_sha256 IS NULL', [fileId, storedChecksum]);
      }
      await client.query(
        `INSERT INTO file_checksum_verifications
          (file_id,content_checksum_sha256,verified_by,verified_by_email,verification_method,verification_reference)
         VALUES($1,$2,'ballooning-drawing-import','system','disk_import_sha256',$3)`,
        [fileId, storedChecksum, drawing.storage_name]
      );
      const marked = await client.query(
        `UPDATE ballooning_drawings
            SET file_id=$2,content_size_bytes=$3,content_sha256=$4,migrated_at=now(),updated_at=now()
          WHERE id=$1 AND file_id IS NULL RETURNING id`,
        [drawing.id, fileId, content.length, storedChecksum]
      );
      if (!marked.rowCount) throw new Error(`Drawing '${drawing.id}' was not atomically marked migrated.`);
      await client.query('COMMIT');
      imported += 1;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  console.log(`${apply ? 'Imported' : 'Verified'} ${apply ? imported : pending.rowCount} pending drawing(s).`);
} finally {
  await pool.end();
}

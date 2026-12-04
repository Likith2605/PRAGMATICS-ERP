import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { realpath } from 'node:fs/promises';

export const ballooningDrawingFileId = (drawingId) => `ballooning-drawing-${drawingId}`;

export const sha256 = (content) => createHash('sha256').update(content).digest('hex');

export const verifyDrawingContent = (content, sizeBytes, checksumSha256) => {
  if (!Buffer.isBuffer(content) || content.length !== Number(sizeBytes)) {
    throw Object.assign(new Error('Ballooning drawing failed its stored size integrity check.'), { status: 409 });
  }
  const actual = sha256(content);
  if (!checksumSha256 || actual !== String(checksumSha256).toLowerCase()) {
    throw Object.assign(new Error('Ballooning drawing failed its stored SHA-256 integrity check.'), { status: 409 });
  }
  return actual;
};

export const resolveLegacyDrawingPath = async (storageDir, storageName) => {
  const name = String(storageName || '');
  if (!name || isAbsolute(name)) {
    throw new Error('Legacy drawing has an invalid disk storage name.');
  }
  const root = await realpath(storageDir);
  const file = await realpath(resolve(root, name));
  const relativePath = relative(root, file);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error('Legacy drawing path resolves outside the configured drawings directory.');
  }
  return file;
};

import { putFile, getFileContentWithMetadata, deleteFile } from '../services/fileApi.js';
import { validateDrawingFileMetadata } from '../../shared/drawingFileValidation.js';

/**
 * Project drawing storage backed by PostgreSQL (`file_blobs` via /api/files).
 * Reads verify server-side identity, integrity and PDF bytes before use.
 * Server/network failures are surfaced to callers; no local fallback is used.
 */

export const getDrawingFileId = (projectId, drawingNo) =>
  `drawing::${encodeURIComponent(projectId)}::${encodeURIComponent(drawingNo)}`;

const dataUrlToBlob = (dataUrl) => {
  const comma = String(dataUrl).indexOf(',');
  const header = String(dataUrl).slice(0, comma);
  const meta = header.slice(header.indexOf(':') + 1, header.indexOf(';'));
  const b64 = String(dataUrl).slice(comma + 1);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: meta || 'application/octet-stream' });
};

const blobToDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.readAsDataURL(blob);
  });

const isSha256 = (value) => /^[a-f0-9]{64}$/i.test(String(value || ''));

const normalizeMetadata = (metadata) => {
  if (typeof metadata === 'string') {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      return {};
    }
  }
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
};

const verifyServerAttachment = async (stored, id, projectId, drawingNo) => {
  const metadata = normalizeMetadata(stored?.metadata);
  if (!stored || stored.id !== id || id !== getDrawingFileId(projectId, drawingNo) ||
      (metadata.projectId && String(metadata.projectId) !== String(projectId)) ||
      (metadata.drawingNo && String(metadata.drawingNo) !== String(drawingNo))) {
    throw new Error(`Drawing attachment identity check failed for '${drawingNo}'.`);
  }
  if (stored.blob.size === 0) throw new Error(`Drawing attachment '${drawingNo}' is empty.`);
  const typeError = validateDrawingFileMetadata(stored.fileName, stored.mimeType);
  if (typeError) throw new Error(typeError);
  if (stored.blob.type && stored.blob.type.toLowerCase() !== stored.mimeType.toLowerCase()) {
    throw new Error(`Drawing attachment MIME type does not match stored metadata for '${drawingNo}'.`);
  }
  if (stored.blob.type.toLowerCase() === 'application/pdf') {
    const [header, footer] = await Promise.all([
      stored.blob.slice(0, 1024).text(),
      stored.blob.slice(Math.max(0, stored.blob.size - 1024)).text()
    ]);
    if (!header.includes('%PDF-') || !footer.includes('%%EOF')) {
      throw new Error(`Drawing attachment '${drawingNo}' is not a valid PDF.`);
    }
  }
  // The API verifies the stored bytes against Node's SHA-256 checksum before
  // serving them. Browser Web Crypto is intentionally not required here:
  // crypto.subtle is unavailable to clients using HTTP on a LAN IP address.
  if (stored.checksumSha256 && !isSha256(stored.checksumSha256)) {
    throw new Error(`Drawing attachment '${drawingNo}' has an invalid server SHA-256 checksum.`);
  }
  return stored;
};

/** Save the durable server copy first. Resolve only after PostgreSQL confirms. */
const saveServerDrawing = (projectId, drawingNo, blob, fileName) =>
  putFile(getDrawingFileId(projectId, drawingNo), blob, {
    fileName: fileName || `${drawingNo || 'drawing'}`,
    scope: 'drawing',
    metadata: { projectId: String(projectId), drawingNo: String(drawingNo) }
  });

export const saveDrawing = async (projectId, drawingNo, dataUrl, fileName = '') => {
  if (!dataUrl) return;
  const blob = dataUrlToBlob(dataUrl);
  const id = getDrawingFileId(projectId, drawingNo);
  const expectedFileName = fileName || `${drawingNo || 'drawing'}`;
  const expectedMimeType = blob.type || 'application/octet-stream';
  const typeError = validateDrawingFileMetadata(expectedFileName, expectedMimeType);
  if (typeError) throw new Error(typeError);
  // The backend hashes the actual decoded bytes with Node crypto and rejects
  // a different file at an existing deterministic drawing ID. This also
  // makes retries idempotent without a client-side digest.
  const saved = await saveServerDrawing(projectId, drawingNo, blob, fileName);
  if (!isSha256(saved?.checksumSha256)) throw new Error(`Drawing '${drawingNo}' was not returned with a server SHA-256 checksum.`);
  if (!saved || saved.id !== id || saved.fileName !== expectedFileName ||
      saved.mimeType !== expectedMimeType || saved.sizeBytes !== blob.size ||
      saved.scope !== 'drawing' || saved.metadata?.projectId !== String(projectId) ||
      saved.metadata?.drawingNo !== String(drawingNo)) {
    throw new Error(`Drawing '${drawingNo}' was not confirmed by PostgreSQL integrity check.`);
  }
  const verified = await getFileContentWithMetadata(id);
  await verifyServerAttachment(verified, id, projectId, drawingNo);
  if (verified.checksumSha256 !== saved.checksumSha256 ||
      (verified.sizeBytes !== undefined && verified.sizeBytes !== blob.size) ||
      verified.blob.size !== blob.size ||
      verified.fileName !== expectedFileName || verified.mimeType !== expectedMimeType) {
    throw new Error(`Drawing '${drawingNo}' did not pass PostgreSQL read-back verification.`);
  }
  return { id, drawingNo: String(drawingNo), fileName: verified.fileName, sizeBytes: verified.sizeBytes, checksumSha256: verified.checksumSha256 };
};

export const saveAllDrawings = async (projectId, items) => {
  const tasks = items
    .filter((item) => item.drawingDataUrl)
    .map((item) => saveDrawing(projectId, item.drawingNo, item.drawingDataUrl, item.drawingFileName));
  return Promise.all(tasks);
};

export const getDrawing = async (projectId, drawingNo, fileId = '') => {
  const expectedId = getDrawingFileId(projectId, drawingNo);
  const id = String(fileId || expectedId);
  if (id !== expectedId) throw new Error(`Drawing attachment identity check failed for '${drawingNo}'.`);
  const stored = await getFileContentWithMetadata(id);
  if (!stored) return null;
  await verifyServerAttachment(stored, id, projectId, drawingNo);
  return blobToDataUrl(stored.blob);
};

export const deleteDrawing = async (projectId, drawingNo) => {
  const deleted = await deleteFile(getDrawingFileId(projectId, drawingNo));
  if (!deleted) throw new Error(`Drawing '${drawingNo}' could not be deleted from PostgreSQL.`);
};

export const deleteAllDrawings = async (projectId, items) => {
  const tasks = items.map((item) => deleteDrawing(projectId, item.drawingNo));
  await Promise.all(tasks);
};

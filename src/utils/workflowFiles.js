/**
 * Workflow document attachments
 * (Tax Invoices, Delivery Challans, inspection photos, rejection documents).
 *
 * Metadata lives on the owning record (materialReceipts / qualityChecks /
 * rejectionReports); PostgreSQL (`file_blobs` via /api/files) is the durable
 * binary store. IndexedDB is a best-effort local cache.
 */

import { putFile, getFile, deleteFile } from '../services/fileApi.js';

const DB_NAME = 'WorkflowFilesDB';
const DB_VERSION = 1;
const STORE_NAME = 'workflowFiles';

const openDB = () =>
  new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this environment.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

export const createDocumentId = () =>
  `wfdoc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export const clearWorkflowDocumentCache = async () => {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDB();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('Workflow document cache could not be cleared.'));
      tx.onabort = () => reject(tx.error || new Error('Workflow document cache clear was aborted.'));
    });
  } finally {
    db.close();
  }
};

export const saveWorkflowDocument = async (file, { scope = 'workflow', metadata = {} } = {}) => {
  const id = createDocumentId();
  const meta = {
    id,
    name: file.name || 'document',
    type: file.type || 'application/octet-stream',
    size: file.size || 0,
    uploadedAt: new Date().toISOString(),
    ...metadata
  };
  // Do not report an attachment save until the PostgreSQL write is confirmed.
  const stored = await putFile(id, file, { fileName: meta.name, mimeType: meta.type, scope, metadata: meta });

  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(file, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (error) {
    console.warn(`Workflow document '${id}' was saved to PostgreSQL but could not be cached locally:`, error.message);
  }

  return { ...meta, scope, checksumSha256: stored?.checksumSha256 || '' };
};

export const getWorkflowDocument = async (id) => {
  const blob = await getFile(id);
  if (!blob) return null;
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(blob, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (error) {
    console.warn(`Workflow document '${id}' was fetched from PostgreSQL but could not be cached locally:`, error.message);
  }
  return blob;
};

export const deleteWorkflowDocument = async (id) => {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* ignore – storage unavailable */
  }
  deleteFile(id).catch(() => {});
};

export const openWorkflowDocument = async (doc, onError) => {
  if (!doc?.id) return;
  try {
    const blob = await getWorkflowDocument(doc.id);
    if (!blob) throw new Error(`Document '${doc.name || doc.id}' was not found in PostgreSQL.`);
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank');
    if (!win) window.location.href = url;
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) {
    onError?.(err);
    console.error('Failed to open workflow document', err);
  }
};

export const downloadWorkflowDocument = async (doc) => {
  if (!doc?.id) throw new Error('A stored document reference is required.');
  const blob = await getWorkflowDocument(doc.id);
  if (!blob) throw new Error(`Document '${doc.name || doc.id}' was not found in PostgreSQL.`);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = doc.name || 'document';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};

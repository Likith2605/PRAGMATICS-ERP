/**
 * File storage client for /api/files (PostgreSQL `file_blobs` table).
 *
 * Used by drawingStorage.js and workflowFiles.js so every attachment is
 * stored in PostgreSQL and verified on read. There is no business-record
 * fallback in this client. Server failures are surfaced so missing or
 * unauthorized files cannot appear as successful empty previews.
 */

const getApiBase = () => {
    if (typeof window !== 'undefined' && window.location) {
        if (window.location.port === '5173') {
            return `http://${window.location.hostname || 'localhost'}:3001/api`;
        }
        return '/api';
    }
    return String(import.meta.env?.VITE_API_BASE_URL || 'http://localhost:3001/api');
};

const API_BASE = String(getApiBase()).replace(/\/$/, '');

const REQUEST_TIMEOUT_MS = 30000;

const blobToBase64 = (blob) =>
    new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const dataUrl = String(reader.result || '');
            const comma = dataUrl.indexOf(',');
            resolve(comma >= 0 ? dataUrl.slice(comma + 1) : '');
        };
        reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
        reader.readAsDataURL(blob);
    });

const base64ToBlob = (b64, mimeType) => {
    const binary = atob(String(b64 || ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mimeType || 'application/octet-stream' });
};

const decodeBase64Url = (value) => {
    const base64 = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const request = async(path, options = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch(`${API_BASE}${path}`, {
            ...options,
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) }
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(payload.error || `File request failed (${response.status})`);
            error.status = response.status;
            throw error;
        }
        return payload;
    } finally {
        clearTimeout(timer);
    }
};

/**
 * Uploads a Blob/File to PostgreSQL. Returns the stored metadata.
 * Throws on failure — callers treat it as "server copy pending".
 */
export const putFile = async(id, blob, { fileName, mimeType, scope, metadata } = {}) => {
    const contentBase64 = await blobToBase64(blob);
    const payload = await request(`/files/${encodeURIComponent(id)}`, {
        method: 'POST',
    body: JSON.stringify({
            fileName: fileName || (blob && blob.name) || 'document',
            mimeType: mimeType || (blob && blob.type) || 'application/octet-stream',
            scope: scope || 'generic',
            metadata: metadata || {},
        contentBase64
        })
    });
    return payload.file;
};

/** Downloads a file from PostgreSQL. Returns a Blob or null when missing. */
export const getFileWithMetadata = async(id) => {
    try {
        const payload = await request(`/files/${encodeURIComponent(id)}`);
        if (typeof payload?.contentBase64 !== 'string') return null;
        const blob = base64ToBlob(payload.contentBase64, payload.mimeType);
        return {
            blob,
            id: payload.id,
            fileName: payload.fileName || '',
            mimeType: payload.mimeType || blob.type,
            metadata: payload.metadata || {},
            checksumSha256: payload.checksumSha256,
            sizeBytes: payload.sizeBytes
        };
    } catch (error) {
        if (String(error.message).includes('not found')) return null;
        throw error;
    }
};

/** Retrieves authenticated binary content with its persisted file metadata. */
export const getFileContentWithMetadata = async(id) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch(`${API_BASE}/files/${encodeURIComponent(id)}/content`, {
            signal: controller.signal,
            headers: authHeaders()
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            if (response.status === 404) return null;
            throw new Error(payload.error || `File request failed (${response.status})`);
        }

        const blob = await response.blob();
        let metadata = {};
        try {
            const metadataHeader = response.headers.get('x-file-metadata');
            const parsedMetadata = JSON.parse(new TextDecoder().decode(decodeBase64Url(metadataHeader)));
            if (!parsedMetadata || typeof parsedMetadata !== 'object' || Array.isArray(parsedMetadata)) {
                throw new Error('File metadata must be an object.');
            }
            metadata = parsedMetadata;
        } catch {
            console.warn('File metadata header is missing or invalid; using empty metadata.');
        }

        const fileId = response.headers.get('x-file-id') || '';
        const fileName = new TextDecoder().decode(decodeBase64Url(response.headers.get('x-file-name')));
        const mimeType = response.headers.get('x-file-mime-type') || '';
        const checksumSha256 = response.headers.get('x-file-checksum-sha256')?.trim().toLowerCase() || '';
        const sizeHeader = response.headers.get('x-file-size-bytes')?.trim();
        const sizeBytes = sizeHeader ? Number(sizeHeader) : undefined;

        if (!fileId || fileId !== String(id) || !fileName || !mimeType) {
            throw new Error('File response identity headers are missing or inconsistent.');
        }
        if (checksumSha256 && !/^[a-f0-9]{64}$/i.test(checksumSha256)) {
            throw new Error('File response checksum header is invalid.');
        }
        if (sizeHeader && (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes !== blob.size)) {
            throw new Error('File response size header is invalid.');
        }
        return { blob, id: fileId, fileName, mimeType, metadata, checksumSha256, sizeBytes };
    } finally {
        clearTimeout(timer);
    }
};

export const getMissingChecksumInventory = ({ limit = 100, offset = 0 } = {}) =>
    request(`/files/integrity/checksum-review/inventory?limit=${limit}&offset=${offset}`);

export const getFileChecksumReview = (id) =>
    request(`/files/integrity/checksum-review/${encodeURIComponent(id)}`);

export const confirmFileChecksum = (id, verification) => request(
    `/files/integrity/checksum-review/${encodeURIComponent(id)}/verify`,
    { method: 'POST', body: JSON.stringify(verification) }
);

export const getFile = async(id) => (await getFileWithMetadata(id))?.blob || null;

/** Removes the server copy. Missing files resolve without error. */
export const deleteFile = async(id) => {
    try {
        await request(`/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
        return true;
    } catch {
        return false;
    }
};

export { blobToBase64, base64ToBlob };
import { authHeaders } from '../utils/auth.js';

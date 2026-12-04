import { authHeaders } from '../utils/auth.js';

/**
 * Ballooning API adapter.
 *
 * PostgreSQL is the only automatic authority for ballooning projects,
 * drawings, balloons, characteristics, inspections and approvals. This client
 * keeps the five-method REST contract used by the ballooning pages, but it
 * deliberately has no LocalStorage or IndexedDB business-record fallback: a
 * transport failure fails closed so an offline write can never appear to be
 * a saved server record.
 */

const getBallooningApiBase = () => {
    if (typeof window !== 'undefined' && window.location) {
        if (window.location.port === '5173') {
            return `http://${window.location.hostname || 'localhost'}:3001/api/ballooning`;
        }
        return '/api/ballooning';
    }
    return import.meta.env?.VITE_API_URL || 'http://localhost:3001/api/ballooning';
};

const REMOTE_API = String(getBallooningApiBase()).replace(/\/$/, '');

const normalizeRemoteFilePaths = (value) => {
    if (Array.isArray(value)) return value.map(normalizeRemoteFilePaths);
    if (!value || typeof value !== 'object') return value;
    const copy = { ...value };
    if (typeof copy.filePath === 'string' && copy.filePath.startsWith('/')) {
        const base = REMOTE_API.startsWith('http')
            ? REMOTE_API
            : (typeof window !== 'undefined' ? `${window.location.origin}${REMOTE_API}` : `http://localhost:3001${REMOTE_API}`);
        copy.filePath = new URL(copy.filePath, base).toString();
    }
    return copy;
};

const unavailable = (cause) => Object.assign(
    new Error('Ballooning server is unavailable. The change was not saved.'),
    { code: 'BALLOONING_API_UNAVAILABLE', cause }
);

const request = async (method, endpoint, body) => {
    const options = { method, headers: { ...authHeaders() } };
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
        options.body = body;
    } else if (body !== undefined && body !== null) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
    }

    let response;
    try {
        response = await fetch(`${REMOTE_API}/${String(endpoint).replace(/^\/+/, '')}`, options);
    } catch (error) {
        throw unavailable(error);
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(payload.error || payload.message || `Request failed (${response.status})`);
        error.status = response.status;
        throw error;
    }
    return normalizeRemoteFilePaths(payload);
};

const api = {
    get: (endpoint) => request('GET', endpoint),
    post: (endpoint, body) => request('POST', endpoint, body),
    put: (endpoint, body) => request('PUT', endpoint, body),
    delete: (endpoint, body) => request('DELETE', endpoint, body),
    upload: (endpoint, formData) => request('POST', endpoint, formData)
};

export default api;

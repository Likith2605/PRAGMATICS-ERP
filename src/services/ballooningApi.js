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
        return '/api/ballooning';
    }
    return import.meta.env?.VITE_API_URL || '/api/ballooning';
};

const REMOTE_API = String(getBallooningApiBase()).replace(/\/$/, '');
const REQUEST_TIMEOUT_MS = 30_000;

const normalizeRemoteFilePaths = (value) => {
    if (Array.isArray(value)) return value.map(normalizeRemoteFilePaths);
    if (!value || typeof value !== 'object') return value;
    const copy = { ...value };
    if (typeof copy.filePath === 'string' && copy.filePath.startsWith('/')) {
        if (typeof window === 'undefined' || !window.location) return copy;
        const base = REMOTE_API.startsWith('http')
            ? REMOTE_API
            : `${window.location.origin}${REMOTE_API}`;
        copy.filePath = new URL(copy.filePath, base).toString();
    }
    return copy;
};

const apiError = (message, { code, status, cause } = {}) => Object.assign(
    new Error(message),
    { ...(code ? { code } : {}), ...(status ? { status } : {}), ...(cause ? { cause } : {}) }
);

const responseError = (response, payload) => {
    const serverMessage = typeof payload?.error === 'string'
        ? payload.error
        : typeof payload?.message === 'string'
            ? payload.message
            : '';
    const status = response.status;
    const message = status === 401
        ? serverMessage || 'Your ERP session is missing or expired. Sign in again.'
        : status === 403
            ? serverMessage || 'Your account does not have permission to save ballooning data.'
            : status === 400
                ? serverMessage || 'The ballooning data was rejected as invalid.'
                : status === 404
                    ? serverMessage || 'The ballooning project or record no longer exists.'
                    : status >= 500
                        ? `The ERP server failed to save the ballooning data (HTTP ${status}).${serverMessage ? ` ${serverMessage}` : ''}`
                        : serverMessage || `Ballooning request failed (HTTP ${status}).`;
    return apiError(message, { status, code: status === 401 ? 'BALLOONING_AUTH_REQUIRED' : status === 403 ? 'BALLOONING_PERMISSION_DENIED' : undefined });
};

const request = async (method, endpoint, body) => {
    const options = { method, headers: { ...authHeaders() } };
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
        options.body = body;
    } else if (body !== undefined && body !== null) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    options.signal = controller.signal;
    try {
        const response = await fetch(`${REMOTE_API}/${String(endpoint).replace(/^\/+/, '')}`, options);
        const responseText = await response.text();
        let payload = {};
        try {
            payload = responseText ? JSON.parse(responseText) : {};
        } catch {
            payload = {};
        }
        if (!response.ok) throw responseError(response, payload);
        return normalizeRemoteFilePaths(payload);
    } catch (error) {
        if (error?.status) throw error;
        if (controller.signal.aborted || error?.name === 'AbortError') {
            throw apiError(
                `The ballooning request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds. The server may still have processed it; reload the drawing data before retrying.`,
                { code: 'BALLOONING_API_TIMEOUT', cause: error }
            );
        }
        throw apiError(
            'Could not reach the ERP API through the current network or proxy. The save was not confirmed.',
            { code: 'BALLOONING_API_NETWORK_ERROR', cause: error }
        );
    } finally {
        clearTimeout(timeout);
    }
};

const api = {
    get: (endpoint) => request('GET', endpoint),
    post: (endpoint, body) => request('POST', endpoint, body),
    put: (endpoint, body) => request('PUT', endpoint, body),
    delete: (endpoint, body) => request('DELETE', endpoint, body),
    upload: (endpoint, formData) => request('POST', endpoint, formData)
};

export default api;

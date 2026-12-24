import { authHeaders } from '../utils/auth.js';

const base = () => typeof window !== 'undefined' && window.location
  ? (window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api')
  : String(import.meta.env?.VITE_API_BASE_URL || 'http://localhost:3001/api');

const request = async (path, options = {}) => {
  const response = await fetch(`${base()}/notifications${path}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Notification request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return body;
};

export const listPostgresNotifications = (filters = {}) => {
  const params = new URLSearchParams();
  if (filters && typeof filters === 'object') {
    if (filters.category) params.set('category', filters.category);
    if (filters.filter) params.set('filter', filters.filter);
    if (filters.status) params.set('status', filters.status);
    if (filters.limit) params.set('limit', filters.limit);
    if (filters.offset) params.set('offset', filters.offset);
  }
  const query = params.toString();
  return request(query ? `?${query}` : '');
};
export const markPostgresNotificationsRead = (ids) =>
  request('/read', { method: 'POST', body: { ids } });
export const markPostgresNotificationRead = (id) =>
  request(`/${encodeURIComponent(String(id))}/read`, { method: 'POST' });
export const listNotificationFailures = () => request('/failures');
export const resolveNotificationFailure = (id) =>
  request(`/failures/${encodeURIComponent(String(id))}/resolve`, { method: 'POST' });

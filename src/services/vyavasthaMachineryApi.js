import { authHeaders } from '../utils/auth.js';

const apiBase = () => window.location.port === '5173'
  ? `http://${window.location.hostname || 'localhost'}:3001/api`
  : '/api';

const request = async (path, options = {}) => {
  const isFormData = options.body instanceof FormData;
  const response = await fetch(`${apiBase()}${path}`, {
    ...options,
    headers: {
      ...authHeaders(),
      ...(!isFormData && options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  if (options.responseType === 'blob') {
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || `Request failed (${response.status}).`);
    }
    return response.blob();
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
  return payload;
};

const json = (value) => JSON.stringify(value);

export const listMachineryAssets = (filters = {}) => {
  const query = new URLSearchParams();
  query.set('assetType', 'machinery');
  Object.entries(filters).forEach(([key, value]) => {
    if (value) query.set(key, value);
  });
  return request(`/vyavastha/assets?${query.toString()}`);
};

export const getMachineryMasters = () =>
  request('/vyavastha/machinery-assets/master-data');

export const createMachineryAsset = (data) =>
  request('/vyavastha/assets', { method: 'POST', body: json({ data: { ...data, assetType: 'machinery' } }) });

export const updateMachineryAsset = (id, data) =>
  request(`/vyavastha/assets/${encodeURIComponent(id)}`, { method: 'PUT', body: json({ data }) });

export const deleteMachineryAsset = (id, reason) =>
  request(`/vyavastha/assets/${encodeURIComponent(id)}`, { method: 'DELETE', body: json({ reason }) });

export const createMachineryCategory = (name) =>
  request('/vyavastha/machinery-assets/categories', { method: 'POST', body: json({ name }) });

export const createMachineryType = (name) =>
  request('/vyavastha/machinery-assets/types', { method: 'POST', body: json({ name }) });

export const listMachineryAttachments = (id) =>
  request(`/vyavastha/machinery-assets/${encodeURIComponent(id)}/attachments`);

export const uploadMachineryAttachment = (id, file) => {
  const body = new FormData();
  body.append('file', file, file.name);
  return request(`/vyavastha/machinery-assets/${encodeURIComponent(id)}/attachments`, {
    method: 'POST',
    body
  });
};

export const getMachineryAttachment = (assetId, attachmentId) =>
  request(`/vyavastha/machinery-assets/${encodeURIComponent(assetId)}/attachments/${encodeURIComponent(attachmentId)}/content`, {
    responseType: 'blob'
  });

export const deleteMachineryAttachment = (assetId, attachmentId) =>
  request(`/vyavastha/machinery-assets/${encodeURIComponent(assetId)}/attachments/${encodeURIComponent(attachmentId)}`, {
    method: 'DELETE'
  });

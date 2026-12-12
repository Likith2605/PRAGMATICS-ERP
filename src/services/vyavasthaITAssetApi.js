import { authHeaders } from '../utils/auth.js';

const apiBase = () => window.location.port === '5173'
  ? `http://${window.location.hostname || 'localhost'}:3001/api`
  : '/api';

const request = async (path, options = {}) => {
  const formData = options.body instanceof FormData;
  const response = await fetch(`${apiBase()}${path}`, {
    ...options,
    headers: {
      ...authHeaders(),
      ...(!formData && options.body ? { 'Content-Type': 'application/json' } : {}),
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

export const listITAssets = (filters = {}) => {
  const query = new URLSearchParams({ assetType: 'it' });
  for (const [key, value] of Object.entries(filters)) {
    if (value) query.set(key, value);
  }
  return request(`/vyavastha/assets?${query.toString()}`);
};

export const getITAssetMasters = () => request('/masters/references');
export const getITAsset = (id) => request(`/it-assets/${encodeURIComponent(id)}`);

export const saveITAsset = ({ id, data, file, removeAttachment = false }) => {
  const body = new FormData();
  body.append('data', JSON.stringify({ ...data, removeAttachment }));
  if (file) body.append('file', file, file.name);
  const path = id ? `/it-assets/${encodeURIComponent(id)}` : '/it-assets';
  return request(path, { method: id ? 'PUT' : 'POST', body });
};

export const deleteITAsset = (id, reason) =>
  request(`/it-assets/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ reason })
  });

export const listITAssetAttachments = (id) =>
  request(`/vyavastha/it-assets/${encodeURIComponent(id)}/attachments`);

export const getITAssetAttachment = (assetId, attachmentId) =>
  request(`/vyavastha/it-assets/${encodeURIComponent(assetId)}/attachments/${encodeURIComponent(attachmentId)}/content`, {
    responseType: 'blob'
  });

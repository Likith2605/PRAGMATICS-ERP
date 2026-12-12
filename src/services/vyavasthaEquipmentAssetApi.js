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

export const listEquipmentAssets = (filters = {}) => {
  const query = new URLSearchParams({ assetType: 'equipment' });
  for (const [key, value] of Object.entries(filters)) {
    if (value) query.set(key, value);
  }
  return request(`/vyavastha/assets?${query.toString()}`);
};

export const getEquipmentReferences = () => request('/masters/references');
export const getEquipmentAssetMasters = () => request('/vyavastha/equipment-assets/master-data');
export const getEquipmentAsset = (id) => request(`/equipment-assets/${encodeURIComponent(id)}`);

export const saveEquipmentAsset = ({ id, data, file, removeAttachment = false }) => {
  const body = new FormData();
  body.append('data', JSON.stringify({ ...data, removeAttachment }));
  if (file) body.append('file', file, file.name);
  const path = id ? `/equipment-assets/${encodeURIComponent(id)}` : '/equipment-assets';
  return request(path, { method: id ? 'PUT' : 'POST', body });
};

export const deleteEquipmentAsset = (id, reason) =>
  request(`/equipment-assets/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ reason })
  });

export const createEquipmentType = (name) =>
  request('/vyavastha/equipment-assets/types', {
    method: 'POST',
    body: JSON.stringify({ name })
  });

export const createEquipmentCategory = (name) =>
  request('/vyavastha/equipment-assets/categories', {
    method: 'POST',
    body: JSON.stringify({ name })
  });

export const listEquipmentAssetAttachments = (id) =>
  request(`/vyavastha/equipment-assets/${encodeURIComponent(id)}/attachments`);

export const getEquipmentAssetAttachment = (assetId, attachmentId) =>
  request(`/vyavastha/equipment-assets/${encodeURIComponent(assetId)}/attachments/${encodeURIComponent(attachmentId)}/content`, {
    responseType: 'blob'
  });

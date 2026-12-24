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

export const listPurchaseRequests = () => request('/vyavastha/purchase-requests');
export const getPurchaseRequestMasters = () => request('/vyavastha/purchase-requests/master-data');
export const getActiveDepartments = async () => {
  const references = await request('/masters/references');
  return { records: references.departmentRecords || [] };
};
export const getPurchaseRequest = (id) => request(`/vyavastha/purchase-requests/${encodeURIComponent(id)}`);
export const createPurchaseRequest = (data, files, createToken) => {
  const body = new FormData();
  body.append('data', JSON.stringify(data));
  body.append('createToken', createToken);
  files.forEach((file) => body.append('files', file, file.name));
  return request('/vyavastha/purchase-requests', { method: 'POST', body });
};
export const getPurchaseRequestAttachment = (requestId, attachmentId) =>
  request(`/vyavastha/purchase-requests/${encodeURIComponent(requestId)}/attachments/${encodeURIComponent(attachmentId)}/content`, { responseType: 'blob' });
export const decidePurchaseRequest = (id, decision, reason = '') =>
  request(`/vyavastha/purchase-requests/${encodeURIComponent(id)}/${decision}`, {
    method: 'POST',
    body: JSON.stringify({ reason })
  });
export const decidePurchaseRequestItem = (id, itemId, data) =>
  request(`/vyavastha/purchase-requests/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/decision`, {
    method: 'POST',
    body: JSON.stringify(data)
  });

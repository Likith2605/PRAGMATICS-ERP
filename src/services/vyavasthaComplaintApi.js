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

export const listComplaints = (filters = {}) => {
  const params = new URLSearchParams();
  if (filters.search) params.set('search', filters.search);
  if (filters.status) params.set('status', filters.status);
  if (filters.priority) params.set('priority', filters.priority);
  const query = params.toString();
  return request(`/vyavastha/complaints${query ? `?${query}` : ''}`);
};
export const getComplaintMasters = () => request('/vyavastha/complaints/master-data');
export const getComplaint = (id) => request(`/vyavastha/complaints/${encodeURIComponent(id)}`);
export const createComplaint = (data, customerAttachment, drawingAttachment, createToken) => {
  const body = new FormData();
  body.append('data', JSON.stringify(data));
  body.append('createToken', createToken);
  if (customerAttachment) body.append('customerAttachment', customerAttachment, customerAttachment.name);
  if (drawingAttachment) body.append('drawingAttachment', drawingAttachment, drawingAttachment.name);
  return request('/vyavastha/complaints', { method: 'POST', body });
};
export const updateComplaint = (id, data) =>
  request(`/vyavastha/complaints/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ data })
  });
export const getComplaintAttachment = (complaintId, attachmentId) =>
  request(`/vyavastha/complaints/${encodeURIComponent(complaintId)}/attachments/${encodeURIComponent(attachmentId)}/content`, { responseType: 'blob' });

import { authHeaders } from '../utils/auth.js';

const request = async (path) => {
  const response = await fetch(`/api/consumables/${path}`, { headers: authHeaders() });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Consumables request failed (${response.status})`);
  return body;
};

const records = async (path) => (await request(path)).records || [];
const mutate = async (path, body) => {
  const response = await fetch(`/api/consumables/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Consumables request failed (${response.status})`);
  return result;
};

export const listConsumablesStock = () => records('stock');
export const listConsumablesMaterialRequests = () => records('material-requests');
export const createConsumablesMaterialRequest = (body) => mutate('material-requests', body);
export const actOnConsumablesMaterialRequest = (requestId, action, body = {}) => mutate(`material-requests/${encodeURIComponent(requestId)}/${action}`, body);
export const listConsumablesRequests = () => records('requests');
export const listConsumablesReorderAlerts = () => records('reorder-alerts');
export const listConsumablesMovements = () => records('movements');
export const listConsumablesPurchaseOrders = () => records('purchase-orders');
export const listConsumablesOutwardDocuments = () => records('outward-documents');
export const getConsumablesPurchaseOrderLines = async (number) =>
  (await request(`purchase-orders/${encodeURIComponent(number)}/lines`)).record;
export const getConsumablesInwardReport = () => records('reports/inward');
export const getConsumablesOutwardDateReport = () => records('outward-reports/date');

const mutateMethod = async (path, method, body) => {
  const response = await fetch(`/api/consumables/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Consumables request failed (${response.status})`);
  return result;
};

export const getConsumablesPurchaseRequest = async (id) =>
  (await request(`requests/${encodeURIComponent(id)}`)).record;
export const createConsumablesPurchaseRequest = (body) => mutate('requests', body);
export const updateConsumablesPurchaseRequest = (id, body) =>
  mutateMethod(`requests/${encodeURIComponent(id)}`, 'PUT', body);
export const submitConsumablesPurchaseRequest = (id, body = {}) =>
  mutate(`requests/${encodeURIComponent(id)}/submit`, body);
export const reviewConsumablesPurchaseRequest = (id, body = {}) =>
  mutate(`requests/${encodeURIComponent(id)}/review`, body);
export const approveConsumablesPurchaseRequest = (id, body = {}) =>
  mutate(`requests/${encodeURIComponent(id)}/approve`, body);
export const rejectConsumablesPurchaseRequest = (id, reason) =>
  mutate(`requests/${encodeURIComponent(id)}/reject`, { reason });

export const uploadConsumablesRequestAttachment = async (requestId, file) => {
  const formData = new FormData();
  formData.append('file', file);
  const response = await fetch(`/api/consumables/requests/${encodeURIComponent(requestId)}/attachments`, {
    method: 'POST',
    headers: authHeaders(),
    body: formData
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Attachment upload failed (${response.status})`);
  return result.attachment;
};

export const removeConsumablesRequestAttachment = async (requestId, attachmentId) => {
  const response = await fetch(
    `/api/consumables/requests/${encodeURIComponent(requestId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { method: 'DELETE', headers: authHeaders() }
  );
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Attachment removal failed (${response.status})`);
  return result.attachments || [];
};

export const downloadConsumablesRequestAttachment = async (requestId, attachment, fallbackName = 'attachment') => {
  const attachmentId = attachment?.id || attachment?.fileId;
  const response = await fetch(
    `/api/consumables/requests/${encodeURIComponent(requestId)}/attachments/${encodeURIComponent(attachmentId)}/content`,
    { headers: authHeaders() }
  );
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || `Attachment download failed (${response.status})`);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = attachment?.fileName || fallbackName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
};

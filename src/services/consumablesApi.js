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
export const updateConsumablesThresholds = async (itemCode, { minimum, reorder }) => {
  const response = await fetch(`/api/consumables/inventory/${encodeURIComponent(itemCode)}/thresholds`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ minimum, reorder })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Consumables request failed (${response.status})`);
  return result;
};
export const listConsumablesMaterialRequests = () => records('material-requests');
export const createConsumablesMaterialRequest = (body) => mutate('material-requests', body);
export const actOnConsumablesMaterialRequest = (requestId, action, body = {}) => mutate(`material-requests/${encodeURIComponent(requestId)}/${action}`, body);
export const listConsumablesRequests = async () => {
  const response = await fetch('/api/vyavastha/purchase-requests', { headers: authHeaders() });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Purchase Request lookup failed (${response.status})`);
  return (body.records || []).filter((request) => request.requestCategory === 'CONSUMABLES_STORE');
};
export const listConsumablesReorderAlerts = () => records('reorder-alerts');
export const listConsumablesMovements = () => records('movements');
export const countConsumablesMovementsToday = async () => {
  const result = await request('movements?period=today');
  return Number.isFinite(Number(result.count)) ? Number(result.count) : 0;
};
export const listConsumablesPurchaseOrders = () => records('purchase-orders');
export const listConsumablesInwardPurchaseRequests = async () => {
  const response = await fetch('/api/vyavastha/purchase-requests?forConsumablesInward=true', { headers: authHeaders() });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Purchase Request lookup failed (${response.status})`);
  return body.records || [];
};
export const listConsumablesOutwardDocuments = () => records('outward-documents');
export const getConsumablesPurchaseOrderLines = async (number) =>
  (await request(`purchase-orders/${encodeURIComponent(number)}/lines`)).record;
export const getConsumablesInwardPurchaseRequest = (number) => listConsumablesInwardPurchaseRequests().then((rows) => rows.find((row) => String(row.prNumber).toLowerCase() === String(number).toLowerCase()) || null);
export const getConsumablesInwardReport = () => records('reports/inward');
export const getConsumablesOutwardDateReport = () => records('outward-reports/date');

const sharedRequest = async (path, options = {}) => {
  const response = await fetch(`/api/vyavastha/purchase-requests${path}`, {
    ...options,
    headers: { ...authHeaders(), ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Purchase Request failed (${response.status})`);
  return result;
};

export const getConsumablesPurchaseRequest = async (id) =>
  (await sharedRequest(`/${encodeURIComponent(id)}`)).record;
export const createConsumablesPurchaseRequest = (body) => sharedRequest('', { method: 'POST', body: JSON.stringify(body) });
export const updateConsumablesPurchaseRequest = async () => { throw new Error('Edit this request in the shared Purchase Request module.'); };
export const submitConsumablesPurchaseRequest = async (id) => (await sharedRequest(`/${encodeURIComponent(id)}`)).record;
export const reviewConsumablesPurchaseRequest = async (id) => (await sharedRequest(`/${encodeURIComponent(id)}`)).record;
export const approveConsumablesPurchaseRequest = (id, body = {}) => sharedRequest(`/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify(body) });
export const rejectConsumablesPurchaseRequest = (id, reason) => sharedRequest(`/${encodeURIComponent(id)}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });
export const uploadConsumablesRequestAttachment = async () => { throw new Error('Add attachments in the shared Purchase Request module.'); };
export const removeConsumablesRequestAttachment = async () => { throw new Error('Manage attachments in the shared Purchase Request module.'); };
export const downloadConsumablesRequestAttachment = async (requestId, attachment, fallbackName = 'attachment') => {
  const attachmentId = attachment?.id || attachment?.fileId;
  const response = await fetch(`/api/vyavastha/purchase-requests/${encodeURIComponent(requestId)}/attachments/${encodeURIComponent(attachmentId)}/content`, { headers: authHeaders() });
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

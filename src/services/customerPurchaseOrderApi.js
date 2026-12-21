import { authHeaders } from '../utils/auth.js';

const apiBase = () => '/api';

const request = async (path, options = {}) => {
  const response = await fetch(`${apiBase()}/customer-purchase-orders${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Customer PO request failed (${response.status}).`);
    error.status = response.status;
    error.current = body.current;
    throw error;
  }
  return body;
};

export const getCustomerPurchaseOrders = async () => (await request('')).records || [];
export const getCustomerPurchaseOrder = async (poNumber) => (await request(`/${encodeURIComponent(poNumber)}`)).record;
export const importCustomerPurchaseOrders = async (records) => request('/import', {
  method: 'POST', body: JSON.stringify({ records })
});
export const createCustomerPurchaseOrder = async (record, createToken) => (await request('', {
  method: 'POST', body: JSON.stringify({ record, createToken })
})).record;
export const updateCustomerPurchaseOrder = async (poNumber, record, version) => (await request(`/${encodeURIComponent(poNumber)}`, {
  method: 'PUT', body: JSON.stringify({ record, version })
})).record;
export const deleteCustomerPurchaseOrder = (poNumber, version, reason = '') => request(`/${encodeURIComponent(poNumber)}`, {
  method: 'DELETE', body: JSON.stringify({ version, reason })
});

export const listCustomerPurchaseOrderAttachments = async (poNumber) => {
  const result = await request(`/${encodeURIComponent(poNumber)}/attachments`);
  return Array.isArray(result.attachments) ? result.attachments : [];
};

export const uploadCustomerPurchaseOrderAttachment = async (poNumber, file) => {
  const body = new FormData();
  body.append('file', file, file.name);
  const response = await fetch(`${apiBase()}/customer-purchase-orders/${encodeURIComponent(poNumber)}/attachments`, {
    method: 'POST',
    headers: authHeaders(),
    body
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || `Customer PO attachment upload failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return payload.attachment;
};

export const getCustomerPurchaseOrderAttachmentContent = async (poNumber, attachmentId) => {
  const response = await fetch(
    `${apiBase()}/customer-purchase-orders/${encodeURIComponent(poNumber)}/attachments/${encodeURIComponent(attachmentId)}/content`,
    { headers: authHeaders() }
  );
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || `Customer PO attachment request failed (${response.status}).`);
  }
  return response.blob();
};

export const removeCustomerPurchaseOrderAttachment = (poNumber, attachmentId) =>
  request(`/${encodeURIComponent(poNumber)}/attachments/${encodeURIComponent(attachmentId)}`, {
    method: 'DELETE',
    body: JSON.stringify({})
  });

import { authHeaders } from '../utils/auth.js';
import { toSerializableQuotationPayload } from '../utils/quotationSerialization.js';

export const serializeQuotationPayload = (payload) => JSON.stringify(toSerializableQuotationPayload(payload));

const apiBase = () => typeof window !== 'undefined' && window.location
  ? (window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api')
  : String(import.meta.env?.VITE_API_BASE_URL || 'http://localhost:3001/api');

const request = async (path, options = {}) => {
  const response = await fetch(`${apiBase()}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Quotation request failed (${response.status})`);
    error.status = response.status;
    error.current = body.current;
    throw error;
  }
  return body;
};

export const listQuotations = async () => (await request('/quotations')).records || [];
export const getQuotationTemplate = async (id) => (await request(`/quotations/templates/${encodeURIComponent(id)}`)).template;
export const listQuotationTemplates = async () => {
  let response;
  try {
    response = await request('/quotations/templates');
  } catch (error) {
    if (error.status === 404) {
      const routeError = new Error(
        `Quotation template-list API returned 404 (${error.message}). The active Express server may be stale; restart it to load GET /api/quotations/templates.`
      );
      routeError.status = error.status;
      throw routeError;
    }
    if (error.status === 401) {
      const authError = new Error(`Sign in to load quotation templates: ${error.message}`);
      authError.status = error.status;
      throw authError;
    }
    if (error.status === 403) {
      const permissionError = new Error(`Permission denied while loading quotation templates: ${error.message}`);
      permissionError.status = error.status;
      throw permissionError;
    }
    if (error.status >= 500) {
      const databaseError = new Error(`Quotation template service/database failure: ${error.message}`);
      databaseError.status = error.status;
      throw databaseError;
    }
    throw error;
  }
  if (!Array.isArray(response.templates)) {
    throw new Error('Quotation template-list API returned an invalid response: expected a templates array.');
  }
  return response.templates;
};
export const createQuotationTemplate = async (data) => (await request('/quotations/templates', {
  method: 'POST', body: JSON.stringify(data)
})).template;
export const updateQuotationTemplate = async (id, data, version) => (await request(`/quotations/templates/${encodeURIComponent(id)}`, {
  method: 'PUT', body: JSON.stringify({ ...data, version })
})).template;
export const duplicateQuotationTemplate = async (id, name) => (await request(`/quotations/templates/${encodeURIComponent(id)}/duplicate`, {
  method: 'POST', body: JSON.stringify({ name })
})).template;
export const setQuotationTemplateActive = async (id, active, version) => (await request(`/quotations/templates/${encodeURIComponent(id)}/status`, {
  method: 'PATCH', body: JSON.stringify({ active, version })
})).template;
export const reserveNextQuotationNumber = async () => (await request('/quotations/next-number', { method: 'POST', body: '{}' })).quotationNumber;
export const getQuotation = async (number) => (await request(`/quotations/${encodeURIComponent(number)}`)).record;
export const createQuotation = (data, createToken) => request('/quotations', {
  method: 'POST', body: JSON.stringify({ data: toSerializableQuotationPayload(data), createToken })
});
export const updateQuotation = (number, data, version) => request(`/quotations/${encodeURIComponent(number)}`, {
  method: 'PUT', body: JSON.stringify({ data: toSerializableQuotationPayload(data), version })
});
export const markQuotationInvoiced = (number, invoiceNumber, version) => request(`/quotations/${encodeURIComponent(number)}/mark-invoiced`, {
  method: 'POST', body: JSON.stringify({ invoiceNumber, version })
});
export const deleteQuotation = (number, version, reason = '') => request(`/quotations/${encodeURIComponent(number)}`, {
  method: 'DELETE', body: JSON.stringify({ version, reason })
});

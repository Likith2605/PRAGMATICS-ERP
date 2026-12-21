import { authHeaders } from '../utils/auth.js';
const base = () => typeof window !== 'undefined' && window.location ? (window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api') : String(import.meta.env?.VITE_API_BASE_URL || 'http://localhost:3001/api');
const request = async (path, options = {}) => {
  const method = String(options.method || 'GET').toUpperCase();
  const url = `${base()}${path}`;
  const trace = path === '/delivery-challans' || path.startsWith('/delivery-challans/');
  let requestSummary = {};
  if (trace && method === 'POST' && options.body) {
    try {
      const sent = JSON.parse(options.body);
      requestSummary = {
        dcNumber: sent.data?.dcDetails?.dcNumber,
        storeType: sent.data?.storeType,
        invoiceSelected: Boolean(sent.data?.invoiceNumberManual || sent.data?.invoiceRef),
        itemCount: sent.data?.items?.length || 0,
        quantities: (sent.data?.items || []).map((item) => Number(item.quantity) || 0),
        hasShipTo: Boolean(sent.data?.customerDetails?.address || sent.data?.dcDetails?.deliveryLocation),
        hasIdempotencyToken: Boolean(sent.createToken)
      };
    } catch {
      requestSummary = { bodyPresent: true, bodyParsed: false };
    }
  }
  if (trace && import.meta.env.DEV) console.info('[Delivery Challan] API request initiated', { method, url, ...requestSummary });
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) } });
    const rawBody = await response.text();
    let body = {};
    if (rawBody) {
      try { body = JSON.parse(rawBody); }
      catch { body = { error: rawBody.slice(0, 1200) }; }
    }
    if (trace && import.meta.env.DEV) console.info('[Delivery Challan] API response received', {
      method,
      url,
      status: response.status,
      ok: response.ok,
      error: body.error || null,
      reference: body.record?.reference || null,
      duplicate: body.duplicate ?? null,
      recordReturned: Boolean(body.record)
    });
    if (!response.ok) {
      const error = new Error(body.error || `Delivery Challan request failed (${response.status})`);
      error.status = response.status;
      error.current = body.current;
      throw error;
    }
    return body;
  } catch (error) {
    const failure = error.name === 'AbortError' ? new Error(`Delivery Challan ${method} request timed out after 45 seconds (${url}).`) : error;
    if (trace && import.meta.env.DEV) console.error('[Delivery Challan] API request failed', { method, url, status: failure.status, message: failure.message });
    if (failure !== error) failure.name = 'TimeoutError';
    throw failure;
  } finally {
    window.clearTimeout(timeout);
  }
};
export const listDeliveryChallans = async () => {
  const records = (await request('/delivery-challans')).records;
  return Array.isArray(records) ? records : [];
};
export const listDeliveryChallanReferences = async () => {
  const records = (await request('/delivery-challan-references')).records;
  return Array.isArray(records) ? records : [];
};
export const getDispatchRequestSource = async (requestId) => {
  const id = String(requestId || '').trim();
  if (!id) throw new Error('Production dispatch request ID is required.');
  const path = `/delivery-challans/dispatch-requests/${encodeURIComponent(id)}/source`;
  try {
    return await request(path);
  } catch (error) {
    const contextual = new Error(`GET /api${path} failed: ${error.message}`);
    contextual.status = error.status;
    contextual.current = error.current;
    throw contextual;
  }
};
export const getDeliveryChallan = async (number) => (await request(`/delivery-challans/${encodeURIComponent(number)}`)).record;
export const createDeliveryChallan = (data, createToken) => request('/delivery-challans', { method: 'POST', body: JSON.stringify({ data, createToken }) });
export const updateDeliveryChallan = (number, data, version) => request(`/delivery-challans/${encodeURIComponent(number)}`, { method: 'PUT', body: JSON.stringify({ data, version }) });
export const confirmDeliveryChallanDispatch = (number, version) => request(`/delivery-challans/${encodeURIComponent(number)}/confirm-dispatch`, { method: 'POST', body: JSON.stringify({ version }) });
export const deleteDeliveryChallan = (number, version, reason = '') => request(`/delivery-challans/${encodeURIComponent(number)}`, { method: 'DELETE', body: JSON.stringify({ version, reason }) });

export const getInvoiceItems = async (invoiceNumber) => {
  const response = await fetch(`${base()}/delivery-challans/invoice/${encodeURIComponent(invoiceNumber)}`, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', ...authHeaders() }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(body.error || `Failed to fetch invoice items`); error.status = response.status; throw error; }
  if (Array.isArray(body.records)) return body.records;
  return Array.isArray(body.items) ? body.items : [];
};

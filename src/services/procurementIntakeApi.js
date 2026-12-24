import { authHeaders } from '../utils/auth.js';
import { cacheConfirmedMaterialReceipt } from './materialReceiptApi.js';
import { fileToBase64 } from './procurementDocumentApi.js';

const base = () => typeof window !== 'undefined' && window.location
  ? (window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api')
  : String(import.meta.env?.VITE_API_BASE_URL || 'http://localhost:3001/api');

const request = async (path, options = {}) => {
  const response = await fetch(`${base()}/procurement${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Procurement request failed (${response.status})`);
    error.status = response.status;
    error.current = body.current;
    throw error;
  }
  return body;
};

const LEGACY_KEYS = { purchaseIndent: 'purchaseIndents', vendorEnquiry: 'vendorEnquiries', vendorQuotation: 'vendorQuotations' };
// Compatibility cache is refreshed only from a database response. Never use
// these helpers to create a record or treat the cached value as save evidence.
export const cacheConfirmedProcurementRecords = (kind, records) => {
  const key = LEGACY_KEYS[kind];
  if (!key || typeof localStorage === 'undefined') return;
  try { localStorage.setItem(key, JSON.stringify(records)); } catch { /* cache is never proof of persistence */ }
};
export const cacheConfirmedProcurementRecord = (kind, record) => {
  const key = LEGACY_KEYS[kind];
  if (!key || typeof localStorage === 'undefined' || !record) return;
  let records = [];
  try { records = JSON.parse(localStorage.getItem(key) || '[]'); } catch { /* replace malformed compatibility cache */ }
  const idField = { purchaseIndent: 'indentNumber', vendorEnquiry: 'enquiryNumber', vendorQuotation: 'quotationNumber' }[kind];
  const next = records.filter((item) => String(item?.[idField]) !== String(record[idField]));
  next.unshift(record);
  try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* cache is never proof of persistence */ }
};

const mergeConfirmedProcurementRecords = (kind, records) => {
  const key = LEGACY_KEYS[kind];
  if (!key || typeof localStorage === 'undefined') return;
  const idField = { purchaseIndent: 'indentNumber', vendorEnquiry: 'enquiryNumber', vendorQuotation: 'quotationNumber' }[kind];
  let cached = [];
  try { cached = JSON.parse(localStorage.getItem(key) || '[]'); } catch { /* replace malformed compatibility cache */ }
  const byId = new Map((Array.isArray(cached) ? cached : []).map((item) => [String(item?.[idField]), item]));
  records.forEach((record) => { if (record?.[idField]) byId.set(String(record[idField]), record); });
  try { localStorage.setItem(key, JSON.stringify(Array.from(byId.values()))); } catch { /* cache is never proof of persistence */ }
};

export const listProcurementRecords = async (kind, params = {}) => {
  const query = new URLSearchParams(
    Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
  ).toString();
  const records = (await request(`/${encodeURIComponent(kind)}${query ? `?${query}` : ''}`)).records || [];
  // A scoped response (e.g. Project PO or Regular Store indents) must not erase
  // cached records of the other scope; only a complete listing replaces it.
  if (query) mergeConfirmedProcurementRecords(kind, records);
  else cacheConfirmedProcurementRecords(kind, records);
  return records;
};
export const searchVendorEnquiryVendors = async (query) => {
  const body = await request(`/vendor-enquiries/vendors?search=${encodeURIComponent(String(query || ''))}`);
  if (!Array.isArray(body.records)) throw new Error('Vendor Enquiry vendor search response did not contain a record list.');
  return body.records;
};
export const getProcurementRecord = async (kind, id, params = {}) => {
  const query = new URLSearchParams(
    Object.entries(params || {}).filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
  ).toString();
  return (await request(`/${encodeURIComponent(kind)}/${encodeURIComponent(id)}${query ? `?${query}` : ''}`)).record;
};
export const reserveProcurementNumber = async (kind) => (await request(`/sequences/${encodeURIComponent(kind)}/next`)).number;
export const createProcurementRecord = async (kind, data, createToken) => {
  const result = await request(`/${encodeURIComponent(kind)}`, { method: 'POST', body: JSON.stringify({ data, createToken }) });
  cacheConfirmedProcurementRecord(kind, result.record);
  return result;
};
export const createVendorEnquiriesFromIndent = async (data, createToken) => {
  const result = await request('/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data, createToken })
  });
  (result.records || []).forEach((record) => cacheConfirmedProcurementRecord('vendorEnquiry', record));
  return result;
};
export const createProjectPurchaseIndent = async (requirementNumber, items, createToken) => {
  const result = await request(
    `/purchase-indents/from-project-requirement/${encodeURIComponent(requirementNumber)}`,
    { method: 'POST', body: JSON.stringify({ items, createToken }) }
  );
  cacheConfirmedProcurementRecord('purchaseIndent', result.record);
  return result;
};
export const getVendorQuotationRevisionHistory = async (quotationNumber) =>
  request(`/vendor-quotations/${encodeURIComponent(quotationNumber)}/revisions`);
export const requestVendorQuotationRevision = async (quotationNumber, markAsSent) =>
  request(`/vendor-quotations/${encodeURIComponent(quotationNumber)}/revision-requests`, {
    method: 'POST', body: JSON.stringify(markAsSent)
  });
export const sendVendorEnquiryEmail = async (enquiryNumber, email) =>
  request(`/vendor-enquiries/${encodeURIComponent(enquiryNumber)}/emails`, {
    method: 'POST', body: JSON.stringify(email)
  });
export const submitVendorQuotationRevision = async (quotationNumber, data, version, submissionToken, revisedPdf) =>
  request(`/vendor-quotations/${encodeURIComponent(quotationNumber)}/revisions`, {
    method: 'POST',
    body: JSON.stringify({
      data,
      version,
      submissionToken,
      revisedPdf: {
        fileName: revisedPdf.name,
        mimeType: 'application/pdf',
        contentBase64: await fileToBase64(revisedPdf)
      }
    })
  });
export const createVendorEnquiryFollowup = async (parentEnquiryNumber, sourceQuotationNumber, reason, vendorId, allocations, createToken) => {
  const result = await request(`/vendor-enquiries/${encodeURIComponent(parentEnquiryNumber)}/follow-ups`, {
    method: 'POST',
    body: JSON.stringify({ sourceQuotationNumber, reason, vendorId, allocations, createToken })
  });
  if (result.record) cacheConfirmedProcurementRecord('vendorEnquiry', result.record);
  return result;
};
export const updateProcurementRecord = async (kind, id, data, version) => {
  const result = await request(`/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ data, version }) });
  cacheConfirmedProcurementRecord(kind, result.record);
  return result;
};
export const deleteProcurementRecord = async (kind, id, version, reason) => {
  const result = await request(`/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, { method: 'DELETE', body: JSON.stringify({ version, reason }) });
  const key = LEGACY_KEYS[kind]; const idField = { purchaseIndent: 'indentNumber', vendorEnquiry: 'enquiryNumber', vendorQuotation: 'quotationNumber' }[kind];
  if (key && typeof localStorage !== 'undefined') {
    let rows = []; try { rows = JSON.parse(localStorage.getItem(key) || '[]'); } catch { /* preserve server-confirmed delete */ }
    localStorage.setItem(key, JSON.stringify(rows.filter((row) => String(row?.[idField]) !== String(id))));
  }
  return result;
};
const cacheConfirmedPurchaseOrders = (records) => {
  if (typeof localStorage === 'undefined') return;
  try { localStorage.setItem('supplierPOHistory', JSON.stringify(records)); } catch { /* PostgreSQL already confirmed the write */ }
};
export const listPurchaseOrders = async (options = {}) => {
  const query = options.storeType ? `?storeType=${encodeURIComponent(options.storeType)}` : '';
  const records = (await request(`/purchase-orders${query}`)).records || [];
  cacheConfirmedPurchaseOrders(records);
  return records;
};
export const getPurchaseOrder = async (id) => (await request(`/purchase-orders/${encodeURIComponent(id)}`)).record;
/** Spreadsheet import: rows are validated and inserted by PostgreSQL. An
 *  existing row is preserved (conflict) instead of overwritten. */
export const importPurchaseOrdersApi = (records) => request('/purchase-orders/import', {
  method: 'POST', body: JSON.stringify({ records })
});
export const reservePurchaseOrderNumber = async () => (await request('/purchase-orders/sequences/next')).number;
const readConfirmedPurchaseOrders = () => {
  if (typeof localStorage === 'undefined') return [];
  try { const rows = JSON.parse(localStorage.getItem('supplierPOHistory') || '[]'); return Array.isArray(rows) ? rows : []; }
  catch { return []; }
};
export const createPurchaseOrderFromQuotationApi = async (data, createToken) => {
  const result = await request('/purchase-orders/from-quotation', { method: 'POST', body: JSON.stringify({ data, createToken }) });
  const record = result.record;
  if (record) {
    const current = readConfirmedPurchaseOrders();
    cacheConfirmedPurchaseOrders([record, ...current.filter((item) => String(item?.reference) !== String(record.reference))]);
  }
  if (result.quotation) cacheConfirmedProcurementRecord('vendorQuotation', result.quotation);
  if (result.enquiry) cacheConfirmedProcurementRecord('vendorEnquiry', result.enquiry);
  if (result.indent) cacheConfirmedProcurementRecord('purchaseIndent', result.indent);
  return result;
};
export const updatePurchaseOrderApi = async (id, data, version) => {
  const result = await request(`/purchase-orders/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ data, version }) });
  const current = readConfirmedPurchaseOrders();
  cacheConfirmedPurchaseOrders([result.record, ...current.filter((item) => String(item?.reference) !== String(id))]);
  return result;
};
export const deletePurchaseOrderApi = (id, version, reason) => request(`/purchase-orders/${encodeURIComponent(id)}`, {
  method: 'DELETE', body: JSON.stringify({ version, reason })
});
/** Short-close the unreceived balance. The PostgreSQL route re-measures the PO
 *  inside the same transaction and only a confirmed response updates the cache. */
export const shortClosePurchaseOrderApi = async (id, version, reason, remarks) => {
  const result = await request(`/purchase-orders/${encodeURIComponent(id)}/short-close`, {
    method: 'POST', body: JSON.stringify({ version, reason, remarks })
  });
  if (result.record) {
    const current = readConfirmedPurchaseOrders();
    cacheConfirmedPurchaseOrders([result.record, ...current.filter((item) => String(item?.reference) !== String(result.record.reference))]);
  }
  return result;
};
export const savePurchaseIndentQualityCheck = async (record, indentVersion) => {
  return request('/purchase-indent-quality-checks', { method: 'POST', body: JSON.stringify({ data: record, indentVersion, qcVersion: Number(record.version || record.recordVersion || 0) }) });
};
export const listPurchaseIndentQualityChecks = async () => {
  return (await request('/purchase-indent-quality-checks')).records || [];
};
/** Posts an indent-linked inspection through PostgreSQL. The response is the
 *  only evidence used to update local display caches; a failure leaves the
 *  browser copy unchanged and surfaces the server error to the caller. */
export const postPurchaseIndentQualityCheckStockApi = async (qcNumber) => {
  return request(`/purchase-indent-quality-checks/${encodeURIComponent(qcNumber)}/post-stock`, {
    method: 'POST', body: '{}'
  });
};

const cacheSupplierInvoices = (records) => {
  if (typeof localStorage === 'undefined') return;
  try { localStorage.setItem('supplierInvoiceHistory', JSON.stringify(records)); } catch { /* compatibility cache only */ }
};
export const listSupplierInvoicesApi = async () => {
  const records = (await request('/supplier-invoices')).records || [];
  cacheSupplierInvoices(records);
  return records;
};
export const listSupplierInvoicesFromPostgres = async () => (
  (await request('/supplier-invoices')).records || []
);
export const getSupplierInvoiceApi = async (id) => (await request(`/supplier-invoices/${encodeURIComponent(id)}`)).record;
export const createSupplierInvoiceApi = async (data, createToken) => {
  const result = await request('/supplier-invoices', { method: 'POST', body: JSON.stringify({ data, createToken }) });
  const current = typeof localStorage === 'undefined' ? [] : (() => { try { return JSON.parse(localStorage.getItem('supplierInvoiceHistory') || '[]'); } catch { return []; } })();
  cacheSupplierInvoices([result.record, ...current.filter((item) => String(item?.reference) !== String(result.record.reference))]);
  if (result.purchaseOrder) {
    const orders = readConfirmedPurchaseOrders();
    cacheConfirmedPurchaseOrders([result.purchaseOrder, ...orders.filter((item) => String(item?.reference) !== String(result.purchaseOrder.reference))]);
  }
  if (result.receipt) cacheConfirmedMaterialReceipt(result.receipt);
  return result;
};
export const updateSupplierInvoiceApi = async (id, data, version) => {
  const result = await request(`/supplier-invoices/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ data, version }) });
  const current = typeof localStorage === 'undefined' ? [] : (() => { try { return JSON.parse(localStorage.getItem('supplierInvoiceHistory') || '[]'); } catch { return []; } })();
  cacheSupplierInvoices([result.record, ...current.filter((item) => String(item?.reference) !== String(id))]);
  return result;
};
export const deleteSupplierInvoiceApi = async (id, version, reason) => {
  const result = await request(`/supplier-invoices/${encodeURIComponent(id)}`, { method: 'DELETE', body: JSON.stringify({ version, reason }) });
  const current = typeof localStorage === 'undefined' ? [] : (() => { try { return JSON.parse(localStorage.getItem('supplierInvoiceHistory') || '[]'); } catch { return []; } })();
  cacheSupplierInvoices(current.filter((item) => String(item?.reference) !== String(id)));
  return result;
};

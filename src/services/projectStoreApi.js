import { authHeaders } from '../utils/auth.js';

const apiBase = () => {
  if (typeof window !== 'undefined' && window.location) {
    return window.location.port === '5173'
      ? `http://${window.location.hostname || 'localhost'}:3001/api`
      : '/api';
  }
  return String(import.meta.env?.VITE_API_BASE_URL || 'http://localhost:3001/api');
};

const request = async (path, options = {}) => {
  const response = await fetch(`${apiBase()}/project-store${path}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Project Store request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return body;
};

const query = (params = {}) => {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && String(value) !== '') search.set(key, String(value));
  });
  const value = search.toString();
  return value ? `?${value}` : '';
};

const mutate = (path, body) => request(path, { method: 'POST', body });

export const getProjectStoreDashboard = () => request('/dashboard');
export const listProjectStoreProjects = async () => (await request('/projects')).records || [];
export const listProjectStorePurchaseOrders = async (projectId = '') =>
  (await request(`/purchase-orders${query({ projectId })}`)).records || [];
export const listProjectStoreBalances = async (projectId = '') =>
  (await request(`/balances${query({ projectId })}`)).records || [];
export const listProjectStoreItems = async () => (await request('/items')).records || [];
export const mapProjectStoreItem = (data) => mutate('/items/map', data);
export const listProjectStoreMaterialRequests = async () => (await request('/material-requests')).records || [];
export const createProjectStoreMaterialRequest = (data) => mutate('/material-requests', data);
export const actOnProjectStoreMaterialRequest = (requestNumber, action, data = {}) =>
  mutate(`/material-requests/${encodeURIComponent(requestNumber)}/${action}`, data);
export const listProjectStoreReceipts = async (projectId = '', status = '') =>
  (await request(`/receipts${query({ projectId, status })}`)).records || [];
export const createProjectStoreReceipt = (data) => mutate('/receipts', data);
export const postProjectStoreReceiptQC = (receiptNumber, data) =>
  mutate(`/receipts/${encodeURIComponent(receiptNumber)}/qc`, data);
export const resolveProjectStoreRejection = (receiptNumber, lineNumber, data) =>
  mutate(`/receipts/${encodeURIComponent(receiptNumber)}/rejections/${lineNumber}/resolve`, data);
export const listProjectStoreIssues = async (projectId = '') =>
  (await request(`/issues${query({ projectId })}`)).records || [];
export const listProjectStoreJobCards = async (projectId) =>
  (await request(`/job-cards${query({ projectId })}`)).records || [];
export const listProjectStoreEmployees = async (search = '') =>
  (await request(`/employees${query({ search })}`)).records || [];
export const createProjectStoreIssue = (data) => mutate('/issues', data);
export const getMyPendingProjectStoreIssues = async () =>
  (await request('/issues/my-pending')).records || [];
export const acknowledgeProjectStoreIssue = (issueNumber) =>
  mutate(`/issues/${encodeURIComponent(issueNumber)}/acknowledge`, {});
export const createProjectStoreReturn = (data) => mutate('/returns', data);
export const createProjectStoreAdjustment = (data) => mutate('/adjustments', data);
export const listProjectStoreTransactions = async (projectId = '') =>
  (await request(`/transactions${query({ projectId })}`)).records || [];
export const getProjectStoreReports = () => request('/reports');
export const getProjectStoreAudit = async (sourceType, sourceRef) =>
  (await request(`/audit/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceRef)}`)).records || [];

export const getProjectStoreIssues = async (projectCardNumber = '') =>
  (await request(`/issues${query({ projectCardNumber })}`)).records || [];

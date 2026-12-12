import { authHeaders } from '../utils/auth.js';

const apiBase = () => typeof window !== 'undefined' && window.location
  ? (window.location.port === '5173' ? `http://${window.location.hostname || 'localhost'}:3001/api` : '/api')
  : String(import.meta.env?.VITE_API_BASE_URL || 'http://localhost:3001/api');

const readError = async (response) => {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Procurement document request failed (${response.status})`);
  return body;
};

export const fileToBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    const result = String(reader.result || '');
    const comma = result.indexOf(',');
    if (comma < 0) reject(new Error('Selected file could not be encoded.'));
    else resolve(result.slice(comma + 1));
  };
  reader.onerror = () => reject(reader.error || new Error('Selected file could not be read.'));
  reader.readAsDataURL(file);
});

export const listProcurementDocuments = async ({ enquiryNumber = '', quotationNumber = '' }) => {
  const query = new URLSearchParams();
  if (enquiryNumber) query.set('enquiryNumber', enquiryNumber);
  if (quotationNumber) query.set('quotationNumber', quotationNumber);
  const response = await fetch(`${apiBase()}/files/procurement?${query}`, { headers: authHeaders() });
  return (await readError(response)).documents || [];
};

export const uploadProcurementDocument = async ({ file, category, enquiryNumber, quotationNumber, revisionNumber }) => {
  if (!file) throw new Error('Select a procurement document to upload.');
  const response = await fetch(`${apiBase()}/files/procurement`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      contentBase64: await fileToBase64(file),
      category,
      enquiryNumber,
      quotationNumber,
      revisionNumber
    })
  });
  return (await readError(response)).document;
};

export const openProcurementDocument = async (id) => {
  const response = await fetch(`${apiBase()}/files/procurement/${encodeURIComponent(id)}/content`, {
    headers: authHeaders()
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Procurement document request failed (${response.status})`);
  }
  const url = URL.createObjectURL(await response.blob());
  const opened = window.open(url, '_blank', 'noopener');
  if (!opened) {
    const link = document.createElement('a');
    link.href = url;
    link.download = response.headers.get('X-File-Name') || 'procurement-document';
    link.click();
  }
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

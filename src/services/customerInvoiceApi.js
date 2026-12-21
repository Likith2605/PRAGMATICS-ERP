import { authHeaders } from '../utils/auth.js';
const base=()=>typeof window!=='undefined'&&window.location?(window.location.port==='5173'?`http://${window.location.hostname||'localhost'}:3001/api`:'/api'):String(import.meta.env?.VITE_API_BASE_URL||'http://localhost:3001/api');
const request=async(path,options={})=>{const r=await fetch(`${base()}${path}`,{...options,headers:{'Content-Type':'application/json',...authHeaders(),...(options.headers||{})}});const body=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(body.error||`Customer Invoice request failed (${r.status})`);e.status=r.status;e.current=body.current;throw e;}return body;};
export const listCustomerInvoices=async()=>{const records=(await request('/customer-invoices')).records;return Array.isArray(records)?records:[];};
export const reserveNextCustomerInvoiceNumber=(date)=>request('/customer-invoices/next-number',{method:'POST',body:JSON.stringify({date})});
export const createCustomerInvoice=(data,createToken)=>request('/customer-invoices',{method:'POST',body:JSON.stringify({data,createToken})});
export const updateCustomerInvoice=(number,data,version)=>request(`/customer-invoices/${encodeURIComponent(number)}`,{method:'PUT',body:JSON.stringify({data,version})});
export const deleteCustomerInvoice=(number,version,reason='')=>request(`/customer-invoices/${encodeURIComponent(number)}`,{method:'DELETE',body:JSON.stringify({version,reason})});

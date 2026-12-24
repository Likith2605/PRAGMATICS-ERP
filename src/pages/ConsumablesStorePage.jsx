import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { authHeaders, getStoredAuth, isAdmin } from '../utils/auth.js';
import { hasPermission } from '../utils/permissions.js';
import { useCompanyBranding, NEUTRAL_LOGO_DATA_URI } from '../utils/companyBranding.js';
import {
  listConsumablesRequests,
  getConsumablesPurchaseRequest,
  createConsumablesPurchaseRequest,
  updateConsumablesPurchaseRequest,
  submitConsumablesPurchaseRequest,
  reviewConsumablesPurchaseRequest,
  approveConsumablesPurchaseRequest,
  rejectConsumablesPurchaseRequest,
  uploadConsumablesRequestAttachment,
  removeConsumablesRequestAttachment,
  downloadConsumablesRequestAttachment,
  updateConsumablesThresholds
} from '../services/consumablesApi.js';
import ConsumablesInwardForm from '../components/ConsumablesInwardForm.jsx';
import ConsumablesOutwardForm from '../components/ConsumablesOutwardForm.jsx';
import ConsumablesOutwardRegister from '../components/ConsumablesOutwardRegister.jsx';
import './consumables-store.css';
import PageSkeleton from '../components/loading/PageSkeleton.jsx';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const formatDate = (value) => value ? new Date(value).toLocaleString() : '—';
const statusClass = (status) => `status-badge st-${String(status || 'draft')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;

const EmptyState = ({ children }) => (
  <div className="consumables-empty-state">{children}</div>
);

const REQUEST_STATUS_META = {
  DRAFT: { label: 'Draft', cls: 'is-draft' },
  SUBMITTED: { label: 'Pending Approval', cls: 'is-pending' },
  UNDER_STORE_REVIEW: { label: 'Under Store Review', cls: 'is-pending' },
  PENDING_APPROVAL: { label: 'Pending Approval', cls: 'is-pending' },
  APPROVED: { label: 'Approved', cls: 'is-approved' },
  REJECTED: { label: 'Rejected', cls: 'is-rejected' },
  SENT_TO_PURCHASE: { label: 'Sent to Purchase', cls: 'is-ordered' },
  PARTIALLY_ORDERED: { label: 'Partially Ordered', cls: 'is-ordered' },
  ORDERED: { label: 'Ordered', cls: 'is-ordered' },
  PARTIALLY_RECEIVED: { label: 'Partially Received', cls: 'is-progress' },
  COMPLETED: { label: 'Completed', cls: 'is-completed' },
  CANCELLED: { label: 'Cancelled', cls: 'is-cancelled' }
};
const REQUEST_APPROVAL_GROUPS = {
  all: null,
  pending: ['SUBMITTED', 'UNDER_STORE_REVIEW', 'PENDING_APPROVAL'],
  approved: ['APPROVED', 'SENT_TO_PURCHASE', 'PARTIALLY_ORDERED', 'ORDERED', 'PARTIALLY_RECEIVED', 'COMPLETED'],
  rejected: ['REJECTED'],
  draft: ['DRAFT']
};
const statusMeta = (status) => REQUEST_STATUS_META[String(status || '').toUpperCase()]
  || { label: String(status || '—').replace(/_/g, ' '), cls: 'is-draft' };
const StatusPill = ({ status }) => {
  const meta = statusMeta(status);
  return <span className={`cpr-status-pill ${meta.cls}`}>{meta.label}</span>;
};
const formatDateOnly = (value) => {
  const match = String(value || '').slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : '—';
};
const itemNameOf = (item) => item?.itemName || item?.description || item?.itemCode || '—';
const requesterLabel = (request) => request?.payload?.requestedByName || request?.requested_by || '—';
const emptyRequestLine = () => ({ itemCode: '', description: '', quantity: '', unit: '', requiredDate: '' });
const formatQty = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString(undefined, { maximumFractionDigits: 4 }) : String(value ?? '—');
};
const HISTORY_ACTION_LABELS = {
  CREATED: 'Created', DRAFT_SAVED: 'Draft Saved', SUBMITTED: 'Submitted for Approval',
  STORE_REVIEW: 'Store Review', SENT_FOR_APPROVAL: 'Sent for Approval', APPROVED: 'Approved',
  REJECTED: 'Rejected', UPDATED: 'Edited', INDENT_LINKED: 'Purchase Indent Created'
};
const downloadRequisitionPdf = async (request, element) => {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import('html2canvas'), import('jspdf')]);
  const canvas = await html2canvas(element, { scale: 2, useCORS: true, logging: false, backgroundColor: '#ffffff' });
  const pdf = new jsPDF('p', 'mm', 'a4');
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const imageHeight = (canvas.height * pageWidth) / canvas.width;
  const imgData = canvas.toDataURL('image/png');
  let heightLeft = imageHeight;
  let position = 0;
  pdf.addImage(imgData, 'PNG', 0, position, pageWidth, imageHeight);
  heightLeft -= pageHeight;
  while (heightLeft > 0) {
    position = heightLeft - imageHeight;
    pdf.addPage();
    pdf.addImage(imgData, 'PNG', 0, position, pageWidth, imageHeight);
    heightLeft -= pageHeight;
  }
  pdf.save(`${request.request_number || 'consumables-purchase-request'}.pdf`);
};

const ConsumablesStorePage = ({ section = 'inventory' }) => {
  const auth = getStoredAuth();
  const navigate = useNavigate();
  const params = useParams();
  const [searchParams] = useSearchParams();
  const branding = useCompanyBranding();
  const requestIdParam = params.requestId || '';
  const requestedByLabel = auth?.employeeName || auth?.username || auth?.name || auth?.email || '';
  const currentUserId = String(auth?.id || auth?.employeeId || auth?.employee_id || auth?.email || '');
  const [data, setData] = useState({ stock: [], requests: [], movements: [] });
  const [items, setItems] = useState([]);
  const [prForm, setPrForm] = useState(() => ({
    requestDate: new Date().toISOString().slice(0, 10),
    department: auth?.activeDepartment || auth?.department || '',
    priority: 'NORMAL',
    purpose: '',
    remarks: '',
    lines: [emptyRequestLine()]
  }));
  const [prFiles, setPrFiles] = useState([]);
  const [prExistingAttachments, setPrExistingAttachments] = useState([]);
  const [loadedPurchaseRequestId, setLoadedPurchaseRequestId] = useState('');
  const [fetchedRequest, setFetchedRequest] = useState(null);
  const [detailError, setDetailError] = useState('');
  const [shareMessage, setShareMessage] = useState('');
  const autoActionDone = useRef('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [employees, setEmployees] = useState([]);
  const [employeeDepartments, setEmployeeDepartments] = useState([]);
  const [outwards, setOutwards] = useState([]);
  const [materialRequests, setMaterialRequests] = useState([]);
  const [outwardIssueOpen, setOutwardIssueOpen] = useState(false);
  const [reorder, setReorder] = useState([]);
  const [inventorySearch, setInventorySearch] = useState('');
  const [inventoryStockFilter, setInventoryStockFilter] = useState('all');
  const [requestSearch, setRequestSearch] = useState('');
  const [requestFiltersOpen, setRequestFiltersOpen] = useState(false);
  const [requestApprovalFilter, setRequestApprovalFilter] = useState('all');
  const [requestStatusFilter, setRequestStatusFilter] = useState('all');
  const [requestDeptFilter, setRequestDeptFilter] = useState('all');
  const [requestFrom, setRequestFrom] = useState('');
  const [requestTo, setRequestTo] = useState('');
  const [draftApprovalFilter, setDraftApprovalFilter] = useState('all');
  const [draftStatusFilter, setDraftStatusFilter] = useState('all');
  const [draftDeptFilter, setDraftDeptFilter] = useState('all');
  const [draftFrom, setDraftFrom] = useState('');
  const [draftTo, setDraftTo] = useState('');
  const [movementSearch, setMovementSearch] = useState('');
  const [importPreview, setImportPreview] = useState(null);
  const [importBusy, setImportBusy] = useState(false);
  const inventoryFileRef = useRef(null);

  // Material Inward Register state
  const [inwardOpen, setInwardOpen] = useState(false);
  const [inwardForm, setInwardForm] = useState({
    inwardNumber: '',
    purchaseRequestNumber: '',
    poNumber: '',
    vendorName: '',
    invoiceNumber: '',
    invoiceDate: '',
    materialReceivedDate: '',
    receivedBy: '',
    remarks: '',
    items: []
  });
  const [approvedPrList, setApprovedPrList] = useState([]);

  const [adjust, setAdjust] = useState({
    itemCode: '',
    quantity: '',
    direction: 'IN',
    reason: ''
  });
  const [reorderLevelInput, setReorderLevelInput] = useState('');
  const [thresholdBusy, setThresholdBusy] = useState(false);
  const [thresholdMessage, setThresholdMessage] = useState('');

  const load = async () => {
    const results = await Promise.allSettled([
      fetch('/api/consumables/stock', { headers: authHeaders() }).then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || 'Unable to load Consumables inventory');
        return body.records || [];
      }),
      fetch('/api/consumables/movements', { headers: authHeaders() }).then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || 'Unable to load Consumables stock movements');
        return body.records || [];
      })
    ]);
    if (results[0].status === 'fulfilled') {
      setData((previous) => ({ ...previous, stock: results[0].value }));
      setError('');
    } else {
      setError(results[0].reason?.message || 'Unable to load Consumables inventory');
    }
    if (results[1].status === 'fulfilled') setData((previous) => ({ ...previous, movements: results[1].value }));
    try {
      const requests = await listConsumablesRequests();
      setData((previous) => ({ ...previous, requests }));
    } catch {
      // Inventory and stock movements remain usable when shared PR access is unavailable.
    }
  };

  const parseInventoryFile = async (file) => {
    if (!file) return;
    if (!/\.(xlsx|xls)$/i.test(file.name)) { setError('Choose an .xlsx or .xls inventory file.'); return; }
    setImportBusy(true); setError(''); setImportPreview(null);
    try {
      const workbook=XLSX.read(await file.arrayBuffer(),{type:'array'});
      const sheet=workbook.Sheets[workbook.SheetNames[0]];
      const rows=XLSX.utils.sheet_to_json(sheet,{defval:''});
      if(!rows.length)throw new Error('The selected worksheet has no inventory rows.');
      const response=await fetch('/api/consumables/inventory/import/preview',{method:'POST',headers:{...authHeaders(),'Content-Type':'application/json'},body:JSON.stringify({rows})});
      const body=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(body.error||'Unable to preview inventory import.');
      setImportPreview({fileName:file.name,rows,records:body.records||[],errors:body.errors||[]});
    } catch(e) { setError(e.message||'Unable to read the inventory workbook.'); }
    finally { setImportBusy(false); if(inventoryFileRef.current)inventoryFileRef.current.value=''; }
  };

  const confirmInventoryImport = async () => {
    if(!importPreview||importPreview.errors.length)return;
    setImportBusy(true);setError('');
    try {
      const response=await fetch('/api/consumables/inventory/import',{method:'POST',headers:{...authHeaders(),'Content-Type':'application/json'},body:JSON.stringify({rows:importPreview.rows})});
      const body=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(body.error||'Inventory import failed.');
      setImportPreview(null);await Promise.all([load(),loadReorder()]);
      setShareMessage(`Imported ${body.imported} inventory row${body.imported===1?'':'s'} successfully.`);
    } catch(e){setError(e.message||'Inventory import failed.');}
    finally{setImportBusy(false);}
  };

  const exportInventory = () => {
    const rows=filteredStock.map((item,index)=>[index+1,item.part_number||'',item.material||'',item.category||'',numeric(item.available_qty??item.quantity),item.unit||'',numeric(item.minimum_quantity),numeric(item.reorder_level)]);
    const workbook=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([['SL No.','Part Number','Material','Category','Quantity','Unit','Min. Level','Reorder Level Alert'],...rows]),'Consumables Inventory');
    XLSX.writeFile(workbook,`consumables-inventory-${new Date().toISOString().slice(0,10)}.xlsx`);
  };

  const loadOutwards = async () => {
    try {
      const response = await fetch('/api/consumables/outward-documents', { headers: authHeaders() });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Unable to load Material Outward Register');
      setOutwards(body.records || []);
    } catch (loadError) {
      setError(loadError.message);
    }
  };

  const loadMaterialRequests = async () => {
    try {
      const response = await fetch('/api/consumables/material-requests', { headers: authHeaders() });
      const body = await response.json();
      if (response.ok) setMaterialRequests(body.records || []);
    } catch { /* Approval queue is shown when the store permission allows it. */ }
  };

  const loadEmployees = async (query = '') => {
    try {
      const response = await fetch(`/api/consumables/employees?q=${encodeURIComponent(query)}`, {
        headers: authHeaders()
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Unable to load employees');
      setEmployees(body.records || []);
    } catch (loadError) {
      setError(loadError.message);
    }
  };

  const loadEmployeeDepartments = async () => {
    try {
      const response = await fetch('/api/consumables/employees/departments', { headers: authHeaders() });
      const body = await response.json();
      if (response.ok) setEmployeeDepartments(body.records || []);
    } catch { /* The employee list still provides a usable department fallback. */ }
  };

  const loadReorder = async () => {
    try {
      const response = await fetch('/api/consumables/reorder-alerts', { headers: authHeaders() });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Unable to load Reorder Alerts');
      setReorder(body.records || []);
    } catch (loadError) {
      setError(loadError.message);
    }
  };

  const loadReferenceData = async (path, label, setter) => {
    try {
      const response = await fetch(path, { headers: authHeaders() });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || `Unable to load ${label}`);
      setter(body.records || []);
    } catch (loadError) {
      setError(`${label}: ${loadError.message}`);
    }
  };

  useEffect(() => {
    load();
    loadOutwards();
    loadMaterialRequests();
    loadReorder();
    loadEmployees('');
    loadEmployeeDepartments();
    loadReferenceData('/api/inventory/items', 'Consumables item details', setItems);
  }, []);

  useEffect(() => {
    if (searchParams.get('lowStock') === '1') setInventoryStockFilter('low');
    const itemCodeParam = searchParams.get('itemCode');
    if (itemCodeParam && section === 'adjustments') setAdjust((current) => ({ ...current, itemCode: itemCodeParam }));
    if (itemCodeParam && section === 'inventory') setInventorySearch(itemCodeParam);
  }, [section, searchParams]);

  useEffect(() => {
    const selected = data.stock.find((item) => item.item_code === adjust.itemCode);
    if (selected) setReorderLevelInput(String(numeric(selected.reorder_level)));
  }, [adjust.itemCode, data.stock]);

  useEffect(() => {
    if (!['request-detail', 'request-edit'].includes(section) || !requestIdParam) return undefined;
    let cancelled = false;
    setFetchedRequest(null);
    setDetailError('');
    getConsumablesPurchaseRequest(requestIdParam)
      .then((record) => { if (!cancelled && record) setFetchedRequest(record); })
      .catch((fetchError) => { if (!cancelled) setDetailError(fetchError.message); });
    return () => { cancelled = true; };
  }, [section, requestIdParam]);

  const listRequest = data.requests.find((request) =>
    String(request.id) === requestIdParam
    || String(request.request_number || '').toLowerCase() === String(requestIdParam).toLowerCase());
  const detailRequest = listRequest || fetchedRequest;

  useEffect(() => {
    if (section !== 'request-edit' || !detailRequest || loadedPurchaseRequestId === detailRequest.id) return;
    setLoadedPurchaseRequestId(detailRequest.id);
    setPrForm({
      requestDate: String(detailRequest.request_date || '').slice(0, 10) || new Date().toISOString().slice(0, 10),
      department: detailRequest.department || '',
      priority: detailRequest.priority || 'NORMAL',
      purpose: detailRequest.purpose || '',
      remarks: detailRequest.remarks || '',
      lines: (detailRequest.items || []).length
        ? detailRequest.items.map((item) => ({
          itemCode: item.itemCode || '',
          description: item.itemName || item.description || '',
          quantity: String(item.quantity ?? ''),
          unit: item.unit || '',
          requiredDate: item.requiredDate || ''
        }))
        : [emptyRequestLine()]
    });
    setPrExistingAttachments(Array.isArray(detailRequest.payload?.attachments) ? detailRequest.payload.attachments : []);
    setPrFiles([]);
  }, [section, detailRequest, loadedPurchaseRequestId]);

  useEffect(() => {
    if (section !== 'request-detail' || !detailRequest) return;
    const auto = searchParams.get('auto');
    if (!auto) return;
    const key = `${detailRequest.id}:${auto}`;
    if (autoActionDone.current === key) return;
    autoActionDone.current = key;
    const url = new URL(window.location.href);
    url.searchParams.delete('auto');
    window.history.replaceState({}, '', url);
    if (auto === 'print') window.print();
    if (auto === 'download') {
      const element = document.getElementById('cpr-document-sheet');
      if (element) downloadRequisitionPdf(detailRequest, element).catch((downloadError) => setError(downloadError.message));
    }
  }, [section, detailRequest, searchParams]);

  const submit = async (path, body) => {
    setError('');
    const response = await fetch(`/api/consumables/${path}`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Save failed');
    await load();
    await loadMaterialRequests();
  };

  const handleMaterialRequest = async (requestId, action) => {
    const reason = action === 'reject' ? window.prompt('Reason for rejection') : '';
    if (action === 'reject' && !reason) return;
    setBusy(true);
    try {
      await submit(`material-requests/${encodeURIComponent(requestId)}/${action}`, { reason });
      await loadOutwards();
    } catch (actionError) { setError(actionError.message); }
    finally { setBusy(false); }
  };

  const saveReorderLevel = async () => {
    const selected = data.stock.find((item) => item.item_code === adjust.itemCode);
    if (!selected) { setError('Select an item first.'); return; }
    const reorder = Number(reorderLevelInput);
    if (reorderLevelInput === '' || !Number.isFinite(reorder) || reorder < 0) {
      setError('Reorder Level must be a non-negative number.');
      return;
    }
    setThresholdBusy(true);
    setError('');
    setThresholdMessage('');
    try {
      await updateConsumablesThresholds(selected.item_code, { minimum: reorder, reorder });
      setThresholdMessage(`Reorder level for ${selected.material || selected.item_code} set to ${reorder}.`);
      await Promise.all([load(), loadReorder()]);
    } catch (saveError) {
      setError(saveError.message || 'Reorder level could not be saved.');
    } finally {
      setThresholdBusy(false);
    }
  };

  const postAdjustment = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await submit('adjustments', {
        ...adjust,
        quantity: Number(adjust.quantity),
        idempotencyKey: crypto.randomUUID()
      });
      setAdjust({ ...adjust, quantity: '', reason: '' });
      await Promise.all([load(), loadReorder()]);
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setBusy(false);
    }
  };

  const createReorderRequest = (row) => {
    if (Number(row.suggested) <= 0) return;
    navigate('/vyavastha/purchase-requests', { state: { consumablesReorder: {
      requestCategory: 'CONSUMABLES_STORE', requestSource: 'REORDER_ALERT',
      partNumber: row.part_number || row.item_code, materialName: row.material_name,
      description: row.material_name, quantity: Number(row.suggested), unit: row.unit || 'Nos'
    } } });
  };

  const createIndentFromRequest = async (request) => {
    if (busy) return;
    const lines = (request.items || [])
      .map((item) => ({
        ...item,
        remaining: Number(item.quantity) - Math.max(Number(item.indentQty || 0), Number(item.orderedQty || 0))
      }))
      .filter((item) => item.remaining > 0);
    if (!lines.length) {
      setError('No unindented quantity remains on this request.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const sequenceResponse = await fetch('/api/procurement/sequences/purchaseIndent/next', {
        headers: authHeaders()
      });
      const sequence = await sequenceResponse.json();
      if (!sequenceResponse.ok) throw new Error(sequence.error || 'Unable to reserve an Indent number');
      const data = {
        indentNumber: sequence.number,
        purchaseType: 'CONSUMABLES',
        sourceType: 'consumablesPurchaseRequest',
        sourceConsumablesRequestId: request.id,
        status: 'Draft',
        items: lines.map((item) => ({
          itemCode: item.itemCode,
          materialCode: item.itemCode,
          materialName: item.description || item.itemCode,
          unit: item.unit,
          purchaseQty: item.remaining,
          consumablesRequestItemId: item.id
        }))
      };
      const saved = await fetch('/api/procurement/purchaseIndent', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ data, createToken: crypto.randomUUID() })
      });
      const result = await saved.json();
      if (!saved.ok) throw new Error(result.error || 'Unable to create Consumables Purchase Indent');
      await Promise.all([load(), loadReorder()]);
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setBusy(false);
    }
  };

  const canModifyRequestUi = (request) => isAdmin()
    || [request?.requested_by, request?.payload?.createdBy].some((value) => value && String(value) === currentUserId);
  const canEditRequest = (request) => Boolean(request && canModifyRequestUi(request)
    && (isAdmin() || hasPermission('purchase_request.create'))
    && ['DRAFT', 'REJECTED'].includes(String(request.status || '').toUpperCase()));
  const canReviewRequest = isAdmin() || hasPermission('inventory.transaction.view') || hasPermission('store.module');
  const canApproveRequest = isAdmin() || hasPermission('purchase_request.approve') || hasPermission('store.module');

  const actOnPurchaseRequest = async (request, action) => {
    if (busy) return;
    let reason = '';
    if (action === 'reject') {
      reason = window.prompt('Reason for rejection');
      if (!reason) return;
    }
    setBusy(true);
    setError('');
    try {
      if (action === 'review') await reviewConsumablesPurchaseRequest(request.id);
      else if (action === 'approve') await approveConsumablesPurchaseRequest(request.id);
      else if (action === 'reject') await rejectConsumablesPurchaseRequest(request.id, reason);
      else if (action === 'submit') await submitConsumablesPurchaseRequest(request.id);
      await load();
      if (section === 'request-detail') {
        const fresh = await getConsumablesPurchaseRequest(request.id).catch(() => null);
        if (fresh) setFetchedRequest(fresh);
      }
    } catch (actionError) {
      setError(actionError.message);
    } finally {
      setBusy(false);
    }
  };

  const sharePurchaseRequest = async (request) => {
    const url = `${window.location.origin}/store/consumables/requests/${request.id}`;
    const shareData = {
      title: `Consumables Purchase Requisition ${request.request_number}`,
      text: `Consumables Purchase Request ${request.request_number} (${statusMeta(request.status).label})`,
      url
    };
    try {
      if (navigator.share) {
        await navigator.share(shareData);
        return;
      }
      throw new Error('Web Share API is not available');
    } catch (shareError) {
      if (shareError?.name === 'AbortError') return;
      try {
        await navigator.clipboard.writeText(url);
        setShareMessage('Shareable link copied to clipboard.');
      } catch {
        setShareMessage(`Shareable link: ${url}`);
      }
    }
  };

  const downloadPurchaseRequestPdf = async (request) => {
    const element = document.getElementById('cpr-document-sheet');
    if (!element) {
      setError('Requisition document is not available to download.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await downloadRequisitionPdf(request, element);
    } catch (downloadError) {
      setError(downloadError.message || 'Unable to generate the requisition PDF.');
    } finally {
      setBusy(false);
    }
  };

  const prItemOptions = items.length ? items : data.stock;
  const prItemByCode = (code) => prItemOptions.find((item) => String(item.itemCode || item.item_code) === String(code));
  const updatePrLine = (index, patch) => setPrForm((prev) => ({
    ...prev,
    lines: prev.lines.map((line, lineIndex) => (lineIndex === index ? { ...line, ...patch } : line))
  }));
  const selectPrItem = (index, code) => {
    const master = prItemByCode(code);
    updatePrLine(index, {
      itemCode: code,
      description: master ? (master.materialName || master.material_name || '') : '',
      unit: master ? (master.unit || '') : ''
    });
  };
  const addPrLine = () => setPrForm((prev) => ({ ...prev, lines: [...prev.lines, emptyRequestLine()] }));
  const removePrLine = (index) => setPrForm((prev) => ({
    ...prev,
    lines: prev.lines.length <= 1 ? prev.lines : prev.lines.filter((_, lineIndex) => lineIndex !== index)
  }));
  const onPrFilesChange = (event) => {
    const selected = Array.from(event.target.files || []);
    if (selected.length) setPrFiles((prev) => [...prev, ...selected].slice(0, 10));
    event.target.value = '';
  };
  const removeExistingAttachment = async (attachment) => {
    if (!detailRequest?.id || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await removeConsumablesRequestAttachment(detailRequest.id, attachment.id || attachment.fileId);
      setPrExistingAttachments(next);
      await load();
    } catch (removeError) {
      setError(removeError.message);
    } finally {
      setBusy(false);
    }
  };

  const savePurchaseRequest = async (targetStatus) => {
    if (busy) return;
    const lines = prForm.lines.filter((line) => line.itemCode || line.quantity);
    if (!lines.length || lines.some((line) => !line.itemCode || !(Number(line.quantity) > 0))) {
      setError('Add at least one item with a positive required quantity.');
      return;
    }
    if (new Set(lines.map((line) => line.itemCode.toLowerCase())).size !== lines.length) {
      setError('Duplicate item lines are not allowed. Combine the quantity for each item into a single line.');
      return;
    }
    if (targetStatus === 'SUBMITTED' && !prForm.purpose.trim()) {
      setError('Reason for Request is required when submitting for approval.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const body = {
        requestDate: prForm.requestDate || undefined,
        department: prForm.department || undefined,
        requestedByName: requestedByLabel || undefined,
        priority: prForm.priority,
        purpose: prForm.purpose.trim(),
        remarks: prForm.remarks.trim(),
        status: targetStatus,
        items: lines.map((line) => ({
          itemCode: line.itemCode,
          description: line.description || undefined,
          quantity: Number(line.quantity),
          unit: line.unit || undefined,
          requiredDate: line.requiredDate || undefined
        }))
      };
      const isEdit = section === 'request-edit' && detailRequest?.id;
      const saved = isEdit
        ? await updateConsumablesPurchaseRequest(detailRequest.id, body)
        : await createConsumablesPurchaseRequest(body);
      const requestId = saved.record?.id || detailRequest?.id;
      const uploadErrors = [];
      for (const file of prFiles) {
        try {
          await uploadConsumablesRequestAttachment(requestId, file);
        } catch (uploadError) {
          uploadErrors.push(`${file.name}: ${uploadError.message}`);
        }
      }
      if (prFiles.length) setPrFiles([]);
      await load();
      if (uploadErrors.length) {
        setError(`Purchase request saved, but some attachments could not be uploaded: ${uploadErrors.join('; ')}`);
      }
      navigate(`/store/consumables/requests/${requestId}`);
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setBusy(false);
    }
  };

  const lowStockCount = useMemo(() =>
    data.stock.filter((item) => {
      const available = numeric(item.available_qty??item.quantity);
      const alertLevel = Math.max(numeric(item.minimum_quantity), numeric(item.reorder_level));
      return alertLevel > 0 && available > 0 && available <= alertLevel;
    }).length,
  [data.stock]);
  const outOfStockCount = useMemo(() => data.stock.filter((item) => numeric(item.available_qty??item.quantity) <= 0).length,[data.stock]);
  const filteredStock = useMemo(() => {
    const query = inventorySearch.trim().toLowerCase();
    return data.stock.filter((item) => {
      const available = numeric(item.available_qty ?? item.quantity);
      const alertLevel = Math.max(numeric(item.minimum_quantity), numeric(item.reorder_level));
      if (inventoryStockFilter === 'in' && available <= 0) return false;
      if (inventoryStockFilter === 'out' && available > 0) return false;
      if (inventoryStockFilter === 'low') {
        if (!(alertLevel > 0 && available <= alertLevel)) return false;
      }
      if (inventoryStockFilter === 'critical') {
        if (!(alertLevel > 0 && available <= 0)) return false;
      }
      if (!query) return true;
      return [item.part_number, item.material, item.category, item.item_code].some((value) =>
        String(value || '').toLowerCase().includes(query));
    });
  }, [data.stock, inventorySearch, inventoryStockFilter]);

  const inventorySummary = useMemo(() => {
    const rows = data.stock || [];
    const totalItems = rows.length;
    const availableQty = rows.reduce((sum, item) => sum + numeric(item.available_qty ?? item.quantity), 0);
    const lowStock = rows.filter((item) => {
      const available = numeric(item.available_qty ?? item.quantity);
      const alertLevel = Math.max(numeric(item.minimum_quantity), numeric(item.reorder_level));
      return available > 0 && alertLevel > 0 && available <= alertLevel;
    }).length;
    const outOfStock = rows.filter((item) => numeric(item.available_qty ?? item.quantity) <= 0).length;
    return { totalItems, availableQty, lowStock, outOfStock };
  }, [data.stock]);
  const filteredRequests = useMemo(() => {
    const query = requestSearch.trim().toLowerCase();
    return data.requests.filter((request) => {
      const approvalGroup = REQUEST_APPROVAL_GROUPS[requestApprovalFilter];
      if (approvalGroup && !approvalGroup.includes(String(request.status || '').toUpperCase())) return false;
      if (requestStatusFilter !== 'all' && String(request.status || '').toUpperCase() !== requestStatusFilter) return false;
      if (requestDeptFilter !== 'all' && String(request.department || '') !== requestDeptFilter) return false;
      const dateText = String(request.request_date || '').slice(0, 10);
      if (requestFrom && dateText < requestFrom) return false;
      if (requestTo && dateText > requestTo) return false;
      if (!query) return true;
      return [
        request.request_number, request.department, request.status, statusMeta(request.status).label,
        requesterLabel(request), request.purpose, request.remarks,
        ...(request.items || []).flatMap((item) => [item.itemCode, itemNameOf(item)])
      ].some((value) => String(value || '').toLowerCase().includes(query));
    });
  }, [data.requests, requestSearch, requestApprovalFilter, requestStatusFilter, requestDeptFilter, requestFrom, requestTo]);
  const activeRequestFilterCount = [
    requestApprovalFilter !== 'all',
    requestStatusFilter !== 'all',
    requestDeptFilter !== 'all',
    Boolean(requestFrom),
    Boolean(requestTo)
  ].filter(Boolean).length;
  const toggleRequestFilters = () => {
    if (!requestFiltersOpen) {
      setDraftApprovalFilter(requestApprovalFilter);
      setDraftStatusFilter(requestStatusFilter);
      setDraftDeptFilter(requestDeptFilter);
      setDraftFrom(requestFrom);
      setDraftTo(requestTo);
    }
    setRequestFiltersOpen((open) => !open);
  };
  const applyRequestFilters = () => {
    setRequestApprovalFilter(draftApprovalFilter);
    setRequestStatusFilter(draftStatusFilter);
    setRequestDeptFilter(draftDeptFilter);
    setRequestFrom(draftFrom);
    setRequestTo(draftTo);
  };
  const clearRequestFilters = () => {
    setDraftApprovalFilter('all');
    setDraftStatusFilter('all');
    setDraftDeptFilter('all');
    setDraftFrom('');
    setDraftTo('');
    setRequestApprovalFilter('all');
    setRequestStatusFilter('all');
    setRequestDeptFilter('all');
    setRequestFrom('');
    setRequestTo('');
  };
  const requestDepartments = useMemo(() =>
    [...new Set(data.requests.map((request) => request.department).filter(Boolean))].sort(),
  [data.requests]);
  const filteredMovements = useMemo(() => {
    const query = movementSearch.trim().toLowerCase();
    if (!query) return data.movements;
    return data.movements.filter((row) =>
      [row.movement_type, row.item_code, row.employee_name, row.department, row.reference, row.actor_id, row.payload?.givenByName]
        .some((value) => String(value || '').toLowerCase().includes(query)));
  }, [data.movements, movementSearch]);

  const pageTitle = {
    inventory: 'Consumables Inventory',
    'raise-request': 'Raise Consumables Purchase Request',
    requests: 'Consumables Purchase Requests',
    'request-detail': 'Consumables Purchase Requisition',
    'request-edit': 'Edit Consumables Purchase Request',
    inward: 'Material Inward Register',
    'inward-post': 'Post Material Inward',
    outward: 'Material Outward Register',
    adjustments: 'Consumables Stock Adjustment',
    'reorder-alerts': 'Low Stock and Reorder Alerts',
    movements: 'Stock Movement History'
  }[section] || 'Consumables Store';

  const renderInventory = () => (
    <>
      <div className="store-summary-grid consumables-inventory-summary-grid">
        <article className="store-summary-card"><span>Total Items</span><strong>{inventorySummary.totalItems}</strong></article>
        <article className="store-summary-card"><span>Total Available Qty</span><strong>{inventorySummary.availableQty.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong></article>
        <article className="store-summary-card"><span>Low Stock Items</span><strong>{lowStockCount}</strong></article>
        <article className="store-summary-card"><span>Out of Stock Items</span><strong>{outOfStockCount}</strong></article>
      </div>

      <section className="consumables-section">
        <div className="consumables-section-header inventory-section-header">
          <div><h2>Item-wise Stock Balance</h2><p>Consumables stock quantities and configured reorder alerts.</p></div>
          <span className="consumables-count">{filteredStock.length} of {data.stock.length} items</span>
          <div className="inventory-actions">
            <button type="button" className="button-secondary button-small" onClick={async()=>{try{const response=await fetch('/api/consumables/inventory/template',{headers:authHeaders()});if(!response.ok)throw new Error('Unable to download inventory template.');const blob=await response.blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='consumables-inventory-template.xlsx';a.click();URL.revokeObjectURL(url);}catch(e){setError(e.message);}}}>Download Template</button>
            <button type="button" className="button-secondary button-small" disabled={importBusy} onClick={()=>inventoryFileRef.current?.click()}>{(importBusy) && <ButtonLoader />}{importBusy ? 'Reading' :'Import Excel'}</button>
            <input ref={inventoryFileRef} hidden type="file" accept=".xlsx,.xls" onChange={(event)=>void parseInventoryFile(event.target.files?.[0])}/>
            <button type="button" className="button-secondary button-small" onClick={exportInventory}>Export Excel</button>
            <button type="button" className="button-primary button-small" onClick={()=>navigate('/store/consumables/adjustments')}>Stock Adjustment</button>
          </div>
        </div>
        {lowStockCount>0&&<div className="form-error inventory-alert-banner" role="status">{lowStockCount} item{lowStockCount===1?' is':'s are'} at or below their reorder level.</div>}
        {outOfStockCount>0&&<div className="form-error inventory-alert-banner" role="alert">{outOfStockCount} item{outOfStockCount===1?' is':'s are'} out of stock.</div>}
        {shareMessage&&<div className="consumables-success" role="status">{shareMessage}</div>}
        <div className="inventory-toolbar">
          <div className="inventory-toolbar-left">
            <label className="inventory-filter-label">
              <span>Search</span>
              <input type="search" className="inventory-search-input" value={inventorySearch} onChange={(event) => setInventorySearch(event.target.value)}
                placeholder="Search part number, material or category" aria-label="Search Consumables inventory" />
            </label>
          </div>
          <div className="inventory-toolbar-right">
            <label className="inventory-filter-label">
              <span>Stock Status</span>
              <select className="inventory-filter-select" value={inventoryStockFilter} onChange={(event) => setInventoryStockFilter(event.target.value)}>
                <option value="all">All items</option>
                <option value="in">In stock</option>
                <option value="low">Low stock</option>
                <option value="critical">Critical stock</option>
                <option value="out">Out of stock</option>
              </select>
            </label>
          </div>
        </div>
        {filteredStock.length === 0
          ? <div className="inventory-empty-state"><p className="inventory-empty-title">No inventory records found</p><p className="inventory-empty-text">{data.stock.length === 0 ? 'No Consumables inventory records are available.' : 'No items match the current search or filter.'}</p></div>
          : <div className="table-responsive"><table className="inventory-table"><thead><tr>
            <th>SL No.</th><th>Part Number</th><th>Material</th><th>Category</th><th>Quantity</th><th>Unit</th><th>Min. Level</th><th>Reorder Level Alert</th>
          </tr></thead><tbody>{filteredStock.map((item, index) => {
            const available = numeric(item.available_qty ?? item.quantity);
            const min = numeric(item.minimum_quantity);
            const reorder = numeric(item.reorder_level ?? item.minimum_quantity);
            const alertLevel=Math.max(min,reorder);
            const statuses=available<=0?['OUT_OF_STOCK']:alertLevel>0&&available<=alertLevel?['LOW_STOCK']:available<min?['LOW_STOCK']:['IN_STOCK'];
            return (
              <tr key={item.item_code}>
                <td className="inventory-qty">{index + 1}</td>
                <td>{item.part_number || '—'}</td>
                <td><strong className="inventory-item-name">{item.material || '—'}</strong></td>
                <td>{item.category || '—'}</td>
                <td className="inventory-qty">{available.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                <td>{item.unit || '—'}</td>
                <td className="inventory-qty">{min.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                <td className="inventory-qty">{reorder.toLocaleString(undefined, { maximumFractionDigits: 4 })} {statuses.map((status)=><span key={status} className={`inventory-stock-pill ${status==='IN_STOCK'?'is-in':status==='OUT_OF_STOCK'?'is-out':'is-low'}`}>{status==='OUT_OF_STOCK'?'Out of Stock':status==='LOW_STOCK'?'Low Stock':'In Stock'}</span>)}</td>
              </tr>
            );
          })}</tbody></table></div>}
        {importPreview&&<div className="inventory-import-preview" role="dialog" aria-modal="true" aria-label="Preview inventory import">
          <div className="consumables-section-header"><div><h3>Import Preview: {importPreview.fileName}</h3><p>{Math.max(0,importPreview.records.length-importPreview.errors.length)} valid row(s), {importPreview.errors.length} invalid row(s).</p></div><button type="button" className="button-secondary button-small" onClick={()=>setImportPreview(null)}>Close</button></div>
          {importPreview.errors.length>0&&<ul className="form-error">{importPreview.errors.map((issue,index)=><li key={`${issue.row}-${index}`}>Row {issue.row}: {issue.reason}</li>)}</ul>}
          <div className="table-responsive"><table><thead><tr><th>Row</th><th>Part Number</th><th>Material</th><th>Category</th><th>Quantity</th><th>Result</th></tr></thead><tbody>{importPreview.records.map((row,index)=><tr key={`${row.row}-${index}`}><td>{row.row}</td><td>{row['Part Number']||'—'}</td><td>{row.Material||'—'}</td><td>{row.Category||'—'}</td><td>{row.Quantity}</td><td>{importPreview.errors.some((issue)=>issue.row===row.row)?'Invalid':row.isNew?'New item':'Update existing'}</td></tr>)}</tbody></table></div>
          <div className="consumables-form-actions"><button type="button" className="button-secondary" onClick={()=>setImportPreview(null)}>Cancel</button><button type="button" className="button-primary" disabled={importBusy||importPreview.errors.length>0} onClick={()=>void confirmInventoryImport()}>{(importBusy) && <ButtonLoader />}{importBusy ? 'Importing' :'Confirm Import'}</button></div>
        </div>}
      </section>
    </>
  );

  const renderRaiseRequest = () => {
    const isEdit = section === 'request-edit';
    const notEditable = isEdit && detailRequest && !canEditRequest(detailRequest);
    return (
      <section className="consumables-section cpr-form-card">
        <div className="consumables-section-header">
          <div>
            <h2>{isEdit ? 'Edit Consumables Purchase Requisition' : 'New Consumables Purchase Requisition'}</h2>
            <p>{isEdit
              ? 'Update this requisition, then save it as a draft or submit it for approval again.'
              : 'Raise a requisition for your department. Any employee with purchase request access can submit.'}</p>
          </div>
          {isEdit && detailRequest ? <StatusPill status={detailRequest.status} /> : null}
        </div>
        {isEdit && !detailRequest ? (
          <EmptyState>{detailError || <PageSkeleton fields={4} showTable={false} />}</EmptyState>
        ) : notEditable ? (
          <EmptyState>
            This request is {statusMeta(detailRequest.status).label.toLowerCase()} and can no longer be edited.
            {' '}<Link to={`/store/consumables/requests/${detailRequest.id}`}>View the requisition</Link>
          </EmptyState>
        ) : (
          <form className="cpr-form" onSubmit={(event) => { event.preventDefault(); savePurchaseRequest('SUBMITTED'); }}>
            <div className="cpr-form-subsection">
              <h3>Request Details</h3>
              <div className="consumables-form">
                <label>Request Number
                  <input value={isEdit ? (detailRequest?.request_number || '') : 'Auto-generated on save'} readOnly />
                </label>
                <label>Request Date *
                  <input type="date" required value={prForm.requestDate}
                    onChange={(event) => setPrForm({ ...prForm, requestDate: event.target.value })} />
                </label>
                <label>Department
                  <input value={prForm.department} placeholder="Department"
                    onChange={(event) => setPrForm({ ...prForm, department: event.target.value })} />
                </label>
                <label>Requested By
                  <input value={isEdit ? requesterLabel(detailRequest) : requestedByLabel} readOnly />
                  <span className="consumables-cell-meta">Logged-in employee</span>
                </label>
                <label>Priority
                  <select value={prForm.priority} onChange={(event) => setPrForm({ ...prForm, priority: event.target.value })}>
                    <option value="NORMAL">Normal</option>
                    <option value="URGENT">Urgent</option>
                  </select>
                </label>
              </div>
            </div>

            <div className="cpr-form-subsection">
              <h3>Consumables Details</h3>
              <div className="table-responsive cpr-lines-table">
                <table>
                  <thead><tr>
                    <th>Item Name *</th><th>Item Code</th><th>Description</th><th>Required Quantity *</th><th>Unit</th><th>Required Date</th><th>Action</th>
                  </tr></thead>
                  <tbody>
                    {prForm.lines.map((line, index) => (
                      <tr key={index}>
                        <td>
                          <select aria-label={`Item ${index + 1}`} value={line.itemCode}
                            onChange={(event) => selectPrItem(index, event.target.value)}>
                            <option value="">Select item</option>
                            {prItemOptions.map((item) => {
                              const code = item.itemCode || item.item_code;
                              const usedElsewhere = prForm.lines.some((other, otherIndex) => otherIndex !== index && other.itemCode === code);
                              return (
                                <option key={code} value={code} disabled={usedElsewhere && code !== line.itemCode}>
                                  {item.materialName || item.material_name || code}
                                </option>
                              );
                            })}
                          </select>
                        </td>
                        <td><input aria-label={`Item code ${index + 1}`} value={line.itemCode} placeholder="Auto" readOnly /></td>
                        <td><input aria-label={`Description ${index + 1}`} value={line.description} placeholder="Description"
                          onChange={(event) => updatePrLine(index, { description: event.target.value })} /></td>
                        <td><input aria-label={`Required quantity ${index + 1}`} type="number" min="0.0001" step="0.0001" value={line.quantity}
                          onChange={(event) => updatePrLine(index, { quantity: event.target.value })} /></td>
                        <td><input aria-label={`Unit ${index + 1}`} value={line.unit} placeholder="Nos"
                          onChange={(event) => updatePrLine(index, { unit: event.target.value })} /></td>
                        <td><input aria-label={`Required date ${index + 1}`} type="date" value={line.requiredDate}
                          onChange={(event) => updatePrLine(index, { requiredDate: event.target.value })} /></td>
                        <td>
                          <button type="button" className="button-secondary button-small" disabled={prForm.lines.length <= 1}
                            onClick={() => removePrLine(index)}>Remove Item</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <button type="button" className="button-secondary button-small" onClick={addPrLine}>Add Item</button>
            </div>

            <div className="cpr-form-subsection">
              <h3>Request Information</h3>
              <div className="consumables-form">
                <label className="consumables-form-wide">Reason for Request *
                  <textarea rows="3" value={prForm.purpose} placeholder="Why are these consumables required?"
                    onChange={(event) => setPrForm({ ...prForm, purpose: event.target.value })} />
                </label>
                <label className="consumables-form-wide">Purpose / Remarks
                  <textarea rows="3" value={prForm.remarks} placeholder="Additional remarks for the approver or purchase department"
                    onChange={(event) => setPrForm({ ...prForm, remarks: event.target.value })} />
                </label>
                <label className="consumables-form-wide">Supporting Documents
                  <input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.doc,.docx,.xls,.xlsx,.csv,.txt"
                    onChange={onPrFilesChange} />
                  <span className="consumables-cell-meta">PDF, images, Word, Excel, CSV or text files (max 25 MB each). Files are uploaded after the request is saved.</span>
                </label>
                {prFiles.length > 0 && (
                  <div className="consumables-form-wide cpr-file-list">
                    {prFiles.map((file, index) => (
                      <span key={`${file.name}-${index}`}>
                        {file.name}
                        <button type="button" className="button-secondary button-small"
                          onClick={() => setPrFiles((prev) => prev.filter((_, fileIndex) => fileIndex !== index))}>Remove</button>
                      </span>
                    ))}
                  </div>
                )}
                {isEdit && prExistingAttachments.length > 0 && (
                  <div className="consumables-form-wide cpr-file-list">
                    {prExistingAttachments.map((attachment) => (
                      <span key={attachment.id || attachment.fileId}>
                        {attachment.fileName}
                        <button type="button" className="button-secondary button-small"
                          onClick={() => downloadConsumablesRequestAttachment(detailRequest.id, attachment).catch((downloadError) => setError(downloadError.message))}>Download</button>
                        <button type="button" className="button-secondary button-small" disabled={busy}
                          onClick={() => removeExistingAttachment(attachment)}>Remove</button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="consumables-form-actions cpr-form-actions">
              <Link className="button-secondary" to="/store/consumables/requests">Cancel</Link>
              <button type="button" className="button-secondary" disabled={busy}
                onClick={() => savePurchaseRequest('DRAFT')}>Save as Draft</button>
              <button type="submit" className="button-primary" disabled={busy}>
                {isEdit ? 'Save & Submit for Approval' : 'Submit for Approval'}
              </button>
            </div>
          </form>
        )}
      </section>
    );
  };

  const renderWorkflowActions = (request) => (
    <div className="consumables-actions cpr-workflow-actions">
      {request.status === 'DRAFT' && canModifyRequestUi(request) && (
        <button className="button-secondary button-small" disabled={busy}
          onClick={() => actOnPurchaseRequest(request, 'submit')}>Submit for Approval</button>
      )}
      {request.status === 'SUBMITTED' && canReviewRequest && (
        <button className="button-secondary button-small" disabled={busy}
          onClick={() => actOnPurchaseRequest(request, 'review')}>Store Review</button>
      )}
      {request.status === 'UNDER_STORE_REVIEW' && canReviewRequest && (
        <button className="button-secondary button-small" disabled={busy}
          onClick={() => actOnPurchaseRequest(request, 'review')}>Send for Approval</button>
      )}
      {request.status === 'PENDING_APPROVAL' && canApproveRequest && (
        <button className="button-primary button-small" disabled={busy}
          onClick={() => actOnPurchaseRequest(request, 'approve')}>Approve</button>
      )}
      {['SUBMITTED', 'UNDER_STORE_REVIEW', 'PENDING_APPROVAL'].includes(request.status) && canApproveRequest && (
        <button className="button-secondary button-small" disabled={busy}
          onClick={() => actOnPurchaseRequest(request, 'reject')}>Reject</button>
      )}
      {['APPROVED', 'SENT_TO_PURCHASE', 'PARTIALLY_ORDERED', 'ORDERED', 'PARTIALLY_RECEIVED'].includes(request.status) && (
        <button className="button-secondary button-small" disabled={busy}
          onClick={() => createIndentFromRequest(request)}>Create linked Purchase Indent</button>
      )}
    </div>
  );

  const renderRequests = () => (
    <section className="consumables-section">
      <div className="consumables-section-header">
        <div><h2>Purchase Requisition Listing</h2><p>Review, approve and convert consumables requests.</p></div>
        <span className="consumables-count">{filteredRequests.length} of {data.requests.length} requests</span>
      </div>
      <div className="cpr-filter-toggle-row">
        <label className="inventory-filter-label cpr-search-label">
          <span>Search</span>
          <input type="search" className="inventory-search-input" value={requestSearch}
            onChange={(event) => setRequestSearch(event.target.value)}
            placeholder="Request no., item, department or requester" aria-label="Search purchase requests" />
        </label>
        <button type="button" className="button-secondary cpr-filter-toggle" aria-expanded={requestFiltersOpen}
          onClick={toggleRequestFilters}>
          Apply Filter{activeRequestFilterCount > 0 ? ` (${activeRequestFilterCount})` : ''}
          <span aria-hidden="true">{requestFiltersOpen ? '▴' : '▾'}</span>
        </button>
      </div>
      {requestFiltersOpen && (
        <div className="cpr-request-filters">
          <label className="inventory-filter-label">
            <span>Approval</span>
            <select className="inventory-filter-select" value={draftApprovalFilter}
              onChange={(event) => setDraftApprovalFilter(event.target.value)}>
              <option value="all">All Approvals</option>
              <option value="pending">Pending Approval</option>
              <option value="approved">Approved</option>
              <option value="rejected">Rejected</option>
              <option value="draft">Draft</option>
            </select>
          </label>
          <label className="inventory-filter-label">
            <span>Status</span>
            <select className="inventory-filter-select" value={draftStatusFilter}
              onChange={(event) => setDraftStatusFilter(event.target.value)}>
              <option value="all">All Statuses</option>
              {Object.entries(REQUEST_STATUS_META).map(([value, meta]) => (
                <option key={value} value={value}>{meta.label}</option>
              ))}
            </select>
          </label>
          <label className="inventory-filter-label">
            <span>Department</span>
            <select className="inventory-filter-select" value={draftDeptFilter}
              onChange={(event) => setDraftDeptFilter(event.target.value)}>
              <option value="all">All Departments</option>
              {requestDepartments.map((department) => (
                <option key={department} value={department}>{department}</option>
              ))}
            </select>
          </label>
          <label className="inventory-filter-label">
            <span>From Date</span>
            <input type="date" className="inventory-filter-select" value={draftFrom}
              onChange={(event) => setDraftFrom(event.target.value)} />
          </label>
          <label className="inventory-filter-label">
            <span>To Date</span>
            <input type="date" className="inventory-filter-select" value={draftTo}
              onChange={(event) => setDraftTo(event.target.value)} />
          </label>
          <div className="cpr-filter-panel-actions">
            <button type="button" className="button-primary" onClick={applyRequestFilters}>Apply</button>
            <button type="button" className="button-secondary" onClick={clearRequestFilters}>Clear Filters</button>
          </div>
        </div>
      )}
      {filteredRequests.length === 0
        ? <EmptyState>{data.requests.length === 0 ? 'No Consumables purchase requests are available. Use Raise Purchase Request to create one.' : 'No purchase requests match the current search or filters.'}</EmptyState>
        : <div className="table-responsive"><table className="cpr-request-table"><thead><tr>
          <th>Request Number</th><th>Request Date</th><th>Item Name</th><th>Requested Quantity</th>
          <th>Department</th><th>Requested By</th><th>Reason / Purpose</th><th>Approval Status</th><th>Action</th>
        </tr></thead><tbody>{filteredRequests.map((request) => {
          const lines = request.items || [];
          const firstLine = lines[0];
          const extraCount = Math.max(0, lines.length - 1);
          return (
            <tr key={request.id}>
              <td><strong className="inventory-code">{request.request_number}</strong></td>
              <td>{formatDateOnly(request.request_date)}</td>
              <td>
                <strong>{firstLine ? itemNameOf(firstLine) : '—'}</strong>
                {firstLine && <span className="consumables-cell-meta">{firstLine.itemCode}</span>}
                {extraCount > 0 && <span className="consumables-cell-meta">+{extraCount} more item{extraCount > 1 ? 's' : ''}</span>}
              </td>
              <td>
                {lines.length === 0 ? '—' : lines.map((item) => (
                  <span key={item.id} className="cpr-qty-line">{formatQty(item.quantity)} {item.unit}</span>
                ))}
              </td>
              <td>{request.department || '—'}</td>
              <td>{requesterLabel(request)}</td>
              <td><span className="cpr-reason-cell" title={request.purpose || request.remarks || ''}>{request.purpose || request.remarks || '—'}</span></td>
              <td><StatusPill status={request.status} /></td>
              <td>
                <div className="consumables-actions cpr-row-actions">
                  <Link className="button-secondary button-small" to={`/store/consumables/requests/${request.id}`}>View</Link>
                  {canEditRequest(request) && (
                    <Link className="button-secondary button-small" to={`/store/consumables/requests/${request.id}/edit`}>Edit</Link>
                  )}
                  <Link className="button-secondary button-small" to={`/store/consumables/requests/${request.id}?auto=print`}>Print</Link>
                  <Link className="button-secondary button-small" to={`/store/consumables/requests/${request.id}?auto=download`}>Download</Link>
                </div>
                {renderWorkflowActions(request)}
                {(request.payload?.indentNumbers || []).length > 0 && (
                  <span className="consumables-cell-meta">Indent: {(request.payload?.indentNumbers || []).join(', ')}</span>
                )}
              </td>
            </tr>
          );
        })}</tbody></table></div>}
    </section>
  );

  const renderRequestDetail = () => {
    const request = detailRequest;
    if (!request) {
      return (
        <section className="consumables-section">
          <EmptyState>{detailError || <PageSkeleton fields={4} showTable={false} />}</EmptyState>
        </section>
      );
    }
    const history = Array.isArray(request.payload?.approvalHistory) ? request.payload.approvalHistory : [];
    const latestFirst = [...history].reverse();
    const approvedEntry = latestFirst.find((entry) => entry.action === 'APPROVED');
    const reviewedEntry = latestFirst.find((entry) => ['STORE_REVIEW', 'SENT_FOR_APPROVAL'].includes(entry.action));
    const rejectedEntry = latestFirst.find((entry) => entry.action === 'REJECTED');
    const attachments = Array.isArray(request.payload?.attachments) ? request.payload.attachments : [];
    const company = branding.company || {};
    const companyName = branding.companyName || 'Pragmatic Engineers';
    const logoUrl = branding.logoUrl && branding.logoUrl !== NEUTRAL_LOGO_DATA_URI ? branding.logoUrl : '';
    const signatureDate = (entry) => (entry?.at ? formatDateOnly(entry.at) : '');
    return (
      <>
        <div className="cpr-doc-actions no-print">
          <Link className="button-secondary" to="/store/consumables/requests">Back to Requests</Link>
          {canEditRequest(request) && (
            <Link className="button-secondary" to={`/store/consumables/requests/${request.id}/edit`}>Edit</Link>
          )}
          <button type="button" className="button-secondary" onClick={() => window.print()}>Print</button>
          <button type="button" className="button-secondary" disabled={busy}
            onClick={() => downloadPurchaseRequestPdf(request)}>Download PDF</button>
          <button type="button" className="button-secondary" onClick={() => sharePurchaseRequest(request)}>Share</button>
          {renderWorkflowActions(request)}
          {request.status === 'DRAFT' && !canModifyRequestUi(request) && <StatusPill status={request.status} />}
        </div>
        {shareMessage && <div className="consumables-success no-print" role="status">{shareMessage}</div>}
        <article className="cpr-document" id="cpr-document-sheet">
          <header className="cpr-doc-header">
            {logoUrl && <img src={logoUrl} alt="" className="cpr-doc-logo" />}
            <div className="cpr-doc-company">
              <h2>{companyName}</h2>
              {company.address && <p>{company.address}</p>}
              {([company.phone, company.email].filter(Boolean).length > 0) && (
                <p>{[company.phone, company.email].filter(Boolean).join(' · ')}</p>
              )}
            </div>
            <div className="cpr-doc-title">
              <h3>Consumables Purchase Requisition</h3>
              <StatusPill status={request.status} />
            </div>
          </header>

          <div className="cpr-doc-meta">
            <div><span>Request Number</span><strong>{request.request_number}</strong></div>
            <div><span>Request Date</span><strong>{formatDateOnly(request.request_date)}</strong></div>
            <div><span>Requested By</span><strong>{requesterLabel(request)}</strong></div>
            <div><span>Department</span><strong>{request.department || '—'}</strong></div>
            <div><span>Priority</span><strong>{String(request.priority || 'NORMAL').replace('_', ' ')}</strong></div>
            <div><span>Approval Status</span><strong>{statusMeta(request.status).label}</strong></div>
          </div>

          <div className="table-responsive cpr-doc-table-wrap">
            <table className="cpr-doc-table">
              <thead><tr>
                <th>Sl. No.</th><th>Item Code</th><th>Item Name / Description</th><th>Required Quantity</th><th>Unit</th><th>Required Date</th><th>Ordered Qty</th><th>Received Qty</th>
              </tr></thead>
              <tbody>
                {(request.items || []).map((item, index) => (
                  <tr key={item.id || index}>
                    <td>{index + 1}</td>
                    <td>{item.itemCode}</td>
                    <td>{itemNameOf(item)}</td>
                    <td className="inventory-qty">{formatQty(item.quantity)}</td>
                    <td>{item.unit}</td>
                    <td>{item.requiredDate ? formatDateOnly(item.requiredDate) : '—'}</td>
                    <td className="inventory-qty">{formatQty(item.orderedQty)}</td>
                    <td className="inventory-qty">{formatQty(item.receivedQty)}</td>
                  </tr>
                ))}
                {(request.items || []).length === 0 && (
                  <tr><td colSpan="8">No items on this request.</td></tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="cpr-doc-blocks">
            <div>
              <h4>Reason for Request</h4>
              <p>{request.purpose || '—'}</p>
            </div>
            <div>
              <h4>Purpose / Remarks</h4>
              <p>{request.remarks || '—'}</p>
            </div>
            {attachments.length > 0 && (
              <div>
                <h4>Supporting Documents</h4>
                <ul className="cpr-doc-attachments">
                  {attachments.map((attachment) => (
                    <li key={attachment.id || attachment.fileId}>
                      <span>{attachment.fileName}</span>
                      <button type="button" className="button-secondary button-small no-print"
                        onClick={() => downloadConsumablesRequestAttachment(request.id, attachment).catch((downloadError) => setError(downloadError.message))}>Download</button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <section className="cpr-doc-approval">
            <h4>Approval Details</h4>
            <div className="cpr-doc-meta cpr-doc-meta-compact">
              <div><span>Prepared By</span><strong>{requesterLabel(request)}{request.created_at ? ` · ${formatDateOnly(request.created_at)}` : ''}</strong></div>
              <div><span>Store Review</span><strong>{reviewedEntry ? `${reviewedEntry.by || '—'}${signatureDate(reviewedEntry) ? ` · ${signatureDate(reviewedEntry)}` : ''}` : '—'}</strong></div>
              <div><span>Approved By</span><strong>{request.payload?.approvedBy || approvedEntry?.by || '—'}{signatureDate(approvedEntry) ? ` · ${signatureDate(approvedEntry)}` : ''}</strong></div>
              {rejectedEntry && (
                <div><span>Rejected By</span><strong>{`${request.payload?.rejectedBy || rejectedEntry.by || '—'} · ${request.payload?.rejectionReason || rejectedEntry.remarks || ''}`}</strong></div>
              )}
              {(request.payload?.indentNumbers || []).length > 0 && (
                <div><span>Purchase Indent(s)</span><strong>{(request.payload?.indentNumbers || []).join(', ')}</strong></div>
              )}
            </div>
            {history.length > 0 ? (
              <table className="cpr-doc-table cpr-history-table">
                <thead><tr><th>Action</th><th>By</th><th>Date</th><th>Remarks</th></tr></thead>
                <tbody>
                  {history.map((entry, index) => (
                    <tr key={`${entry.action}-${index}`}>
                      <td>{HISTORY_ACTION_LABELS[entry.action] || String(entry.action || '—').replace(/_/g, ' ')}</td>
                      <td>{entry.by || entry.byId || '—'}</td>
                      <td>{entry.at ? formatDate(entry.at) : '—'}</td>
                      <td>{entry.remarks || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="consumables-cell-meta">No approval history is recorded for this request yet.</p>
            )}
            {(request.payload?.approvalRemarks || request.payload?.rejectionReason) && (
              <p><strong>Approval remarks:</strong> {request.payload?.approvalRemarks || request.payload?.rejectionReason}</p>
            )}
          </section>

          <footer className="cpr-doc-signatures">
            <div><span>Prepared By</span><strong>{requesterLabel(request)}</strong></div>
            <div><span>Store Review</span><strong>{reviewedEntry?.by || '—'}</strong></div>
            <div><span>Approved By</span><strong>{request.payload?.approvedBy || approvedEntry?.by || '—'}</strong></div>
          </footer>
        </article>
      </>
    );
  };

  const renderInward = () => (
    <ConsumablesInwardForm onPosted={() => load()} />
  );

  const renderInwardPost = () => (
    <ConsumablesInwardForm onPosted={() => load()} />
  );

  const renderOutward = () => (
    <>
      {outwardIssueOpen && (
        <ConsumablesOutwardForm
          stock={data.stock}
          employees={employees}
          departments={employeeDepartments}
          onCancel={() => setOutwardIssueOpen(false)}
          onPosted={() => Promise.all([load(), loadOutwards(), loadMaterialRequests()])}
        />
      )}
      <section className="consumables-section">
        <div className="consumables-section-header"><div><h2>Production Consumables Requests Awaiting Approval</h2><p>Approval creates an employee linked Material Outward record and releases the stock reservation.</p></div></div>
        {materialRequests.filter((row) => row.status === 'SUBMITTED').length === 0
          ? <EmptyState>No Consumables requests are awaiting approval.</EmptyState>
          : <div className="table-responsive"><table><thead><tr><th>Request</th><th>Employee</th><th>Department</th><th>Purpose</th><th>Items</th><th>Action</th></tr></thead><tbody>
            {materialRequests.filter((row) => row.status === 'SUBMITTED').map((row) => <tr key={row.request_id}>
              <td>{row.request_number}</td><td>{row.employee_name} ({row.employee_id})</td><td>{row.department}</td><td>{row.purpose}</td>
              <td>{(row.items || []).map((item) => `${item.itemCode}: ${item.quantity}`).join(', ')}</td>
              <td><button className="button-primary button-small" type="button" disabled={busy} onClick={() => void handleMaterialRequest(row.request_id, 'approve')}>Approve &amp; Issue</button>{' '}
                <button className="button-secondary button-small" type="button" disabled={busy} onClick={() => void handleMaterialRequest(row.request_id, 'reject')}>Reject</button></td>
            </tr>)}
          </tbody></table></div>}
      </section>
      <ConsumablesOutwardRegister outwards={outwards} />
    </>
  );


  const renderAdjustments = () => {
    const selected=data.stock.find((item)=>item.item_code===adjust.itemCode);
    const current=numeric(selected?.quantity),amount=numeric(adjust.quantity);
    const revised=adjust.direction==='OUT'?current-amount:current+amount;
    return (
    <>
      <section className="consumables-section">
        <div className="consumables-section-header"><div><h2>Stock Adjustment</h2><p>Increase or decrease a selected Consumables item.</p></div></div>
        <form className="consumables-form consumables-adjustment-form" onSubmit={postAdjustment}>
        <label>Part Number *<select required value={adjust.itemCode}
          onChange={(event) => setAdjust({ ...adjust, itemCode: event.target.value })}>
          <option value="">Select item</option>
          {data.stock.map((item) => <option key={item.item_code} value={item.item_code}>
            {item.part_number ? `${item.part_number} — ` : ''}
            {item.material_name} ({item.item_code}) · available {item.available_qty}
          </option>)}
        </select></label>
        <label>Material<input readOnly value={selected?.material||'—'}/></label>
        <label>Current Quantity<input readOnly value={selected?current.toLocaleString(undefined,{maximumFractionDigits:4}):'—'}/></label>
        <label>Adjustment Type *<select value={adjust.direction}
          onChange={(event) => setAdjust({ ...adjust, direction: event.target.value })}>
          <option value="IN">Increase</option><option value="OUT">Decrease</option>
        </select></label>
        <label>Adjustment Quantity *<input type="number" min="0.0001" step="0.0001" required value={adjust.quantity}
          onChange={(event) => setAdjust({ ...adjust, quantity: event.target.value })} /></label>
        <label>Revised Quantity<input readOnly value={selected?revised.toLocaleString(undefined,{maximumFractionDigits:4}):'—'}/></label>
        <label>Current Reorder Level<input readOnly value={selected?numeric(selected.reorder_level).toLocaleString(undefined,{maximumFractionDigits:4}):'—'}/></label>
        <label>Reorder Level / Minimum Stock Level<input type="number" min="0" step="0.0001" inputMode="decimal" placeholder="e.g. 10" value={reorderLevelInput}
          onChange={(event) => setReorderLevelInput(event.target.value)} /></label>
        <label>Adjusted By<input readOnly value={auth?.employeeName||auth?.username||auth?.name||auth?.email||'—'}/></label>
        <label>Date and Time<input readOnly value={new Date().toLocaleString()}/></label>
        <label className="consumables-form-wide">Reason *<input required value={adjust.reason}
          onChange={(event) => setAdjust({ ...adjust, reason: event.target.value })} /></label>
        <div className="consumables-form-actions"><button className="button-primary" disabled={busy}>Post Adjustment</button><button type="button" className="button-secondary" disabled={thresholdBusy || !adjust.itemCode} onClick={() => void saveReorderLevel()}>{(thresholdBusy) && <ButtonLoader dark />}{(thresholdBusy) && <ButtonLoader />}{thresholdBusy ? 'Saving' : 'Save Reorder Level'}</button></div>
        {thresholdMessage && <div className="consumables-success consumables-form-wide" role="status">{thresholdMessage}</div>}
        </form>
      </section>
      <section className="consumables-section">
        <div className="consumables-section-header"><div><h2>Adjustment History</h2><p>Posted Consumables stock adjustments.</p></div></div>
        {data.movements.filter((row) => String(row.movement_type || '').startsWith('ADJUSTMENT')).length === 0
          ? <EmptyState>No Consumables adjustments are available.</EmptyState>
          : <div className="table-responsive"><table><thead><tr><th>Date</th><th>Type</th><th>Item</th><th>Quantity</th><th>Balance</th><th>Reason</th></tr></thead>
            <tbody>{data.movements.filter((row) => String(row.movement_type || '').startsWith('ADJUSTMENT')).map((row) =>
              <tr key={row.id}><td>{formatDate(row.created_at)}</td><td>{row.movement_type}</td><td>{row.item_code}</td>
                <td>{row.quantity}</td><td>{row.balance_after}</td><td>{row.reason || '—'}</td></tr>)}</tbody></table></div>}
      </section>
    </>
    );
  };

  const renderReorder = () => (
    <section className="consumables-section">
      <div className="consumables-section-header"><div><h2>Low Stock and Reorder Alerts</h2><p>Uncovered stock requirements and suggested reorder quantities.</p></div></div>
      {reorder.length === 0
        ? <EmptyState>No active low-stock reorder alerts.</EmptyState>
        : <div className="table-responsive"><table><thead><tr>
          <th>Item</th><th>Available</th><th>Minimum</th><th>Reorder Level</th><th>Shortage</th><th>Open Requests</th><th>Outstanding Procurement</th><th>Suggested</th><th>Action</th>
        </tr></thead><tbody>{reorder.map((row) => (
          <tr key={row.item_code}>
            <td><strong>{row.material_name}</strong><span className="consumables-cell-meta">{row.item_code}</span></td>
            <td>{row.available}</td><td>{row.minimum}</td><td>{row.reorder_level}</td><td>{row.uncovered_shortage}</td>
            <td>{row.open_request_count} · {row.open_requested_quantity}</td>
            <td>Indent {row.indent_outstanding_quantity} · PO {row.po_outstanding_quantity}</td>
            <td>{row.suggested}</td>
            <td><button className="button-secondary button-small" disabled={busy || Number(row.suggested) <= 0}
              onClick={() => createReorderRequest(row)}>Raise reorder request</button></td>
          </tr>
        ))}</tbody></table></div>}
    </section>
  );

  const renderMovements = () => (
    <section className="consumables-section">
      <div className="consumables-section-header"><div><h2>Stock Movement History</h2><p>Authoritative Consumables stock transactions.</p></div></div>
      <div className="consumables-filterbar">
        <input type="search" value={movementSearch} onChange={(event) => setMovementSearch(event.target.value)}
          placeholder="Search movement, item, employee or reference" aria-label="Search stock movements" />
      </div>
      {filteredMovements.length === 0
        ? <EmptyState>No Consumables stock movements are available.</EmptyState>
        : <div className="table-responsive"><table><thead><tr>
          <th>Date &amp; Time</th><th>Transaction Type</th><th>Item</th><th>Quantity</th><th>Balance</th><th>Recipient</th><th>Department</th><th>Given By</th><th>Reference</th>
        </tr></thead><tbody>{filteredMovements.map((row) => (
          <tr key={row.id}>
            <td>{formatDate(row.created_at)}</td><td><span className={statusClass(row.movement_type)}>{row.movement_type}</span></td>
            <td>{row.item_code}</td><td>{row.quantity}</td><td>{row.balance_after}</td>
            <td>{row.employee_name || '—'}</td><td>{row.department || '—'}</td><td>{row.payload?.givenByName || row.actor_id || '—'}</td><td>{row.reference || '—'}</td>
          </tr>
        ))}</tbody></table></div>}
    </section>
  );

  const renderSection = () => {
    if (section === 'inventory') return renderInventory();
    if (section === 'raise-request' || section === 'request-edit') return renderRaiseRequest();
    if (section === 'requests') return renderRequests();
    if (section === 'request-detail') return renderRequestDetail();
    if (section === 'inward') return renderInward();
    if (section === 'inward-post') return renderInwardPost();
    if (section === 'outward') return renderOutward();
    if (section === 'adjustments') return renderAdjustments();
    if (section === 'reorder-alerts') return renderReorder();
    if (section === 'movements') return renderMovements();
    return <EmptyState>This Consumables Store section is not available.</EmptyState>;
  };

  return (
    <section className="page-section store-module-page consumables-store-page">
      <div className="page-header">
        <div><p className="page-eyebrow">Store · Consumables Store</p><h1>{pageTitle}</h1>
          {section !== 'inventory' && <p>Consumables inventory, requests, receipts, issues and stock activity from existing APIs.</p>}</div>
        {section === 'requests' && (isAdmin() || hasPermission('purchase_request.create')) && (
          <Link className="button-primary cpr-raise-button" to="/store/consumables/raise-request">+ Raise Purchase Request</Link>
        )}
        {section === 'outward' && (
          <button
            type="button"
            className="button-primary cpr-raise-button"
            onClick={() => setOutwardIssueOpen((open) => !open)}
          >
            + Issue Material to Employee
          </button>
        )}
      </div>
      {error && <div className="form-error" role="alert">{error}</div>}
      {section !== 'request-detail' && (
        <div className="consumables-summary-strip">
          <span><strong>{data.stock.length}</strong> Items</span>
          <span><strong>{lowStockCount}</strong> Low stock</span>
          <span><strong>{data.requests.length}</strong> Requests</span>
          <span><strong>{data.movements.length}</strong> Movements</span>
        </div>
      )}
      {renderSection()}
    </section>
  );
};

export default ConsumablesStorePage;

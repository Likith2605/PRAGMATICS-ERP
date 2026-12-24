import { useMemo, useState, useEffect, useRef, useCallback } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { FileText, Pencil } from 'lucide-react';
import NotificationsPanel from '../components/NotificationsPanel.jsx';
import RecordSearchBar from '../components/RecordSearchBar.jsx';
import { filterMaterialRecords } from '../utils/historySearch.js';
import { hasPermission } from '../utils/permissions.js';
import {
  getPOByRef,
  getPOProgress,
  createMaterialReceipt,
  updateMaterialReceipt,
  getRejectionReports,
  getRejectionReport,
  getDebitNoteSummaryForRejection,
  getDebitNoteContext,
  hydrateDebitNoteAuthority,
  forwardRejectionToPurchase,
  sendRejectionToVendor,
  getQualityCheck,
  getQualityCheckForReceipt,
  getUnlinkedQualityCheckForPO,
  getDebitNotesForReceipt,
  postApprovedMaterialToInventory} from '../utils/workflowService.js';
import { saveWorkflowDocument, openWorkflowDocument } from '../utils/workflowFiles.js';
import { generateMaterialReceiptPDF } from '../services/pdfGenerator.js';
import { createVendorDeliveryRecordApi, deleteMaterialReceiptApi, listMaterialReceiptQualityChecksApi, listMaterialReceiptsApi } from '../services/materialReceiptApi.js';
import { ensureQualityCheckReport } from '../services/qualityCheckReportService.js';
import { getPurchaseOrder, listPurchaseOrders } from '../services/procurementIntakeApi.js';
import { listInventoryItems } from '../services/inventoryApi.js';
import { flushErpStateSync } from '../services/erpStateSync.js';
import { listModuleRecords } from '../services/moduleRecordsApi.js';
import { buildMaterialReceiptRejectionReports } from '../utils/rejectionReportView.js';
import { buildReplacementOptions, getReceiptTypeOptions } from '../utils/replacementEligibility.js';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const badgeClass = (status) => `status-badge st-${String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
const num = (v) => Number(v) || 0;
const debitNoteLabels = (numbers = []) =>
  numbers.map(({ debitNoteNumber, status }) => `${debitNoteNumber} (${status})`);

/** Strip technical identifiers that appear in material names from DB. */
const cleanMaterialName = (name) => {
  if (!name) return '';
  const cleaned = String(name)
    .replace(/\s*xhm\b/gi, '')        // remove "xhm"
    .replace(/\s+Req:\s*\S+/gi, '')   // remove "Req: <number>"
    .replace(/\s+Line:\s*\d+/gi, '')  // remove "Line: <number>"
    .replace(/\s+Indent:\s*\S+/gi, '')// remove "Indent: <value>"
    .replace(/^\s+|\s+$/g, '');       // trim leading/trailing spaces
  return cleaned || '';
};
const createVendorDeliveryToken = () =>
  `vendor-delivery:${Date.now()}:${Math.random().toString(36).slice(2, 12)}`;

/** Purchase Order PDF that Purchase sent to the Store Department on save. */
const poDocumentsFor = (po) => {
  const docs = po?.payload?.poDocuments || po?.poDocuments;
  return Array.isArray(docs) ? docs : [];
};

const openLatestPODocument = async (poNumber, onError) => {
  try {
    const currentPO = await getPurchaseOrder(poNumber);
    const document = poDocumentsFor(currentPO)[0];
    if (!document) throw new Error(`No current Purchase Order PDF is available for ${poNumber}.`);
    await openWorkflowDocument(document, onError);
  } catch (error) {
    if (typeof onError === 'function') onError(error);
    else console.error(`Unable to open the current Purchase Order PDF for ${poNumber}`, error);
  }
};

/**
 * Line rows for the receipt form in edit mode: the receipt's own quantities are
 * shown against the PO progress *without* this receipt, so "Previously Received"
 * and "Balance" describe the state the pending save will produce. Quantity caps
 * follow the same sources as a new receipt (rejection report → inspection → PO
 * pending), with this receipt's own booking counted back in where the report
 * already includes it.
 */
const buildEditLines = (rec, projectedSource = null) => {
  const prog = getPOProgress(rec.poNumber, { excludeReceipt: rec.receiptNumber });
  const qcRec = getQualityCheckForReceipt(rec.receiptNumber);
  const report = projectedSource || (rec.rejectionNumber ? getRejectionReport(rec.rejectionNumber) : null);
  const match = (rows, it) =>
    (rows || []).find(
      (i) =>
        (it.replacementForReceiptLineNumber &&
          Number(i.receiptLineNumber) === Number(it.replacementForReceiptLineNumber)) ||
        (it.materialCode && String(i.materialCode || '').toLowerCase() === String(it.materialCode).toLowerCase()) ||
        (!it.materialCode && i.materialName === it.materialName)
    );
  return (rec.items || []).map((it) => {
    const pl = match(Array.isArray(prog?.lines) ? prog.lines : [], it);
    const qcLine = qcRec ? match(qcRec.items, it) : null;
    const reportLine = report ? match(report.items, it) : null;
    const own = num(it.receivedQty);
    const outstanding = reportLine
      ? Math.max(0, num(reportLine.rejectedQty) - num(reportLine.replacementQty)) + own
      : 0;
    const receivedAlready = reportLine
      ? projectedSource ? num(reportLine.replacementQty) : Math.max(0, num(reportLine.replacementQty) - own)
      : pl ? num(pl.originalArrivedQty) : 0;
    const pendingQty = pl ? num(pl.pendingQty) : Math.max(0, num(it.orderedQty) - own);
    const cap = report ? outstanding : qcLine ? num(qcLine.acceptedQty) : pendingQty;
    return {
      materialCode: it.materialCode || '',
      materialName: it.materialName || '',
      unit: it.unit || 'Nos',
      orderedQty: num(it.orderedQty) || (pl ? num(pl.orderedQty) : 0),
      receivedAlready,
      pendingQty,
      outstandingRejected: outstanding,
      rejectedQty: num(reportLine?.rejectedQty),
      replacementReceivedAlready: receivedAlready,
      replacementAcceptedAlready: num(reportLine?.replacementAcceptedQty),
      replacementForReceiptLineNumber: reportLine?.receiptLineNumber || it.replacementForReceiptLineNumber || 0,
      maxQty: Math.max(cap, own),
      receivedQty: String(own),
      batchNumber: it.batchNumber || '',
      internalBatchId: it.internalBatchId || qcLine?.internalBatchId || reportLine?.internalBatchId || '',
      lotNumber: it.lotNumber || '',
      mfgDate: it.mfgDate || '',
      expiryDate: it.expiryDate || '',
      remarks: it.remarks || ''
    };
  });
};

const MaterialReceiptsPage = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [tab, setTab] = useState('receipts');
  const [openReceipt, setOpenReceipt] = useState(location.state?.openReceipt || null);
  const [creating, setCreating] = useState(false);
  const [editingReceipt, setEditingReceipt] = useState(null);
  const [initialPO, setInitialPO] = useState(location.state?.newReceiptFor || '');
  const [message, setMessage] = useState(null);
  const [tick, setTick] = useState(0);
  const [serverReceipts, setServerReceipts] = useState([]);
  const [serverReceiptQCs, setServerReceiptQCs] = useState([]);
  const [serverRejectionReports, setServerRejectionReports] = useState([]);
  const [rejectionDataLoading, setRejectionDataLoading] = useState(true);
  const [rejectionReportsError, setRejectionReportsError] = useState('');
  const [qcLoadError, setQcLoadError] = useState('');
  const [serverPOs, setServerPOs] = useState([]);
  const [inventoryItems, setInventoryItems] = useState([]);
  const [inventoryLoadError, setInventoryLoadError] = useState('');
  const [poLoadError, setPoLoadError] = useState('');
  const [receiptsError, setReceiptsError] = useState('');
  const [debitNoteLoadError, setDebitNoteLoadError] = useState('');
  const [receiptsLoading, setReceiptsLoading] = useState(true);
  const [receiptSearch, setReceiptSearch] = useState('');
  const [awaitingSearch, setAwaitingSearch] = useState('');
  const [rejectionSearch, setRejectionSearch] = useState('');
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    let active = true;
    listInventoryItems()
      .then((rows) => { if (active) { setInventoryItems(rows); setInventoryLoadError(''); } })
      .catch((error) => { if (active) { setInventoryItems([]); setInventoryLoadError(error.message || 'Inventory could not be loaded.'); } });
    return () => { active = false; };
  }, []);

  // Notification / dashboard deep links carry ?po= (open the receipt form for
  // that PO) or ?receipt= (open a recorded receipt). Applied once, then cleared
  // so a reload or "back" does not replay them.
  useEffect(() => {
    const po = searchParams.get('po');
    const rec = searchParams.get('receipt');
    if (!po && !rec) return;
    if (po) {
      setTab('receipts');
      setOpenReceipt(null);
      setInitialPO(po);
      setCreating(true);
    } else {
      setTab('receipts');
      setCreating(false);
      setOpenReceipt(rec);
    }
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Deep links (Purchase Order / Store / Purchase Indents → "record delivery") arrive as
  // route state. Re-apply on every navigation so the form pre-fills even when the user is
  // already on this page.
  useEffect(() => {
    const s = location.state;
    if (!s) return;
    if (s.newReceiptFor) {
      setTab('receipts');
      setOpenReceipt(null);
      setInitialPO(s.newReceiptFor);
      setCreating(true);
    } else if (s.openReceipt) {
      setTab('receipts');
      setCreating(false);
      setOpenReceipt(s.openReceipt);
    }
  }, [location.state]);

  const refreshReceipts = async () => {
    setReceiptsLoading(true);
    try {
      const [records, orders] = await Promise.all([listMaterialReceiptsApi(), listPurchaseOrders({ storeType: 'REGULAR_STORE' })]);
      setServerReceipts(records);
      setServerPOs(orders);
      setPoLoadError('');
      setReceiptsError('');
      return records;
    } catch (error) {
      setServerReceipts([]);
      setReceiptsError(`Material Receipts could not be loaded from PostgreSQL: ${error.message}`);
      throw error;
    } finally { setReceiptsLoading(false); }
  };
  useEffect(() => { refreshReceipts().catch(() => {}); }, []);
  const refreshRejectionData = useCallback(async () => {
    setRejectionDataLoading(true);
    const [checksResult, reportsResult] = await Promise.allSettled([
      listMaterialReceiptQualityChecksApi(),
      listModuleRecords('rejectionReports')
    ]);

    if (checksResult.status === 'fulfilled') {
      setServerReceiptQCs(checksResult.value);
      setQcLoadError('');
    } else {
      setServerReceiptQCs([]);
      setQcLoadError(checksResult.reason?.message || 'Quality Checks could not be loaded from PostgreSQL.');
    }

    if (reportsResult.status === 'fulfilled') {
      setServerRejectionReports(reportsResult.value);
      setRejectionReportsError('');
    } else {
      setServerRejectionReports([]);
      setRejectionReportsError(reportsResult.reason?.message || 'Rejection Reports could not be loaded from PostgreSQL.');
    }
    setRejectionDataLoading(false);
    return {
      qualityChecks: checksResult.status === 'fulfilled' ? checksResult.value : null,
      reports: reportsResult.status === 'fulfilled' ? reportsResult.value : null
    };
  }, []);
  const refreshReplacementData = async () => {
    const [receipts, rejectionData] = await Promise.all([refreshReceipts(), refreshRejectionData()]);
    if (!rejectionData.qualityChecks || !rejectionData.reports) {
      throw new Error('Latest replacement eligibility could not be loaded from PostgreSQL.');
    }
    return { receipts, ...rejectionData };
  };
  useEffect(() => { refreshRejectionData(); }, [refreshRejectionData]);
  useEffect(() => {
    const refreshVisibleData = () => {
      refreshReceipts().catch(() => {});
      refreshRejectionData();
    };
    window.addEventListener('focus', refreshVisibleData);
    const interval = tab === 'rejections'
      ? window.setInterval(refreshVisibleData, 60000)
      : null;
    return () => {
      window.removeEventListener('focus', refreshVisibleData);
      if (interval) window.clearInterval(interval);
    };
  }, [tab, refreshRejectionData]);
  useEffect(() => {
    let active = true;
    const handleDebitNoteAuthorityUpdated = () => {
      setDebitNoteLoadError('');
      setTick((current) => current + 1);
    };
    window.addEventListener('debit-note-authority-updated', handleDebitNoteAuthorityUpdated);
    hydrateDebitNoteAuthority().catch((error) => {
      if (active) {
        setDebitNoteLoadError(error.message || 'Debit Note relationships could not be refreshed.');
      }
    });
    return () => {
      active = false;
      window.removeEventListener('debit-note-authority-updated', handleDebitNoteAuthorityUpdated);
    };
  }, []);
  const receipts = useMemo(() => serverReceipts, [serverReceipts, tick]);
  const rejections = useMemo(
    () => buildMaterialReceiptRejectionReports({
      receipts: serverReceipts,
      qualityChecks: serverReceiptQCs,
      storedReports: serverRejectionReports
    }),
    [serverReceipts, serverReceiptQCs, serverRejectionReports]
  );
  const canCreate = hasPermission('receipt.create');
  const canViewRejections = hasPermission('rejection.view') || hasPermission('receipt.view');
  const isStoreUser = hasPermission('store.module') && !hasPermission('purchase.order');

  const flash = (type, text) => {
    setMessage({ type, text });
    setTick((t) => t + 1);
    setTimeout(() => setMessage(null), 7000);
  };

  /* Receipts and Purchase Orders are resolved only from PostgreSQL responses;
   * a failed API load is shown as an error, not silently replaced by a cache. */
  const receiptFromServer = (id) => serverReceipts.find((row) => String(row.receiptNumber) === String(id)) || null;
  const receipt = openReceipt
  ? typeof openReceipt === 'object'
    ? receiptFromServer(openReceipt.receiptNumber)
    : receiptFromServer(openReceipt)
  : null;

  // Purchase Orders still awaiting a material receipt (spec: pending > 0, not cancelled/closed)
  const awaitingPOs = useMemo(
    () =>
      serverPOs
        .map((po) => {
          const progress = po.progress && typeof po.progress === 'object' ? po.progress : null;
          if (!progress) return null;
          return {
            poNumber: po.reference,
            ...progress,
            projectId: progress.projectId || po.projectRef || po.payload?.payload?.poDetails?.projectId || po.payload?.poDetails?.projectId || '',
            soNumber: progress.soNumber || po.soRef || po.payload?.payload?.poDetails?.soNumber || po.payload?.poDetails?.soNumber || '',
            vendor: progress.vendor || po.vendor || '',
            dueDate: progress.dueDate || (po.dueDate && po.dueDate !== '-' ? po.dueDate : ''),
            poStatus: po.status,
            poDocuments: Array.isArray(po.payload?.poDocuments) ? po.payload.poDocuments : []
          };
        })
        .filter((p) => p && p.ordered > 0 && p.pending > 0 && p.poStatus !== 'Cancelled'),
    [serverPOs]
  );

  const createdPOs = useMemo(
    () => serverPOs.map((po) => ({ ...po, progress: po.progress && typeof po.progress === 'object' ? po.progress : null })),
    [serverPOs]
  );
  const searchedReceipts = filterMaterialRecords(receipts, receiptSearch, ['receiptNumber','poNumber','soNumber','vendor','invoiceNumber','receiptDate',(r) => r.receiptType || (r.isReplacement ? 'Replacement' : 'Original'),'qcStatus']);
  const searchedAwaitingPOs = filterMaterialRecords(awaitingPOs, awaitingSearch, ['poNumber','soNumber','vendor','dueDate','status']);
  const searchedRejections = filterMaterialRecords(rejections, rejectionSearch, ['rejectionNumber','poNumber','qcNumber','receiptNumber','vendor','rejectionDate','status']);

  const openPurchaseOrders = () => {
    if (isStoreUser) {
      setTab('purchaseOrders');
      setCreating(false);
      setEditingReceipt(null);
      setOpenReceipt(null);
      return;
    }
    navigate('/purchase-order');
  };

  return (
    <section className={`page-section${isStoreUser ? ' store-screen' : ''}`}>
      <div className="page-header">
        <div>
          <h1 className="page-title">Tax Invoice / Material Receipts</h1>
        </div>
        <div className="header-actions">
          <NotificationsPanel />
          <button className="button-secondary" onClick={openPurchaseOrders}>Purchase Orders</button>
        </div>
      </div>

      <div className="tab-nav">
        <button type="button" className={`tab-link ${tab === 'receipts' ? 'active' : ''}`} onClick={() => { setTab('receipts'); setCreating(false); setEditingReceipt(null); setOpenReceipt(null); }}>
          Material Receipts ({receipts.length})
        </button>
        <button type="button" className={`tab-link ${tab === 'awaiting' ? 'active' : ''}`} onClick={() => { setTab('awaiting'); setCreating(false); setEditingReceipt(null); setOpenReceipt(null); }}>
          POs Awaiting Material Receipt ({awaitingPOs.length})
        </button>
        {isStoreUser && (
          <button type="button" className={`tab-link ${tab === 'purchaseOrders' ? 'active' : ''}`} onClick={() => { setTab('purchaseOrders'); setCreating(false); setEditingReceipt(null); setOpenReceipt(null); }}>
            Created Purchase Orders ({createdPOs.length})
          </button>
        )}
        {canViewRejections && (
          <button type="button" className={`tab-link ${tab === 'rejections' ? 'active' : ''}`} onClick={() => {
            setTab('rejections');
            setEditingReceipt(null);
            setOpenReceipt(null);
            refreshReceipts().catch(() => {});
            refreshRejectionData();
          }}>
            Rejection Reports ({rejectionDataLoading ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : rejections.length})
          </button>
        )}
      </div>

      {receiptsLoading && <p role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p>}

      {message && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: '8px',
            marginBottom: '16px',
            fontWeight: 600,
            background: message.type === 'ok' ? '#dcfce7' : '#fee2e2',
            color: message.type === 'ok' ? '#166534' : '#b91c1c'
          }}
        >
          {message.text}
        </div>
      )}

      {tab === 'purchaseOrders' && isStoreUser && (
        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Created Purchase Orders ({createdPOs.length})</h3>
            <span className="muted-text">Purchase Orders issued by Purchase for Store receipt tracking.</span>
          </div>
          <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
            <table className="history-table">
              <thead>
                <tr>
                  <th>PO Date</th><th>PO Number</th><th>Supplier / Vendor</th><th>Project / SO Ref</th>
                  <th>Due Date</th><th>Total Value</th><th>Status</th><th>Ordered</th><th>Received</th><th>Balance</th><th>Action</th>
                </tr>
              </thead>
              <tbody>
                {createdPOs.length ? createdPOs.map((po) => {
                  const progress = po.progress;
                  const balance = Number(progress?.pending) || 0;
                  const canReceive = canCreate && balance > 0 && po.status !== 'Cancelled';
                  return (
                    <tr key={po.reference}>
                      <td>{po.date || '—'}</td>
                      <td><strong>{po.reference}</strong></td>
                      <td>{po.vendor || '—'}</td>
                      <td>{po.projectRef || progress?.projectId || '—'}{po.soRef ? ` / ${po.soRef}` : ''}</td>
                      <td>{po.dueDate || '—'}</td>
                      <td>{po.total || '—'}</td>
                      <td>
                        <span className={badgeClass(po.status || progress?.status)}>{po.status || progress?.status || '—'}</span>
                        {progress?.fulfillmentStatus && <div className="muted-text" style={{ marginTop: 4 }}>{progress.fulfillmentStatus}</div>}
                      </td>
                      <td>{progress?.ordered ?? '—'}</td>
                      <td>{progress?.received ?? '—'}</td>
                      <td>{progress ? balance : '—'}</td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {poDocumentsFor(po).map((document) => (
                            <button key={document.id} type="button" className="button-small" onClick={() => openLatestPODocument(po.reference, (error) => flash('err', error.message))}>PO PDF</button>
                          ))}
                          {canReceive && <button type="button" className="button-small button-primary" onClick={() => { setTab('receipts'); setInitialPO(po.reference); setCreating(true); setEditingReceipt(null); setOpenReceipt(null); }}>Record Receipt</button>}
                        </div>
                      </td>
                    </tr>
                  );
                }) : (
                  <tr><td colSpan={11} className="no-history-row">No Purchase Orders have been created yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'awaiting' && (
        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Purchase Orders Awaiting Material Receipt ({awaitingPOs.length})</h3>
            {canCreate && (
              <button className="button-primary" onClick={() => { setEditingReceipt(null); setCreating(true); }}>
                + New Tax Invoice / Material Receipt
              </button>
            )}
          </div>
          <RecordSearchBar value={awaitingSearch} onChange={setAwaitingSearch} placeholder="Search PO, SO, Vendor, Due Date, Status..." label="Search purchase orders awaiting receipt" />
          <p style={{ margin: '0 0 16px', color: '#4b5563', fontSize: '13.5px', lineHeight: '1.6' }}>
            Partial deliveries are allowed up to the original PO delivery balance. Replacement quantities are tracked against rejection reports and do not reduce that balance. Fulfillment status updates after inspection; inventory is only updated after Quality approval.
          </p>
          <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
            <table className="history-table">
              <thead>
                <tr>
                  <th>Project ID</th>
                  <th>PO No</th>
                  <th>Sales Order</th>
                  <th>Vendor</th>
                  <th>Due Date</th>
                  <th>Ordered</th>
                  <th>Received</th>
                  <th>QC Pending</th>
                  <th>Accepted</th>
                  <th>Rejected</th>
                  <th>Replacement</th>
                  <th>Balance</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {searchedAwaitingPOs.length > 0 ? (
                  searchedAwaitingPOs.map((p) => (
                    <tr key={p.poNumber}>
                      <td>{p.projectId || '—'}</td>
                      <td><strong>{p.poNumber}</strong></td>
                      <td>{p.soNumber || '—'}</td>
                      <td>{p.vendor || '—'}</td>
                      <td>{p.dueDate || '—'}</td>
                      <td style={{ fontWeight: 700, color: '#1d4ed8' }}>{p.ordered}</td>
                      <td style={{ fontWeight: 700, color: '#166534' }}>{p.received}</td>
                      <td>{p.qcPending}</td>
                      <td style={{ color: '#166534' }}>{p.creditedAccepted}</td>
                      <td style={{ color: p.rejected > 0 ? '#b91c1c' : '#9ca3af' }}>{p.rejected}</td>
                      <td style={{ color: p.pendingReplacement > 0 ? '#6b21a8' : '#9ca3af' }}>
                        {p.pendingReplacement > 0
                          ? `${p.replacementArrived} received · ${p.pendingReplacement} pending`
                          : '—'}
                      </td>
                      <td style={{ fontWeight: 700, color: p.pending > 0 ? '#92400e' : '#9ca3af' }}>{p.pending}</td>
                      <td>
                        <span className={badgeClass(p.status)}>{p.status}</span>
                        <div style={{ marginTop: 4, fontSize: 11, color: '#64748b' }}>
                          Fulfillment: {p.fulfillmentStatus}
                        </div>
                      </td>
                      <td>
                        {poDocumentsFor(p).map((d) => (
                          <button
                            key={d.id}
                            className="button-small"
                            style={{ color: '#1d4ed8', borderColor: '#bfdbfe', display: 'block', marginBottom: 4 }}
                            onClick={() => openLatestPODocument(p.poNumber, (error) => flash('err', error.message))}
                            title={`Open the current Purchase Order PDF — ${d.name}`}
                          >
                            <FileText size={14} aria-hidden="true" /> PO PDF
                          </button>
                        ))}
                        {canCreate && (
                          <button
                            className="button-small"
                            style={{ color: '#16a34a', borderColor: '#bbf7d0' }}
                            onClick={() => { setTab('receipts'); setEditingReceipt(null); setInitialPO(p.poNumber); setCreating(true); }}
                          >
                            Create Tax Invoice / Material Receipt
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={10} className="no-history-row">
                      {awaitingPOs.length ? 'No purchase orders match your search.' : 'No Purchase Orders are awaiting delivery. Every PO with ordered material has been fully received and closed.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {receiptsError && <div className="alert alert-error" role="alert">{receiptsError}</div>}
      {poLoadError && <div className="alert alert-error" role="alert">{poLoadError}</div>}
      {inventoryLoadError && <div className="alert alert-error" role="alert">Inventory items could not be loaded from PostgreSQL: {inventoryLoadError}</div>}
      {tab === 'receipts' &&
        (creating ? (
          <ReceiptForm
            key={editingReceipt ? `edit-${editingReceipt}` : `po-${initialPO}`}
            initialPO={initialPO}
            editing={editingReceipt ? receiptFromServer(editingReceipt) : null}
            replacementReports={rejections}
            receiptRecords={serverReceipts}
            qualityChecks={serverReceiptQCs}
            onRefreshReplacementData={refreshReplacementData}
            onDone={async (receiptNumber, result) => {
              let refreshError = null;
              try {
                await Promise.all([refreshReceipts(), refreshRejectionData()]);
              } catch (error) {
                refreshError = error;
              }
              const serverResponse = result?.serverResponse || {};
              if (serverResponse.record) {
                setServerReceipts((current) => [
                  serverResponse.record,
                  ...current.filter((row) => String(row.receiptNumber) !== String(receiptNumber))
                ]);
              }
              if (serverResponse.rejectionReport && !serverResponse.rejectionReport.readOnlyProjection) {
                setServerRejectionReports((current) => [
                  serverResponse.rejectionReport,
                  ...current.filter((row) => String(row.rejectionNumber) !== String(serverResponse.rejectionReport.rejectionNumber))
                ]);
              }
              if (serverResponse.qualityCheck?.qcNumber) {
                setServerReceiptQCs((current) => [
                  serverResponse.qualityCheck,
                  ...current.filter((row) => String(row.qcNumber) !== String(serverResponse.qualityCheck.qcNumber))
                ]);
              }
              const wasEditing = Boolean(editingReceipt);
              setCreating(false);
              setEditingReceipt(null);
              setOpenReceipt(receiptNumber);
              if (refreshError) {
                flash('err', `Receipt ${receiptNumber} was saved, but its latest server data could not be loaded: ${refreshError.message}`);
              } else {
                flash('ok', wasEditing ? `Receipt ${receiptNumber} updated.` : `Receipt ${receiptNumber} saved.`);
              }
            }}
            onCancel={() => { setCreating(false); setEditingReceipt(null); }}
            onError={(err) => flash('err', err.message)}
          />
        ) : receipt ? (
          <ReceiptDetail
            key={`${receipt.receiptNumber}-${tick}`}
            receipt={receipt}
            qcRecord={serverReceiptQCs.find((row) => String(row.receiptNumber) === String(receipt.receiptNumber)) || null}
            qcLoadError={qcLoadError}
            onBack={() => { setOpenReceipt(null); setTick((t) => t + 1); }}
            onEdit={(receiptNumber) => {
              setEditingReceipt(receiptNumber);
              setOpenReceipt(null);
              setCreating(true);
            }}
            onDelete={(receiptNumber) => {
              (async () => {
                try {
                  const current = receipts.find((row) => String(row.receiptNumber) === String(receiptNumber));
                  if (!current) throw new Error('Receipt is missing from the current PostgreSQL list. Refresh before deleting.');
                  await deleteMaterialReceiptApi(receiptNumber, current.version || current.recordVersion, 'Deleted by Store');
                  await refreshReceipts();
                  setOpenReceipt(null);
                  setTick((t) => t + 1);
                  flash('ok', `Receipt ${receiptNumber} deleted.`);
                } catch (err) { flash('err', err.message); }
              })();
            }}
            mode={openReceipt && typeof openReceipt === 'object' ? openReceipt.mode : 'view'}
            flash={flash}
            canCreate={canCreate}
            onReportUpdated={(updated) => setServerReceiptQCs((current) => [
              updated,
              ...current.filter((row) => String(row.qcNumber) !== String(updated.qcNumber))
            ])}
          />
        ) : (
          <div className="content-block">
            <div className="block-header">
              <h3 className="block-title">Receipts ({receipts.length})</h3>
              {canCreate && (
                <button className="button-primary" onClick={() => { setEditingReceipt(null); setCreating(true); }}>+ New Tax Invoice / Material Receipt</button>
              )}
            </div>
            <RecordSearchBar value={receiptSearch} onChange={setReceiptSearch} placeholder="Search receipt, PO, SO, vendor, invoice..." label="Search material receipts" />
            <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
              <table className="history-table">
                <thead>
                  <tr>
                    <th>Receipt No</th>
                    <th>Type</th>
                    <th>Date</th>
                    <th>PO No</th>
                    <th>SO</th>
                    <th>Vendor</th>
                    <th>Invoice No</th>
                    <th>Materials</th>
                    <th>Quality Status</th>
                    <th>Inventory Posted</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {searchedReceipts.length === 0 ? (
                    <tr><td colSpan="11" className="no-history-row">{receipts.length ? 'No material receipts match your search.' : 'No material receipts recorded yet.'}</td></tr>
                  ) : (
                    searchedReceipts.map((r) => (
                      <tr key={r.receiptNumber}>
                        <td><strong>{r.receiptNumber}</strong></td>
                        <td>
                          {r.isReplacement ? (
                            <span className="status-badge st-replacement" title={`Replaces rejected quantity on ${r.rejectionNumber}`}>
                              Replacement
                            </span>
                          ) : (
                            <span className="status-badge st-received">Original</span>
                          )}
                        </td>
                        <td>{r.receiptDate}</td>
                        <td>{r.poNumber}</td>
                        <td>{r.soNumber || '—'}</td>
                        <td>{r.vendor}</td>
                        <td>{r.invoiceNumber}</td>
                        <td>{r.items?.length || 0}</td>
                        <td><span className={badgeClass(r.qcStatus || 'Pending')}>{r.qcStatus || 'Pending Quality Check'}</span></td>
                        <td><span className={badgeClass(r.postedToInventory ? 'Posted' : 'Pending')}>{r.postedToInventory ? 'Posted' : 'Pending'}</span></td>
                        <td>
                          <button className="button-small button-secondary" onClick={() => setOpenReceipt({ receiptNumber: r.receiptNumber, mode: "view" })}>View</button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ))}

      {tab === 'rejections' && (
        <RejectionsTab
          flash={flash}
          tick={tick}
          debitNoteLoadError={debitNoteLoadError}
          reports={rejections}
          loading={receiptsLoading || rejectionDataLoading}
          loadErrors={[receiptsError, qcLoadError, rejectionReportsError].filter(Boolean)}
          onTick={() => {
            setTick((t) => t + 1);
            refreshRejectionData();
          }}
        />
      )}
    </section>
  );
};

/* ------------------------------- receipt form ------------------------------- */

export const ReceiptForm = ({
  onDone,
  onCancel,
  onError,
  initialPO = '',
  editing = null,
  mode = 'receipt',
  serverProgress = null,
  replacementReports = [],
  receiptRecords = [],
  qualityChecks = [],
  onRefreshReplacementData,
  onUploadStateChange
}) => {
  const editingProjection = editing?.replacementForQc
    ? buildReplacementOptions({
      reports: replacementReports,
      receipts: receiptRecords,
      qualityChecks,
      poNumber: editing.poNumber,
      excludeReceipt: editing.receiptNumber
    }).find((report) => String(report.qcNumber) === String(editing.replacementForQc)) || null
    : null;
  const [formPOs, setFormPOs] = useState([]);
  useEffect(() => {
    let active = true;
    listPurchaseOrders({ storeType: 'REGULAR_STORE' })
      .then((orders) => { if (active) setFormPOs(orders); })
      .catch(() => { if (active) setFormPOs([]); });
    return () => { active = false; };
  }, []);
  const pos = useMemo(
    () => formPOs.filter((p) => !['Cancelled'].includes(p.status)),
    [formPOs]
  );
  const [poNumber, setPoNumber] = useState(editing?.poNumber || '');
  const [invoiceNumber, setInvoiceNumber] = useState(editing?.invoiceNumber || '');
  const [invoiceDate, setInvoiceDate] = useState(editing?.invoiceDate || new Date().toISOString().slice(0, 10));
  const [dcNumber, setDcNumber] = useState(editing?.dcNumber || '');
  const [dcDate, setDcDate] = useState(editing?.dcDate || '');
  const [vehicleNumber, setVehicleNumber] = useState(editing?.vehicleNumber || '');
  const [deliveredBy, setDeliveredBy] = useState(editing?.deliveredBy || '');
  const [contactNumber, setContactNumber] = useState(editing?.contactNumber || '');
  const [transporter, setTransporter] = useState(editing?.transporter || '');
  const [remarks, setRemarks] = useState(editing?.remarks || '');
  const [lines, setLines] = useState(() => (editing ? buildEditLines(editing, editingProjection) : []));
  const [docs, setDocs] = useState(editing?.documents || []);
  const [uploading, setUploading] = useState(false);
  const [savingVendorRecord, setSavingVendorRecord] = useState(false);
  const [uploadError, setUploadError] = useState(null);
  const vendorDeliveryCreateToken = useRef(createVendorDeliveryToken());
  const vendorDeliverySubmitInFlight = useRef(false);
  const [linkedQc, setLinkedQc] = useState(() =>
    editing ? getQualityCheckForReceipt(editing.receiptNumber) : null
  );
  const [replacementFor, setReplacementFor] = useState(editing?.rejectionNumber || '');
  const [freshReplacementSources, setFreshReplacementSources] = useState(null);
  const [selectedReplacementOverride, setSelectedReplacementOverride] = useState(null);
  const [refreshingReplacement, setRefreshingReplacement] = useState(false);
  const [replacementRefreshError, setReplacementRefreshError] = useState('');
  const [replacementRefreshNotice, setReplacementRefreshNotice] = useState('');
  const replacementSelectionVersion = useRef(0);
  useEffect(() => {
    setFreshReplacementSources(null);
    setSelectedReplacementOverride(null);
  }, [replacementReports, receiptRecords, qualityChecks]);

  // While editing, the receipt's own quantities are excluded from the progress
  // so "Previously Received" / "Balance" describe the state after this save.
  const selectedServerProgress = formPOs.find((po) => String(po.reference) === String(poNumber))?.progress || null;
  const progress = mode === 'vendorRecord'
    ? serverProgress || selectedServerProgress
    : poNumber
      ? editing
        ? getPOProgress(poNumber, { excludeReceipt: editing.receiptNumber })
        : selectedServerProgress || getPOProgress(poNumber)
      : null;
  /* PO PDF sent to Store by Purchase when the Purchase Order was saved. */
  const selectedPORecord = formPOs.find((po) => String(po.reference) === String(poNumber));
  const poDocuments = poDocumentsFor(selectedPORecord);

  const currentReplacementReports = freshReplacementSources?.reports || replacementReports;
  const currentReceiptRecords = freshReplacementSources?.receipts || receiptRecords;
  const currentQualityChecks = freshReplacementSources?.qualityChecks || qualityChecks;
  /* Replacement eligibility comes from the same PostgreSQL receipts and QCs as the rejection-report projection. */
  const openRejections = poNumber
    ? buildReplacementOptions({
      reports: currentReplacementReports,
      receipts: currentReceiptRecords,
      qualityChecks: currentQualityChecks,
      poNumber,
      excludeReceipt: editing?.receiptNumber || ''
    })
    : [];
  const replacementOptionsForPO = (ref) => buildReplacementOptions({
    reports: currentReplacementReports,
    receipts: currentReceiptRecords,
    qualityChecks: currentQualityChecks,
    poNumber: ref,
    excludeReceipt: editing?.receiptNumber || ''
  });
  const replacementReport = replacementFor
    ? (selectedReplacementOverride?.rejectionNumber === replacementFor
      ? selectedReplacementOverride
      : openRejections.find((r) => r.rejectionNumber === replacementFor) || getRejectionReport(replacementFor))
    : null;
  const replacementDebitNotes = replacementReport
    ? getDebitNoteSummaryForRejection(replacementReport.rejectionNumber)
    : null;
  const isReplacement = Boolean(replacementReport);

  /** One row per PO material, with the cap that applies to the selected source. */
  const buildLines = (prog, qc, report) => {
    if (report) {
      return (report.items || [])
        .filter((line) => num(line.pendingReplacementQty) > 0)
        .map((line) => {
          const poLine = (prog?.lines || []).find(
            (item) => Number(item.poLineNumber) === Number(line.poLineNumber)
          ) || (prog?.lines || []).find(
            (item) => String(item.materialCode || '').toLowerCase() === String(line.materialCode || '').toLowerCase()
          );
          const pending = num(line.pendingReplacementQty);
          return {
            poLineNumber: Number(line.poLineNumber || poLine?.poLineNumber) || 0,
            purchaseOrderLineId: String(
              line.purchaseOrderLineId || poLine?.purchaseOrderLineId ||
              `${report.poNumber}:${Number(line.poLineNumber || poLine?.poLineNumber) || 0}`
            ),
            purchaseOrderId: report.poNumber,
            materialCode: line.materialCode || '',
            materialId: line.materialId || line.itemId || poLine?.materialId || line.materialCode || '',
            materialName: line.materialName || '',
            unit: line.unit || poLine?.unit || 'Nos',
            orderedQty: num(line.orderedQty) || num(poLine?.orderedQty),
            receivedAlready: num(line.replacementQty),
            pendingQty: pending,
            rejectedQty: num(line.rejectedQty),
            outstandingRejected: pending,
            replacementReceivedAlready: num(line.replacementQty),
            replacementAcceptedAlready: num(line.replacementAcceptedQty),
            replacementAwaitingQCQty: num(line.replacementAwaitingQCQty),
            replacementForReceiptLineNumber: Number(line.receiptLineNumber) || 0,
            originalReceiptLineNumber: Number(line.receiptLineNumber) || 0,
            originalReceiptNumber: report.receiptNumber,
            replacementForQcLineNumber: Number(line.qcLineNumber) || 0,
            qualityCheckMaterialLineId: line.qualityCheckLineId ||
              `${report.qcNumber}:${Number(line.qcLineNumber) || 0}`,
            originalReceiptLineId: `${report.receiptNumber}:${Number(line.receiptLineNumber) || 0}`,
            maxQty: pending,
            receivedQty: String(pending),
            batchNumber: line.batchNumber || '',
            internalBatchId: line.internalBatchId || '',
            lotNumber: line.lotNumber || '',
            mfgDate: '',
            expiryDate: '',
            remarks: ''
          };
        });
    }
    return (prog?.lines || [])
      .filter((line) => num(line.pendingQty) > 0)
      .map((l) => {
      const matchLine = (rows) =>
        (rows || []).find(
          (i) => Number(l.poLineNumber) > 0 && Number(i.poLineNumber) === Number(l.poLineNumber)
        ) || (rows || []).find(
          (i) =>
            (l.materialCode && String(i.materialCode || '').toLowerCase() === String(l.materialCode).toLowerCase()) ||
            (!l.materialCode && i.materialName === l.materialName)
        );
      const reportLine = report ? matchLine(report.items) : null;
      const outstanding = reportLine
        ? Math.max(0, num(reportLine.rejectedQty) - num(reportLine.replacementQty))
        : 0;
      const qcLine = qc ? matchLine(qc.items) : null;
      const passedQty = qcLine ? num(qcLine.acceptedQty) : 0;
      const maxQty = qc ? Math.min(num(l.pendingQty), passedQty) : num(l.pendingQty);
      return {
        poLineNumber: Number(l.poLineNumber) || 0,
        materialCode: l.materialCode,
        materialName: l.materialName,
        unit: l.unit,
        orderedQty: l.orderedQty,
        receivedAlready: reportLine ? num(reportLine.replacementQty) : num(l.originalReceivedQty ?? l.originalArrivedQty),
        pendingQty: l.pendingQty,
        outstandingRejected: outstanding,
        replacementReceivedAlready: reportLine ? num(reportLine.replacementQty) : 0,
        maxQty,
        receivedQty: report || qc ? (maxQty > 0 ? String(maxQty) : '') : '',
        // Carried forward from the inspection (or from the rejection report's
        // original delivery) so the store confirms rather than re-types it.
        batchNumber: qcLine?.batchNumber || reportLine?.batchNumber || '',
        lotNumber: qcLine?.lotNumber || reportLine?.lotNumber || '',
        mfgDate: '',
        expiryDate: '',
        remarks: ''
      };
      });
  };

  const selectPO = (ref) => {
    setPoNumber(ref);
    const prog = formPOs.find((po) => String(po.reference) === String(ref))?.progress || getPOProgress(ref);
    const replacementOptions = replacementOptionsForPO(ref);
    const hasOriginalOption = num(prog?.pending) > 0;
    const initialReplacement = !hasOriginalOption ? replacementOptions[0] : null;
    setFreshReplacementSources(null);
    setSelectedReplacementOverride(null);
    setReplacementRefreshError('');
    setReplacementRefreshNotice('');
    setReplacementFor(initialReplacement?.rejectionNumber || '');
    // A completed inspection on this PO still waiting for its tax invoice:
    // link the receipt to it and pre-fill the passed quantity.
    const qc = initialReplacement ? null : getUnlinkedQualityCheckForPO(ref);
    setLinkedQc(qc);
    setLines(buildLines(prog, qc, initialReplacement));
    if (initialReplacement) void selectReplacement(initialReplacement.rejectionNumber, ref, prog, false);
  };

  /** Switch between an original delivery and a replacement against a rejection. */
  const selectReplacement = async (
    rejectionNumber,
    selectedPO = poNumber,
    selectedProgress = progress,
    preserveExistingLines = true
  ) => {
    const selectionVersion = ++replacementSelectionVersion.current;
    setReplacementFor(rejectionNumber);
    setReplacementRefreshError('');
    setReplacementRefreshNotice('');
    if (!rejectionNumber) {
      setRefreshingReplacement(false);
      setSelectedReplacementOverride(null);
      const qc = getUnlinkedQualityCheckForPO(selectedPO);
      setLinkedQc(qc);
      setLines(buildLines(selectedProgress, qc, null));
      return;
    }

    let report = replacementOptionsForPO(selectedPO).find(
      (item) => item.rejectionNumber === rejectionNumber || item.qcNumber === rejectionNumber
    ) || getRejectionReport(rejectionNumber);
    if (onRefreshReplacementData) {
      setRefreshingReplacement(true);
      try {
        const latest = await onRefreshReplacementData();
        if (selectionVersion !== replacementSelectionVersion.current) return;
        setFreshReplacementSources(latest);
        const latestReport = buildReplacementOptions({
          reports: latest.reports,
          receipts: latest.receipts,
          qualityChecks: latest.qualityChecks,
          poNumber: selectedPO,
          excludeReceipt: editing?.receiptNumber || ''
        }).find((item) => item.rejectionNumber === rejectionNumber || item.qcNumber === rejectionNumber);
        if (!latestReport) {
          setReplacementFor('');
          setSelectedReplacementOverride(null);
          setLinkedQc(null);
          setReplacementRefreshError(`Replacement availability for ${rejectionNumber} changed in PostgreSQL; no outstanding quantity remains. Review the refreshed receipt options.`);
          return;
        }
        const refreshedLines = buildLines(selectedProgress, null, latestReport);
        const priorLines = preserveExistingLines ? lines : [];
        const nextLines = refreshedLines.map((line) => {
          const previous = priorLines.find((item) =>
            String(item.originalReceiptNumber || '') === String(line.originalReceiptNumber || '') &&
            Number(item.replacementForReceiptLineNumber) === Number(line.replacementForReceiptLineNumber)
          );
          return previous && previous.receivedQty !== ''
            ? { ...line, receivedQty: previous.receivedQty }
            : line;
        });
        const availabilityChanged = refreshedLines.some((line) => {
          const previous = priorLines.find((item) =>
            String(item.originalReceiptNumber || '') === String(line.originalReceiptNumber || '') &&
            Number(item.replacementForReceiptLineNumber) === Number(line.replacementForReceiptLineNumber)
          );
          return previous && Number(previous.maxQty) !== Number(line.maxQty);
        });
        setSelectedReplacementOverride(latestReport);
        setLinkedQc(null);
        setLines(nextLines);
        if (availabilityChanged) {
          setReplacementRefreshNotice('Replacement availability changed in PostgreSQL. Existing quantities were retained; review each row before saving.');
        }
        report = latestReport;
      } catch (error) {
        if (selectionVersion === replacementSelectionVersion.current) {
          setReplacementRefreshError(`Latest replacement eligibility could not be loaded from PostgreSQL: ${error.message}`);
        }
        return;
      } finally {
        if (selectionVersion === replacementSelectionVersion.current) setRefreshingReplacement(false);
      }
    }
    if (selectionVersion !== replacementSelectionVersion.current) return;
    if (!onRefreshReplacementData) setSelectedReplacementOverride(report);
    const qc = report ? null : getUnlinkedQualityCheckForPO(poNumber);
    setLinkedQc(qc);
    if (!onRefreshReplacementData) setLines(buildLines(selectedProgress, qc, report));
  };
  useEffect(() => {
    if (!initialPO || editing || replacementFor || poNumber !== initialPO) return;
    const serverProgress = formPOs.find((po) => String(po.reference) === String(initialPO))?.progress;
    if (!serverProgress?.lines?.length) return;
    const qc = getUnlinkedQualityCheckForPO(initialPO);
    setLinkedQc(qc);
    setLines(buildLines(serverProgress, qc, null));
  }, [formPOs, initialPO, editing, poNumber, replacementFor]);
  const receiptTypeOptions = getReceiptTypeOptions(
    editing && !editing.isReplacement ? Math.max(1, num(progress?.pending)) : num(progress?.pending),
    openRejections
  );
  const hasOriginalOption = receiptTypeOptions.some((option) => option.value === 'original');
  const firstReplacementOption = receiptTypeOptions.find((option) => option.type === 'replacement');
  const effectiveReceiptType = receiptTypeOptions.some((option) => option.value === replacementFor)
    ? replacementFor
    : hasOriginalOption
      ? 'original'
      : firstReplacementOption?.value || receiptTypeOptions[0]?.value || 'none';

  useEffect(() => {
    if (initialPO && !poNumber) selectPO(initialPO);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (editing || !poNumber || replacementFor || hasOriginalOption || !firstReplacementOption) return;
    selectReplacement(firstReplacementOption.value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, poNumber, replacementFor, hasOriginalOption, firstReplacementOption?.value]);

  const setLine = (idx, field, value) =>
    setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, [field]: value } : l)));

  const handleFiles = async (kind, fileList) => {
    setUploading(true);
    onUploadStateChange?.(true);
    setUploadError(null);
    try {
      const added = [];
      for (const file of Array.from(fileList || [])) {
        const meta = await saveWorkflowDocument(file);
        added.push({ ...meta, kind });
      }
      setDocs((prev) => [...prev, ...added]);
    } catch (err) {
      setUploadError({ status: err.status, message: err.message });
      if (mode !== 'vendorRecord') onError?.(err);
    } finally {
      setUploading(false);
      onUploadStateChange?.(false);
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    const savingVendorDeliveryRecord = mode === 'vendorRecord';
    if (savingVendorDeliveryRecord) {
      if (vendorDeliverySubmitInFlight.current) return;
      vendorDeliverySubmitInFlight.current = true;
      setSavingVendorRecord(true);
    }
    try {
      if (!savingVendorDeliveryRecord && refreshingReplacement) {
        throw new Error('Wait for the latest PostgreSQL replacement availability to finish loading.');
      }
      if (!savingVendorDeliveryRecord && replacementRefreshError) {
        throw new Error(replacementRefreshError);
      }
      if (editing) {
        const result = await updateMaterialReceipt(editing.receiptNumber, {
          invoiceNumber,
          invoiceDate,
          dcNumber,
          dcDate,
          vehicleNumber,
          deliveredBy,
          contactNumber,
          transporter,
          remarks,
          items: lines,
          documents: docs
        });
        await onDone(result.receipt.receiptNumber, result);
        return;
      }
      if (mode === 'vendorRecord') {
        if (!/^\d{10}$/.test(contactNumber)) throw new Error('Contact number must contain exactly 10 digits.');
        const result = await createVendorDeliveryRecordApi({
          poNumber,
          invoiceNumber,
          invoiceDate,
          dcNumber,
          dcDate,
          vehicleNumber,
          deliveredBy,
          contactNumber,
          transporter,
          remarks,
          documents: docs
        }, vendorDeliveryCreateToken.current);
        onDone(result.record);
        vendorDeliveryCreateToken.current = createVendorDeliveryToken();
        setInvoiceNumber('');
        setInvoiceDate(new Date().toISOString().slice(0, 10));
        setDcNumber('');
        setDcDate('');
        setVehicleNumber('');
        setDeliveredBy('');
        setContactNumber('');
        setTransporter('');
        setRemarks('');
        setDocs([]);
        return;
      }
      const result = await createMaterialReceipt({
        poNumber,
        invoiceNumber,
        invoiceDate,
        dcNumber,
        dcDate,
        vehicleNumber,
        deliveredBy,
        contactNumber,
        transporter,
        remarks,
        items: lines,
        documents: docs,
        linkedQcNumber: linkedQc ? linkedQc.qcNumber : '',
        replacementForRejection: replacementReport?.readOnlyProjection ? '' : replacementReport?.rejectionNumber || '',
        replacementForQc: replacementReport?.qcNumber || '',
        replacementSource: replacementReport
      });
      await onDone(result.receipt.receiptNumber, result);
    } catch (err) {
      onError(err);
    } finally {
      if (savingVendorDeliveryRecord) {
        vendorDeliverySubmitInFlight.current = false;
        setSavingVendorRecord(false);
      }
    }
  };

  return (
    <form className="quotation-form" onSubmit={submit}>
      {editing && (
        <div
          style={{
            padding: '12px 14px',
            borderRadius: '10px',
            marginBottom: '14px',
            background: '#eff6ff',
            border: '1px solid #bfdbfe',
            color: '#1e3a8a',
            fontSize: '13px',
            fontWeight: 600
          }}
        >
          <Pencil size={14} aria-hidden="true" /> Editing receipt {editing.receiptNumber} against PO {editing.poNumber} — the Purchase Order and
          receipt type cannot be changed. Invoice details, received quantity, Batch / Lot, dates and
          documents can be corrected until the material is added to inventory.
        </div>
      )}
      {refreshingReplacement && (
        <div role="status" aria-label="Loading" style={{ padding: '10px 12px', marginBottom: 12, border: '1px solid #bfdbfe', borderRadius: 8, background: '#eff6ff' }}>
          <span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" />
        </div>
      )}
      {replacementRefreshNotice && (
        <div role="status" style={{ padding: '10px 12px', marginBottom: 12, border: '1px solid #fde68a', borderRadius: 8, background: '#fffbeb', color: '#92400e' }}>
          {replacementRefreshNotice}
        </div>
      )}
      {replacementRefreshError && (
        <div role="alert" style={{ padding: '10px 12px', marginBottom: 12, border: '1px solid #fecaca', borderRadius: 8, background: '#fef2f2', color: '#b91c1c' }}>
          {replacementRefreshError}
        </div>
      )}
      <div className="form-section">
        <div className="section-heading">
          <h3>{mode === 'vendorRecord' ? 'Vendor Delivery Record' : 'Receipt Header'}</h3>
        </div>
        <div className="section-grid">
          <div className="field-group">
            <label>Purchase Order *</label>
            {mode === 'vendorRecord' ? (
              <input readOnly value={poNumber} aria-label="Purchase Order" />
            ) : (
              <select
                required
                value={poNumber}
                disabled={Boolean(editing)}
                title={editing ? 'The Purchase Order of a recorded receipt cannot be changed' : ''}
                onChange={(e) => selectPO(e.target.value)}
              >
                <option value="">-- Select PO --</option>
                {pos.map((p) => {
                  const prog = p.progress || getPOProgress(p.reference);
                  return (
                    <option key={p.reference} value={p.reference}>
                      {p.reference} — {p.vendor} (Original pending {prog.pending}
                      {prog.pendingReplacement > 0 ? ` · Replacement ${prog.pendingReplacement}` : ''})
                    </option>
                  );
                })}
              </select>
            )}
          </div>
          {mode !== 'vendorRecord' && <div className="field-group">
            <label>Receipt Type *</label>
            <select
              required
              value={effectiveReceiptType}
              disabled={!poNumber || Boolean(editing) || refreshingReplacement}
              onChange={(e) => selectReplacement(['original', 'none'].includes(e.target.value) ? '' : e.target.value)}
            >
              {/* "original" (not "") — a required select whose option has an empty
                  value is treated by the browser as "nothing selected" and blocks
                  the whole form with "Please select an item in the list." */}
              {receiptTypeOptions.map((option) => (
                <option key={option.value} value={option.value} disabled={option.disabled}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>}
          {poDocuments.length > 0 && (
            <div className="field-group">
              <label>Purchase Order Document</label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                {poDocuments.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className="button-secondary button-small"
                    onClick={() => openLatestPODocument(poNumber, onError)}
                    title={`Open the current Purchase Order PDF — ${d.name}`}
                  >
                    <FileText size={14} aria-hidden="true" /> {d.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="field-group">
            <label>Project ID</label>
            <input readOnly value={selectedPORecord?.projectRef || selectedPORecord?.payload?.poDetails?.projectRef || (getPOByRef(poNumber) || {}).projectRef || progress?.projectId || '—'} />
          </div>
          <div className="field-group">
            <label>Invoice Number *</label>
            <input required value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} placeholder="Vendor tax invoice no" />
          </div>
          <div className="field-group">
            <label>Invoice Date *</label>
            <input type="date" required value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
          </div>
          <div className="field-group">
            <label>DC Number</label>
            <input value={dcNumber} onChange={(e) => setDcNumber(e.target.value)} />
          </div>
          <div className="field-group">
            <label>DC Date</label>
            <input type="date" value={dcDate} onChange={(e) => setDcDate(e.target.value)} />
          </div>
          <div className="field-group">
            <label>Vehicle Details</label>
            <input value={vehicleNumber} onChange={(e) => setVehicleNumber(e.target.value)} placeholder="Vehicle / LR no" />
          </div>
        </div>
      </div>

      {isReplacement && replacementReport && (
        <div className="form-section">
          <div className="section-heading">
            <h3>
              Replacement against {replacementReport.rejectionNumber} — ordered quantity on PO {poNumber} is not
              changed
            </h3>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label>Original Rejected Quantity</label>
              <input readOnly value={(replacementReport.items || []).reduce((a, i) => a + num(i.rejectedQty), 0)} />
            </div>
            <div className="field-group">
              <label>Replacement Received</label>
              <input readOnly value={(replacementReport.items || []).reduce((a, i) => a + num(i.replacementReceivedQty ?? i.replacementQty), 0)} />
            </div>
            <div className="field-group">
              <label>Replacement Accepted</label>
              <input readOnly value={(replacementReport.items || []).reduce((a, i) => a + num(i.replacementAcceptedQty), 0)} />
            </div>
            <div className="field-group">
              <label>Replacement Awaiting QC</label>
              <input readOnly value={(replacementReport.items || []).reduce((a, i) => a + num(i.replacementAwaitingQCQty), 0)} />
            </div>
            <div className="field-group">
              <label>Still to Replace</label>
              <input readOnly value={num(replacementReport.pendingReplacementQty)} />
            </div>
            <div className="field-group">
              <label>Original Material Receipt</label>
              <input readOnly value={replacementReport.receiptNumber || '—'} />
            </div>
            <div className="field-group">
              <label>Original Quality Check</label>
              <input readOnly value={replacementReport.qcNumber || '—'} />
            </div>
            <div className="field-group">
              <label>Debit Note</label>
              <input readOnly value={debitNoteLabels(replacementDebitNotes?.numbers).join(', ') || '—'} />
            </div>
            <div className="field-group">
              <label>Vendor</label>
              <input readOnly value={selectedPORecord?.vendor || selectedPORecord?.payload?.vendorDetails?.companyName || (getPOByRef(poNumber) || {}).vendor || ''} />
            </div>
          </div>
          <p style={{ color: '#92400e', fontSize: '12.5px', fontWeight: 600, marginTop: '10px' }}>
            ⚠ Replacement material is capped by the outstanding rejected quantity, is booked against the same PO and
            is only added to inventory after Quality approves it.
          </p>
        </div>
      )}

      <div className="form-section">
        <div className="section-heading">
          <h3>Supplier / Delivery Details {`(recorded before Quality Check)`}</h3>
        </div>
        <div className="section-grid">
          <div className="field-group">
            <label>Delivered By (supplier person)</label>
            <input value={deliveredBy} onChange={(e) => setDeliveredBy(e.target.value)} placeholder="Name of the person who delivered" />
          </div>
          <div className="field-group">
            <label>Contact Number</label>
            <input
              value={contactNumber}
              onChange={(e) => setContactNumber(e.target.value.replace(/\D/g, '').slice(0, 10))}
              placeholder="10-digit mobile / phone"
              inputMode="numeric"
              maxLength={10}
              required={mode === 'vendorRecord'}
            />
          </div>
          <div className="field-group">
            <label>Supplier / Transporter</label>
            <input value={transporter} onChange={(e) => setTransporter(e.target.value)} placeholder="Supplier firm or transporter" />
          </div>
          <div className="field-group full-width">
            <label>Remarks</label>
            <textarea rows="2" value={remarks} onChange={(e) => setRemarks(e.target.value)} />
          </div>
        </div>
      </div>

      {mode === 'receipt' && !progress && (
        <div className="form-section">
          <div className="section-heading">
            <h3>Material Lines — Batch No &amp; Lot No</h3>
          </div>
          <p style={{ margin: '0', fontSize: '13px', color: '#475569', lineHeight: 1.6 }}>
            Select a <strong>Purchase Order</strong> above to list the materials being received. Each line then shows{' '}
            <strong>Receive Now</strong>, <strong>Batch No</strong> and a manual <strong>Lot No</strong> box
            (highlighted amber), followed by Mfg Date and Expiry Date. The Batch / Lot you type here is printed on
            the receipt and carried into Quality Check, the stock ledger and the Store Issue slip.
          </p>
        </div>
      )}

      {mode === 'receipt' && progress && (
        <div className="form-section">
          <div className="section-heading">
            <h3>
              {isReplacement
                ? `PO ${poNumber} — Replacement for ${replacementReport.qcNumber}`
                : `PO ${poNumber}`} —
                Ordered {progress.ordered} | Original Received {progress.originalReceived ?? progress.originalArrived} | Original Balance {progress.pending}
                | Accepted {progress.accepted} | Rejected {progress.rejected}
                | Replacement Received {progress.replacementReceived ?? progress.replacementArrived}
                | Replacement Accepted {progress.replacementAccepted}
                | Replacement Awaiting QC {progress.replacementAwaitingQC}
                | Replacement Pending {progress.pendingReplacement}
                | Unresolved Rejected {progress.openRejected}
              {!isReplacement && (progress.status === 'Fully Received' ? ' — Fully Received' : progress.status === 'Received / Awaiting QC' ? ' — Awaiting Quality Check' : '')}
            </h3>
          </div>
          <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
            <table className="history-table">
              <thead>
                <tr>
                  <th>SL.No</th>
                  <th>Material</th>
                  <th>Unit</th>
                  <th>PO Qty</th>
                  {isReplacement && <th>Original Rejected Qty</th>}
                  {isReplacement && <th>Original Receipt / QC</th>}
                  <th>{isReplacement ? 'Already Replaced' : 'Previously Received'}</th>
                  {isReplacement && <th>Replacement Accepted</th>}
                  {isReplacement && <th>Awaiting QC</th>}
                  {isReplacement && <th>Outstanding</th>}
                  <th>Receive Now</th>
                  <th>Batch No</th>
                  <th>Lot No</th>
                  <th>{isReplacement ? 'Total Replacement Received' : 'Total Original Received'}</th>
                  <th>{isReplacement ? 'Replacement Pending' : 'Original Balance'}</th>
                  <th>Mfg Date</th>
                  <th>Expiry Date</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, idx) => {
                  const current = num(l.receivedQty);
                  const totalReceived = isReplacement
                    ? num(l.replacementReceivedAlready) + current
                    : num(l.receivedAlready) + current;
                  const balance = Math.max(0, num(l.pendingQty) - current);
                  return (
                    <tr key={`${l.materialCode}-${idx}`}>
                      <td>{idx + 1}</td>
                      <td>
                        {l.materialName}
                        {isReplacement && num(l.outstandingRejected) === 0 && (
                          <span className="muted-text"> (nothing outstanding)</span>
                        )}
                      </td>
                      <td>{l.unit}</td>
                      <td>{num(l.orderedQty)}</td>
                      {isReplacement && <td>{num(l.rejectedQty)}</td>}
                      {isReplacement && (
                        <td>{replacementReport.receiptNumber || '—'} / {replacementReport.qcNumber || '—'}</td>
                      )}
                      <td>{num(l.receivedAlready)}</td>
                      {isReplacement && <td>{num(l.replacementAcceptedAlready)}</td>}
                      {isReplacement && <td>{num(l.replacementAwaitingQCQty)}</td>}
                      {isReplacement && <td>{num(l.outstandingRejected)}</td>}
                      <td>
                        <input
                          type="number"
                          min={isReplacement ? '1' : '0'}
                          max={num(l.maxQty)}
                          className="action-select form-input"
                          value={l.receivedQty}
                          placeholder={`max ${num(l.maxQty)}`}
                          onChange={(e) => setLine(idx, 'receivedQty', e.target.value)}
                        />
                      </td>
                      <td>
                        <input
                          className="action-select form-input"
                          value={l.batchNumber}
                          onChange={(e) => setLine(idx, 'batchNumber', e.target.value)}
                          placeholder="Batch No"
                        />
                      </td>
                      <td>
                        <input
                          className="action-select form-input"
                          value={l.lotNumber}
                          onChange={(e) => setLine(idx, 'lotNumber', e.target.value)}
                          title="Lot / heat lot number as printed on the supplier's label — printed on the receipt, carried to QC, inventory and the issue slip"
                        />
                      </td>
                      <td>
                        <strong>{totalReceived}</strong>
                      </td>
                      <td>
                        <strong style={{ color: balance > 0 ? '#b91c1c' : '#166534' }}>{balance}</strong>
                      </td>
                      <td>
                        <input
                          type="date"
                          className="action-select form-input"
                          value={l.mfgDate || ''}
                          onChange={(e) => {
                            setLine(idx, 'mfgDate', e.target.value);
                            const item = inventoryItems.find((it) =>
                              l.materialCode &&
                              String(it.item_code || it.itemCode || '').toLowerCase() === String(l.materialCode).toLowerCase()
                            );
                            const shelfLifeDays = Number(item?.shelf_life_days ?? item?.payload?.shelfLifeDays) || 0;
                            const shelfLifeMonths = Number(item?.payload?.shelfLifeMonths ?? item?.shelfLifeMonths) || 0;
                            if (e.target.value && (shelfLifeDays > 0 || shelfLifeMonths > 0) && !l.expiryDate) {
                              const d = new Date(`${e.target.value}T00:00:00`);
                              if (shelfLifeDays > 0) d.setDate(d.getDate() + shelfLifeDays);
                              else d.setMonth(d.getMonth() + shelfLifeMonths);
                              setLine(idx, 'expiryDate', d.toISOString().slice(0, 10));
                            }
                          }}
                          title="Manufacturing date (from the supplier's label)"
                        />
                      </td>
                      <td>
                        <input
                          type="date"
                          className="action-select form-input"
                          value={l.expiryDate || ''}
                          onChange={(e) => setLine(idx, 'expiryDate', e.target.value)}
                          title="Expiry date (from the supplier's label) — expired material is refused"
                        />
                        {l.expiryDate && (
                          <div
                            style={{
                              fontSize: '10px',
                              fontWeight: 700,
                              marginTop: '3px',
                              color:
                                new Date(`${l.expiryDate}T23:59:59`) < new Date()
                                  ? '#b91c1c'
                                  : Math.ceil((new Date(`${l.expiryDate}T23:59:59`) - new Date()) / 86400000) <= 30
                                    ? '#b45309'
                                    : '#15803d'
                            }}
                          >
                            {new Date(`${l.expiryDate}T23:59:59`) < new Date()
                              ? 'EXPIRED — will be refused'
                              : `${Math.ceil((new Date(`${l.expiryDate}T23:59:59`) - new Date()) / 86400000)} day(s) left`}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="form-section">
        <div className="section-heading">
          <h3>Documents {uploading ? '(uploading…)' : ''}</h3>
        </div>
        <div className="section-grid">
          <div className="field-group">
            <label>Tax Invoice file</label>
            <input type="file" accept="image/*,application/pdf" onChange={(e) => handleFiles('Tax Invoice', e.target.files)} />
          </div>
          <div className="field-group">
            <label>Delivery Challan (DC) file</label>
            <input type="file" accept="image/*,application/pdf" onChange={(e) => handleFiles('Delivery Challan', e.target.files)} />
          </div>
          <div className="field-group">
            <label>Supporting documents</label>
            <input type="file" multiple accept="image/*,application/pdf" onChange={(e) => handleFiles('Supporting Document', e.target.files)} />
          </div>
        </div>
        {docs.length > 0 && (
          <ul style={{ marginTop: '10px', fontSize: '13px' }}>
            {docs.map((d) => (
              <li key={d.id}>{d.kind}: {d.name} ({Math.max(1, Math.round((d.size || 0) / 1024))} KB)</li>
            ))}
          </ul>
        )}
        {uploadError && (
          <div role="alert" className="form-error" style={{ marginTop: '10px' }}>
            <strong>Upload failed{uploadError.status ? ` (HTTP ${uploadError.status})` : ''}:</strong> {uploadError.message}
            <button type="button" className="button-small button-secondary" onClick={() => setUploadError(null)} style={{ marginLeft: '10px' }}>
              Dismiss
            </button>
          </div>
        )}
        {mode === 'receipt' && docs.length === 0 && poNumber && (
          <p style={{ color: '#92400e', fontSize: '12.5px', fontWeight: 600, marginTop: '10px' }}>
            ⚠ No invoice/DC document attached — the receipt will be flagged as missing documents.
          </p>
        )}
      </div>

      <div className="form-actions">
        <button type="button" className="button-secondary" onClick={onCancel}>Cancel</button>
        <button
          type="submit"
          className="button-primary"
          disabled={uploading || savingVendorRecord || refreshingReplacement || Boolean(replacementRefreshError)}
        >
          {mode === 'vendorRecord'
            ? savingVendorRecord ? 'Saving Vendor Delivery Record' : 'Save Vendor Delivery Record'
            : editing
            ? 'Save Changes'
            : isReplacement
              ? 'Save Replacement Receipt'
              : 'Save Material Receipt'}
        </button>
      </div>
    </form>
  );
};

/* ------------------------------ receipt detail ------------------------------ */

const ReceiptDetail = ({ receipt, qcRecord, qcLoadError, onBack, onEdit, onDelete, flash, canCreate, onReportUpdated, mode = 'view' }) => {
  const navigate = useNavigate();
  const [reportLoading, setReportLoading] = useState(false);
  const progress = getPOProgress(receipt.poNumber);
  const qc = qcRecord;
  const receiptDebitNotes = getDebitNotesForReceipt(receipt.receiptNumber);
  const canPost = canCreate && qc && !receipt.postedToInventory && num(qc.items?.reduce((a, i) => a + num(i.acceptedQty), 0)) > 0;

  /* A receipt that downstream teams already depend on is never edited or
     removed — the lock says exactly which document holds it. */
  const lockReason = receipt.postedToInventory || receipt.inventoryPosted
    ? 'Added to inventory — this receipt can no longer be edited or deleted'
    : String(receipt.supplierInvoiceNumber || '').trim()
      ? `Supplier Invoice ${receipt.supplierInvoiceNumber} recorded by Purchase — void it with Purchase first`
      : receiptDebitNotes.length > 0
        ? `Debit Note ${receiptDebitNotes.map((d) => d.debitNoteNumber).join(', ')} depends on this receipt — cancel it first`
        : '';
  const locked = Boolean(lockReason);

  const handleDelete = () => {
    if (
      !window.confirm(
        `Delete receipt ${receipt.receiptNumber}?\n\nThis removes the tax invoice record for PO ${receipt.poNumber} (invoice ${receipt.invoiceNumber || '—'}) and cannot be undone.`
      )
    )
      return;
    onDelete(receipt.receiptNumber);
  };

  return (
    <div>
      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">Receipt {receipt.receiptNumber}</h3>
          <span className={badgeClass(qc?.status || (receipt.isReplacement ? 'Awaiting QC' : receipt.qcStatus || 'Pending Quality Check'))}>
            {qc?.status || (receipt.isReplacement ? 'Awaiting QC' : receipt.qcStatus || 'Pending Quality Check')}
          </span>
          {receipt.isReplacement && (
            <span className="status-badge st-replacement">Replacement Receipt</span>
          )}
          <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: '8px', flexWrap: 'wrap' }}>
            {mode !== 'view' && canCreate && (
              <button
                type="button"
                className="button-secondary button-small"
                disabled={locked}
                title={locked || 'Correct the invoice, material lines, Batch / Lot and documents'}
                onClick={() => onEdit(receipt.receiptNumber)}
              >
                <Pencil size={14} aria-hidden="true" /> Edit
              </button>
            )}
            {mode !== 'view' && canCreate && (
              <DeleteIconButton
                type="button"
                className="button-secondary button-small"
                disabled={locked}
                title={locked || 'Delete this receipt (it is not yet in inventory)'}
                style={{ color: '#b91c1c', borderColor: '#fecaca' }}
                onClick={handleDelete}
               />
            )}
            <button
              type="button"
              className="button-secondary button-small"
              title="Open the formatted Material Receipt / Tax Invoice report for printing"
              onClick={() => generateMaterialReceiptPDF(receipt, { print: true, qcRecord: qc })}
            >
              🖨 Print / View PDF
            </button>
            <button
              type="button"
              className="button-secondary button-small"
              title="Download the formatted Material Receipt / Tax Invoice report (PDF)"
              onClick={() => generateMaterialReceiptPDF(receipt, { qcRecord: qc })}
            >
              ⬇ Download PDF
            </button>
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
          <div><strong>PO Number:</strong> {receipt.poNumber}</div>
          <div><strong>Indent:</strong> {receipt.indentNumber || '—'}</div>
          <div><strong>Sales Order:</strong> {receipt.soNumber || '—'}</div>
          <div><strong>Vendor:</strong> {receipt.vendor}</div>
          <div><strong>Invoice No:</strong> {receipt.invoiceNumber}</div>
          <div><strong>Invoice Date:</strong> {receipt.invoiceDate}</div>
          <div>
            <strong>Invoice shared with:</strong>{' '}
            {receipt.invoiceSharedAt
              ? `Quality & Purchase · ${receipt.invoiceSharedAt}`
              : 'Quality & Purchase'}
          </div>
          <div>
            <strong>Supplier Invoice:</strong>{' '}
            {receipt.supplierInvoiceNumber || <span className="status-badge st-pending-store">Not recorded</span>}
          </div>
          <div><strong>Quality Check:</strong> {receipt.qcNumber || '—'}</div>
          <div><strong>DC No / Date:</strong> {receipt.dcNumber || '—'} {receipt.dcDate || ''}</div>
          <div><strong>Vehicle:</strong> {receipt.vehicleNumber || '—'}</div>
          <div><strong>Delivered By:</strong> {receipt.deliveredBy || '—'}</div>
          <div><strong>Contact:</strong> {receipt.contactNumber || '—'}</div>
          <div><strong>Supplier / Transporter:</strong> {receipt.transporter || '—'}</div>
          <div><strong>Entered By:</strong> {receipt.createdBy} · {receipt.createdAt}</div>
        </div>

      {receipt.isReplacement && (
        <div
          style={{
            padding: '12px 14px',
            borderRadius: '10px',
            marginBottom: '16px',
            background: '#fef3c7',
            border: '1px solid #fcd34d',
            color: '#92400e',
            fontSize: '13px',
            fontWeight: 600
          }}
        >
          Replacement against {receipt.rejectionNumber || '—'} / {receipt.originalQcNumber || '—'} — the ordered quantity is unchanged.
          {' '}Received {num(receipt.items?.reduce((sum, item) => sum + num(item.receivedQty), 0))}
          {' '}· Original receipt {receipt.originalReceiptNumber || '—'}
          {' '}· QC status {qc?.status || 'Awaiting QC'}
          {' '}· Debit Note {receipt.debitNoteNumber || '—'}.
          {' '}Only the quantity Quality approves is added to inventory.
        </div>
      )}
      {qc && (
        <div
          style={{
            padding: '12px 14px',
            borderRadius: '10px',
            marginBottom: '16px',
            background: '#eff6ff',
            border: '1px solid #bfdbfe',
            color: '#1e3a8a',
            fontSize: '13px',
            fontWeight: 600
          }}
        >
          Quality Check {qc.qcNumber} for PO {qc.poNumber} is completed —{' '}
          {qc.status}. Passed{' '}
          {num(qc.items.reduce((a, i) => a + num(i.acceptedQty), 0))} | Rejected{' '}
          {num(qc.items.reduce((a, i) => a + num(i.rejectedQty), 0))}. The tax invoice number, DC, vehicle and
          documents entered here are stored on the material receipt linked to {qc.qcNumber}, and only the passed
          quantity can be received.
        </div>
      )}

      {receiptDebitNotes.length > 0 && (
        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Debit Notes (read-only)</h3>
            <span className="muted-text">Rejected material claimed from the vendor</span>
          </div>
          <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
            <table className="history-table">
              <thead>
                <tr>
                  <th>Debit Note</th>
                  <th>Date</th>
                  <th>Rejection Report</th>
                  <th>Qty</th>
                  <th>Debit Value</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {receiptDebitNotes.map((d) => (
                  <tr key={d.debitNoteNumber}>
                    <td>
                      <button
                        className="button-small button-secondary"
                        onClick={() => navigate('/debit-notes', { state: { openDebitNote: d.debitNoteNumber } })}
                      >
                        {d.debitNoteNumber}
                      </button>
                    </td>
                    <td>{d.debitNoteDate}</td>
                    <td>{d.rejectionNumber || '—'}</td>
                    <td>{num(d.totalDebitQty)}</td>
                    <td>
                      <strong>₹{num(d.grandTotal).toFixed(2)}</strong>
                    </td>
                    <td>
                      <span className={badgeClass(d.status)}>{d.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p style={{ marginTop: '10px', color: '#475569', fontSize: '12.5px' }}>
            This receipt is unchanged by the Debit Note — rejected quantity was never added to inventory and the
            stored invoice, DC and vehicle details remain exactly as entered.
          </p>
        </div>
      )}

      {progress && (
          <p style={{ marginTop: '10px', fontWeight: 700 }}>
            PO {progress.poNumber}: Ordered Quantity {progress.ordered} | Original Received {progress.originalArrived} | Original Accepted {progress.originalAccepted} | Rejected {progress.rejected} | Replacement Received {progress.replacementArrived} | Replacement Accepted {progress.replacementAccepted} | Total Accepted {progress.totalAccepted} | Physical Receipt Balance {progress.physicalReceiptBalance} | Accepted Quantity Shortage {progress.acceptedQuantityShortage} | QC Pending {progress.qcPending}
            {progress.status === 'Fully Received' ? ' — Fully Received' : ''}
          </p>
        )}
        {receipt.remarks && <p style={{ marginTop: '6px' }}><strong>Remarks:</strong> {receipt.remarks}</p>}
      </div>

      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">Materials</h3>
        </div>
        <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
          <table className="history-table">
            <thead>
              <tr>
                <th style={{ minWidth: '40px', width: '40px' }}>SL.No</th>
                <th style={{ minWidth: '250px', width: '250px' }}>Material</th>
                <th style={{ minWidth: '50px', width: '50px' }}>Unit</th>
                <th style={{ minWidth: '60px', width: '60px' }}>Ordered</th>
                <th style={{ minWidth: '70px', width: '70px' }}>Received Now</th>
                <th style={{ minWidth: '70px', width: '70px' }}>Batch No</th>
                <th style={{ minWidth: '50px', width: '50px' }}>Lot No</th>
                <th style={{ minWidth: '70px', width: '70px' }}>Expiry</th>
                <th style={{ minWidth: '80px', width: '80px' }}>Remarks</th>
              </tr>
            </thead>
            <tbody>
              {receipt.items.map((it, idx) => (
                <tr key={idx}>
                  <td>{idx + 1}</td>
                  <td style={{ minWidth: '250px', wordBreak: 'break-word' }}>{cleanMaterialName(it.materialName)}</td>
                  <td>{it.unit}</td>
                  <td>{num(it.orderedQty)}</td>
                  <td><strong>{num(it.receivedQty)}</strong></td>
                  <td>{it.batchNumber || '—'}</td>
                  <td>{it.lotNumber || '—'}</td>
                  <td>
                    {it.expiryDate ? (
                      <span
                        style={{
                          fontWeight: 700,
                          fontSize: '11.5px',
                          color:
                            new Date(`${it.expiryDate}T23:59:59`) < new Date()
                              ? '#b91c1c'
                              : Math.ceil((new Date(`${it.expiryDate}T23:59:59`) - new Date()) / 86400000) <= 30
                                ? '#b45309'
                                : '#15803d'
                        }}
                      >
                        {it.expiryDate}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td>{it.remarks || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">Documents</h3>
          {receipt.documents?.length ? (
            <span className={badgeClass('Attached')}>{receipt.documents.length} file(s)</span>
          ) : (
            <span className={badgeClass('Missing')}>Missing documents</span>
          )}
        </div>
        {receipt.documents?.length ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {receipt.documents.map((d) => (
              <button key={d.id} type="button" className="button-secondary button-small" onClick={() => openWorkflowDocument(d)}>
                <FileText size={14} aria-hidden="true" /> {d.kind}: {d.name}
              </button>
            ))}
          </div>
        ) : (
          <p style={{ color: '#92400e', fontSize: '13px', fontWeight: 600 }}>
            ⚠ No Tax Invoice / DC uploaded for this receipt.
          </p>
        )}
      </div>

      {qc && (
        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Quality Check {qc.qcNumber}</h3>
            <span className={badgeClass(qc.status)}>{qc.status}</span>
          </div>
          <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
            <table className="history-table">
              <thead>
                <tr><th>SL.No</th><th>Material</th><th>Received</th><th>Accepted</th><th>Rejected</th><th>Reason</th></tr>
              </thead>
              <tbody>
                {qc.items.map((it, idx) => (
                  <tr key={idx}>
                    <td>{idx + 1}</td>
                    <td style={{ minWidth: '250px', wordBreak: 'break-word' }}>{cleanMaterialName(it.materialName)}</td>
                    <td>{num(it.receivedQty)}</td>
                    <td style={{ color: '#166534', fontWeight: 700 }}>{num(it.acceptedQty)}</td>
                    <td style={{ color: num(it.rejectedQty) > 0 ? '#b91c1c' : 'inherit', fontWeight: 700 }}>{num(it.rejectedQty)}</td>
                    <td>{it.rejectionReason || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="form-actions" style={{ justifyContent: 'flex-start' }}>
              {['Approved', 'Partially Approved'].includes(qc.status) && (
                <button
                  type="button"
                  className="button-secondary"
                  disabled={reportLoading}
                  onClick={async () => {
                    setReportLoading(true);
                    try {
                      const result = await ensureQualityCheckReport(qc, receipt, {
                        canGenerate: hasPermission('production.qc.manage') || hasPermission('*'),
                        download: true
                      });
                      if (result.generated) onReportUpdated(result.record);
                      flash('ok', `Quality Check report ${qc.qcNumber} downloaded.`);
                    } catch (error) {
                      flash('err', `Quality Check report could not be downloaded: ${error.message}`);
                    } finally {
                      setReportLoading(false);
                    }
                  }}
                >
                  {reportLoading ? <ButtonLoader /> : <FileText size={14} aria-hidden="true" />} {reportLoading ? 'Preparing report' : 'Download QC Report'}
                </button>
              )}
            {canPost && (
              <button
                className="button-primary"
                style={{ background: '#16a34a' }}
                onClick={async () => {
                  try {
                    /* postApprovedMaterialToInventory returns the server
                     * confirmation: only then is the success message truthful. */
                    const res = await postApprovedMaterialToInventory(qc.qcNumber);
                    flash('ok', res.duplicate
                      ? 'Approved material was already posted to inventory.'
                      : `${res.movements?.length || 0} material line(s) added to inventory.`);
                  } catch (err) {
                    flash('err', err.message);
                  }
                }}
              >
                Confirm Approved Material into Inventory
              </button>
            )}
            {receipt.postedToInventory && <span className={badgeClass('Posted')}>Added to Inventory</span>}
          </div>
        </div>
      )}
      {!qc && qcLoadError && (
        <div role="alert" className="form-error">Quality Check report information could not be loaded from PostgreSQL: {qcLoadError}</div>
      )}

      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">History</h3>
        </div>
        <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
          <table className="history-table">
            <thead><tr><th>Date / Time</th><th>User</th><th>Department</th><th>Action</th></tr></thead>
            <tbody>
              {(receipt.history || []).slice().reverse().map((h, idx) => (
                <tr key={idx}><td>{h.at}</td><td>{h.name}</td><td>{h.dept}</td><td>{h.action} — {h.details}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="form-actions" style={{ justifyContent: 'flex-start' }}>
          <button className="button-secondary" onClick={onBack}>← Back to Receipts</button>
        </div>
      </div>
    </div>
  );
};

/* ------------------------------ rejections tab ------------------------------ */

const RejectionsTab = ({ flash, debitNoteLoadError, reports, loading, loadErrors, onTick }) => {
  const navigate = useNavigate();
  const [openNo, setOpenNo] = useState(null);
  const [search, setSearch] = useState('');
  const filteredReports = filterMaterialRecords(reports, search, [
    'rejectionNumber','poNumber','qcNumber','receiptNumber','vendor','rejectionDate','inspectionDate','status',
    (record) => (record.items || []).map((item) =>
      `${item.materialName || ''} ${item.materialCode || ''} ${item.lotNumber || ''} ${item.reason || ''}`
    ).join(' ')
  ]);
  const report = openNo ? reports.find((record) => String(record.rejectionNumber) === String(openNo)) || null : null;
  const visibleRows = filteredReports.flatMap((record) =>
    (record.items || [])
      .filter((item) => num(item.rejectedQty) > 0)
      .map((item, index) => ({
        record,
        item,
        key: `${record.rejectionNumber}:${item.receiptLineNumber || item.materialCode || index}`
      }))
  );

  const [dcNumber, setDcNumber] = useState('');
  const [dcDate, setDcDate] = useState('');
  const [forwardRemarks, setForwardRemarks] = useState('');
  const [vendorRemarks, setVendorRemarks] = useState('');

  if (report) {
    const canForward = !report.readOnlyProjection && hasPermission('rejection.forward') && ['Raised', 'With Store'].includes(report.status);
    const canSendVendor =
      !report.readOnlyProjection && hasPermission('indent.review') && ['Forwarded to Purchase', 'With Store'].includes(report.status);
    const dnSummary = report.readOnlyProjection
      ? { count: 0, totalClaimedQty: 0, committedValue: 0, numbers: [] }
      : getDebitNoteSummaryForRejection(report.rejectionNumber);
    const dnContext = report.readOnlyProjection ? null : getDebitNoteContext(report.rejectionNumber);
    const canDebit = Boolean(
      !report.readOnlyProjection && dnContext && dnContext.hasSource &&
      dnContext.totalRemainingQty > 0 && hasPermission('debitnote.create')
    );
    const rejectedQtyAll = report.items.reduce((a, i) => a + num(i.rejectedQty), 0);
    const replQty = report.items.reduce((a, i) => a + num(i.replacementQty), 0);
    const replAwaitingQC = report.items.reduce((a, i) => a + num(i.replacementAwaitingQCQty), 0);
    const pendingRepl = report.items.reduce(
      (sum, item) => sum + Math.max(0, num(item.pendingReplacementQty ?? (num(item.rejectedQty) - num(item.replacementQty)))),
      0
    );
    return (
      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">Rejection Report {report.rejectionNumber}</h3>
          <span className={badgeClass(report.status)}>{report.status}</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
          <div><strong>QC No:</strong> {report.qcNumber}</div>
          <div><strong>Receipt:</strong> {report.receiptNumber}</div>
          <div><strong>PO:</strong> {report.poNumber}</div>
          <div><strong>Sales Order:</strong> {report.soNumber || '—'}</div>
          <div><strong>Vendor:</strong> {report.vendor || '—'}</div>
          <div><strong>Inspector:</strong> {report.inspector} · {report.inspectionDate}</div>
          <div><strong>DC:</strong> {report.dcNumber || '—'} {report.dcDate || ''}</div>
          <div>
            <strong>Replacement:</strong>{' '}
            {pendingRepl > 0
              ? `${replQty} of ${rejectedQtyAll} received · ${pendingRepl} pending${replAwaitingQC ? ` · ${replAwaitingQC} awaiting QC` : ''}`
              : replAwaitingQC > 0
                ? `All ${replQty} units received · ${replAwaitingQC} awaiting QC`
              : replQty > 0
                ? `All ${replQty} units replaced${report.replacementReceiptNumber ? ` (${report.replacementReceiptNumber})` : ''}`
                : 'Not replaced yet'}
          </div>
          <div><strong>Quality remarks:</strong> {report.qualityRemarks || '—'}</div>
        </div>

        {report.readOnlyProjection ? (
          <p className="muted-text" style={{ margin: '12px 0 0' }}>
            Read-only view derived from the PostgreSQL Quality Check; a separate Rejection Report record has not been persisted.
          </p>
        ) : <div
          style={{
            padding: '12px 14px',
            borderRadius: '10px',
            marginTop: '14px',
            background: '#fffbeb',
            border: '1px solid #fde68a',
            color: '#92400e',
            fontSize: '13px'
          }}
        >
          <strong>Debit Note:</strong>{' '}
          {dnContext && dnContext.totalRemainingQty > 0
            ? `Rejected ${num(dnContext.totalRejectedQty)} · Already claimed ${num(dnContext.totalClaimedQty)} · Available to claim ${num(dnContext.totalRemainingQty)}`
            : dnSummary.count > 0
              ? 'All rejected quantity on this report has been debited.'
              : 'No rejected quantity available to debit.'}
          {dnSummary.count > 0 && (
            <div style={{ marginTop: '6px' }}>
              Claimed: {debitNoteLabels(dnSummary.numbers).join(', ')} · {num(dnSummary.totalClaimedQty)} qty · ₹
              {num(dnSummary.committedValue).toFixed(2)}
            </div>
          )}
          {dnContext && !dnContext.hasSource && (
            <div style={{ marginTop: '6px', fontWeight: 600, color: '#b91c1c' }}>
              A Debit Note requires the Material Arrival (or a material receipt / tax invoice) for this rejection first.
            </div>
          )}
        </div>}

        <div className="history-table-wrapper" style={{ marginTop: '14px' }}>
          <table className="history-table">
            <thead>
              <tr><th>SL.No</th><th>Material</th><th>Lot No.</th><th>Received Qty</th><th>Accepted Qty</th><th>Rejected Qty</th><th>Reason</th><th>Remarks</th></tr>
            </thead>
            <tbody>
              {report.items.map((it, idx) => (
                <tr key={idx}>
                  <td>{idx + 1}</td>
                  <td><strong>{cleanMaterialName(it.materialName)}</strong></td>
                  <td>{it.lotNumber || '—'}</td>
                  <td>{num(it.receivedQty)}</td>
                  <td>{num(it.acceptedQty)}</td>
                  <td style={{ color: '#b91c1c', fontWeight: 700 }}>{num(it.rejectedQty)}</td>
                  <td>{it.reason || 'Not recorded'}</td>
                  <td>{it.remarks || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div style={{ marginTop: '12px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {(report.documents || []).map((d) => (
            <button key={d.id} type="button" className="button-secondary button-small" onClick={() => openWorkflowDocument(d)}>
              <FileText size={14} aria-hidden="true" /> {d.name}
            </button>
          ))}
        </div>

        {canForward && (
          <div className="section-grid" style={{ marginTop: '16px' }}>
            <div className="field-group">
              <label>Delivery Challan (DC) Number</label>
              <input value={dcNumber} onChange={(e) => setDcNumber(e.target.value)} placeholder="DC no for returning rejected material" />
            </div>
            <div className="field-group">
              <label>DC Date</label>
              <input type="date" value={dcDate} onChange={(e) => setDcDate(e.target.value)} />
            </div>
            <div className="field-group full-width">
              <label>Store remarks</label>
              <input value={forwardRemarks} onChange={(e) => setForwardRemarks(e.target.value)} />
            </div>
          </div>
        )}
        {canSendVendor && (
          <div className="section-grid" style={{ marginTop: '10px' }}>
            <div className="field-group full-width">
              <label>Vendor communication remarks</label>
              <input value={vendorRemarks} onChange={(e) => setVendorRemarks(e.target.value)} />
            </div>
          </div>
        )}

        <div className="form-actions" style={{ justifyContent: 'flex-start', flexWrap: 'wrap' }}>
          <button className="button-secondary" onClick={() => setOpenNo(null)}>← Back</button>
          {canForward && (
            <button
              className="button-primary"
              onClick={async () => {
                try {
                  forwardRejectionToPurchase(report.rejectionNumber, { dcNumber, dcDate, forwardRemarks });
                  /* The report is stored through the PostgreSQL state mirror:
                   * wait for the server confirmation before reporting success. */
                  const synced = await flushErpStateSync();
                  if (!synced.ok) throw new Error(synced.error || 'The server has not confirmed this change yet.');
                  flash('ok', 'Rejection Report + DC forwarded to Purchase.');
                  onTick();
                } catch (err) {
                  flash('err', err.message);
                }
              }}
            >
              Forward Rejection + DC to Purchase
            </button>
          )}
          {canSendVendor && (
            <button
              className="button-primary"
              style={{ background: '#b45309' }}
              onClick={async () => {
                try {
                  sendRejectionToVendor(report.rejectionNumber, { vendorRemarks });
                  const synced = await flushErpStateSync();
                  if (!synced.ok) throw new Error(synced.error || 'The server has not confirmed this change yet.');
                  flash('ok', 'Rejection documents sent to vendor.');
                  onTick();
                } catch (err) {
                  flash('err', err.message);
                }
              }}
            >
              Send Rejection Report to Vendor
            </button>
          )}
          <button className="button-secondary" onClick={() => navigate('/quality-checks')}>
            Open Quality Check {report.qcNumber}
          </button>
          {canDebit && (
            <button
              className="button-primary"
              style={{ background: '#b45309' }}
              title="Claim credit from the vendor for the rejected material on this report"
              onClick={() => navigate('/debit-notes', { state: { newDebitNoteFor: report.rejectionNumber } })}
            >
              Create Debit Note
            </button>
          )}
          {dnSummary.count > 0 && (
            <button
              className="button-secondary"
              onClick={() => navigate('/debit-notes', { state: { openDebitNote: dnSummary.numbers[0].debitNoteNumber } })}
            >
              View Debit Note {dnSummary.numbers[0].debitNoteNumber}
            </button>
          )}
        </div>

        <div className="history-table-wrapper" style={{ marginTop: '16px' }}>
          <table className="history-table">
            <thead><tr><th>Date / Time</th><th>User</th><th>Department</th><th>Action</th><th>Details</th></tr></thead>
            <tbody>
              {(report.history || []).slice().reverse().map((h, idx) => (
                <tr key={idx}><td>{h.at}</td><td>{h.name}</td><td>{h.dept}</td><td>{h.action}</td><td>{h.details || '—'}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="content-block">
      <div className="block-header">
        <h3 className="block-title">Rejection Reports ({reports.length})</h3>
        <span className="muted-text">PostgreSQL Quality Checks with rejected material</span>
      </div>
      <RecordSearchBar value={search} onChange={setSearch} placeholder="Search rejection report, PO, QC, receipt, vendor..." label="Search rejection reports" />
      {loading && <p role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p>}
      {loadErrors.length > 0 && (
        <p role="alert" style={{ color: '#b91c1c', fontWeight: 600 }}>
          Rejection report data is incomplete: {loadErrors.join(' ')}
        </p>
      )}
      {debitNoteLoadError && (
        <p role="alert" style={{ color: '#b45309', fontWeight: 600 }}>
          Debit Note data may be out of date: {debitNoteLoadError}
        </p>
      )}
      <div className="history-table-wrapper" style={{ overflowX: 'auto' }}>
        <table className="history-table">
            <thead>
              <tr>
                <th>Rejection Report No.</th><th>Quality Check No.</th><th>Material Receipt No.</th><th>Purchase Order No.</th><th>Vendor</th>
                <th>Material</th><th>Lot No.</th><th>Received Qty</th><th>Accepted Qty</th><th>Rejected Qty</th><th>Replacement</th>
                <th>Rejection Reason</th><th>Inspection Date</th><th>Action</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.length === 0 ? (
                <tr><td colSpan="14" className="no-history-row">
                  {loading ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : reports.length ? 'No rejection reports match your search.' : 'No completed Quality Checks with rejected material.'}
                </td></tr>
              ) : (
                visibleRows.map(({ record, item, key }) => {
                  return (
                    <tr key={key}>
                      <td><strong>{record.rejectionNumber}</strong></td>
                      <td>{record.qcNumber || '—'}</td>
                      <td>{record.receiptNumber || '—'}</td>
                      <td>{record.poNumber || '—'}</td>
                      <td>{record.vendor || '—'}</td>
                      <td>{item.materialName || item.materialCode || '—'}</td>
                      <td>{item.lotNumber || '—'}</td>
                      <td>{num(item.receivedQty)}</td>
                      <td>{num(item.acceptedQty)}</td>
                      <td style={{ color: '#b91c1c', fontWeight: 700 }}>{num(item.rejectedQty)}</td>
                      <td>{num(item.replacementReceivedQty ?? item.replacementQty)} received · {num(item.pendingReplacementQty ?? (num(item.rejectedQty) - num(item.replacementQty)))} pending</td>
                      <td>{item.reason || 'Not recorded'}</td>
                      <td>{record.inspectionDate || record.rejectionDate || '—'}</td>
                      <td><button className="button-small button-secondary" onClick={() => setOpenNo(record.rejectionNumber)}>View</button></td>
                    </tr>
                  );
                })
              )}
            </tbody>
        </table>
      </div>
    </div>
  );
};

export default MaterialReceiptsPage;

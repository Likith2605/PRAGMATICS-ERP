import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import NotificationsPanel from '../components/NotificationsPanel.jsx';
import { hasPermission } from '../utils/permissions.js';
import { getPurchaseOrder, listPurchaseOrders } from '../services/procurementIntakeApi.js';
import { listMaterialReceiptQualityChecksApi, listMaterialReceiptsApi } from '../services/materialReceiptApi.js';
import { ReceiptForm } from './MaterialReceiptsPage.jsx';
import { downloadWorkflowDocument, openWorkflowDocument } from '../utils/workflowFiles.js';
import RecordSearchBar from '../components/RecordSearchBar.jsx';
import { filterVendorPurchaseOrders } from '../utils/historySearch.js';

const badgeClass = (status) => `status-badge st-${String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
const num = (v) => Number(v) || 0;
export const normalizeProgress = (po) => {
  const source = po?.progress && typeof po.progress === 'object' && !Array.isArray(po.progress)
    ? po.progress
    : {};
  const normalized = {
    ordered: 0,
    received: 0,
    pending: 0,
    lines: [],
    receiptCount: 0,
    qcPending: 0,
    computedStatus: po?.status || '',
    status: po?.status || '',
    ...source
  };
  const asQuantity = (value) => {
    const quantity = Number(value);
    return Number.isFinite(quantity) ? quantity : 0;
  };
  const ordered = asQuantity(normalized.ordered);
  const replacementReceived = asQuantity(normalized.replacementReceived);
  const originalReceived = normalized.originalReceived == null
    ? Math.max(0, asQuantity(normalized.received) - replacementReceived)
    : asQuantity(normalized.originalReceived);

  return {
    ...normalized,
    ordered,
    received: Math.min(ordered, originalReceived),
    originalReceived: Math.min(ordered, originalReceived),
    replacementReceived,
    accepted: asQuantity(normalized.accepted),
    rejected: asQuantity(normalized.rejected),
    pending: asQuantity(normalized.pending),
    receiptCount: asQuantity(normalized.receiptCount),
    qcPending: asQuantity(normalized.qcPending),
    computedStatus: normalized.computedStatus || normalized.status || po?.status || '',
    status: normalized.status || po?.status || '',
    lines: Array.isArray(normalized.lines) ? normalized.lines.map((line) => {
      const lineOrdered = asQuantity(line.orderedQty);
      const lineReplacement = asQuantity(line.replacementReceivedQty);
      const lineOriginal = line.originalReceivedQty == null
        ? Math.max(0, asQuantity(line.receivedQty) - lineReplacement)
        : asQuantity(line.originalReceivedQty);
      return {
        ...line,
        orderedQty: lineOrdered,
        receivedQty: Math.min(lineOrdered, lineOriginal),
        originalReceivedQty: Math.min(lineOrdered, lineOriginal),
        replacementReceivedQty: lineReplacement,
        acceptedQty: asQuantity(line.acceptedQty),
        rejectedQty: asQuantity(line.rejectedQty),
        pendingQty: asQuantity(line.pendingQty)
      };
    }) : []
  };
};
export const isFullyReceived = (progress) =>
  Number(progress?.ordered) > 0 && Number(progress?.pending) === 0;
export const canCreateVendorDeliveryRecord = (progress) =>
  Array.isArray(progress?.lines) && progress.lines.length > 0 && isFullyReceived(progress);
export const shouldRefreshOnFocus = (formOpen, uploading) => !formOpen && !uploading;
const vendorDeliveryRecordsFor = (po) => {
  if (Array.isArray(po?.vendorDeliveryRecords)) return po.vendorDeliveryRecords;
  if (Array.isArray(po?.payload?.vendorDeliveryRecords)) return po.payload.vendorDeliveryRecords;
  if (Array.isArray(po?.payload?.payload?.vendorDeliveryRecords)) return po.payload.payload.vendorDeliveryRecords;
  return [];
};

/**
 * Store → Vendor / Supplier Record
 * ---------------------------------------------------------------------------
 * Shows server-reconciled quantities for every vendor Purchase Order. Material
 * quantities are recorded on Material Receipts; fully received POs allow a
 * documents-only Vendor Delivery Record.
 */
const VendorSupplierRecordPage = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [selectedPO, setSelectedPO] = useState(location.state?.poNumber || '');
  const [message, setMessage] = useState(null);
  const [tick, setTick] = useState(0);
  const [search, setSearch] = useState('');
  const [serverReceipts, setServerReceipts] = useState([]);
  const [serverReceiptQCs, setServerReceiptQCs] = useState([]);
  const [serverPOs, setServerPOs] = useState([]);
  const [openedVendorDeliveryRecord, setOpenedVendorDeliveryRecord] = useState(null);
  const [openingVendorRecordNumber, setOpeningVendorRecordNumber] = useState('');
  const [vendorRecordOpenError, setVendorRecordOpenError] = useState('');
  const [poLoadError, setPoLoadError] = useState('');
  const [receiptLoadError, setReceiptLoadError] = useState('');
  const [qcLoadError, setQcLoadError] = useState('');
  const selectedPORef = useRef(selectedPO);
  const uploadingRef = useRef(false);
  selectedPORef.current = selectedPO;

  useEffect(() => {
    let active = true;
    listPurchaseOrders({ storeType: 'REGULAR_STORE' }).then((rows) => { if (active) { setServerPOs(rows); setPoLoadError(''); } })
      .catch((error) => { if (active) { setServerPOs([]); setPoLoadError(`Purchase Orders could not be loaded from PostgreSQL: ${error.message}`); } });
    listMaterialReceiptsApi().then((rows) => { if (active) { setServerReceipts(rows); setReceiptLoadError(''); } })
      .catch((error) => { if (active) { setServerReceipts([]); setReceiptLoadError(`Material Receipts could not be loaded from PostgreSQL: ${error.message}`); } });
    listMaterialReceiptQualityChecksApi().then((rows) => { if (active) { setServerReceiptQCs(rows); setQcLoadError(''); } })
      .catch((error) => { if (active) { setServerReceiptQCs([]); setQcLoadError(`Quality Check reports could not be loaded from PostgreSQL: ${error.message}`); } });
    return () => { active = false; };
  }, [tick]);

  useEffect(() => {
    const refresh = () => setTick((current) => current + 1);
    const refreshOnFocus = () => {
      if (!shouldRefreshOnFocus(Boolean(selectedPORef.current), uploadingRef.current)) return;
      refresh();
    };
    const onERPStateChange = (event) => {
      if (!event.detail?.key || ['supplierPOHistory', 'materialReceipts'].includes(event.detail.key)) refresh();
    };
    const onStorage = (event) => {
      if (['supplierPOHistory', 'materialReceipts'].includes(event.key)) refresh();
    };
    window.addEventListener('erp-state-hydrated', refresh);
    window.addEventListener('erp-state-change', onERPStateChange);
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refreshOnFocus);
    return () => {
      window.removeEventListener('erp-state-hydrated', refresh);
      window.removeEventListener('erp-state-change', onERPStateChange);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refreshOnFocus);
    };
  }, []);

  const canCreate = hasPermission('receipt.create');

  /* PostgreSQL rows carry reconciled progress; no browser history is read. */
  const pos = useMemo(
    () => serverPOs.filter((p) => !['Cancelled'].includes(p.status)),
    [serverPOs]
  );
  const orderRows = useMemo(
    () => pos.map((po) => ({ po, progress: normalizeProgress(po) })),
    [pos]
  );
  const filteredPOs = useMemo(
    () => filterVendorPurchaseOrders(orderRows, search),
    [orderRows, search]
  );

  const flash = (type, text) => {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 8000);
  };

  const openVendorDeliveryRecord = async (recordNumber) => {
    setOpeningVendorRecordNumber(recordNumber);
    setVendorRecordOpenError('');
    try {
      const freshPO = await getPurchaseOrder(selectedPO);
      setServerPOs((current) => current.map((po) =>
        String(po.reference) === String(freshPO.reference) ? freshPO : po
      ));
      const currentRecords = vendorDeliveryRecordsFor(freshPO);
      const record = currentRecords.find((row) => String(row.recordNumber) === String(recordNumber));
      if (!record) throw new Error(`Vendor Delivery Record ${recordNumber} was not found in PostgreSQL.`);
      setOpenedVendorDeliveryRecord(record);
    } catch (error) {
      setVendorRecordOpenError(`Vendor Delivery Record could not be opened from PostgreSQL: ${error.message}`);
    } finally {
      setOpeningVendorRecordNumber('');
    }
  };

  useEffect(() => {
    setOpenedVendorDeliveryRecord(null);
    setVendorRecordOpenError('');
  }, [selectedPO]);

  const selected = selectedPO ? pos.find((p) => String(p.reference) === String(selectedPO)) || null : null;
  const progress = selected ? normalizeProgress(selected) : null;
  const selectedPODetails = selected?.payload?.payload?.poDetails || selected?.payload?.poDetails || {};
  const vendorDeliveryRecords = vendorDeliveryRecordsFor(selected);
  const receipts = useMemo(() => selectedPO ? serverReceipts.filter((receipt) => String(receipt.poNumber) === String(selectedPO)) : [], [selectedPO, serverReceipts]);
  const openedReceipt = openedVendorDeliveryRecord
    ? receipts.find((receipt) => String(receipt.receiptNumber) === String(openedVendorDeliveryRecord.receiptNumber)) ||
      receipts.find((receipt) => String(receipt.invoiceNumber || '').trim().toLowerCase() === String(openedVendorDeliveryRecord.invoiceNumber || '').trim().toLowerCase())
    : null;
  const reportForReceipt = (receipt) => {
    const qc = serverReceiptQCs.find((row) =>
      String(row.receiptNumber) === String(receipt?.receiptNumber) ||
      String(row.qcNumber) === String(receipt?.qcNumber)
    );
    return qc && ['Approved', 'Partially Approved'].includes(qc.status) ? qc.reportDocument || null : null;
  };
  const openedReceiptReport = reportForReceipt(openedReceipt);
  const showReplacementColumn = filteredPOs.some(({ progress: rowProgress }) => rowProgress.replacementReceived > 0);

  const messageBox = message && (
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
  );

  /* ------------------------------- PO record ------------------------------- */
  if (selected && progress) {
    return (
      <section className="page-section">
        <div className="page-header">
          <div>
            <h1 className="page-title">{selected.reference}</h1>
            <p className="page-description">
              {selected.vendor} · Ordered {progress.ordered} | Received {progress.received}
              {progress.replacementReceived > 0 ? ` | Replacement ${progress.replacementReceived}` : ''}
              {` | Pending ${progress.pending}`}
              {isFullyReceived(progress) ? ' — Fully Received' : ''}
            </p>
          </div>
          <div className="header-actions">
            <NotificationsPanel />
            <button className="button-secondary" onClick={() => setSelectedPO('')}>← Back to Vendor Records</button>
          </div>
        </div>

        {messageBox}
        {poLoadError && <div role="alert" className="form-error">{poLoadError}</div>}
        {receiptLoadError && <div role="alert" className="form-error">{receiptLoadError}</div>}
        {qcLoadError && <div role="alert" className="form-error">{qcLoadError}</div>}

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">PO Details — {selected.reference}</h3>
            <span className={badgeClass(progress.computedStatus || selected.status)}>{progress.computedStatus || selected.status}</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', marginBottom: '14px' }}>
            <div><strong>Vendor / Supplier:</strong> {selected.vendor}</div>
            <div><strong>PO Date:</strong> {selected.date || selectedPODetails.poDate || '—'}</div>
            <div><strong>Sales Order:</strong> {selectedPODetails.salesOrderRef || '—'}</div>
            <div><strong>Materials:</strong> {progress.lines.length}</div>
            <div><strong>Receipts recorded:</strong> {progress.receiptCount}</div>
          </div>
          <div className="history-table-wrapper">
            <table className="history-table">
              <thead>
                <tr>
                  <th>SL.No</th><th>Material</th><th>Unit</th>
                  <th>Ordered</th><th>Received</th>
                  {progress.lines.some((line) => line.replacementReceivedQty > 0) && <th>Replacement</th>}
                  <th>Accepted</th><th>Rejected</th><th>Pending</th>
                </tr>
              </thead>
              <tbody>
                {progress.lines.length === 0 ? (
                  <tr><td colSpan={progress.lines.some((line) => line.replacementReceivedQty > 0) ? 9 : 8} className="no-history-row">No materials</td></tr>
                ) : progress.lines.map((l, idx) => (
                  <tr key={`${l.materialCode}-${idx}`}>
                    <td>{idx + 1}</td>
                    <td><strong>{l.materialName}</strong></td>
                    <td>{l.unit}</td>
                    <td>{num(l.orderedQty)}</td>
                    <td>{num(l.receivedQty)}</td>
                    {progress.lines.some((line) => line.replacementReceivedQty > 0) && <td>{num(l.replacementReceivedQty) || '—'}</td>}
                    <td>{num(l.acceptedQty)}</td>
                    <td>{num(l.rejectedQty)}</td>
                    <td>
                      <strong style={{ color: l.pendingQty > 0 ? '#b91c1c' : '#166534' }}>{num(l.pendingQty)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {!progress.lines.length || progress.ordered <= 0 ? null : (
          canCreateVendorDeliveryRecord(progress) && canCreate ? (
            <ReceiptForm
              key={selected.reference}
              mode="vendorRecord"
              initialPO={selected.reference}
              serverProgress={progress}
              onUploadStateChange={(isUploading) => { uploadingRef.current = isUploading; }}
              onDone={(record) => {
                setServerPOs((current) => current.map((po) => {
                  if (String(po.reference) !== String(selected.reference)) return po;
                  return { ...po, vendorDeliveryRecords: [...vendorDeliveryRecordsFor(po), record] };
                }));
                setTick((current) => current + 1);
                flash('ok', `Vendor Delivery Record ${record.recordNumber} saved for ${selected.reference}.`);
              }}
              onCancel={() => setSelectedPO('')}
              onError={(err) => flash('err', `${err.status ? `HTTP ${err.status}: ` : ''}${err.message}`)}
            />
          ) : !isFullyReceived(progress) ? (
            <div className="content-block">
              <p style={{ color: '#92400e', fontSize: '13px', fontWeight: 600 }} title={`Pending quantity: ${progress.pending}`}>
                Not fully received — {progress.pending} pending. Record the delivery on <a href="/material-receipts">Material Receipts</a>.
              </p>
            </div>
          ) : (
            <div className="content-block">
              <p style={{ color: '#92400e', fontSize: '13px', fontWeight: 600 }}>
                Your department can view vendor records; only Store can create a Vendor Delivery Record.
              </p>
            </div>
          )
        )}

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Vendor Delivery Records ({receipts.length + vendorDeliveryRecords.length})</h3>
          </div>
          {vendorRecordOpenError && <div role="alert" className="form-error">{vendorRecordOpenError}</div>}
          {openedVendorDeliveryRecord && (
            <div className="content-block" aria-label={`Vendor Delivery Record ${openedVendorDeliveryRecord.recordNumber}`}>
              <div className="block-header">
                <h4 className="block-title">Vendor Delivery Record {openedVendorDeliveryRecord.recordNumber}</h4>
                <button type="button" className="button-small button-secondary" onClick={() => setOpenedVendorDeliveryRecord(null)}>Close</button>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '10px' }}>
                <div><strong>Purchase Order:</strong> {openedVendorDeliveryRecord.poNumber || selected.reference}</div>
                <div><strong>Receipt Number:</strong> {openedVendorDeliveryRecord.receiptNumber || openedReceipt?.receiptNumber || '—'}</div>
                <div><strong>Date:</strong> {openedReceipt?.receiptDate || openedVendorDeliveryRecord.receiptDate || openedVendorDeliveryRecord.invoiceDate || '—'}</div>
                <div><strong>Invoice Number:</strong> {openedVendorDeliveryRecord.invoiceNumber || '—'}</div>
                <div><strong>Delivery Challan Number:</strong> {openedVendorDeliveryRecord.dcNumber || '—'}</div>
                <div><strong>Vehicle:</strong> {openedVendorDeliveryRecord.vehicleNumber || '—'}</div>
                <div><strong>Delivered By:</strong> {openedVendorDeliveryRecord.deliveredBy || '—'}</div>
                <div><strong>Quantity Received:</strong> {openedReceipt
                  ? num((Array.isArray(openedReceipt.items) ? openedReceipt.items : []).reduce((sum, item) => sum + num(item.receivedQty), 0))
                  : openedVendorDeliveryRecord.quantityReceived ?? '—'}</div>
                <div><strong>Quality Check Status:</strong> {openedReceipt?.qcStatus || openedVendorDeliveryRecord.qualityCheckStatus || '—'}</div>
                <div><strong>Contact:</strong> {openedVendorDeliveryRecord.contactNumber || '—'}</div>
                <div><strong>Transporter:</strong> {openedVendorDeliveryRecord.transporter || '—'}</div>
                <div><strong>Remarks:</strong> {openedVendorDeliveryRecord.remarks || '—'}</div>
              </div>
              <div style={{ marginTop: '12px' }}>
                <strong>Supporting Documents:</strong>
                {(Array.isArray(openedVendorDeliveryRecord.documents) ? openedVendorDeliveryRecord.documents : []).length === 0 && !openedReceiptReport
                  ? <span> None</span>
                  : <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '8px' }}>
                    {(Array.isArray(openedVendorDeliveryRecord.documents) ? openedVendorDeliveryRecord.documents : []).map((document) => (
                      <button
                        key={document.id}
                        type="button"
                        className="button-small button-secondary"
                        onClick={() => openWorkflowDocument(document, (error) => flash('err', `Document could not be opened: ${error.message}`))}
                      >
                        {document.name}
                      </button>
                    ))}
                    {openedReceiptReport && (
                      <button
                        key={openedReceiptReport.id}
                        type="button"
                        className="button-small button-secondary"
                        onClick={() => downloadWorkflowDocument(openedReceiptReport).catch((error) => flash('err', `QC report could not be downloaded: ${error.message}`))}
                      >
                        Download QC Report
                      </button>
                    )}
                  </div>}
              </div>
            </div>
          )}
          {receipts.length === 0 && vendorDeliveryRecords.length === 0 ? (
            <p style={{ color: '#64748b', fontSize: '13px' }}>
              {progress.lines.length === 0
                ? 'No vendor delivery records are attached to this PO.'
                : "No delivery recorded against this PO yet — enter the vendor's tax invoice above."}
            </p>
          ) : receipts.length > 0 ? (
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr>
                    <th>Receipt No</th><th>Date</th><th>Invoice No</th><th>DC No</th><th>Vehicle</th>
                    <th>Delivered By</th><th>Qty Received</th><th>Quality Check</th><th>Documents</th><th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {receipts.map((r) => (
                    <tr key={r.receiptNumber}>
                      <td><strong>{r.receiptNumber}</strong></td>
                      <td>{r.receiptDate}</td>
                      <td>{r.invoiceNumber || '—'}</td>
                      <td>{r.dcNumber || '—'}</td>
                      <td>{r.vehicleNumber || '—'}</td>
                      <td>{r.deliveredBy ? `${r.deliveredBy}${r.contactNumber ? ` · ${r.contactNumber}` : ''}` : '—'}</td>
                      <td>{num((Array.isArray(r.items) ? r.items : []).reduce((a, i) => a + num(i.receivedQty), 0))}</td>
                      <td><span className={badgeClass(r.qcStatus || 'Pending')}>{r.qcStatus || 'Pending Quality Check'}</span></td>
                      <td>
                        {(Array.isArray(r.documents) ? r.documents : []).length + (reportForReceipt(r) ? 1 : 0)} file(s)
                        {reportForReceipt(r) && (
                          <button
                            type="button"
                            className="button-small button-secondary"
                            style={{ marginLeft: '6px' }}
                            onClick={() => downloadWorkflowDocument(reportForReceipt(r)).catch((error) => flash('err', `QC report could not be downloaded: ${error.message}`))}
                          >
                            QC Report
                          </button>
                        )}
                      </td>
                      <td>
                        <button
                          className="button-small button-secondary"
                          onClick={() => navigate('/material-receipts', { state: { openReceipt: r.receiptNumber } })}
                        >
                          Open
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {vendorDeliveryRecords.length > 0 && (
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr><th>Record No</th><th>Date</th><th>Invoice No</th><th>DC No</th><th>Vehicle</th><th>Delivered By</th><th>Documents</th><th>Remarks</th><th>Action</th></tr>
                </thead>
                <tbody>
                  {vendorDeliveryRecords.map((record) => (
                    <tr key={record.recordNumber}>
                      <td><strong>{record.recordNumber}</strong></td>
                      <td>{record.createdAt ? new Date(record.createdAt).toLocaleDateString() : '—'}</td>
                      <td>{record.invoiceNumber || '—'}</td>
                      <td>{record.dcNumber || '—'}</td>
                      <td>{record.vehicleNumber || '—'}</td>
                      <td>{record.deliveredBy ? `${record.deliveredBy} · ${record.contactNumber}` : '—'}</td>
                      <td>
                        {(Array.isArray(record.documents) ? record.documents : []).map((document) => (
                          <button key={document.id} type="button" className="button-small button-secondary" onClick={() => openWorkflowDocument(document, (error) => flash('err', `Document could not be opened: ${error.message}`))}>
                            {document.name}
                          </button>
                        ))}
                      </td>
                      <td>{record.remarks || '—'}</td>
                      <td>
                        <button
                          type="button"
                          className="button-small button-secondary"
                          disabled={openingVendorRecordNumber === record.recordNumber}
                          onClick={() => openVendorDeliveryRecord(record.recordNumber)}
                        >
                          {openingVendorRecordNumber === record.recordNumber ? 'Opening…' : 'Open'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    );
  }

  /* ------------------------------ vendor list ------------------------------ */
  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <h1 className="page-title">Vendor / Supplier Record</h1>
        </div>
        <div className="header-actions">
          <NotificationsPanel />
          <button className="button-secondary" onClick={() => navigate('/material-receipts')}>Material Receipts</button>
        </div>
      </div>

      {messageBox}
      {poLoadError && <div role="alert" className="form-error">{poLoadError}</div>}
        {receiptLoadError && <div role="alert" className="form-error">{receiptLoadError}</div>}

      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">Vendor Purchase Orders ({filteredPOs.length === pos.length ? pos.length : `${filteredPOs.length} of ${pos.length}`})</h3>
        </div>
        <RecordSearchBar
          value={search}
          onChange={setSearch}
          placeholder="Search PO Number, Supplier, Material..."
          label="Search vendor purchase orders"
        />
        <div className="history-table-wrapper">
          <table className="history-table">
            <thead>
              <tr>
                <th>PO Number</th><th>Vendor / Supplier</th><th>PO Date</th><th>Sales Order</th>
                <th>Materials</th><th>Ordered</th><th>Received</th><th>Pending</th><th>Status</th>
                {showReplacementColumn && <th>Replacement</th>}
                <th>Accepted</th><th>Rejected</th><th>Action</th>
              </tr>
            </thead>
            <tbody>
              {pos.length === 0 ? (
                <tr><td colSpan={showReplacementColumn ? 13 : 12} className="no-history-row">No Purchase Orders yet.</td></tr>
              ) : filteredPOs.length === 0 ? (
                <tr><td colSpan={showReplacementColumn ? 13 : 12} className="no-history-row">No Purchase Orders match your search. Try another term or clear the search.</td></tr>
              ) : (
                filteredPOs.map(({ po: p, progress: prog }) => {
                  return (
                    <tr key={p.reference}>
                      <td><strong>{p.reference}</strong></td>
                      <td>{p.vendor || p.payload?.vendorDetails?.companyName || '—'}</td>
                      <td>{p.date || p.payload?.poDetails?.poDate || '—'}</td>
                      <td>{p.payload?.poDetails?.salesOrderRef || '—'}</td>
                      <td>{prog.lines.length > 0 ? prog.lines.length : 'No materials'}</td>
                      <td>{prog.ordered}</td>
                      <td>{prog.received}</td>
                      <td><strong style={{ color: prog.pending > 0 ? '#b91c1c' : '#166534' }}>{prog.pending}</strong></td>
                      <td>
                        <span className={badgeClass(prog.computedStatus || p.status)}>{prog.computedStatus || p.status}</span>
                      </td>
                      {showReplacementColumn && <td>{prog.replacementReceived > 0 ? prog.replacementReceived : '—'}</td>}
                      <td>{prog.accepted}</td>
                      <td>{prog.rejected}</td>
                      <td>
                        {!prog.lines.length || prog.ordered <= 0 ? '—' : canCreateVendorDeliveryRecord(prog) ? (
                          <button className="button-small button-secondary" onClick={() => setSelectedPO(p.reference)}>
                            {canCreate ? 'Create Vendor Delivery Record' : 'View'}
                          </button>
                        ) : (
                          <div>
                            <button className="button-small button-secondary" disabled title={`Pending quantity: ${prog.pending}`}>
                              Not fully received
                            </button>
                            <div><a href="/material-receipts">Material Receipts</a></div>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
};

export default VendorSupplierRecordPage;

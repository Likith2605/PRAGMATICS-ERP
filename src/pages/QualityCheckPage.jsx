import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Download, FileText } from 'lucide-react';
import { createWorker } from 'tesseract.js';
import NotificationsPanel from '../components/NotificationsPanel.jsx';
import RecordSearchBar from '../components/RecordSearchBar.jsx';
import { filterMaterialRecords } from '../utils/historySearch.js';
import { hasPermission } from '../utils/permissions.js';
import { ensureQualityCheckReport } from '../services/qualityCheckReportService.js';
import { listMaterialReceiptsApi, listMaterialReceiptQualityChecksApi } from '../services/materialReceiptApi.js';
import {
  getQualityChecks,
  getQualityCheckForReceipt,
  getDebitNotesForQualityCheck,
  saveQualityCheck,
  postApprovedMaterialToInventory,
  QC_STATUS
} from '../utils/workflowService.js';
import { getWorkflowDocument, openWorkflowDocument, saveWorkflowDocument } from '../utils/workflowFiles.js';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const badgeClass = (status) => `status-badge st-${String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
const num = (v) => Number(v) || 0;
const findExistingInspectionLine = (receiptLine, inspectionLines) => {
  const receiptLineNumber = Number(receiptLine.receiptLineNumber) || 0;
  if (receiptLineNumber) {
    const matches = inspectionLines.filter((line) => Number(line.receiptLineNumber) === receiptLineNumber);
    if (matches.length === 1) return matches[0];
  }
  const materialCode = String(receiptLine.materialCode || '').trim().toLowerCase();
  if (!materialCode) return null;
  const matches = inspectionLines.filter((line) =>
    String(line.materialCode || '').trim().toLowerCase() === materialCode &&
    String(line.batchNumber || '') === String(receiptLine.batchNumber || '') &&
    String(line.lotNumber || '') === String(receiptLine.lotNumber || '')
  );
  return matches.length === 1 ? matches[0] : null;
};

const QualityCheckPage = () => {
  const navigate = useNavigate();
  const [tab, setTab] = useState('queue');
  const [queueSearch, setQueueSearch] = useState('');
  const [inspectionSearch, setInspectionSearch] = useState('');
  const [inspectReceipt, setInspectReceipt] = useState(null);
  const [openQC, setOpenQC] = useState(null);
  const [reportBusy, setReportBusy] = useState('');
  const [message, setMessage] = useState(null);
  const [tick, setTick] = useState(0);
  const [serverReceipts, setServerReceipts] = useState([]);
  const [serverReceiptQCs, setServerReceiptQCs] = useState([]);
  const [receiptListReady, setReceiptListReady] = useState(false);
  const [receiptListFailed, setReceiptListFailed] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    let active = true;
    Promise.all([listMaterialReceiptsApi(), listMaterialReceiptQualityChecksApi()])
      .then(([rows, checks]) => { if (active) { setServerReceipts(rows); setServerReceiptQCs(checks); setReceiptListFailed(false); setReceiptListReady(true); } })
      .catch((error) => { if (active) { setServerReceipts([]); setServerReceiptQCs([]); setReceiptListFailed(true); setReceiptListReady(true); setMessage({ type: 'err', text: `PostgreSQL receipt or Quality Check data could not be loaded: ${error.message}` }); } });
    return () => { active = false; };
  }, [tick]);

  /* Notification deep link: /quality-checks?receipt=MR-xxxx opens the
     inspection (or the saved Quality Check when it already exists). */
  useEffect(() => {
    const rec = searchParams.get('receipt');
    if (rec) {
      if (!receiptListReady) return;
      if (receiptListFailed) { setSearchParams({}, { replace: true }); return; }
      const receipt = serverReceipts.find((row) => String(row.receiptNumber) === String(rec)) || null;
      if (!receipt) {
        setSearchParams({}, { replace: true });
        setMessage({ type: 'err', text: `Material Receipt ${rec} could not be found. Refresh the receipt list and try again.` });
        return;
      }
      const existing = getQualityCheckForReceipt(rec);
      setTab('queue');
      if (existing) {
        setInspectReceipt(null);
        setOpenQC(existing.qcNumber);
      } else {
        setOpenQC(null);
        setInspectReceipt(rec);
      }
      setSearchParams({}, { replace: true });
      return;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, receiptListReady, receiptListFailed]);

  const receipts = serverReceipts;
  const qcs = useMemo(() => [
    ...serverReceiptQCs,
    ...getQualityChecks().filter((check) => !check.indentNumber && check.receiptNumber)
  ].filter((check, index, rows) => rows.findIndex((row) => String(row.qcNumber) === String(check.qcNumber)) === index),
  [tick, serverReceiptQCs]);
  const canManageProductionQuality = hasPermission('production.qc.manage');
  const isStoreUser = hasPermission('store.module') && !hasPermission('purchase.order');
  const canPostReceiptToInventory = hasPermission('*') || (isStoreUser && hasPermission('receipt.create'));

  const queue = receipts.filter((r) => !r.qcNumber);
  const filteredQueue = filterMaterialRecords(queue, queueSearch, ['receiptNumber','projectId','poNumber','soNumber','vendor','invoiceNumber','qcStatus','inspectionStatus','receiptDate']);
  const filteredQcs = filterMaterialRecords(qcs, inspectionSearch, ['qcNumber','receiptNumber','projectId','poNumber','inspector','inspectionDate','status','vendor','invoiceNumber','soNumber']);
  const flash = (type, text) => {
    setMessage({ type, text });
    setTick((t) => t + 1);
    setTimeout(() => setMessage(null), 7000);
  };

  const createOrDownloadReport = async (check, { download = true, forceGenerate = false } = {}) => {
    const receipt = serverReceipts.find((row) => String(row.receiptNumber) === String(check.receiptNumber)) || {};
    const result = await ensureQualityCheckReport(check, receipt, {
      canGenerate: canManageProductionQuality,
      forceGenerate,
      download
    });
    if (result.generated) {
      setServerReceiptQCs((current) => [
        result.record,
        ...current.filter((row) => String(row.qcNumber) !== String(result.record.qcNumber))
      ]);
    }
    return result.reportDocument;
  };

  const handleReportAction = async (check, options = {}) => {
    setReportBusy(check.qcNumber);
    try {
      await createOrDownloadReport(check, options);
      if (options.download !== false) flash('ok', `Quality Check report ${check.qcNumber} downloaded.`);
    } catch (error) {
      flash('err', `Quality Check report could not be generated or downloaded: ${error.message}`);
    } finally {
      setReportBusy('');
    }
  };

  const qc = openQC ? qcs.find((check) => String(check.qcNumber) === String(openQC)) || null : null;

  if (inspectReceipt) {
    const inspectTarget = inspectReceipt;
    return (
      <section className={`page-section${isStoreUser ? ' store-screen' : ''}`}>
        <div className="page-header">
          <div>
            <h1 className="page-title">
              {`Inspect Receipt ${inspectReceipt}`}
            </h1>
            <p className="page-description">Accepted + Rejected must equal the received quantity.</p>
          </div>
          <div className="header-actions">
            <NotificationsPanel />
            <button className="button-secondary" onClick={() => setInspectReceipt(null)}>��� Back</button>
          </div>
        </div>

        {/* Errors must stay visible here. The key deliberately excludes `tick`
            so a failed save does NOT remount the form and wipe what was typed. */}
        {message && (
          <div
            role="alert"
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

        {canManageProductionQuality ? (
          <InspectionForm
            key={inspectTarget}
            receiptNumber={inspectReceipt}
            receiptRecord={serverReceipts.find((row) => String(row.receiptNumber) === String(inspectReceipt)) || null}
            serverQC={serverReceiptQCs.find((row) => String(row.receiptNumber) === String(inspectReceipt)) || null}
            onDone={async (qcNumber) => {
              let refreshedChecks;
              try {
                refreshedChecks = await listMaterialReceiptQualityChecksApi();
                setServerReceiptQCs(refreshedChecks);
              }
              catch (error) { flash('err', `Quality Check was saved, but PostgreSQL refresh failed: ${error.message}`); return; }
              setInspectReceipt(null);
              setOpenQC(qcNumber);
              const savedCheck = refreshedChecks.find((row) => String(row.qcNumber) === String(qcNumber));
              if (savedCheck) {
                try {
                  await createOrDownloadReport(savedCheck, { download: false, forceGenerate: true });
                  flash('ok', `Quality Check ${qcNumber} saved and its report version generated.`);
                } catch (error) {
                  flash('err', `Quality Check ${qcNumber} was saved, but its report could not be generated: ${error.message}`);
                }
              } else {
                flash('ok', `Quality Check ${qcNumber} saved.`);
              }
            }}
            onError={(err) => flash('err', err.message)}
          />
        ) : (
          <div role="alert" className="content-block" style={{ color: '#92400e' }}>
            Quality inspections can only be entered by authorized Quality / Production users. You can download a report from a saved inspection when one is available.
          </div>
        )}
      </section>
    );
  }

  if (qc) {
    const posted = qc.postedToInventory;
    const qcDebitNotes = getDebitNotesForQualityCheck(qc.qcNumber);
    return (
      <section className={`page-section${isStoreUser ? ' store-screen' : ''}`}>
        <div className="page-header">
          <div>
            <h1 className="page-title">Quality Check {qc.qcNumber}</h1>
            <p className="page-description">
              PO {qc.poNumber} ,%V% Receipt {qc.receiptNumber || '���'} ,%V% SO {qc.soNumber || '���'}
            </p>
          </div>
          <div className="header-actions">
            <NotificationsPanel />
            <button className="button-secondary" onClick={() => { setOpenQC(null); setTick((t) => t + 1); }}>��� Back</button>
          </div>
        </div>

        {message && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', marginBottom: '16px', fontWeight: 600, background: '#fee2e2', color: '#b91c1c' }}>
            {message.text}
          </div>
        )}

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Inspection Summary</h3>
            <span className={badgeClass(qc.status)}>{qc.status}</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
            <div><strong>PO:</strong> {qc.poNumber}</div>
            <div><strong>Receipt:</strong> {qc.receiptNumber || '���'}</div>
            <div><strong>Sales Order:</strong> {qc.soNumber || '���'}</div>
            <div><strong>Vendor:</strong> {qc.vendor || '���'}</div>
            <div><strong>Delivered By:</strong> {qc.deliveredBy || '���'}</div>
            <div><strong>Contact:</strong> {qc.contactNumber || '���'}</div>
            <div><strong>Transporter:</strong> {qc.transporter || '���'}</div>
            <div><strong>Inspector:</strong> {qc.inspector}</div>
            <div><strong>Inspection Date:</strong> {qc.inspectionDate}</div>
            <div><strong>Inventory Posted:</strong> {posted ? 'Yes' : 'No'}</div>
          </div>
          {qc.remarks && <p style={{ marginTop: '8px' }}><strong>Remarks:</strong> {qc.remarks}</p>}
          {Array.isArray(qc.inspectionImages) && qc.inspectionImages.length > 0 && (
            <div style={{ marginTop: '12px' }}>
              <strong>Inspection images / test certificates:</strong>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '8px' }}>
                {qc.inspectionImages.map((document) => (
                  <button
                    key={document.id}
                    type="button"
                    className="button-small button-secondary"
                    onClick={() => openWorkflowDocument(document, (error) => flash('err', `Inspection file could not be opened: ${error.message}`))}
                  >
                    <FileText size={14} aria-hidden="true" /> {document.caption || document.name}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Received | Accepted | Rejected</h3>
          </div>
          <div className="history-table-wrapper">
            <table className="history-table">
              <thead>
                <tr>
                  <th>SL.No</th>
                  <th>Material</th><th>Batch / Lot</th><th>Unit</th><th>Received</th><th>Accepted</th><th>Rejected</th>
                  <th>Quality Parameters</th><th>Result</th><th>Rejection Reason</th>
                </tr>
              </thead>
              <tbody>
                {qc.items.map((it, idx) => (
                  <tr key={idx}>
                    <td>{idx + 1}</td>
                    <td><strong>{it.materialName}</strong></td>
                    <td>
                      {it.batchNumber || it.lotNumber ? (
                        <>
                          {it.batchNumber || '���'}
                          {it.lotNumber ? <div className="muted-text" style={{ fontSize: '11px' }}>Lot {it.lotNumber}</div> : null}
                        </>
                      ) : (
                        '���'
                      )}
                    </td>
                    <td>{it.unit}</td>
                    <td>{num(it.receivedQty)}</td>
                    <td style={{ color: '#166534', fontWeight: 700 }}>{num(it.acceptedQty)}</td>
                    <td style={{ color: num(it.rejectedQty) > 0 ? '#b91c1c' : 'inherit', fontWeight: 700 }}>{num(it.rejectedQty)}</td>
                    <td>{it.parameters || '���'}</td>
                    <td><span className={badgeClass(it.result)}>{it.result}</span></td>
                    <td>{it.rejectionReason || '���'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="form-actions" style={{ justifyContent: 'flex-start', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="button-secondary"
              disabled={reportBusy === qc.qcNumber}
              onClick={() => handleReportAction(qc)}
            >
              <Download size={14} aria-hidden="true" /> {reportBusy === qc.qcNumber ? 'Preparing report���' : 'Download Report'}
            </button>
            {qc.receiptNumber && (
              <button className="button-secondary" onClick={() => navigate('/material-receipts', { state: { openReceipt: qc.receiptNumber } })}>
                Open Receipt {qc.receiptNumber}
              </button>
            )}
            {canPostReceiptToInventory && qc.receiptNumber && !posted && num(qc.items.reduce((a, i) => a + num(i.acceptedQty), 0)) > 0 && (
              <button
                className="button-primary"
                onClick={async () => {
                  try {
                    await postApprovedMaterialToInventory(qc.qcNumber);
                    flash('ok', 'Approved quantity added to inventory.');
                  } catch (err) {
                    flash('err', err.message);
                  }
                }}
              >
                Store: Confirm into Inventory
              </button>
            )}
            {posted && <span className={badgeClass('Posted')}>Added to inventory</span>}
          </div>
        </div>

        {qcDebitNotes.length > 0 && (
          <div className="content-block">
            <div className="block-header">
              <h3 className="block-title">Debit Notes (read-only)</h3>
              <span className="muted-text">Rejected material claimed from the vendor</span>
            </div>
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr><th>Debit Note</th><th>Date</th><th>Rejection Report</th><th>Qty</th><th>Debit Value</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {qcDebitNotes.map((d) => (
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
                      <td>{d.rejectionNumber || '���'}</td>
                      <td>{num(d.totalDebitQty)}</td>
                      <td><strong>��c%{num(d.grandTotal).toFixed(2)}</strong></td>
                      <td><span className={badgeClass(d.status)}>{d.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p style={{ marginTop: '10px', color: '#475569', fontSize: '12.5px' }}>
              A Debit Note only records the credit due for rejected material. Accepted quantities, this inspection and
              inventory are unchanged.
            </p>
          </div>
        )}

        <div className="content-block">
          <div className="block-header"><h3 className="block-title">History</h3></div>
          <div className="history-table-wrapper">
            <table className="history-table">
              <thead><tr><th>Date / Time</th><th>User</th><th>Department</th><th>Action</th><th>Details</th></tr></thead>
              <tbody>
                {(qc.history || []).slice().reverse().map((h, idx) => (
                  <tr key={idx}><td>{h.at}</td><td>{h.name}</td><td>{h.dept}</td><td>{h.action}</td><td>{h.details || '���'}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className={`page-section${isStoreUser ? ' store-screen' : ''}`}>
      <div className="page-header">
        <div>
          <h1 className="page-title">Quality Check</h1>
          <p className="page-description">Project Store · Quality Inspection Register</p>
        </div>
        <div className="header-actions">
          <NotificationsPanel />
        </div>
      </div>

      {/* Full-width search bar below page heading and description */}
      <div className="full-width-search-bar">
        <RecordSearchBar
          value={queueSearch}
          onChange={setQueueSearch}
          placeholder="Search Project ID, Receipt No, PO No, SO No, Vendor, Invoice No..."
          label="Search material receipts and inspections"
        />
      </div>

      <div className="tab-nav">
        <button className={`tab-link ${tab === 'queue' ? 'active' : ''}`} onClick={() => setTab('queue')}>
          Awaiting Inspection ({queue.length})
        </button>
        <button className={`tab-link ${tab === 'inspections' ? 'active' : ''}`} onClick={() => setTab('inspections')}>
          Inspections ({qcs.length})
        </button>
      </div>

      {message && (
        <div style={{ padding: '10px 14px', borderRadius: '8px', marginBottom: '16px', fontWeight: 600, background: '#fee2e2', color: '#b91c1c' }}>
          {message.text}
        </div>
      )}

      <div className="content-block">
        {tab === 'queue' ? (
          <>
            <div className="block-header">
              <h3 className="block-title">Material awaiting quality inspection</h3>
            </div>
            <RecordSearchBar value={queueSearch} onChange={setQueueSearch} placeholder="Search receipt, project, PO, SO, vendor..." label="Search awaiting inspections" />
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr>
                    <th>Receipt No</th><th>Date</th><th>Project ID</th><th>PO</th><th>SO</th><th>Vendor</th><th>Invoice</th><th>Materials</th><th>QC Status</th><th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredQueue.length === 0 ? (
                    <tr><td colSpan="10" className="no-history-row">{queue.length ? 'No awaiting inspections match your search.' : 'No material awaiting quality check.'}</td></tr>
                  ) : (
                    filteredQueue.map((r) => (
                      <tr key={r.receiptNumber}>
                        <td><strong>{r.receiptNumber}</strong></td>
                        <td>{r.receiptDate}</td>
                        <td>{r.projectId || '���'}</td>
                        <td>{r.poNumber}</td>
                        <td>{r.soNumber || '���'}</td>
                        <td>{r.vendor}</td>
                        <td>{r.invoiceNumber}</td>
                        <td>{r.items?.length || 0}</td>
                        <td>
                          <span className={badgeClass(r.qcStatus || 'Pending')}>{r.qcStatus || 'Pending'}</span>
                        </td>
                        <td>
                          <button className="button-small button-secondary" disabled={!canManageProductionQuality || !Array.isArray(r.items) || r.items.length === 0} onClick={() => setInspectReceipt(r.receiptNumber)}>
                            {!Array.isArray(r.items) || r.items.length === 0 ? 'No Materials' : canManageProductionQuality ? 'Start Inspection' : 'View'}
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

          </>
        ) : (
          <>
            <div className="block-header">
              <h3 className="block-title">Inspections</h3>
            </div>
            <RecordSearchBar value={inspectionSearch} onChange={setInspectionSearch} placeholder="Search QC, receipt, project, PO, status..." label="Search inspections" />
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr>
                    <th>QC No</th><th>Date</th><th>Receipt</th><th>Project ID</th><th>PO</th><th>Inspector</th><th>Accepted</th><th>Rejected</th><th>Status</th><th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredQcs.length === 0 ? (
                    <tr><td colSpan="10" className="no-history-row">{qcs.length ? 'No inspections match your search.' : 'No inspections recorded yet.'}</td></tr>
                  ) : (
                    filteredQcs.map((q) => {
                      const accepted = q.items.reduce((a, i) => a + num(i.acceptedQty), 0);
                      const rejected = q.items.reduce((a, i) => a + num(i.rejectedQty), 0);
                      return (
                        <tr key={q.qcNumber}>
                          <td><strong>{q.qcNumber}</strong></td>
                          <td>{q.inspectionDate}</td>
                          <td>{q.receiptNumber || '���'}</td>
                          <td>{q.projectId || '���'}</td>
                          <td>{q.poNumber}</td>
                          <td>{q.inspector}</td>
                          <td style={{ color: '#166534', fontWeight: 700 }}>{accepted}</td>
                          <td style={{ color: rejected > 0 ? '#b91c1c' : 'inherit', fontWeight: 700 }}>{rejected}</td>
                          <td><span className={badgeClass(q.status)}>{q.status}</span></td>
                          <td style={{ display: 'flex', gap: '6px' }}>
                            <button className="button-small button-secondary" onClick={() => setOpenQC(q.qcNumber)}>View</button>
                            <button
                              className="button-small button-secondary"
                              type="button"
                              title="Download Quality Check Report"
                              aria-label={`Download Quality Check Report ${q.qcNumber}`}
                              disabled={reportBusy === q.qcNumber}
                              onClick={() => handleReportAction(q)}
                            >
                              <Download size={14} aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </section>
  );
};

/* ------------------------------ inspection form ------------------------------ */

const InspectionForm = ({ receiptNumber = '', receiptRecord = null, serverQC = null, onDone, onError }) => {
  /* Only PostgreSQL rows handed in by the page are used as the receipt record. */
  const receipt = receiptRecord || null;
  const existing = serverQC || (receiptNumber ? getQualityCheckForReceipt(receiptNumber) : null);
  const receiptItems = Array.isArray(receipt?.items) ? receipt.items : [];
  const existingItems = Array.isArray(existing?.items) ? existing.items : [];

  const sourceLines = receiptItems.length ? receiptItems : existingItems;

  const [inspectionDate, setInspectionDate] = useState(existing?.inspectionDate || new Date().toISOString().slice(0, 10));
  const [inspector, setInspector] = useState(existing?.inspector || '');
  const [remarks, setRemarks] = useState(existing?.remarks || '');
  const [docs, setDocs] = useState(existing?.documents || []);
  const [inspectionImages, setInspectionImages] = useState(existing?.inspectionImages || existing?.documents || []);
  const [captionDraft, setCaptionDraft] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [uploadingImages, setUploadingImages] = useState(false);
  const [ocrProgress, setOcrProgress] = useState('');
  const ocrWorkerRef = useRef(null);
  const previewUrlsRef = useRef(new Set());
  const [lines, setLines] = useState(
    sourceLines.map((r) => {
      const prev = findExistingInspectionLine(r, existingItems);
      return {
        receiptLineNumber: Number(r.receiptLineNumber) || undefined,
        materialCode: r.materialCode || '',
        materialName: r.materialName || '',
        unit: r.unit || 'Nos',
        batchNumber: r.batchNumber || '',
        internalBatchId: r.internalBatchId || '',
        lotNumber: r.lotNumber || '',
        receivedQty: num(r.receivedQty),
        acceptedQty: prev ? num(prev.acceptedQty) : num(r.receivedQty),
        rejectedQty: prev ? num(prev.rejectedQty) : 0,
        parameters: prev?.parameters || '',
        rejectionReason: prev?.rejectionReason || '',
        remarks: prev?.remarks || ''
      };
    })
  );

  /**
   * Text/flag fields are edited directly. Quantities are kept consistent with
   * the backend rule "Accepted + Rejected === Received": editing one side
   * derives the other, so entering 2 rejected on 4 received immediately shows
   * 2 accepted (and the section totals can never contradict each other).
   */
  const setLine = (idx, field, value) =>
    setLines((prev) =>
      prev.map((l, i) => {
        if (i !== idx) return l;
        if (field !== 'acceptedQty' && field !== 'rejectedQty') return { ...l, [field]: value };

        const received = num(l.receivedQty);
        const typed = Math.min(Math.max(Number(value) || 0, 0), received);
        const next =
          field === 'rejectedQty'
            ? { rejectedQty: typed, acceptedQty: received - typed }
            : { acceptedQty: typed, rejectedQty: received - typed };
        return { ...l, ...next };
      })
    );

  const totalReceived = lines.reduce((a, l) => a + num(l.receivedQty), 0);
  const totalAccepted = lines.reduce((a, l) => a + num(l.acceptedQty), 0);
  const totalRejected = lines.reduce((a, l) => a + num(l.rejectedQty), 0);
  const totalsBalanced = totalAccepted + totalRejected === totalReceived;
  const undecidedLine = lines.find((l) => num(l.acceptedQty) + num(l.rejectedQty) !== num(l.receivedQty));

  useEffect(() => () => {
    if (ocrWorkerRef.current) ocrWorkerRef.current.terminate();
    previewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    previewUrlsRef.current.clear();
  }, []);
  useEffect(() => {
    let active = true;
    inspectionImages.filter((image) => image.id && String(image.type || image.mimeType || '').startsWith('image/') && !image.previewUrl)
      .forEach((image) => {
        getWorkflowDocument(image.id).then((blob) => {
          if (!active || !blob) return;
          const previewUrl = URL.createObjectURL(blob);
          previewUrlsRef.current.add(previewUrl);
          setInspectionImages((current) => current.map((item) => item.id === image.id ? { ...item, previewUrl } : item));
          setDocs((current) => current.map((item) => item.id === image.id ? { ...item, previewUrl } : item));
        }).catch((error) => {
          if (active) setUploadError(`Inspection image could not be previewed: ${error.message}`);
        });
      });
    return () => { active = false; };
  }, [inspectionImages]);

  const uploadInspectionFiles = async (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const invalidFile = files.find((file) =>
      !['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(file.type) ||
      file.size > 10 * 1024 * 1024
    );
    if (invalidFile) {
      setUploadError(
        !['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(invalidFile.type)
          ? `${invalidFile.name}: choose a JPG, PNG, WEBP, or PDF file.`
          : `${invalidFile.name}: each inspection attachment must be 10 MB or smaller.`
      );
      return;
    }
    setUploadingImages(true);
    setUploadError('');
    try {
      for (const file of files) {
        const caption = captionDraft.trim();
        const saved = await saveWorkflowDocument(file, {
          scope: 'workflow',
          metadata: {
            qualityCheckUpload: true,
            qcNumber: existing?.qcNumber || '',
            receiptNumber,
            caption
          }
        });
        const uploaded = {
          ...saved,
          caption,
          previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : '',
          file
        };
        if (uploaded.previewUrl) previewUrlsRef.current.add(uploaded.previewUrl);
        setDocs((current) => [...current, uploaded]);
        setInspectionImages((current) => [...current, uploaded]);
      }
      setCaptionDraft('');
    } catch (error) {
      setUploadError(error.message);
    } finally {
      setUploadingImages(false);
    }
  };

  const updateInspectionImage = (id, fields) => {
    setInspectionImages((current) => current.map((item) => item.id === id ? { ...item, ...fields } : item));
    setDocs((current) => current.map((item) => item.id === id ? { ...item, ...fields } : item));
  };

  const removeInspectionImage = (id) => {
    const item = inspectionImages.find((entry) => entry.id === id);
    if (item?.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
      previewUrlsRef.current.delete(item.previewUrl);
    }
    setInspectionImages((current) => current.filter((entry) => entry.id !== id));
    setDocs((current) => current.filter((entry) => entry.id !== id));
  };

  const readImageText = async (image) => {
    setOcrProgress('Starting local English OCR���');
    setUploadError('');
    try {
      const worker = await createWorker('eng', 1, {
        workerPath: '/tesseract/worker.min.js',
        corePath: '/tesseract/tesseract-core.wasm.js',
        langPath: '/tesseract',
        logger: (progress) => {
          if (progress.status === 'recognizing text') {
            setOcrProgress(`Reading text: ${Math.round((progress.progress || 0) * 100)}%`);
          }
        }
      });
      ocrWorkerRef.current = worker;
      const source = image.file || await getWorkflowDocument(image.id);
      if (!source) throw new Error('The selected image could not be loaded from PostgreSQL.');
      const result = await worker.recognize(source);
      const text = result.data.text || '';
      const confidence = Number(result.data.confidence) || 0;
      updateInspectionImage(image.id, { ocrText: text, ocrConfidence: confidence });
      setOcrProgress('');
      await worker.terminate();
      ocrWorkerRef.current = null;
    } catch (error) {
      setOcrProgress('');
      setUploadError(`OCR could not read this image: ${error.message}`);
      if (ocrWorkerRef.current) {
        await ocrWorkerRef.current.terminate();
        ocrWorkerRef.current = null;
      }
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    try {
      const result = await saveQualityCheck({
        receiptNumber,
        inspectionDate,
        inspector,
        remarks,
        items: lines,
        documents: docs.map(({ previewUrl, file, ...document }) => document),
        inspectionImages: inspectionImages.map(({ previewUrl, file, ...image }) => image)
      });
      onDone(result.qcNumber);
    } catch (err) {
      onError(err);
    }
  };

  if (!receipt) {
    return (
      <div role="alert" className="content-block" style={{ color: '#b91c1c' }}>
        This Material Receipt is no longer available. Return to the inspection queue and reopen the record.
      </div>
    );
  }

  if (sourceLines.length === 0) {
    return (
      <div role="alert" className="content-block" style={{ color: '#92400e' }}>
        No material lines are recorded for receipt {receipt.receiptNumber}.
        Add the received material quantities before starting a Quality Check.
      </div>
    );
  }

  return (
    <form className="quotation-form" onSubmit={submit}>
      <div className="form-section">
        <div className="section-heading"><h3>Inspection Details</h3></div>
        <div className="section-grid">
          <div className="field-group">
            <label>Receipt No</label>
            <input value={receipt.receiptNumber} readOnly />
          </div>
          <div className="field-group">
            <label>PO Number</label>
            <input value={receipt.poNumber} readOnly />
          </div>
          <div className="field-group">
            <label>Sales Order</label>
            <input value={receipt.soNumber || '���'} readOnly />
          </div>
          <div className="field-group">
            <label>Delivered By</label>
            <input
              value={
                receipt?.deliveredBy
                  ? `${receipt.deliveredBy}${receipt.contactNumber ? ` ,%V% ${receipt.contactNumber}` : ''}${receipt.transporter ? ` (${receipt.transporter})` : ''}`
                  : '���'
              }
              readOnly
            />
          </div>
          <div className="field-group">
            <label>Inspection Date *</label>
            <input type="date" required value={inspectionDate} onChange={(e) => setInspectionDate(e.target.value)} />
          </div>
          <div className="field-group">
            <label>Inspector Name *</label>
            <input required value={inspector} onChange={(e) => setInspector(e.target.value)} placeholder="Quality inspector" />
          </div>
          <div className="field-group full-width">
            <label>Inspection remarks</label>
            <textarea rows="2" value={remarks} onChange={(e) => setRemarks(e.target.value)} />
          </div>
        </div>
      </div>

      <div className="form-section">
        <div className="section-heading">
          <h3>
            Received {totalReceived} | Accepted {totalAccepted} | Rejected {totalRejected}
          </h3>
          {!totalsBalanced && (
            <p role="alert" style={{ margin: '6px 0 0', fontSize: '13px', fontWeight: 700, color: '#b91c1c' }}>
              Accepted + Rejected must equal Received
              {undecidedLine ? ` ��� check "${undecidedLine.materialName}"` : ''}.
            </p>
          )}
          {totalsBalanced && (
            <p style={{ margin: '6px 0 0', fontSize: '13px', color: '#64748b' }}>
              Accepted = Received ��� Rejected (updates automatically).
            </p>
          )}
        </div>
        <div className="history-table-wrapper">
          <table className="history-table">
            <thead>
              <tr>
                <th>SL.No</th>
                <th>Material</th><th>Lot No</th><th>Unit</th><th>Received Qty</th><th>Accepted Qty</th><th>Rejected Qty</th>
                <th>Quality Parameters</th><th>Rejection Reason</th><th>Remarks</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => (
                <tr key={`${l.materialCode}-${idx}`}>
                  <td>{idx + 1}</td>
                  <td>
                    <strong>{l.materialName}</strong>
                    {l.batchNumber ? (
                      <>
                        <br />
                        <small>Batch {l.batchNumber}</small>
                      </>
                    ) : null}
                  </td>
                  <td>
                    <input
                      className="action-select form-input"
                      value={l.lotNumber || ''}
                      readOnly
                      placeholder="Lot No"
                      title="Lot number entered by Store on this Material Receipt line"
                    />
                  </td>
                  <td>{l.unit}</td>
                  <td>{num(l.receivedQty)}</td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      max={num(l.receivedQty)}
                      className="action-select form-input"
                      value={l.acceptedQty}
                      onChange={(e) => setLine(idx, 'acceptedQty', e.target.value)}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      max={num(l.receivedQty)}
                      className="action-select form-input"
                      value={l.rejectedQty}
                      onChange={(e) => setLine(idx, 'rejectedQty', e.target.value)}
                    />
                  </td>
                  <td>
                    <input className="action-select form-input" value={l.parameters} onChange={(e) => setLine(idx, 'parameters', e.target.value)} placeholder="e.g. hardness, dims" />
                  </td>
                  <td>
                    <input className="action-select form-input" value={l.rejectionReason} onChange={(e) => setLine(idx, 'rejectionReason', e.target.value)} placeholder="If rejected" />
                  </td>
                  <td>
                    <input className="action-select form-input" value={l.remarks} onChange={(e) => setLine(idx, 'remarks', e.target.value)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="form-section" style={{ marginTop: '16px' }}>
          <div className="section-heading">
            <h3>Inspection images / test certificate</h3>
            <span className="muted-text">{(uploadingImages) && <ButtonLoader />}{(uploadingImages) && <ButtonLoader />}{uploadingImages ? 'Uploading' : `${inspectionImages.length} attachment(s)`}</span>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label htmlFor="qc-image-caption">Caption for next upload</label>
              <input id="qc-image-caption" value={captionDraft} onChange={(event) => setCaptionDraft(event.target.value)} placeholder="e.g. Surface inspection" />
            </div>
            <div className="field-group">
              <label htmlFor="qc-image-upload">Upload images or certificate (JPG, PNG, WEBP, PDF; max 10 MB each)</label>
              <input
                id="qc-image-upload"
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                multiple
                disabled={uploadingImages}
                onChange={(event) => uploadInspectionFiles(event.target.files)}
              />
            </div>
          </div>
          {uploadError && <div role="alert" className="form-error">{uploadError}</div>}
          {ocrProgress && <p role="status" style={{ color: '#1e40af', fontSize: '13px' }}>{ocrProgress}</p>}
          <p style={{ color: '#92400e', fontSize: '12px' }}>
            OCR is an assist only; handwriting may be recognised poorly. Review the text and copy it into the relevant Quality Parameters or Remarks before saving.
          </p>
          {inspectionImages.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '12px' }}>
              {inspectionImages.map((image) => (
                <div key={image.id} className="content-block" style={{ padding: '12px' }}>
                  {image.previewUrl && (
                    <img
                      src={image.previewUrl}
                      alt={image.caption || image.name}
                      style={{ width: '100%', maxHeight: '180px', objectFit: 'contain', marginBottom: '8px' }}
                    />
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center' }}>
                    <button type="button" className="button-small button-secondary" onClick={() => openWorkflowDocument(image, (error) => setUploadError(error.message))}>
                      <FileText size={14} aria-hidden="true" /> {image.name}
                    </button>
                    <button type="button" className="button-small button-secondary" onClick={() => removeInspectionImage(image.id)}>Remove</button>
                  </div>
                  <label style={{ display: 'block', marginTop: '8px' }}>
                    Caption
                    <input
                      value={image.caption || ''}
                      onChange={(event) => updateInspectionImage(image.id, { caption: event.target.value })}
                      aria-label={`Caption for ${image.name}`}
                    />
                  </label>
                  {String(image.type || image.mimeType || '').startsWith('image/') && (
                    <button
                      type="button"
                      className="button-small button-secondary"
                      disabled={Boolean(ocrProgress)}
                      onClick={() => readImageText(image)}
                      style={{ marginTop: '8px' }}
                    >
                      Read text from image
                    </button>
                  )}
                  {image.ocrText != null && (
                    <label style={{ display: 'block', marginTop: '8px' }}>
                      Recognised text (review and edit)
                      <textarea
                        rows="4"
                        value={image.ocrText}
                        onChange={(event) => updateInspectionImage(image.id, { ocrText: event.target.value })}
                      />
                      <small>OCR confidence: {Number(image.ocrConfidence || 0).toFixed(1)}%</small>
                    </label>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        <p style={{ marginTop: '10px', fontSize: '12.5px', color: '#64748b' }}>
          Saving with a rejected quantity automatically creates a Rejection Report and notifies the Store Department.
          Status: {totalRejected === 0 ? QC_STATUS.APPROVED : totalAccepted === 0 ? QC_STATUS.REJECTED : QC_STATUS.PARTIAL}
        </p>
        {Array.isArray(receipt?.documents) && receipt.documents.length > 0 && (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px' }}>
            {receipt.documents.map((d) => (
              <button key={d.id} type="button" className="button-secondary button-small" onClick={() => openWorkflowDocument(d)}>
                <FileText size={14} aria-hidden="true" /> {d.name}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="form-actions">
        <button type="submit" className="button-primary" disabled={uploadingImages || Boolean(ocrProgress)}>
          {(uploadingImages) && <ButtonLoader />}{(uploadingImages) && <ButtonLoader />}{uploadingImages ? 'Uploading attachments' : existing ? 'Update Inspection' : 'Save Inspection'}
        </button>
      </div>
    </form>
  );
};

export default QualityCheckPage;

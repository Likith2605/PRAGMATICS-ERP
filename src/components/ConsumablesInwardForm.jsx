import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { authHeaders, getStoredAuth } from '../utils/auth.js';
import {
  deleteWorkflowDocument,
  openWorkflowDocument,
  saveWorkflowDocument
} from '../utils/workflowFiles.js';
import {
  getConsumablesPurchaseOrderLines,
  listConsumablesPurchaseOrders
} from '../services/consumablesApi.js';
import { formatConsumablesQty } from '../utils/consumablesPrint.js';
import ConsumablesInwardReceiptDocument from './ConsumablesInwardReceiptDocument.jsx';
import ConsumablesDocumentModal from './ConsumablesDocumentModal.jsx';

const numeric = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const text = (value) => String(value ?? '').trim();
const today = () => new Date().toISOString().slice(0, 10);

const initialInwardState = (receivedBy = '') => ({
  invoiceNumber: '',
  invoiceDate: today(),
  challanNumber: '',
  receivedByName: receivedBy,
  remarks: ''
});

const ConsumablesInwardForm = ({ onCancel, onPosted }) => {
  const navigate = useNavigate();
  const auth = getStoredAuth();
  const defaultReceivedBy = auth?.employeeName || auth?.username || auth?.name || auth?.email || '';
  const [pos, setPos] = useState([]);
  const [loadingPos, setLoadingPos] = useState(true);
  const [posError, setPosError] = useState('');
  const [poInput, setPoInput] = useState('');
  const [matchedPo, setMatchedPo] = useState(null);
  const [poLines, setPOLines] = useState([]);
  const [loadingPo, setLoadingPo] = useState(false);
  const [poLookupError, setPoLookupError] = useState('');
  const [inward, setInward] = useState(() => initialInwardState(defaultReceivedBy));
  const [docs, setDocs] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [formError, setFormError] = useState('');
  const [savedInward, setSavedInward] = useState(null);
  const [previewAction, setPreviewAction] = useState('');
  const lookupRef = useRef(0);

  useEffect(() => {
    let active = true;
    setLoadingPos(true);
    listConsumablesPurchaseOrders()
      .then((records) => {
        if (!active) return;
        setPos(records || []);
        setPosError('');
      })
      .catch((loadError) => {
        if (!active) return;
        setPosError(loadError.message || 'Unable to load Consumables Purchase Orders.');
      })
      .finally(() => {
        if (active) setLoadingPos(false);
      });
    return () => { active = false; };
  }, []);

  const loadPoLines = async (poRecord) => {
    const requestId = lookupRef.current + 1;
    lookupRef.current = requestId;
    setMatchedPo(poRecord);
    setPOLines([]);
    setPoLookupError('');
    setLoadingPo(true);
    try {
      const record = await getConsumablesPurchaseOrderLines(poRecord.poNumber);
      if (lookupRef.current !== requestId) return;
      setPOLines((record?.items || []).map((line) => ({ ...line, receivedQuantity: '' })));
    } catch (lookupError) {
      if (lookupRef.current !== requestId) return;
      setMatchedPo(null);
      setPOLines([]);
      setPoLookupError(lookupError.message || 'Unable to load Purchase Order lines.');
    } finally {
      if (lookupRef.current === requestId) setLoadingPo(false);
    }
  };

  const handlePoInput = (value) => {
    setPoInput(value);
    setFormError('');
    const needle = text(value).toLowerCase();
    const match = pos.find((po) => String(po.poNumber || '').toLowerCase() === needle);
    if (!match) {
      lookupRef.current += 1;
      setMatchedPo(null);
      setPOLines([]);
      setLoadingPo(false);
      setPoLookupError('');
      return;
    }
    if (matchedPo?.poNumber === match.poNumber && poLines.length > 0) return;
    void loadPoLines(match);
  };

  const handlePoBlur = () => {
    const value = text(poInput);
    if (!value) {
      setPoLookupError('');
      return;
    }
    if (matchedPo && matchedPo.poNumber.toLowerCase() === value.toLowerCase()) {
      setPoLookupError('');
      return;
    }
    const match = pos.find((po) => String(po.poNumber || '').toLowerCase() === value.toLowerCase());
    if (match) {
      void loadPoLines(match);
    } else {
      lookupRef.current += 1;
      setMatchedPo(null);
      setPOLines([]);
      setLoadingPo(false);
      setPoLookupError('Enter or select an eligible Consumables Purchase Order number.');
    }
  };

  const updateLineQuantity = (index, value) => {
    setPOLines((previous) => previous.map((line, lineIndex) =>
      lineIndex === index ? { ...line, receivedQuantity: value } : line
    ));
  };

  const handleFiles = async (kind, fileList) => {
    if (!fileList?.length) return;
    setUploading(true);
    setUploadError('');
    try {
      for (const file of Array.from(fileList)) {
        const meta = await saveWorkflowDocument(file, {
          scope: 'consumables-inward',
          metadata: { kind }
        });
        setDocs((previous) => [...previous, { ...meta, kind }]);
      }
    } catch (uploadFailure) {
      setUploadError(uploadFailure.message || 'Document upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const removeDocument = (documentId) => {
    deleteWorkflowDocument(documentId);
    setDocs((previous) => previous.filter((doc) => doc.id !== documentId));
  };

  const activeLines = useMemo(
    () => poLines
      .map((line, lineIndex) => ({ lineIndex, quantity: numeric(line.receivedQuantity), line }))
      .filter((entry) => entry.quantity > 0),
    [poLines]
  );

  const matchedVendor = matchedPo?.vendorName || matchedPo?.vendor?.vendorName || matchedPo?.vendor?.name || '';
  const defaultCancel = () => navigate('/store/consumables/inward');

  const postInward = async (event) => {
    event.preventDefault();
    if (busy) return;
    setFormError('');
    const typedPo = text(poInput);
    if (!typedPo) {
      setFormError('Enter or select a Consumables Purchase Order number.');
      return;
    }
    if (!matchedPo) {
      setFormError(poLookupError || 'Enter or select a valid Consumables Purchase Order to load its material lines.');
      return;
    }
    if (loadingPo) {
      setFormError('Wait for the Purchase Order lines to finish loading.');
      return;
    }
    if (!text(inward.receivedByName)) {
      setFormError('Received By is required.');
      return;
    }
    if (!activeLines.length) {
      setFormError('Enter a received quantity for at least one Purchase Order line.');
      return;
    }
    for (const entry of activeLines) {
      if (entry.quantity > numeric(entry.line.outstanding) + 0.00005) {
        setFormError(`Receive Now for ${entry.line.description || entry.line.itemCode} cannot exceed the outstanding quantity (${numeric(entry.line.outstanding)} ${entry.line.unit || ''}).`);
        return;
      }
    }
    const key = idempotencyKey || crypto.randomUUID();
    if (!idempotencyKey) setIdempotencyKey(key);
    setBusy(true);
    try {
      const response = await fetch('/api/consumables/inward/post', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          poNumber: matchedPo.poNumber,
          vendorId: matchedPo.details?.vendorId || matchedPo.vendor?.vendorId || '',
          vendorName: matchedVendor,
          invoiceNumber: text(inward.invoiceNumber),
          invoiceDate: inward.invoiceDate || null,
          challanNumber: text(inward.challanNumber),
          receivedByName: text(inward.receivedByName),
          remarks: text(inward.remarks),
          lines: activeLines.map((entry) => ({ lineIndex: entry.lineIndex, quantity: entry.quantity })),
          attachments: docs,
          idempotencyKey: key
        })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Inward posting failed');
      const saved = {
        ...(body.record || {}),
        lines: body.record?.lines || body.lines || [],
        attachments: body.record?.attachments || docs,
        indent_number: body.record?.indent_number || matchedPo.indentNumber || ''
      };
      setSavedInward(saved);
      setIdempotencyKey('');
      setPreviewAction('');
      void Promise.resolve(onPosted?.()).catch(() => {});
    } catch (saveError) {
      setFormError(`${saveError.message || 'Inward posting failed'} Retry uses the same inward key.`);
    } finally {
      setBusy(false);
    }
  };

  const startNewInward = () => {
    lookupRef.current += 1;
    setSavedInward(null);
    setPreviewAction('');
    setPoInput('');
    setMatchedPo(null);
    setPOLines([]);
    setPoLookupError('');
    setInward(initialInwardState(defaultReceivedBy));
    setDocs([]);
    setUploadError('');
    setFormError('');
    setIdempotencyKey('');
  };

  if (savedInward) {
    return (
      <>
        <section className="consumables-section consumables-inward-result">
          <div className="consumables-section-header">
            <div>
              <h2>Material Inward Posted</h2>
              <p>
                Receipt <strong>{savedInward.inward_number || '—'}</strong> was posted against Purchase Order{' '}
                <strong>{savedInward.po_number || matchedPo?.poNumber || '—'}</strong>. Only Consumables Store inventory was updated.
              </p>
            </div>
            <div className="consumables-doc-actions no-print">
              <button type="button" className="button-secondary button-small" onClick={() => setPreviewAction('preview')}>
                Print Preview
              </button>
              <button type="button" className="button-secondary button-small" onClick={() => setPreviewAction('print')}>
                Print
              </button>
              <button type="button" className="button-secondary button-small" onClick={() => setPreviewAction('download')}>
                Download PDF
              </button>
            </div>
          </div>
          <p className="consumables-success" role="status">
            Saved inward {savedInward.inward_number || 'receipt'}. Received material is posted to Consumables Store stock; Regular Store and Project Store inventory are unchanged.
          </p>
          <div className="consumables-result-summary">
            <div><span>Purchase Order</span><strong>{savedInward.po_number || '—'}</strong></div>
            <div><span>Vendor</span><strong>{savedInward.vendor_name || matchedVendor || '—'}</strong></div>
            <div><span>Invoice</span><strong>{savedInward.invoice_number || '—'}</strong></div>
            <div><span>Lines</span><strong>{(savedInward.lines || []).length}</strong></div>
          </div>
          <div className="form-actions consumables-form-actions">
            <button type="button" className="button-secondary" onClick={startNewInward}>+ Post Another Inward</button>
            <button type="button" className="button-primary" onClick={() => (onCancel ? onCancel() : defaultCancel())}>
              Back to Inward Register
            </button>
          </div>
        </section>
        {previewAction && (
          <ConsumablesDocumentModal
            title={`Material Inward Receipt ${savedInward.inward_number || ''}`}
            fileName={`${savedInward.inward_number || 'material-inward-receipt'}.pdf`}
            autoAction={['print', 'download'].includes(previewAction) ? previewAction : ''}
            onActionDone={() => setPreviewAction('preview')}
            onClose={() => setPreviewAction('')}
          >
            <ConsumablesInwardReceiptDocument receipt={savedInward} />
          </ConsumablesDocumentModal>
        )}
      </>
    );
  }

  return (
    <section className="consumables-section consumables-inward-form-card">
      <div className="consumables-section-header">
        <div>
          <h2>Post Material Inward</h2>
          <p>Receive materials against an eligible Consumables Purchase Order. Posted quantities update Consumables Store inventory only.</p>
        </div>
      </div>
      <form className="quotation-form consumables-receipt-form" onSubmit={postInward}>
        <div className="form-section">
          <div className="section-heading">
            <h3>Receipt Header</h3>
          </div>
          <div className="section-grid">
            <div className="field-group consumables-po-field">
              <label htmlFor="consumables-po-input">Consumables Purchase Order *</label>
              <input
                id="consumables-po-input"
                list="consumables-po-options"
                value={poInput}
                onChange={(event) => handlePoInput(event.target.value)}
                onBlur={handlePoBlur}
                placeholder={loadingPos ? 'Loading Purchase Orders…' : 'Search or type Purchase Order number'}
                autoComplete="off"
                required
              />
              <datalist id="consumables-po-options">
                {pos.map((po) => (
                  <option key={po.poNumber} value={po.poNumber}>
                    {po.poNumber} — {po.vendorName || 'Vendor'}{po.indentNumber ? ` · Indent ${po.indentNumber}` : ''}
                  </option>
                ))}
              </datalist>
              {matchedPo ? (
                <span className="consumables-field-hint">
                  {matchedVendor || 'Vendor'} {matchedPo.indentNumber ? `· Indent ${matchedPo.indentNumber}` : ''}
                </span>
              ) : (
                <span className="consumables-field-hint">Type a PO number or choose from the searchable suggestions.</span>
              )}
              {poLookupError && <span className="consumables-field-error">{poLookupError}</span>}
              {posError && <span className="consumables-field-error">{posError}</span>}
            </div>
            <div className="field-group">
              <label>Vendor</label>
              <input readOnly value={matchedVendor || '—'} />
            </div>
            <div className="field-group">
              <label>Purchase Indent Reference</label>
              <input readOnly value={matchedPo?.indentNumber || '—'} />
            </div>
            <div className="field-group">
              <label>Supplier Invoice Number</label>
              <input
                value={inward.invoiceNumber}
                onChange={(event) => setInward({ ...inward, invoiceNumber: event.target.value })}
                placeholder="Vendor invoice no"
              />
            </div>
            <div className="field-group">
              <label>Invoice Date</label>
              <input
                type="date"
                value={inward.invoiceDate}
                onChange={(event) => setInward({ ...inward, invoiceDate: event.target.value })}
              />
            </div>
            <div className="field-group">
              <label>Delivery Challan Number</label>
              <input
                value={inward.challanNumber}
                onChange={(event) => setInward({ ...inward, challanNumber: event.target.value })}
                placeholder="Supplier DC / challan no"
              />
            </div>
            <div className="field-group">
              <label>Received By *</label>
              <input
                required
                value={inward.receivedByName}
                onChange={(event) => setInward({ ...inward, receivedByName: event.target.value })}
                placeholder="Name of receiving person"
              />
            </div>
            <div className="field-group full-width">
              <label>Remarks</label>
              <textarea
                rows="2"
                value={inward.remarks}
                onChange={(event) => setInward({ ...inward, remarks: event.target.value })}
                placeholder="Optional receipt remarks"
              />
            </div>
          </div>
        </div>

        <div className="form-section">
          <div className="section-heading">
            <h3>Material Lines — Receive Against Purchase Order</h3>
            {matchedPo && !loadingPo && poLines.length > 0 && (
              <span className="consumables-count">{poLines.length} PO line{poLines.length === 1 ? '' : 's'}</span>
            )}
          </div>
          {!matchedPo && (
            <p className="consumables-empty-hint">
              Select or enter a Consumables Purchase Order above. Its ordered material lines, previously received quantities and outstanding balances will appear here.
            </p>
          )}
          {loadingPo && <p className="consumables-empty-hint" role="status">Loading Purchase Order material lines…</p>}
          {matchedPo && !loadingPo && poLines.length === 0 && !poLookupError && (
            <p className="consumables-empty-hint">No material lines are available on this Purchase Order.</p>
          )}
          {matchedPo && !loadingPo && poLines.length > 0 && (
            <div className="history-table-wrapper">
              <table className="history-table consumables-lines-table">
                <thead>
                  <tr>
                    <th>SL.No</th>
                    <th>Item Code</th>
                    <th>Material</th>
                    <th>Unit</th>
                    <th>Ordered</th>
                    <th>Previously Received</th>
                    <th>Outstanding</th>
                    <th>Receive Now</th>
                  </tr>
                </thead>
                <tbody>
                  {poLines.map((line, index) => (
                    <tr key={line.key || `${line.itemCode}-${index}`}>
                      <td>{index + 1}</td>
                      <td><strong>{line.itemCode || '—'}</strong></td>
                      <td>{line.description || line.itemCode || '—'}</td>
                      <td>{line.unit || 'Nos'}</td>
                      <td>{formatConsumablesQty(line.orderedQuantity)}</td>
                      <td>{formatConsumablesQty(line.previouslyReceived)}</td>
                      <td><strong>{formatConsumablesQty(line.outstanding)}</strong></td>
                      <td>
                        <input
                          aria-label={`Receive line ${index + 1}`}
                          className="action-select form-input"
                          type="number"
                          min="0"
                          max={numeric(line.outstanding)}
                          step="0.0001"
                          placeholder={`max ${numeric(line.outstanding)}`}
                          value={line.receivedQuantity}
                          disabled={numeric(line.outstanding) <= 0}
                          onChange={(event) => updateLineQuantity(index, event.target.value)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="form-section">
          <div className="section-heading">
            <h3>Vendor Documents {uploading ? '(uploading…)' : ''}</h3>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label>Supplier Invoice file</label>
              <input
                type="file"
                accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.doc,.docx,.xls,.xlsx,.csv,.txt"
                onChange={(event) => { void handleFiles('Supplier Invoice', event.target.files); event.target.value = ''; }}
              />
            </div>
            <div className="field-group">
              <label>Delivery Challan (DC) file</label>
              <input
                type="file"
                accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.doc,.docx,.xls,.xlsx,.csv,.txt"
                onChange={(event) => { void handleFiles('Delivery Challan', event.target.files); event.target.value = ''; }}
              />
            </div>
            <div className="field-group">
              <label>Supporting documents</label>
              <input
                type="file"
                multiple
                accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.doc,.docx,.xls,.xlsx,.csv,.txt"
                onChange={(event) => { void handleFiles('Supporting Document', event.target.files); event.target.value = ''; }}
              />
            </div>
          </div>
          {docs.length > 0 && (
            <ul className="consumables-doc-list">
              {docs.map((doc) => (
                <li key={doc.id}>
                  <span>
                    <strong>{doc.kind}:</strong> {doc.name} ({Math.max(1, Math.round((doc.size || 0) / 1024))} KB)
                  </span>
                  <span className="consumables-doc-list-actions">
                    <button type="button" className="button-secondary button-small" onClick={() => openWorkflowDocument(doc, (err) => setUploadError(err.message))}>
                      Open
                    </button>
                    <button type="button" className="button-secondary button-small" onClick={() => removeDocument(doc.id)}>
                      Remove
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {uploadError && (
            <div className="form-error" role="alert" style={{ marginTop: '10px' }}>
              <strong>Upload failed:</strong> {uploadError}
              <button type="button" className="button-secondary button-small" style={{ marginLeft: '10px' }} onClick={() => setUploadError('')}>
                Dismiss
              </button>
            </div>
          )}
        </div>

        {formError && <p className="form-error" role="alert">{formError}</p>}

        <div className="form-actions">
          <button type="button" className="button-secondary" disabled={busy} onClick={() => (onCancel ? onCancel() : defaultCancel())}>
            Cancel
          </button>
          {idempotencyKey && (
            <button
              type="button"
              className="button-secondary"
              disabled={busy}
              onClick={() => {
                setIdempotencyKey('');
                setFormError('Retry key cleared. A new submission will create a new inward receipt.');
              }}
            >
              Cancel retry
            </button>
          )}
          <button type="submit" className="button-primary" disabled={busy || uploading || loadingPos || loadingPo || !matchedPo}>
            {busy ? 'Posting Material Inward…' : 'Post Material Inward'}
          </button>
        </div>
      </form>
    </section>
  );
};

export default ConsumablesInwardForm;

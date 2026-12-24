import { useEffect, useMemo, useState } from 'react';
import { saveWorkflowDocument } from '../utils/workflowFiles.js';
import { getReceiptTypeOptions } from '../utils/replacementEligibility.js';
import ButtonLoader from './loading/ButtonLoader.jsx';

const numeric = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const text = (value) => String(value ?? '').trim();
const today = () => new Date().toISOString().slice(0, 10);
const uniqueValues = (values) => [...new Set(values.map(text).filter(Boolean))];
const createIdempotencyKey = () => {
  const id = globalThis.crypto?.randomUUID?.();
  if (!id) throw new Error('This browser does not support secure idempotency keys.');
  return `project-store:${id}`;
};

const isClosedOrderStatus = (status) => ['CANCELLED', 'DRAFT'].includes(String(status || '').toUpperCase());

const selectedVendorLabel = (order, replacement) =>
  order?.vendorName || replacement?.vendorName || '—';

const expiryHint = (value) => {
  if (!value) return null;
  const expiry = new Date(`${value}T23:59:59`);
  if (Number.isNaN(expiry.getTime())) return null;
  if (expiry < new Date()) return { color: '#b91c1c', label: 'EXPIRED' };
  const days = Math.ceil((expiry - new Date()) / 86400000);
  if (days <= 30) return { color: '#b45309', label: `${days} day(s) left` };
  return { color: '#15803d', label: `${days} day(s) left` };
};

const ProjectReceiptForm = ({
  initialPO = '',
  orders = [],
  receipts = [],
  busy = false,
  onSubmit,
  onCancel
}) => {
  const [poNumber, setPoNumber] = useState(initialPO || '');
  const [receiptChoice, setReceiptChoice] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(today());
  const [dcNumber, setDcNumber] = useState('');
  const [dcDate, setDcDate] = useState('');
  const [vehicleNumber, setVehicleNumber] = useState('');
  const [deliveredBy, setDeliveredBy] = useState('');
  const [contactNumber, setContactNumber] = useState('');
  const [transporter, setTransporter] = useState('');
  const [remarks, setRemarks] = useState('');
  const [lines, setLines] = useState([]);
  const [docs, setDocs] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [formError, setFormError] = useState('');

  const openOrders = useMemo(() => (orders || []).filter((order) => {
    if (!order?.poNumber || isClosedOrderStatus(order.status)) return false;
    const items = order.items || [];
    const hasOriginal = items.some((item) => numeric(item.outstandingQty) > 0);
    const hasReplacement = items.some((item) => numeric(item.replacementPendingQty) > 0);
    if (String(order.status || '').toUpperCase() === 'CLOSED') return hasReplacement;
    return hasOriginal || hasReplacement;
  }), [orders]);

  const selectedOrder = useMemo(
    () => (orders || []).find((order) => order.poNumber === poNumber) || null,
    [orders, poNumber]
  );

  const replacementOptions = useMemo(() => {
    if (!poNumber) return [];
    const options = [];
    for (const receipt of receipts || []) {
      if (receipt.po_number !== poNumber) continue;
      if (String(receipt.status || '').toUpperCase() === 'CANCELLED') continue;
      for (const item of receipt.items || []) {
        const resolution = item.rejectionResolution;
        if (!resolution) continue;
        const required = numeric(resolution.replacementRequiredQty);
        if (required <= 0) continue;
        const accepted = numeric(resolution.replacementAcceptedQty);
        const pendingQc = (receipts || [])
          .filter((candidate) =>
            candidate.replacement_for_receipt_number === receipt.receipt_number &&
            Number(candidate.replacement_for_line_number) === Number(item.lineNumber) &&
            String(candidate.status || '').toUpperCase() === 'QC_PENDING'
          )
          .flatMap((candidate) => candidate.items || [])
          .filter((line) => line.poItemKey === item.poItemKey)
          .reduce((sum, line) => sum + numeric(line.receivedQty), 0);
        const remaining = Math.max(0, required - accepted - pendingQc);
        if (remaining <= 0) continue;
        options.push({
          rejectionNumber: `${receipt.receipt_number}:${item.lineNumber}`,
          receiptNumber: receipt.receipt_number,
          inspectionNumber: receipt.inspection_number || '',
          lineNumber: Number(item.lineNumber),
          poItemKey: item.poItemKey,
          pendingReplacementQty: remaining,
          rejectedQty: numeric(item.rejectedQty) || numeric(resolution.rejectedQty),
          replacementRequiredQty: required,
          replacementReceivedQty: numeric(resolution.replacementReceivedQty),
          replacementAcceptedQty: accepted,
          replacementAwaitingQCQty: pendingQc,
          debitNoteStatus: resolution.debitNoteStatus || 'NOT_REQUIRED',
          debitNoteNumber: resolution.debitNoteNumber || '',
          vendorName: receipt.vendor_name || '',
          sourceItem: item
        });
      }
    }
    return options;
  }, [poNumber, receipts]);

  const orderClosed = String(selectedOrder?.status || '').toUpperCase() === 'CLOSED';
  const originalItems = useMemo(
    () => (orderClosed ? [] : (selectedOrder?.items || [])).filter((item) => numeric(item.outstandingQty) > 0),
    [selectedOrder, orderClosed]
  );
  const originalPending = useMemo(
    () => originalItems.reduce((sum, item) => sum + numeric(item.outstandingQty), 0),
    [originalItems]
  );

  const receiptTypeOptions = useMemo(
    () => getReceiptTypeOptions(originalPending, replacementOptions),
    [originalPending, replacementOptions]
  );
  const hasOriginalOption = receiptTypeOptions.some((option) => option.value === 'original');
  const firstReplacementOption = receiptTypeOptions.find((option) => option.type === 'replacement');
  const effectiveReceiptType = receiptTypeOptions.some((option) => option.value === receiptChoice)
    ? receiptChoice
    : hasOriginalOption
      ? 'original'
      : firstReplacementOption?.value || receiptTypeOptions[0]?.value || 'none';
  const selectedReplacement = effectiveReceiptType !== 'original' && effectiveReceiptType !== 'none'
    ? replacementOptions.find((option) => option.rejectionNumber === effectiveReceiptType) || null
    : null;
  const isReplacement = Boolean(selectedReplacement);

  const buildLines = () => {
    if (!selectedOrder) return [];
    if (selectedReplacement) {
      const source = selectedReplacement.sourceItem || {};
      const pending = selectedReplacement.pendingReplacementQty;
      return [{
        poItemKey: source.poItemKey || selectedReplacement.poItemKey,
        itemCode: source.itemCode || '',
        materialName: source.materialName || '',
        unit: source.unit || 'Nos',
        specification: source.specification || '',
        orderedQty: numeric(source.orderedQty) || numeric((selectedOrder.items || []).find((item) => item.poItemKey === source.poItemKey)?.orderedQty),
        previouslyReceived: numeric(source.receivedQty),
        pendingQty: pending,
        maxQty: pending,
        receivedQty: pending > 0 ? String(pending) : '',
        batchNumber: source.batchNumber || '',
        lotNumber: source.lotNumber || '',
        mfgDate: '',
        expiryDate: '',
        salesOrderNumber: source.salesOrderNumber || '',
        sourceRequirementNumber: source.sourceRequirementNumber || '',
        sourceRequirementLineId: source.sourceRequirementLineId || '',
        sourceIndentNumber: source.sourceIndentNumber || ''
      }];
    }
    return originalItems.map((item) => ({
      poItemKey: item.poItemKey,
      itemCode: item.itemCode || '',
      materialName: item.materialName || '',
      unit: item.unit || 'Nos',
      specification: item.specification || '',
      orderedQty: numeric(item.orderedQty),
      previouslyReceived: numeric(item.receivedQty),
      pendingQty: numeric(item.outstandingQty),
      maxQty: numeric(item.outstandingQty),
      receivedQty: '',
      batchNumber: '',
      lotNumber: '',
      mfgDate: '',
      expiryDate: '',
      salesOrderNumber: item.salesOrderNumber || '',
      sourceRequirementNumber: item.sourceRequirementNumber || '',
      sourceRequirementLineId: item.sourceRequirementLineId || '',
      sourceIndentNumber: item.sourceIndentNumber || ''
    }));
  };

  useEffect(() => {
    setLines(buildLines());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poNumber, effectiveReceiptType, selectedOrder, selectedReplacement, orderClosed]);

  useEffect(() => {
    if (!initialPO) return;
    if (!(orders || []).some((order) => order.poNumber === initialPO)) return;
    setPoNumber(initialPO);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const progress = useMemo(() => {
    const items = selectedOrder?.items || [];
    return items.reduce((totals, item) => ({
      ordered: totals.ordered + numeric(item.orderedQty),
      received: totals.received + numeric(item.receivedQty),
      accepted: totals.accepted + numeric(item.acceptedQty),
      rejected: totals.rejected + numeric(item.rejectedQty),
      replacementRequired: totals.replacementRequired + numeric(item.replacementRequiredQty),
      replacementReceived: totals.replacementReceived + numeric(item.replacementReceivedQty),
      replacementAccepted: totals.replacementAccepted + numeric(item.replacementAcceptedQty),
      replacementPending: totals.replacementPending + numeric(item.replacementPendingQty),
      outstanding: totals.outstanding + numeric(item.outstandingQty)
    }), {
      ordered: 0,
      received: 0,
      accepted: 0,
      rejected: 0,
      replacementRequired: 0,
      replacementReceived: 0,
      replacementAccepted: 0,
      replacementPending: 0,
      outstanding: 0
    });
  }, [selectedOrder]);

  const projectId = selectedOrder?.projectId || '';
  const salesOrderNumbers = useMemo(
    () => uniqueValues((selectedOrder?.items || []).map((item) => item.salesOrderNumber)),
    [selectedOrder]
  );
  const requirementRefs = useMemo(() => uniqueValues((selectedOrder?.items || []).map((item) => {
    const parts = [];
    if (item.sourceRequirementNumber) parts.push(item.sourceRequirementNumber);
    if (item.sourceRequirementLineId) parts.push(`line ${item.sourceRequirementLineId}`);
    if (item.sourceIndentNumber) parts.push(`Indent ${item.sourceIndentNumber}`);
    return parts.join(' / ');
  })), [selectedOrder]);

  const setLine = (index, field, value) => setLines((previous) => previous.map((line, lineIndex) =>
    lineIndex === index ? { ...line, [field]: value } : line
  ));

  const handleFiles = async (kind, fileList) => {
    if (!fileList?.length) return;
    setUploading(true);
    setUploadError('');
    try {
      const added = [];
      for (const file of Array.from(fileList)) {
        const meta = await saveWorkflowDocument(file, {
          scope: 'project-store-receipt',
          metadata: { kind }
        });
        added.push({ ...meta, kind });
      }
      setDocs((previous) => [...previous, ...added]);
    } catch (error) {
      setUploadError(error.message || 'Document upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const removeDocument = (documentId) => {
    setDocs((previous) => previous.filter((doc) => doc.id !== documentId));
  };

  const submit = async (event) => {
    event.preventDefault();
    setFormError('');
    if (!selectedOrder) {
      setFormError('Select an open Project Store Purchase Order.');
      return;
    }
    if (!text(invoiceNumber)) {
      setFormError('Supplier invoice number is required.');
      return;
    }
    const selectedLines = lines.filter((line) => numeric(line.receivedQty) > 0);
    if (!selectedLines.length) {
      setFormError('Enter Receive Now quantity for at least one material line.');
      return;
    }
    for (const line of selectedLines) {
      if (numeric(line.receivedQty) > numeric(line.maxQty) + 1e-8) {
        setFormError(`Receive Now for ${line.materialName || line.itemCode} cannot exceed ${numeric(line.maxQty)} ${line.unit}.`);
        return;
      }
    }
    if (selectedReplacement && selectedLines.length !== 1) {
      setFormError('A replacement receipt must contain one line from its original rejection record.');
      return;
    }
    const payload = {
      projectId: selectedOrder.projectId,
      poNumber: selectedOrder.poNumber,
      invoiceNumber: text(invoiceNumber),
      invoiceDate: invoiceDate || today(),
      receiptDate: invoiceDate || today(),
      dcNumber: text(dcNumber),
      dcDate: dcDate || '',
      vehicleNumber: text(vehicleNumber),
      deliveredBy: text(deliveredBy),
      contactNumber: text(contactNumber),
      transporter: text(transporter),
      remarks: text(remarks),
      documents: docs,
      lines: selectedLines.map((line) => ({
        poItemKey: line.poItemKey,
        quantity: numeric(line.receivedQty),
        batchNumber: text(line.batchNumber),
        lotNumber: text(line.lotNumber),
        mfgDate: line.mfgDate || '',
        expiryDate: line.expiryDate || '',
        remarks: ''
      })),
      idempotencyKey: createIdempotencyKey()
    };
    if (selectedReplacement) {
      payload.replacementForReceiptNumber = selectedReplacement.receiptNumber;
      payload.replacementForLineNumber = selectedReplacement.lineNumber;
    }
    await onSubmit?.(payload);
  };

  const materialStatus = !selectedOrder
    ? ''
    : isReplacement
      ? `Replacement for ${selectedReplacement.receiptNumber}${selectedReplacement.inspectionNumber ? ` · ${selectedReplacement.inspectionNumber}` : ''}`
      : progress.outstanding === 0
        ? 'Fully Received'
        : 'Open for receipt';

  return (
    <form className="quotation-form project-receipt-form" onSubmit={submit}>
      <div className="form-section">
        <div className="section-heading">
          <h3>Receipt Header</h3>
        </div>
        <div className="section-grid">
          <div className="field-group">
            <label>Purchase Order *</label>
            <select
              required
              value={poNumber}
              onChange={(event) => {
                setPoNumber(event.target.value);
                setReceiptChoice('');
                setFormError('');
              }}
            >
              <option value="">-- Select PO --</option>
              {openOrders.map((order) => {
                const items = order.items || [];
                const pendingOriginal = items.reduce((sum, item) => sum + numeric(item.outstandingQty), 0);
                const pendingReplacement = items.reduce((sum, item) => sum + numeric(item.replacementPendingQty), 0);
                return (
                  <option key={order.poNumber} value={order.poNumber}>
                    {order.poNumber} — {order.vendorName || 'Vendor'} (Original pending {pendingOriginal}
                    {pendingReplacement > 0 ? ` · Replacement ${pendingReplacement}` : ''})
                  </option>
                );
              })}
            </select>
          </div>
          <div className="field-group">
            <label>Receipt Type *</label>
            <select
              required
              value={effectiveReceiptType}
              disabled={!poNumber}
              onChange={(event) => setReceiptChoice(event.target.value)}
            >
              {receiptTypeOptions.map((option) => (
                <option key={option.value} value={option.value} disabled={option.disabled}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field-group">
            <label>Project ID</label>
            <input readOnly value={projectId || '—'} title={projectId ? `Project ${projectId}` : ''} />
            {selectedOrder?.projectName && (
              <span className="project-receipt-field-hint">{selectedOrder.projectName}</span>
            )}
          </div>
          <div className="field-group">
            <label>Sales Order</label>
            <input readOnly value={salesOrderNumbers.join(', ') || '—'} />
          </div>
          <div className="field-group">
            <label>Source Project PO Requirement</label>
            <input readOnly value={requirementRefs.join(' | ') || '—'} />
          </div>
          <div className="field-group">
            <label>Invoice Number *</label>
            <input
              required
              value={invoiceNumber}
              onChange={(event) => setInvoiceNumber(event.target.value)}
              placeholder="Vendor tax invoice no"
            />
          </div>
          <div className="field-group">
            <label>Invoice Date *</label>
            <input type="date" required value={invoiceDate} onChange={(event) => setInvoiceDate(event.target.value)} />
          </div>
          <div className="field-group">
            <label>DC Number</label>
            <input value={dcNumber} onChange={(event) => setDcNumber(event.target.value)} />
          </div>
          <div className="field-group">
            <label>DC Date</label>
            <input type="date" value={dcDate} onChange={(event) => setDcDate(event.target.value)} />
          </div>
          <div className="field-group">
            <label>Vehicle Details</label>
            <input
              value={vehicleNumber}
              onChange={(event) => setVehicleNumber(event.target.value)}
              placeholder="Vehicle / LR no"
            />
          </div>
        </div>
      </div>

      {isReplacement && (
        <div className="form-section">
          <div className="section-heading">
            <h3>
              Replacement against {selectedReplacement.receiptNumber}
              {selectedReplacement.inspectionNumber ? ` / ${selectedReplacement.inspectionNumber}` : ''} — ordered quantity on PO {poNumber} is not changed
            </h3>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label>Original Rejected Quantity</label>
              <input readOnly value={selectedReplacement.rejectedQty} />
            </div>
            <div className="field-group">
              <label>Replacement Required</label>
              <input readOnly value={selectedReplacement.replacementRequiredQty} />
            </div>
            <div className="field-group">
              <label>Replacement Received</label>
              <input readOnly value={selectedReplacement.replacementReceivedQty} />
            </div>
            <div className="field-group">
              <label>Replacement Accepted</label>
              <input readOnly value={selectedReplacement.replacementAcceptedQty} />
            </div>
            <div className="field-group">
              <label>Replacement Awaiting QC</label>
              <input readOnly value={selectedReplacement.replacementAwaitingQCQty} />
            </div>
            <div className="field-group">
              <label>Still to Replace</label>
              <input readOnly value={selectedReplacement.pendingReplacementQty} />
            </div>
            <div className="field-group">
              <label>Original Material Receipt</label>
              <input readOnly value={selectedReplacement.receiptNumber || '—'} />
            </div>
            <div className="field-group">
              <label>Original Quality Inspection</label>
              <input readOnly value={selectedReplacement.inspectionNumber || '—'} />
            </div>
            <div className="field-group">
              <label>Debit Note</label>
              <input
                readOnly
                value={selectedReplacement.debitNoteNumber || selectedReplacement.debitNoteStatus || '—'}
              />
            </div>
            <div className="field-group">
              <label>Vendor</label>
              <input readOnly value={selectedVendorLabel(selectedOrder, selectedReplacement)} />
            </div>
          </div>
          <p style={{ color: '#92400e', fontSize: '12.5px', fontWeight: 600, marginTop: '10px' }}>
            ⚠ Replacement material is capped by the outstanding rejected quantity, is booked against the same Project PO and
            is only added to Project Store inventory after Quality approves it.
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
            <input
              value={deliveredBy}
              onChange={(event) => setDeliveredBy(event.target.value)}
              placeholder="Name of the person who delivered"
            />
          </div>
          <div className="field-group">
            <label>Contact Number</label>
            <input
              value={contactNumber}
              onChange={(event) => setContactNumber(event.target.value.replace(/\D/g, '').slice(0, 10))}
              placeholder="10-digit mobile / phone"
              inputMode="numeric"
              maxLength={10}
            />
          </div>
          <div className="field-group">
            <label>Supplier / Transporter</label>
            <input
              value={transporter}
              onChange={(event) => setTransporter(event.target.value)}
              placeholder="Supplier firm or transporter"
            />
          </div>
          <div className="field-group full-width">
            <label>Remarks</label>
            <textarea rows="2" value={remarks} onChange={(event) => setRemarks(event.target.value)} />
          </div>
        </div>
      </div>

      {!selectedOrder && (
        <div className="form-section">
          <div className="section-heading">
            <h3>Material Lines — Batch No &amp; Lot No</h3>
          </div>
          <p style={{ margin: '0', fontSize: '13px', color: '#475569', lineHeight: 1.6 }}>
            Select a <strong>Purchase Order</strong> above to list the materials being received. Each line then shows{' '}
            <strong>Receive Now</strong>, <strong>Batch No</strong> and a manual <strong>Lot No</strong> box,
            followed by Mfg Date and Expiry Date. The Batch / Lot you type here is carried into Quality Inspection
            and Project Store inventory.
          </p>
        </div>
      )}

      {selectedOrder && (
        <div className="form-section">
          <div className="section-heading">
            <h3>
              {isReplacement
                ? `PO ${poNumber} — Replacement for ${selectedReplacement.receiptNumber}`
                : `PO ${poNumber} — ${materialStatus}`} —
              {' '}Ordered {progress.ordered} | Original Received {progress.received} | Original Balance {progress.outstanding}
              | Accepted {progress.accepted} | Rejected {progress.rejected}
              | Replacement Received {progress.replacementReceived}
              | Replacement Accepted {progress.replacementAccepted}
              | Replacement Pending {progress.replacementPending}
            </h3>
          </div>
          <div className="history-table-wrapper">
            <table className="history-table project-receipt-lines-table">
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
                {lines.map((line, index) => {
                  const current = numeric(line.receivedQty);
                  const totalReceived = isReplacement
                    ? selectedReplacement.replacementReceivedQty + current
                    : numeric(line.previouslyReceived) + current;
                  const balance = Math.max(0, numeric(line.pendingQty) - current);
                  const expiry = expiryHint(line.expiryDate);
                  return (
                    <tr key={`${line.poItemKey}-${index}`}>
                      <td>{index + 1}</td>
                      <td>
                        <strong>{line.materialName}</strong>
                        <div className="project-receipt-line-meta">{line.itemCode}</div>
                        <div className="project-receipt-line-meta">
                          {[
                            line.salesOrderNumber ? `SO: ${line.salesOrderNumber}` : '',
                            line.sourceRequirementNumber ? `Req: ${line.sourceRequirementNumber}` : '',
                            line.sourceRequirementLineId ? `Line: ${line.sourceRequirementLineId}` : '',
                            line.sourceIndentNumber ? `Indent: ${line.sourceIndentNumber}` : ''
                          ].filter(Boolean).join(' · ') || '—'}
                        </div>
                      </td>
                      <td>{line.unit}</td>
                      <td>{numeric(line.orderedQty)}</td>
                      {isReplacement && <td>{selectedReplacement.rejectedQty}</td>}
                      {isReplacement && (
                        <td>{selectedReplacement.receiptNumber || '—'} / {selectedReplacement.inspectionNumber || '—'}</td>
                      )}
                      <td>{numeric(line.previouslyReceived)}</td>
                      {isReplacement && <td>{selectedReplacement.replacementAcceptedQty}</td>}
                      {isReplacement && <td>{selectedReplacement.replacementAwaitingQCQty}</td>}
                      {isReplacement && <td>{selectedReplacement.pendingReplacementQty}</td>}
                      <td>
                        <input
                          type="number"
                          min="0"
                          max={numeric(line.maxQty)}
                          step="0.0001"
                          className="action-select form-input"
                          value={line.receivedQty}
                          placeholder={`max ${numeric(line.maxQty)}`}
                          onChange={(event) => setLine(index, 'receivedQty', event.target.value)}
                        />
                      </td>
                      <td>
                        <input
                          className="action-select form-input"
                          value={line.batchNumber}
                          onChange={(event) => setLine(index, 'batchNumber', event.target.value)}
                          placeholder="Batch No"
                        />
                      </td>
                      <td>
                        <input
                          className="action-select form-input"
                          value={line.lotNumber}
                          onChange={(event) => setLine(index, 'lotNumber', event.target.value)}
                          title="Lot / heat lot number as printed on the supplier's label — carried to QC and Project Store inventory"
                        />
                      </td>
                      <td><strong>{totalReceived}</strong></td>
                      <td>
                        <strong style={{ color: balance > 0 ? '#b91c1c' : '#166534' }}>{balance}</strong>
                      </td>
                      <td>
                        <input
                          type="date"
                          className="action-select form-input"
                          value={line.mfgDate || ''}
                          onChange={(event) => setLine(index, 'mfgDate', event.target.value)}
                          title="Manufacturing date (from the supplier's label)"
                        />
                      </td>
                      <td>
                        <input
                          type="date"
                          className="action-select form-input"
                          value={line.expiryDate || ''}
                          onChange={(event) => setLine(index, 'expiryDate', event.target.value)}
                          title="Expiry date (from the supplier's label)"
                        />
                        {expiry && (
                          <div style={{ fontSize: '10px', fontWeight: 700, marginTop: '3px', color: expiry.color }}>
                            {expiry.label}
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
            <input
              type="file"
              accept="image/*,application/pdf"
              onChange={(event) => { void handleFiles('Tax Invoice', event.target.files); event.target.value = ''; }}
            />
          </div>
          <div className="field-group">
            <label>Delivery Challan (DC) file</label>
            <input
              type="file"
              accept="image/*,application/pdf"
              onChange={(event) => { void handleFiles('Delivery Challan', event.target.files); event.target.value = ''; }}
            />
          </div>
          <div className="field-group">
            <label>Supporting documents</label>
            <input
              type="file"
              multiple
              accept="image/*,application/pdf"
              onChange={(event) => { void handleFiles('Supporting Document', event.target.files); event.target.value = ''; }}
            />
          </div>
        </div>
        {docs.length > 0 && (
          <ul className="project-receipt-doc-list">
            {docs.map((doc) => (
              <li key={doc.id}>
                <span>{doc.kind}: {doc.name} ({Math.max(1, Math.round((doc.size || 0) / 1024))} KB)</span>
                <button
                  type="button"
                  className="button-secondary button-small"
                  onClick={() => removeDocument(doc.id)}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {uploadError && (
          <div role="alert" className="form-error" style={{ marginTop: '10px' }}>
            <strong>Upload failed:</strong> {uploadError}
            <button
              type="button"
              className="button-small button-secondary"
              onClick={() => setUploadError('')}
              style={{ marginLeft: '10px' }}
            >
              Dismiss
            </button>
          </div>
        )}
        {docs.length === 0 && poNumber && (
          <p style={{ color: '#92400e', fontSize: '12.5px', fontWeight: 600, marginTop: '10px' }}>
            ⚠ No invoice/DC document attached — the receipt will be flagged as missing documents.
          </p>
        )}
      </div>

      {formError && <p className="form-error" role="alert">{formError}</p>}

      <div className="form-actions">
        <button type="button" className="button-secondary" onClick={onCancel}>Cancel</button>
        <button
          type="submit"
          className="button-primary"
          disabled={uploading || busy || !selectedOrder || effectiveReceiptType === 'none'}
        >
          {(busy) && <ButtonLoader />}{(busy) && <ButtonLoader />}{busy ? 'Saving Material Receipt' : isReplacement
              ? 'Save Replacement Receipt'
              : 'Save Material Receipt'}
        </button>
      </div>
    </form>
  );
};

export default ProjectReceiptForm;

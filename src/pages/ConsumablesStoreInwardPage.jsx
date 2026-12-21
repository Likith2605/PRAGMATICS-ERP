import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { getConsumablesInwardReport } from '../services/consumablesApi.js';
import {
  formatConsumablesDate,
  formatConsumablesQty,
  parseAttachments
} from '../utils/consumablesPrint.js';
import ConsumablesInwardReceiptDocument from '../components/ConsumablesInwardReceiptDocument.jsx';
import ConsumablesDocumentModal from '../components/ConsumablesDocumentModal.jsx';
import './consumables-store.css';

const groupInwardReceipts = (rows) => {
  const groups = new Map();
  for (const row of rows || []) {
    const key = String(row.inward_id || row.inward_number || row.id || '');
    if (!key) continue;
    let group = groups.get(key);
    if (!group) {
      group = {
        id: key,
        inward_number: row.inward_number || '',
        po_number: row.po_number || '',
        vendor_name: row.vendor_name || '',
        invoice_number: row.invoice_number || '',
        invoice_date: row.invoice_date || '',
        challan_number: row.challan_number || '',
        received_by_name: row.received_by_name || '',
        remarks: row.remarks || '',
        attachments: parseAttachments(row.attachments),
        qc_status: row.qc_status || 'DIRECT_POSTED',
        posted_at: row.posted_at || '',
        created_at: row.created_at || '',
        lines: []
      };
      groups.set(key, group);
    }
    group.lines.push({
      id: row.id,
      line_number: row.line_number,
      item_code: row.item_code || '',
      item_name: row.item_name || row.material_name || '',
      unit: row.unit || 'Nos',
      ordered_qty: row.ordered_qty,
      previously_received: row.previously_received,
      received_qty: row.received_qty,
      accepted_qty: row.accepted_qty,
      rejected_qty: row.rejected_qty,
      rejection_reason: row.rejection_reason,
      unit_cost: row.unit_cost,
      po_item_key: row.po_item_key || ''
    });
  }
  return [...groups.values()];
};

const ConsumablesStoreInwardPage = () => {
  const [records, setRecords] = useState(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [previewReceipt, setPreviewReceipt] = useState(null);
  const [previewAction, setPreviewAction] = useState('');

  useEffect(() => {
    let active = true;
    getConsumablesInwardReport()
      .then((rows) => { if (active) setRecords(rows || []); })
      .catch((loadError) => {
        if (active) {
          setRecords([]);
          setError(loadError.message);
        }
      });
    return () => { active = false; };
  }, []);

  const receipts = useMemo(() => groupInwardReceipts(records), [records]);
  const filteredReceipts = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return receipts;
    return receipts.filter((receipt) => [
      receipt.inward_number,
      receipt.po_number,
      receipt.vendor_name,
      receipt.invoice_number,
      receipt.challan_number,
      receipt.received_by_name,
      receipt.remarks,
      ...receipt.lines.flatMap((line) => [line.item_code, line.item_name])
    ].some((value) => String(value || '').toLowerCase().includes(query)));
  }, [receipts, search]);

  const openAction = (receipt, action) => {
    setPreviewReceipt(receipt);
    setPreviewAction(action);
  };

  return (
    <section className="page-section store-module-page consumables-store-page">
      <div className="page-header">
        <div>
          <p className="page-eyebrow">Store · Consumables Store</p>
          <h1>Material Inward Register</h1>
          <p>Consumables receipts, vendor documents and Purchase Order references.</p>
        </div>
        <Link className="button-primary cpr-raise-button" to="/store/consumables/inward/post">+ Post Material Inward</Link>
      </div>
      {error && <p className="form-error" role="alert">The inward register could not be loaded: {error}</p>}
      <section className="consumables-section">
        <div className="consumables-section-header">
          <div>
            <h2>Posted Material Inwards</h2>
            <p>Receipt history for materials added to Consumables Store inventory.</p>
          </div>
          <span className="consumables-count">{filteredReceipts.length} of {receipts.length} receipts</span>
        </div>
        <div className="consumables-filterbar">
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search receipt, PO, vendor, invoice, item or DC"
            aria-label="Search Material Inward Register"
          />
        </div>
        {records === null ? (
          <div className="consumables-empty-state" role="status">Loading Consumables inward records…</div>
        ) : records.length === 0 ? (
          <div className="consumables-empty-state">No posted Consumables inward records are available.</div>
        ) : filteredReceipts.length === 0 ? (
          <div className="consumables-empty-state">No Consumables inward receipts match your search.</div>
        ) : (
          <div className="table-responsive">
            <table>
              <thead>
                <tr>
                  <th>Receipt No</th>
                  <th>Date</th>
                  <th>Purchase Order &amp; Vendor</th>
                  <th>Invoice &amp; DC</th>
                  <th>Materials Received</th>
                  <th>Received By</th>
                  <th>Documents</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredReceipts.map((receipt) => {
                  const totalReceived = receipt.lines.reduce((sum, line) => sum + Number(line.received_qty || 0), 0);
                  const hasRejected = receipt.lines.some((line) => Number(line.rejected_qty || 0) > 0);
                  return (
                    <tr key={receipt.id}>
                      <td>
                        <strong>{receipt.inward_number || '—'}</strong>
                        <span className="consumables-cell-meta">{receipt.qc_status === 'QC_PENDING' ? 'Inspection Pending' : 'Posted'}</span>
                      </td>
                      <td>{formatConsumablesDate(receipt.created_at || receipt.posted_at)}</td>
                      <td>
                        <strong>{receipt.po_number || '—'}</strong>
                        <span className="consumables-cell-meta">{receipt.vendor_name || '—'}</span>
                      </td>
                      <td>
                        <strong>{receipt.invoice_number || '—'}</strong>
                        <span className="consumables-cell-meta">
                          {receipt.invoice_date ? `Inv: ${formatConsumablesDate(receipt.invoice_date)}` : 'Invoice date —'}
                          {receipt.challan_number ? ` · DC: ${receipt.challan_number}` : ''}
                        </span>
                      </td>
                      <td>
                        {receipt.lines.map((line, index) => (
                          <span className="consumables-cell-meta" key={`${line.id || line.item_code}-${index}`} style={{ marginTop: index === 0 ? 0 : 4 }}>
                            <strong>{line.item_code}</strong>
                            {line.item_name ? ` · ${line.item_name}` : ''} — {formatConsumablesQty(line.received_qty)} {line.unit}
                          </span>
                        ))}
                        <span className="consumables-cell-meta">
                          Total: {formatConsumablesQty(totalReceived)} across {receipt.lines.length} line{receipt.lines.length === 1 ? '' : 's'}
                        </span>
                        {hasRejected && (
                          <span className="consumables-cell-meta">
                            <Link to="/debit-notes">Open replacement / Debit Note workflow</Link>
                          </span>
                        )}
                      </td>
                      <td>
                        {receipt.received_by_name || '—'}
                        {receipt.remarks && <span className="consumables-cell-meta">{receipt.remarks}</span>}
                      </td>
                      <td>
                        {receipt.attachments.length > 0 ? (
                          <span className="consumables-cell-meta" style={{ marginTop: 0 }}>{receipt.attachments.length} attached</span>
                        ) : '—'}
                      </td>
                      <td>
                        <div className="consumables-row-actions">
                          <button type="button" className="button-secondary button-small" onClick={() => openAction(receipt, 'preview')}>
                            Print Preview
                          </button>
                          <button type="button" className="button-secondary button-small" onClick={() => openAction(receipt, 'print')}>
                            Print
                          </button>
                          <button type="button" className="button-secondary button-small" onClick={() => openAction(receipt, 'download')}>
                            Download
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {previewReceipt && (
        <ConsumablesDocumentModal
          key={previewReceipt.id}
          title={`Material Inward Receipt ${previewReceipt.inward_number || ''}`}
          fileName={`${previewReceipt.inward_number || 'material-inward-receipt'}.pdf`}
          autoAction={['print', 'download'].includes(previewAction) ? previewAction : ''}
          onActionDone={() => setPreviewAction('preview')}
          onClose={() => { setPreviewReceipt(null); setPreviewAction(''); }}
        >
          <ConsumablesInwardReceiptDocument receipt={previewReceipt} />
        </ConsumablesDocumentModal>
      )}
    </section>
  );
};

export default ConsumablesStoreInwardPage;

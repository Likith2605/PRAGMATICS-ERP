import React from 'react';
import { useCompanyBranding } from '../utils/companyBranding.js';
import {
  formatConsumablesDate,
  formatConsumablesQty,
  parseAttachments
} from '../utils/consumablesPrint.js';

const ConsumablesInwardReceiptDocument = ({ receipt }) => {
  const branding = useCompanyBranding();
  const record = receipt || {};
  const lines = Array.isArray(record.lines) ? record.lines : [];
  const attachments = parseAttachments(record.attachments);
  const receiptDate = record.posted_at || record.created_at || record.inward_date || '';
  const totalReceived = lines.reduce((sum, line) => sum + Number(line.received_qty ?? line.receivedQty ?? 0), 0);

  return (
    <article className="consumables-document">
      <header className="consumables-document-head">
        <div className="consumables-document-brand">
          {branding.logoUrl && <img src={branding.logoUrl} alt="" />}
          <div>
            <span className="consumables-document-eyebrow">Consumables Store</span>
            <h2>{branding.companyName || 'ERP'}</h2>
            <p>Material Inward Receipt</p>
          </div>
        </div>
        <div className="consumables-document-meta">
          <div><span>Receipt No</span><strong>{record.inward_number || '—'}</strong></div>
          <div><span>Receipt Date</span><strong>{formatConsumablesDate(receiptDate)}</strong></div>
        </div>
      </header>

      <section className="consumables-document-info-grid">
        <div><span>Purchase Request</span><strong>{record.po_number || '—'}</strong></div>
        <div><span>Vendor</span><strong>{record.vendor_name || '—'}</strong></div>
        <div><span>Supplier Invoice No</span><strong>{record.invoice_number || '—'}</strong></div>
        <div><span>Invoice Date</span><strong>{formatConsumablesDate(record.invoice_date)}</strong></div>
        <div><span>Delivery Challan No</span><strong>{record.challan_number || '—'}</strong></div>
        <div><span>Received By</span><strong>{record.received_by_name || '—'}</strong></div>
        <div><span>Status</span><strong>{record.qc_status === 'QC_PENDING' ? 'Inspection Pending' : 'Posted to Consumables Inventory'}</strong></div>
        <div><span>Total Received</span><strong>{formatConsumablesQty(totalReceived)}</strong></div>
      </section>

      <div className="consumables-document-table-wrap">
        <table className="consumables-document-table">
          <thead>
            <tr>
              <th>SL</th>
              <th>Item Code</th>
              <th>Material</th>
              <th>Unit</th>
              <th>Ordered</th>
              <th>Received Now</th>
              <th>Accepted</th>
              <th>Rejected</th>
            </tr>
          </thead>
          <tbody>
            {lines.length === 0 ? (
              <tr><td colSpan={8} className="consumables-document-empty">No material lines recorded.</td></tr>
            ) : lines.map((line, index) => {
              const received = Number(line.received_qty ?? line.receivedQty ?? 0);
              const accepted = Number(line.accepted_qty ?? line.acceptedQty ?? received);
              const rejected = Number(line.rejected_qty ?? line.rejectedQty ?? 0);
              return (
                <tr key={`${line.id || line.item_code || index}-${index}`}>
                  <td>{index + 1}</td>
                  <td>{line.item_code || line.itemCode || '—'}</td>
                  <td>{line.item_name || line.material_name || line.materialName || line.item_code || '—'}</td>
                  <td>{line.unit || '—'}</td>
                  <td>{formatConsumablesQty(line.ordered_qty ?? line.orderedQty ?? 0)}</td>
                  <td><strong>{formatConsumablesQty(received)}</strong></td>
                  <td>{formatConsumablesQty(accepted)}</td>
                  <td>{formatConsumablesQty(rejected)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {record.remarks && (
        <section className="consumables-document-remarks">
          <span>Remarks</span>
          <p>{record.remarks}</p>
        </section>
      )}

      {attachments.length > 0 && (
        <section className="consumables-document-attachments">
          <span>Vendor Documents</span>
          <ul>
            {attachments.map((doc, index) => (
              <li key={doc.id || index}>
                <strong>{doc.kind || 'Supporting Document'}:</strong> {doc.name || doc.fileName || 'Document'}
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="consumables-document-footer">
        <div><span>Received By</span><strong>{record.received_by_name || '—'}</strong></div>
        <div><span>Store Verification</span><strong>Consumables Store</strong></div>
        <div><span>Generated</span><strong>{formatConsumablesDate(new Date().toISOString())}</strong></div>
      </footer>
    </article>
  );
};

export default ConsumablesInwardReceiptDocument;

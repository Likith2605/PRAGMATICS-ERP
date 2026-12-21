import React from 'react';
import { useCompanyBranding } from '../utils/companyBranding.js';
import {
  formatConsumablesDate,
  formatConsumablesQty
} from '../utils/consumablesPrint.js';

const ConsumablesOutwardIssueDocument = ({ record }) => {
  const branding = useCompanyBranding();
  const issue = record || {};
  const lines = Array.isArray(issue.lines) ? issue.lines : [];
  const firstLine = lines[0] || {};
  const itemCode = firstLine.itemCode || firstLine.item_code || issue.item_code || '—';
  const itemName = firstLine.description || firstLine.material_name || issue.material_name || issue.description || itemCode;
  const quantity = firstLine.quantity ?? issue.quantity ?? 0;
  const unit = firstLine.unit || issue.unit || 'Nos';

  return (
    <article className="consumables-document">
      <header className="consumables-document-head">
        <div className="consumables-document-brand">
          {branding.logoUrl && <img src={branding.logoUrl} alt="" />}
          <div>
            <span className="consumables-document-eyebrow">Consumables Store</span>
            <h2>{branding.companyName || 'ERP'}</h2>
            <p>Material Issue Note</p>
          </div>
        </div>
        <div className="consumables-document-meta">
          <div><span>Issue No</span><strong>{issue.outward_number || '—'}</strong></div>
          <div><span>Issue Date</span><strong>{formatConsumablesDate(issue.issue_date || issue.created_at)}</strong></div>
        </div>
      </header>

      <section className="consumables-document-info-grid">
        <div><span>Employee Name</span><strong>{issue.employee_name || '—'}</strong></div>
        <div><span>Employee ID</span><strong>{issue.employee_id || '—'}</strong></div>
        <div><span>Department</span><strong>{issue.department || '—'}</strong></div>
        <div><span>Issued By</span><strong>{issue.issued_by_name || issue.issued_by || '—'}</strong></div>
        <div><span>Purpose</span><strong>{issue.purpose || '—'}</strong></div>
        <div><span>Acknowledgement</span><strong>{issue.acknowledgement_status || 'PENDING'}</strong></div>
      </section>

      <div className="consumables-document-table-wrap">
        <table className="consumables-document-table">
          <thead>
            <tr>
              <th>SL</th>
              <th>Item Code</th>
              <th>Material</th>
              <th>Unit</th>
              <th>Issued Quantity</th>
              <th>Balance Before</th>
              <th>Balance After</th>
            </tr>
          </thead>
          <tbody>
            {lines.length === 0 ? (
              <tr>
                <td>1</td>
                <td>{itemCode}</td>
                <td>{itemName}</td>
                <td>{unit}</td>
                <td><strong>{formatConsumablesQty(quantity)}</strong></td>
                <td>—</td>
                <td>—</td>
              </tr>
            ) : lines.map((line, index) => (
              <tr key={`${line.id || index}-${line.itemCode || line.item_code || index}`}>
                <td>{index + 1}</td>
                <td>{line.itemCode || line.item_code || '—'}</td>
                <td>{line.description || line.material_name || line.itemCode || '—'}</td>
                <td>{line.unit || 'Nos'}</td>
                <td><strong>{formatConsumablesQty(line.quantity)}</strong></td>
                <td>{formatConsumablesQty(line.balanceBefore ?? line.balance_before ?? 0)}</td>
                <td>{formatConsumablesQty(line.balanceAfter ?? line.balance_after ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {issue.remarks && (
        <section className="consumables-document-remarks">
          <span>Remarks</span>
          <p>{issue.remarks}</p>
        </section>
      )}

      <footer className="consumables-document-footer">
        <div><span>Issued By</span><strong>{issue.issued_by_name || issue.issued_by || '—'}</strong></div>
        <div><span>Received By</span><strong>{issue.employee_name || '—'}</strong></div>
        <div><span>Generated</span><strong>{formatConsumablesDate(new Date().toISOString())}</strong></div>
      </footer>
    </article>
  );
};

export default ConsumablesOutwardIssueDocument;

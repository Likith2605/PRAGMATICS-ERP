import React, { useMemo, useState } from 'react';
import {
  formatConsumablesDate,
  formatConsumablesQty
} from '../utils/consumablesPrint.js';
import ConsumablesOutwardIssueDocument from './ConsumablesOutwardIssueDocument.jsx';
import ConsumablesDocumentModal from './ConsumablesDocumentModal.jsx';

const statusClass = (status) => `status-badge st-${String(status || 'pending')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;

const lineLabel = (line) => {
  const code = line.itemCode || line.item_code || '';
  const name = line.description || line.material_name || '';
  const label = name && code && name !== code ? `${name} (${code})` : name || code || '—';
  return `${label}: ${formatConsumablesQty(line.quantity)} ${line.unit || ''}`.trim();
};

const ConsumablesOutwardRegister = ({ outwards = [] }) => {
  const [search, setSearch] = useState('');
  const [previewOutward, setPreviewOutward] = useState(null);
  const [previewAction, setPreviewAction] = useState('');

  const filteredRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return outwards;
    return outwards.filter((row) => {
      const itemText = (row.lines || []).map((line) => `${line.itemCode || line.item_code || ''} ${line.description || line.material_name || ''}`).join(' ');
      return [
        row.outward_number,
        row.issue_date,
        row.employee_name,
        row.employee_id,
        row.department,
        row.purpose,
        row.remarks,
        itemText
      ].some((value) => String(value || '').toLowerCase().includes(query));
    });
  }, [outwards, search]);

  const openAction = (row, action) => {
    setPreviewOutward(row);
    setPreviewAction(action);
  };

  return (
    <>
      <section className="consumables-section">
        <div className="consumables-section-header">
          <div>
            <h2>Material Outward Register</h2>
            <p>Employee-wise consumables issue history, issued items and acknowledgement status.</p>
          </div>
          <span className="consumables-count">{filteredRows.length} of {outwards.length} issues</span>
        </div>
        <div className="consumables-filterbar">
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search outward number, employee, item or purpose"
            aria-label="Search Material Outward Register"
          />
        </div>
        {filteredRows.length === 0 ? (
          <div className="consumables-empty-state">
            {outwards.length === 0
              ? 'No Consumables outward records are available.'
              : 'No Consumables outward records match your search.'}
          </div>
        ) : (
          <div className="table-responsive">
            <table>
              <thead>
                <tr>
                  <th>Outward</th>
                  <th>Date</th>
                  <th>Employee</th>
                  <th>Department</th>
                  <th>Items / Quantity</th>
                  <th>Purpose</th>
                  <th>Acknowledgement</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((row) => {
                  const lines = Array.isArray(row.lines) ? row.lines : [];
                  return (
                    <tr key={row.id || row.outward_number}>
                      <td><strong>{row.outward_number || '—'}</strong></td>
                      <td>{formatConsumablesDate(row.issue_date || row.created_at)}</td>
                      <td>
                        <strong>{row.employee_name || '—'}</strong>
                        <span className="consumables-cell-meta">{row.employee_id || '—'}</span>
                      </td>
                      <td>{row.department || '—'}</td>
                      <td>
                        {lines.length > 0 ? lines.map(lineLabel).join('; ') : row.material_name || '—'}
                      </td>
                      <td>{row.purpose || '—'}</td>
                      <td><span className={statusClass(row.acknowledgement_status)}>{row.acknowledgement_status || 'PENDING'}</span></td>
                      <td>
                        <div className="consumables-row-actions">
                          <button type="button" className="button-secondary button-small" onClick={() => openAction(row, 'preview')}>
                            Print Preview
                          </button>
                          <button type="button" className="button-secondary button-small" onClick={() => openAction(row, 'print')}>
                            Print
                          </button>
                          <button type="button" className="button-secondary button-small" onClick={() => openAction(row, 'download')}>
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
      {previewOutward && (
        <ConsumablesDocumentModal
          key={previewOutward.id || previewOutward.outward_number}
          title={`Material Issue Note ${previewOutward.outward_number || ''}`}
          fileName={`${previewOutward.outward_number || 'material-issue-note'}.pdf`}
          autoAction={['print', 'download'].includes(previewAction) ? previewAction : ''}
          onActionDone={() => setPreviewAction('preview')}
          onClose={() => { setPreviewOutward(null); setPreviewAction(''); }}
        >
          <ConsumablesOutwardIssueDocument record={previewOutward} />
        </ConsumablesDocumentModal>
      )}
    </>
  );
};

export default ConsumablesOutwardRegister;

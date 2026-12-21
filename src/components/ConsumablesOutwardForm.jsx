import React, { useMemo, useState } from 'react';
import { authHeaders } from '../utils/auth.js';
import { formatConsumablesQty } from '../utils/consumablesPrint.js';
import ConsumablesOutwardIssueDocument from './ConsumablesOutwardIssueDocument.jsx';
import ConsumablesDocumentModal from './ConsumablesDocumentModal.jsx';

const numeric = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const text = (value) => String(value ?? '').trim();

const ConsumablesOutwardForm = ({
  stock = [],
  employees = [],
  onCancel,
  onPosted
}) => {
  const [employeeChoice, setEmployeeChoice] = useState('');
  const [manualEmployeeName, setManualEmployeeName] = useState('');
  const [manualEmployeeId, setManualEmployeeId] = useState('');
  const [itemCode, setItemCode] = useState('');
  const [quantity, setQuantity] = useState('');
  const [purpose, setPurpose] = useState('');
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [formError, setFormError] = useState('');
  const [savedIssue, setSavedIssue] = useState(null);
  const [previewAction, setPreviewAction] = useState('');

  const manualEmployee = employeeChoice === '__manual__';
  const selectedEmployee = useMemo(
    () => employees.find((employee) => String(employee.employee_id || employee.employeeId) === String(employeeChoice)) || null,
    [employees, employeeChoice]
  );
  const selectedItem = useMemo(
    () => stock.find((item) => String(item.item_code || item.itemCode) === String(itemCode)) || null,
    [stock, itemCode]
  );
  const itemUnit = selectedItem?.unit || 'Nos';
  const availableQty = numeric(
    selectedItem?.available_qty
      ?? (numeric(selectedItem?.quantity) - numeric(selectedItem?.reserved_qty))
  );
  const optionAvailable = (item) => numeric(
    item.available_qty ?? (numeric(item.quantity) - numeric(item.reserved_qty))
  );

  const resetForm = () => {
    setEmployeeChoice('');
    setManualEmployeeName('');
    setManualEmployeeId('');
    setItemCode('');
    setQuantity('');
    setPurpose('');
    setRemarks('');
    setIdempotencyKey('');
    setFormError('');
  };

  const postIssue = async (event) => {
    event.preventDefault();
    if (busy) return;
    setFormError('');
    if (!employeeChoice) {
      setFormError('Select an employee or choose Manual entry.');
      return;
    }
    if (manualEmployee && (!text(manualEmployeeName) || !text(manualEmployeeId))) {
      setFormError('Enter both the manual employee name and employee ID.');
      return;
    }
    if (!itemCode || !selectedItem) {
      setFormError('Select a Consumables item to issue.');
      return;
    }
    const issueQty = Number(quantity);
    if (!Number.isFinite(issueQty) || issueQty <= 0) {
      setFormError('Enter a positive issue quantity.');
      return;
    }
    if (issueQty > availableQty + 0.00005) {
      setFormError(`Issue quantity cannot exceed available Consumables Store stock (${formatConsumablesQty(availableQty)} ${itemUnit}).`);
      return;
    }
    if (!text(purpose)) {
      setFormError('Purpose is required.');
      return;
    }
    const key = idempotencyKey || crypto.randomUUID();
    if (!idempotencyKey) setIdempotencyKey(key);
    setBusy(true);
    try {
      const bodyPayload = {
        employeeId: manualEmployee ? text(manualEmployeeId) : employeeChoice,
        manualEmployee,
        itemCode,
        quantity: issueQty,
        purpose: text(purpose),
        remarks: text(remarks),
        idempotencyKey: key
      };
      if (manualEmployee) {
        bodyPayload.employeeName = text(manualEmployeeName);
        bodyPayload.department = 'Manual Entry';
      }
      const response = await fetch('/api/consumables/outward-documents', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload)
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Issue failed');
      setSavedIssue(body.record || {
        outward_number: '',
        employee_id: bodyPayload.employeeId,
        employee_name: manualEmployee ? text(manualEmployeeName) : selectedEmployee?.name || '',
        department: manualEmployee ? 'Manual Entry' : selectedEmployee?.department || '',
        item_code: itemCode,
        material_name: selectedItem.material_name || selectedItem.materialName || '',
        quantity: issueQty,
        unit: itemUnit,
        purpose: text(purpose),
        remarks: text(remarks)
      });
      setIdempotencyKey('');
      setPreviewAction('');
      void Promise.resolve(onPosted?.()).catch(() => {});
    } catch (saveError) {
      setFormError(`${saveError.message || 'Issue failed'} Retry uses the same key.`);
    } finally {
      setBusy(false);
    }
  };

  const startNewIssue = () => {
    setSavedIssue(null);
    setPreviewAction('');
    resetForm();
  };

  if (savedIssue) {
    return (
      <>
        <section className="consumables-section consumables-issue-result">
          <div className="consumables-section-header">
            <div>
              <h2>Consumables Issued</h2>
              <p>
                Issue <strong>{savedIssue.outward_number || '—'}</strong> was posted for{' '}
                <strong>{savedIssue.employee_name || '—'}</strong> ({savedIssue.employee_id || '—'}). Consumables Store stock was updated.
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
            Saved outward {savedIssue.outward_number || 'record'}. Stock was deducted only from Consumables Store inventory.
          </p>
          <div className="consumables-result-summary">
            <div><span>Outward No</span><strong>{savedIssue.outward_number || '—'}</strong></div>
            <div><span>Employee</span><strong>{savedIssue.employee_name || '—'}</strong></div>
            <div><span>Item</span><strong>{savedIssue.lines?.[0]?.itemCode || savedIssue.lines?.[0]?.item_code || itemCode}</strong></div>
            <div><span>Quantity</span><strong>{formatConsumablesQty(savedIssue.lines?.[0]?.quantity ?? quantity)} {savedIssue.lines?.[0]?.unit || itemUnit}</strong></div>
          </div>
          <div className="form-actions consumables-form-actions">
            <button type="button" className="button-secondary" onClick={startNewIssue}>+ Issue Another Item</button>
            <button type="button" className="button-primary" onClick={onCancel}>Back to Outward Register</button>
          </div>
        </section>
        {previewAction && (
          <ConsumablesDocumentModal
            title={`Material Issue Note ${savedIssue.outward_number || ''}`}
            fileName={`${savedIssue.outward_number || 'material-issue-note'}.pdf`}
            autoAction={['print', 'download'].includes(previewAction) ? previewAction : ''}
            onActionDone={() => setPreviewAction('preview')}
            onClose={() => setPreviewAction('')}
          >
            <ConsumablesOutwardIssueDocument record={savedIssue} />
          </ConsumablesDocumentModal>
        )}
      </>
    );
  }

  return (
    <section className="consumables-section consumables-issue-form-card">
      <div className="consumables-section-header">
        <div>
          <h2>Issue Consumables Material</h2>
          <p>Issue to an active employee or enter manual employee details. Stock is deducted only from Consumables Store inventory.</p>
        </div>
      </div>
      <form className="quotation-form consumables-issue-form" onSubmit={postIssue}>
        <div className="form-section">
          <div className="section-heading">
            <h3>Employee Details</h3>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label htmlFor="consumables-issue-employee">Employee *</label>
              <select
                id="consumables-issue-employee"
                required
                value={employeeChoice}
                onChange={(event) => {
                  setEmployeeChoice(event.target.value);
                  setFormError('');
                }}
              >
                <option value="">Select active employee</option>
                {employees.map((employee) => (
                  <option key={employee.employee_id || employee.employeeId} value={employee.employee_id || employee.employeeId}>
                    {employee.name || employee.employeeName} · {employee.employee_id || employee.employeeId}
                    {employee.department ? ` · ${employee.department}` : ''}
                  </option>
                ))}
                <option value="__manual__">Manual entry (employee not listed)</option>
              </select>
              {selectedEmployee && !manualEmployee && (
                <span className="consumables-field-hint">
                  {selectedEmployee.department || 'Department not set'}
                </span>
              )}
            </div>
            {manualEmployee && (
              <>
                <div className="field-group">
                  <label htmlFor="consumables-manual-name">Manual Employee Name *</label>
                  <input
                    id="consumables-manual-name"
                    required
                    value={manualEmployeeName}
                    onChange={(event) => setManualEmployeeName(event.target.value)}
                    placeholder="Employee full name"
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="consumables-manual-id">Manual Employee ID *</label>
                  <input
                    id="consumables-manual-id"
                    required
                    value={manualEmployeeId}
                    onChange={(event) => setManualEmployeeId(event.target.value)}
                    placeholder="Employee ID / code"
                  />
                </div>
              </>
            )}
          </div>
        </div>

        <div className="form-section">
          <div className="section-heading">
            <h3>Consumables Item &amp; Quantity</h3>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label htmlFor="consumables-issue-item">Consumables Item *</label>
              <select
                id="consumables-issue-item"
                required
                value={itemCode}
                onChange={(event) => {
                  setItemCode(event.target.value);
                  setFormError('');
                }}
              >
                <option value="">Select item</option>
                {stock.map((item) => {
                  const code = item.item_code || item.itemCode;
                  return (
                    <option key={code} value={code}>
                      {item.material_name || item.materialName || code} · Available {formatConsumablesQty(optionAvailable(item))} {item.unit || ''}
                    </option>
                  );
                })}
              </select>
              {selectedItem && (
                <span className="consumables-field-hint">Item code: {selectedItem.item_code || selectedItem.itemCode}</span>
              )}
            </div>
            <div className="field-group">
              <label htmlFor="consumables-issue-quantity">Issue Quantity *</label>
              <input
                id="consumables-issue-quantity"
                type="number"
                min="0.0001"
                max={selectedItem ? availableQty : undefined}
                step="0.0001"
                required
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
                placeholder="Quantity to issue"
              />
              {selectedItem && (
                <span className="consumables-field-hint">
                  Available: {formatConsumablesQty(availableQty)} {itemUnit}
                </span>
              )}
            </div>
            <div className="field-group">
              <label>Available Stock</label>
              <input readOnly value={selectedItem ? `${formatConsumablesQty(availableQty)} ${itemUnit}` : '—'} />
            </div>
          </div>
        </div>

        <div className="form-section">
          <div className="section-heading">
            <h3>Purpose &amp; Remarks</h3>
          </div>
          <div className="section-grid">
            <div className="field-group full-width">
              <label htmlFor="consumables-issue-purpose">Purpose *</label>
              <input
                id="consumables-issue-purpose"
                required
                value={purpose}
                onChange={(event) => setPurpose(event.target.value)}
                placeholder="Reason for issuing this material"
              />
            </div>
            <div className="field-group full-width">
              <label htmlFor="consumables-issue-remarks">Remarks</label>
              <textarea
                id="consumables-issue-remarks"
                rows="2"
                value={remarks}
                onChange={(event) => setRemarks(event.target.value)}
                placeholder="Optional issue remarks"
              />
            </div>
          </div>
        </div>

        {formError && <p className="form-error" role="alert">{formError}</p>}

        <div className="form-actions">
          <button type="button" className="button-secondary" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          {idempotencyKey && (
            <button
              type="button"
              className="button-secondary"
              disabled={busy}
              onClick={() => {
                setIdempotencyKey('');
                setFormError('Retry key cleared. A new submission will create a new outward issue.');
              }}
            >
              Cancel retry
            </button>
          )}
          <button type="submit" className="button-primary" disabled={busy}>
            {busy ? 'Issuing Consumables…' : 'Issue Consumables'}
          </button>
        </div>
      </form>
    </section>
  );
};

export default ConsumablesOutwardForm;

import React, { useEffect, useMemo, useState } from 'react';
import { authHeaders, getStoredAuth } from '../utils/auth.js';
import { formatConsumablesDate, formatConsumablesQty } from '../utils/consumablesPrint.js';
import ConsumablesOutwardIssueDocument from './ConsumablesOutwardIssueDocument.jsx';
import ConsumablesDocumentModal from './ConsumablesDocumentModal.jsx';
import { Search } from 'lucide-react';
import { consumablesEmployeeRecordId as employeeKey, filterConsumablesEmployees } from '../utils/consumablesEmployeeSearch.js';
import './consumables-outward-form.css';
import ButtonLoader from './loading/ButtonLoader.jsx';

const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const text = (value) => String(value ?? '').trim();
const newLine = () => ({ id: crypto.randomUUID(), itemCode: '', quantity: '', itemSearch: '' });
const employeeLabel = (employee) => `${employee.name || employee.employeeName || ''} · ${employeeKey(employee)}`;
const itemCode = (item) => String(item.item_code || item.itemCode || '');
const available = (item) => numeric(item?.available_qty ?? (numeric(item?.quantity) - numeric(item?.reserved_qty)));
const itemLabel = (item) => `${item.part_number || itemCode(item)} · ${item.description || item.material_name || itemCode(item)} · Available ${formatConsumablesQty(available(item))} ${item.unit || ''}`;

const ConsumablesOutwardForm = ({ stock = [], employees = [], onCancel, onPosted }) => {
  const auth = getStoredAuth();
  const [department, setDepartment] = useState('');
  const [employeeSearch, setEmployeeSearch] = useState('');
  const [employeeSearchResults, setEmployeeSearchResults] = useState([]);
  const [employeeChoice, setEmployeeChoice] = useState('');
  const [employeeResultsOpen, setEmployeeResultsOpen] = useState(false);
  const [lines, setLines] = useState(() => [newLine()]);
  const [purpose, setPurpose] = useState('');
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [formError, setFormError] = useState('');
  const [savedIssue, setSavedIssue] = useState(null);
  const [previewAction, setPreviewAction] = useState('');
  const [issueDateTime] = useState(() => new Date());

  const employeePool = useMemo(() => [...new Map([...employeeSearchResults,...employees].map((employee)=>[employeeKey(employee),employee])).values()], [employeeSearchResults,employees]);
  const filteredEmployees = useMemo(() => filterConsumablesEmployees(employeePool, employeeSearch), [employeePool, employeeSearch]);
  useEffect(() => {
    const query=employeeSearch.trim();
    if(query.length<2){setEmployeeSearchResults([]);return undefined;}
    const controller=new AbortController();
    const timer=setTimeout(async()=>{try{const response=await fetch(`/api/consumables/employees?q=${encodeURIComponent(query)}`,{headers:authHeaders(),signal:controller.signal});const result=await response.json();if(response.ok)setEmployeeSearchResults(result.records||[]);}catch{/* Keep local choices available while the lookup is unavailable. */}},200);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[employeeSearch]);
  const selectedEmployee = employeePool.find((employee) => employee.active !== false && employeeKey(employee) === employeeChoice) || null;
  const selectEmployee = (employee) => {
    const nextEmployee=employee||null;
    setEmployeeChoice(nextEmployee?employeeKey(nextEmployee):'');
    setEmployeeSearch('');
    setDepartment(nextEmployee?text(nextEmployee.department):'');
    setEmployeeResultsOpen(false);
  };
  const lineItems = lines.map((line) => ({ ...line, item: stock.find((item) => itemCode(item) === line.itemCode) || null }));
  const givenBy = auth?.employeeName || auth?.username || auth?.name || auth?.email || 'Authenticated store user';
  const givenById = auth?.employeeId || auth?.employee_id || auth?.id || auth?.email || '—';

  const updateLine = (id, changes) => setLines((current) => current.map((line) => line.id === id ? { ...line, ...changes } : line));
  const postIssue = async (event) => {
    event.preventDefault();
    if (busy) return;
    setFormError('');
    if (!employeeChoice || !selectedEmployee || employeeKey(selectedEmployee) !== employeeChoice) return setFormError('Select an active employee from the search results.');
    if (!department || department !== text(selectedEmployee.department)) return setFormError('The selected employee does not have a valid department. Select the employee again.');
    if (!text(purpose)) return setFormError('Purpose is required.');
    const normalized = lines.map((line) => ({ itemCode: line.itemCode, quantity: Number(line.quantity) }));
    if (!normalized.length || normalized.some((line) => !line.itemCode || !Number.isFinite(line.quantity) || line.quantity <= 0)) return setFormError('Select an item and enter a positive issue quantity on every row.');
    if (new Set(normalized.map((line) => line.itemCode)).size !== normalized.length) return setFormError('Each item can appear once. Combine duplicate item quantities into one row.');
    for (const line of normalized) {
      const item = stock.find((row) => itemCode(row) === line.itemCode);
      if (!item) return setFormError('An item is no longer available in Consumables Inventory. Refresh and try again.');
      if (line.quantity > available(item)) return setFormError(`Issue quantity for ${item.description || item.material_name || itemCode(item)} exceeds available stock (${formatConsumablesQty(available(item))} ${item.unit || ''}).`);
    }
    const key = idempotencyKey || crypto.randomUUID();
    if (!idempotencyKey) setIdempotencyKey(key);
    setBusy(true);
    try {
      const response = await fetch('/api/consumables/outward-documents', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ employeeId: employeeKey(selectedEmployee), department: text(selectedEmployee.department), lines: normalized, purpose: text(purpose), remarks: text(remarks), idempotencyKey: key })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status < 500) setIdempotencyKey('');
        throw new Error(result.error || 'Unable to save the Material Outward record.');
      }
      setSavedIssue(result.record);
      setIdempotencyKey('');
      setPreviewAction('');
      await onPosted?.();
    } catch (saveError) {
      setFormError(saveError.message || 'Material Outward failed.');
    } finally { setBusy(false); }
  };

  if (savedIssue) return (
    <>
      <section className="consumables-section consumables-issue-result">
        <div className="consumables-section-header"><div><h2>Material Issued</h2><p>Outward <strong>{savedIssue.outward_number}</strong> was posted for <strong>{savedIssue.employee_name}</strong>.</p></div>
          <div className="consumables-doc-actions no-print"><button type="button" className="button-secondary button-small" onClick={() => setPreviewAction('preview')}>View Details</button><button type="button" className="button-secondary button-small" onClick={() => setPreviewAction('print')}>Print</button></div>
        </div>
        <p className="consumables-success" role="status">Consumables stock was deducted and the movement was recorded.</p>
        <div className="consumables-result-summary"><div><span>Outward No.</span><strong>{savedIssue.outward_number}</strong></div><div><span>Issue Date</span><strong>{formatConsumablesDate(savedIssue.issue_date || savedIssue.created_at)}</strong></div><div><span>Employee</span><strong>{savedIssue.employee_name} · {savedIssue.employee_id}</strong></div><div><span>Department</span><strong>{savedIssue.department}</strong></div></div>
        <div className="form-actions consumables-form-actions"><button type="button" className="button-primary" onClick={onCancel}>Back to Outward Register</button></div>
      </section>
      {previewAction && <ConsumablesDocumentModal title={`Material Issue Note ${savedIssue.outward_number}`} fileName={`${savedIssue.outward_number}.pdf`} autoAction={previewAction === 'print' ? 'print' : ''} onActionDone={() => setPreviewAction('preview')} onClose={() => setPreviewAction('')}><ConsumablesOutwardIssueDocument record={savedIssue} /></ConsumablesDocumentModal>}
    </>
  );

  return (
    <section className="consumables-section consumables-issue-form-card">
      <div className="consumables-section-header"><div><h2>Issue Material to Employee</h2><p>Issue one or more items from Consumables Inventory. Stock is deducted when the outward is saved.</p></div></div>
      <form className="quotation-form consumables-issue-form" onSubmit={postIssue}>
        <div className="form-section"><div className="section-heading"><h3>Issue Details</h3></div><div className="section-grid">
          <div className="field-group"><label>Outward Register Number</label><input readOnly value="Generated on save" /></div>
          <div className="field-group"><label>Issue Date &amp; Time</label><input readOnly value={issueDateTime.toLocaleString()} /></div>
          <div className="field-group"><label>Department</label><input readOnly value={department} /></div>
          <div className="field-group consumables-outward-employee-field"><label htmlFor="consumables-outward-employee-search">Select Employee *</label>
            {selectedEmployee && <div className="consumables-outward-selected-employee" aria-live="polite"><span>Selected</span><strong>{employeeLabel(selectedEmployee)}</strong></div>}
            <div className="consumables-outward-employee-combobox">
              <Search size={17} aria-hidden="true" />
              <input
                id="consumables-outward-employee-search"
                className="form-input consumables-outward-employee-search-input"
                type="search"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={employeeResultsOpen}
                aria-controls="consumables-outward-employee-results"
                value={employeeSearch}
                onFocus={() => setEmployeeResultsOpen(true)}
                onBlur={(event) => { if (!event.currentTarget.parentElement?.contains(event.relatedTarget)) setEmployeeResultsOpen(false); }}
                onChange={(event) => { setEmployeeSearch(event.target.value); setEmployeeResultsOpen(true); }}
                placeholder="Search employee name or employee ID..."
              />
              {employeeResultsOpen && <div id="consumables-outward-employee-results" className="consumables-outward-employee-results" role="listbox">
                {filteredEmployees.length ? filteredEmployees.map((employee) => {
                  const id = employeeKey(employee);
                  return <button key={id} type="button" role="option" aria-selected={employeeChoice === id} onClick={() => selectEmployee(employee)}>
                    <strong>{employee.name || employee.employeeName || id}</strong><span>{id}{employee.department ? ` · ${employee.department}` : ''}</span>
                  </button>;
                }) : <span className="consumables-outward-no-employees">No matching active employees</span>}
              </div>}
            </div>
            <input type="hidden" name="employeeId" value={employeeChoice} />
          </div>
          <div className="field-group"><label>Employee Name</label><input readOnly value={selectedEmployee?.name||selectedEmployee?.employeeName||''}/></div>
          <div className="field-group"><label>Employee ID</label><input readOnly value={selectedEmployee ? employeeKey(selectedEmployee) : ''} /></div>
          <div className="field-group"><label>Given By</label><input readOnly value={`${givenBy} · ${givenById}`} /></div>
          <div className="field-group full-width"><label htmlFor="consumables-outward-purpose">Remarks / Purpose *</label><textarea id="consumables-outward-purpose" required rows="2" value={purpose} onChange={(event) => setPurpose(event.target.value)} /></div>
        </div></div>
        <div className="form-section"><div className="section-heading"><h3>Material Details</h3><button type="button" className="button-secondary button-small" onClick={() => setLines((current) => [...current, newLine()])}>+ Add Material</button></div>
          <div className="table-responsive"><table className="inventory-table consumables-outward-lines"><thead><tr><th>SL No.</th><th>Part Number</th><th>Description</th><th>Material</th><th>Available Stock</th><th>Issue Quantity</th><th>Unit</th><th>Action</th></tr></thead><tbody>{lineItems.map((line,index) => <tr key={line.id}><td>{index+1}</td><td>{line.item?.part_number || '—'}</td><td><input aria-label={`Search item row ${index+1}`} type="search" list={`consumables-items-${line.id}`} value={line.itemSearch} placeholder="Search part or description" onChange={(event) => { const chosen=stock.find((item)=>itemLabel(item)===event.target.value);updateLine(line.id,{itemSearch:event.target.value,itemCode:chosen?itemCode(chosen):''}); }} /><datalist id={`consumables-items-${line.id}`}>{stock.map((item)=><option key={itemCode(item)} value={itemLabel(item)} />)}</datalist>{line.item?.description || line.item?.material_name || ''}</td><td>{line.item?.material || line.item?.category || '—'}</td><td>{line.item ? formatConsumablesQty(available(line.item)) : '—'}</td><td><input type="number" min="0.0001" step="0.0001" max={line.item ? available(line.item) : undefined} disabled={!line.item} required aria-label={`Issue quantity row ${index+1}`} value={line.quantity} onChange={(event) => updateLine(line.id,{quantity:event.target.value})} /></td><td>{line.item?.unit || '—'}</td><td><button type="button" className="button-secondary button-small" disabled={lines.length===1} onClick={() => setLines((current)=>current.filter((entry)=>entry.id!==line.id))}>Remove</button></td></tr>)}</tbody></table></div>
        </div>
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="form-actions"><button type="button" className="button-secondary" disabled={busy} onClick={onCancel}>Cancel</button><button type="submit" className="button-primary" disabled={busy}>{(busy) && <ButtonLoader />}{(busy) && <ButtonLoader />}{busy ? 'Saving' : 'Save and Issue Material'}</button></div>
      </form>
    </section>
  );
};

export default ConsumablesOutwardForm;

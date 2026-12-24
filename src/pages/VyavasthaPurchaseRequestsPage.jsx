import React, { useEffect, useState } from 'react';
import { isAdmin, getCurrentUserInfo } from '../utils/permissions.js';
import {
  createPurchaseRequest,
  decidePurchaseRequest,
  getActiveDepartments,
  getPurchaseRequest,
  getPurchaseRequestAttachment,
  getPurchaseRequestMasters,
  listPurchaseRequests
} from '../services/vyavasthaPurchaseRequestApi.js';
import { generatePurchaseRequestPDF } from '../services/pdfGenerator.js';
import './vyavastha-purchase-requests.css';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const blankItem = () => ({
  id: crypto.randomUUID(),
  partNumber: '',
  materialName: '',
  description: '',
  quantity: '',
  unitPrice: '',
  remarks: ''
});

const newDraft = () => ({
  vendorId: '',
  departmentId: '',
  items: [blankItem()],
  notes: '',
  remarks: '',
  customFields: []
});

const VyavasthaPurchaseRequestsPage = () => {
  const user = getCurrentUserInfo();
  const admin = isAdmin();
  const [records, setRecords] = useState([]);
  const [masters, setMasters] = useState({ vendors: [], departments: [], employees: [], requestedBy: {} });
  const [departments, setDepartments] = useState([]);
  const [departmentsLoading, setDepartmentsLoading] = useState(false);
  const [departmentError, setDepartmentError] = useState('');
  const [draft, setDraft] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [detail, setDetail] = useState(null);
  const [files, setFiles] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [reason, setReason] = useState('');

  const loadRecords = async () => {
    setLoading(true);
    try {
      const result = await listPurchaseRequests();
      setRecords(result.records || []);
      setError('');
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadRecords();
    getPurchaseRequestMasters()
      .then((result) => setMasters(result))
      .catch((loadError) => setError(loadError.message));
  }, []);

  const openCreate = () => {
    setDraft(newDraft());
    setFiles([]);
    setError('');
    setDepartments([]);
    setDepartmentError('');
    setDepartmentsLoading(true);
    setDialog('create');
    getActiveDepartments()
      .then((result) => {
        const activeDepartments = (result.records || []).filter((department) => department.active !== false && !department.deletedAt);
        setDepartments(activeDepartments);
        const requesterDepartment = masters.requestedBy?.department || user.employee?.department || '';
        const requesterChoice = activeDepartments.find((department) =>
          department.name.toLowerCase() === requesterDepartment.toLowerCase()
        );
        if (requesterChoice) setDraft((current) => current ? { ...current, departmentId: current.departmentId || requesterChoice.id } : current);
      })
      .catch((loadError) => setDepartmentError(loadError.message))
      .finally(() => setDepartmentsLoading(false));
  };

  const closeDialog = () => {
    if (working) return;
    setDialog(null);
    setDetail(null);
    setReason('');
  };

  const printIndividual = async (record) => {
    setWorking(true);
    setError('');
    try {
      const result = await getPurchaseRequest(record.id);
      await generatePurchaseRequestPDF(result.record || record);
    } catch (printError) {
      setError(printError.message || 'Purchase Request PDF could not be generated.');
    } finally {
      setWorking(false);
    }
  };

  const openDetail = async (record) => {
    setWorking(true);
    try {
      const result = await getPurchaseRequest(record.id);
      setDetail(result.record);
      setDialog('view');
      setError('');
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setWorking(false);
    }
  };

  const updateDraft = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const updateItem = (id, key, value) => setDraft((current) => ({
    ...current,
    items: current.items.map((item) => item.id === id ? { ...item, [key]: value } : item)
  }));
  const removeItem = (id) => setDraft((current) => ({
    ...current,
    items: current.items.length === 1 ? current.items : current.items.filter((item) => item.id !== id)
  }));
  const addItem = () => setDraft((current) => ({ ...current, items: [...current.items, blankItem()] }));
  const addCustomField = () => setDraft((current) => ({
    ...current,
    customFields: [...current.customFields, { id: crypto.randomUUID(), name: '', value: '' }]
  }));
  const updateCustomField = (id, key, value) => setDraft((current) => ({
    ...current,
    customFields: current.customFields.map((field) => field.id === id ? { ...field, [key]: value } : field)
  }));

  const submitRequest = async (event) => {
    event.preventDefault();
    if (!draft.vendorId) return setError('Vendor is required.');
    if (!draft.departmentId) return setError('Department is required.');
    for (let index = 0; index < draft.items.length; index += 1) {
      const item = draft.items[index];
      if (!item.partNumber.trim() || !item.materialName.trim() || !item.description.trim()) {
        return setError(`Item ${index + 1} requires part number, material and description.`);
      }
      const quantity = Number(item.quantity);
      const unitPrice = item.unitPrice === '' ? 0 : Number(item.unitPrice);
      if (!Number.isFinite(quantity) || quantity <= 0) return setError(`Item ${index + 1} quantity must be greater than zero.`);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) return setError(`Item ${index + 1} unit price must be non-negative.`);
    }
    for (const file of files) {
      if (file.size > 100 * 1024 * 1024) return setError(`${file.name} exceeds the 100 MB limit.`);
    }
    setWorking(true);
    setError('');
    try {
      await createPurchaseRequest({
        ...draft,
        requestDate: new Date().toISOString().slice(0, 10)
      }, files, `create-${crypto.randomUUID()}`);
      setDialog(null);
      setDraft(null);
      setFiles([]);
      await loadRecords();
    } catch (submitError) {
      setError(submitError.message);
    } finally {
      setWorking(false);
    }
  };

  const decide = async (decision) => {
    if (!detail) return;
    if (decision === 'reject' && !reason.trim()) return setError('A rejection reason is required.');
    setWorking(true);
    setError('');
    try {
      await decidePurchaseRequest(detail.id, decision, reason);
      await loadRecords();
      closeDialog();
    } catch (decisionError) {
      setError(decisionError.message);
    } finally {
      setWorking(false);
    }
  };

  const openAttachment = async (attachment) => {
    setWorking(true);
    try {
      const blob = await getPurchaseRequestAttachment(detail.id, attachment.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.fileName;
      link.click();
      URL.revokeObjectURL(url);
    } catch (downloadError) {
      setError(downloadError.message);
    } finally {
      setWorking(false);
    }
  };

  return (
    <section className="page-section vy-purchase-page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Purchase Request</h1>
          <p className="page-description">Submit purchase requests for equipment and supplies.</p>
        </div>
        <button type="button" className="button-primary" onClick={openCreate}>New Request</button>
      </div>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      <div className="content-block">
        {loading ? <p className="muted-text"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p> : records.length === 0 ? (
          <div className="vy-purchase-empty">
            <h2>No Purchase Requests Yet</h2>
            <p>Employees can submit their first purchase request.</p>
            <button type="button" className="button-primary" onClick={openCreate}>Create Purchase Request</button>
          </div>
        ) : (
          <div className="vy-purchase-table-wrapper">
            <table className="history-table">
              <thead><tr><th>Request</th><th>Vendor</th><th>Department</th><th>Status</th><th>Request Date</th><th>Actions</th></tr></thead>
              <tbody>{records.map((record) => (
                <tr key={record.id}>
                  <td>{record.prNumber}</td><td>{record.vendorName || '—'}</td><td>{record.department}</td><td>{record.status}</td>
                  <td>{record.requestDate || String(record.createdAt || '').slice(0, 10)}</td>
                  <td><button type="button" className="button-secondary button-small" onClick={() => openDetail(record)}>View</button>{' '}<button type="button" className="button-secondary button-small" onClick={() => printIndividual(record)}>Print</button></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </div>

      {dialog === 'create' && draft && (
        <div className="vy-purchase-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closeDialog()}>
          <section className="vy-purchase-modal" role="dialog" aria-modal="true" aria-labelledby="purchase-form-title">
            <header className="vy-purchase-header">
              <h2 id="purchase-form-title">Purchase Request</h2>
              <button type="button" className="button-secondary" onClick={closeDialog}>Close</button>
            </header>
            <form className="vy-purchase-form" onSubmit={submitRequest}>
              {error && <div className="alert alert-error" role="alert">{error}</div>}
              <section>
                <h3>Basic Details</h3>
                <div className="vy-purchase-grid">
                  <label>Vendor <span className="required-mark">*</span>
                    <select required value={draft.vendorId} onChange={(event) => updateDraft('vendorId', event.target.value)}>
                      <option value="">Select vendor</option>
                      {masters.vendors.map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}
                    </select>
                  </label>
                  <label>Department <span className="required-mark">*</span>
                    <select required disabled={departmentsLoading || Boolean(departmentError)} value={draft.departmentId} onChange={(event) => updateDraft('departmentId', event.target.value)}>
                      <option value="">{departmentError ? 'Unable to load departments' : departments.length ? 'Select department' : 'No active departments found'}</option>
                      {departments.map((department) => <option key={department.id} value={department.id}>{department.name}</option>)}
                    </select>
                    {departmentError && <span className="vy-purchase-department-error" role="alert">Could not load Department Master: {departmentError}</span>}
                    {!departmentsLoading && !departmentError && departments.length === 0 && <span className="muted-text">No active departments are available.</span>}
                  </label>
                </div>
              </section>
              <section>
                <div className="vy-purchase-section-heading"><h3>Items</h3><button type="button" className="button-secondary" onClick={addItem}>Add Item</button></div>
                <div className="vy-purchase-items">
                  {draft.items.map((item, index) => {
                    const quantity = Number(item.quantity);
                    const unitPrice = item.unitPrice === '' ? 0 : Number(item.unitPrice);
                    const total = Number.isFinite(quantity) && Number.isFinite(unitPrice) ? quantity * unitPrice : 0;
                    return (
                      <article className="vy-purchase-item" key={item.id}>
                        <div className="vy-purchase-item-heading"><strong>Item {index + 1}</strong>{draft.items.length > 1 && <button type="button" className="button-secondary button-small machinery-delete-button" onClick={() => removeItem(item.id)}>Remove</button>}</div>
                        <div className="vy-purchase-grid">
                          <label>Part Number *<input required maxLength={120} value={item.partNumber} onChange={(event) => updateItem(item.id, 'partNumber', event.target.value)} /></label>
                          <label>Material *<input required maxLength={240} value={item.materialName} onChange={(event) => updateItem(item.id, 'materialName', event.target.value)} /></label>
                          <label className="vy-purchase-span-two">Description *<textarea required rows="3" maxLength={4000} value={item.description} onChange={(event) => updateItem(item.id, 'description', event.target.value)} /></label>
                          <label>Quantity *<input required type="number" min="0.0001" step="0.0001" value={item.quantity} onChange={(event) => updateItem(item.id, 'quantity', event.target.value)} /></label>
                          <label>Unit Price (₹)<input type="number" min="0" step="0.01" value={item.unitPrice} onChange={(event) => updateItem(item.id, 'unitPrice', event.target.value)} /></label>
                          <label>Total Price (₹)<input readOnly value={total.toFixed(2)} /></label>
                          <label className="vy-purchase-span-two">Remarks<textarea rows="2" maxLength={4000} value={item.remarks} onChange={(event) => updateItem(item.id, 'remarks', event.target.value)} /></label>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
              <section>
                <h3>Notes and Remarks</h3>
                <div className="vy-purchase-grid">
                  <label>Notes (Optional)<textarea rows="3" placeholder="Enter any additional notes or comments." maxLength={4000} value={draft.notes} onChange={(event) => updateDraft('notes', event.target.value)} /></label>
                  <label>Remarks (Optional)<textarea rows="3" placeholder="Add any remarks." maxLength={4000} value={draft.remarks} onChange={(event) => updateDraft('remarks', event.target.value)} /></label>
                </div>
              </section>
              <section>
                <h3>Requested By</h3>
                <div className="vy-purchase-requester">
                  <span><b>Employee Name</b>{masters.requestedBy.name || user.employee?.name || user.auth?.username || '-'}</span>
                  <span><b>Employee ID</b>{masters.requestedBy.employeeId || user.employee?.employeeId || '-'}</span>
                  <span><b>Department</b>{masters.requestedBy.department || user.employee?.department || '-'}</span>
                  <span><b>Request Date</b>{new Date().toISOString().slice(0, 10)}</span>
                </div>
              </section>
              <section>
                <div className="vy-purchase-section-heading"><h3>File Attachments</h3><span className="muted-text">Optional · up to 100 MB per file</span></div>
                <input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.xls,.xlsx,.csv" onChange={(event) => setFiles((current) => [...current, ...Array.from(event.target.files || [])])} />
                {files.map((file, index) => <div className="vy-purchase-file" key={`${file.name}-${file.lastModified}-${index}`}><span>{file.name} ({Math.ceil(file.size / 1024)} KB)</span><button type="button" className="button-secondary button-small" onClick={() => setFiles((current) => current.filter((_, fileIndex) => fileIndex !== index))}>Remove</button></div>)}
              </section>
              <section>
                <div className="vy-purchase-section-heading"><div><h3>Additional Purchase Request Fields</h3><p className="muted-text">Add custom fields specific to this purchase request.</p></div><button type="button" className="button-secondary" onClick={addCustomField}>Add Field</button></div>
                {draft.customFields.map((field) => (
                  <div className="vy-purchase-custom-field" key={field.id}>
                    <input aria-label="Custom field name" placeholder="Field name" value={field.name} onChange={(event) => updateCustomField(field.id, 'name', event.target.value)} />
                    <input aria-label="Custom field value" placeholder="Value" value={field.value} onChange={(event) => updateCustomField(field.id, 'value', event.target.value)} />
                    <button type="button" className="button-secondary button-small machinery-delete-button" onClick={() => setDraft((current) => ({ ...current, customFields: current.customFields.filter((entry) => entry.id !== field.id) }))}>Remove</button>
                  </div>
                ))}
              </section>
              <footer className="vy-purchase-footer">
                <button type="button" className="button-secondary" disabled={working} onClick={closeDialog}>Close</button>
                <button type="submit" className="button-primary" disabled={working}>{(working) && <ButtonLoader />}{working ? 'Submitting' : 'Submit Request'}</button>
              </footer>
            </form>
          </section>
        </div>
      )}

      {dialog === 'view' && detail && (
        <div className="vy-purchase-backdrop">
          <section className="vy-purchase-modal" role="dialog" aria-modal="true" aria-labelledby="purchase-detail-title">
            <header className="vy-purchase-header"><h2 id="purchase-detail-title">Purchase Request {detail.prNumber}</h2><button type="button" className="button-secondary" onClick={closeDialog}>Close</button></header>
            <div className="vy-purchase-form">
              {error && <div className="alert alert-error" role="alert">{error}</div>}
              <p><b>Status:</b> {detail.status} · <b>Vendor:</b> {detail.vendorName || '—'} · <b>Department:</b> {detail.department}</p>
              <h3>Items</h3>
              {detail.items.map((item) => <article className="vy-purchase-item" key={item.id}><b>{item.partNumber} — {item.materialName}</b><p>{item.description}</p><p>Quantity: {item.quantity} · Unit Price: ₹{Number(item.unitPrice).toFixed(2)} · Total: ₹{Number(item.totalPrice).toFixed(2)}</p>{item.remarks && <p>Remarks: {item.remarks}</p>}</article>)}
              {detail.notes && <p><b>Notes:</b> {detail.notes}</p>}
              {detail.remarks && <p><b>Remarks:</b> {detail.remarks}</p>}
              {detail.customFields?.length > 0 && <section><h3>Additional Purchase Request Fields</h3>{detail.customFields.map((field) => <p key={field.id}><b>{field.name}:</b> {field.value}</p>)}</section>}
              {detail.attachments?.length > 0 && <section><h3>Attachments</h3>{detail.attachments.map((attachment) => <button type="button" className="button-secondary button-small" key={attachment.id} onClick={() => openAttachment(attachment)}>{attachment.fileName}</button>)}</section>}
              {(admin || /manager|in-charge/i.test(user.employee?.role || '') || /manager|in-charge/i.test(user.role || '')) && detail.status === 'Pending Approval' && (
                <footer className="vy-purchase-footer">
                  <textarea className="vy-purchase-reason" rows="2" placeholder="Rejection reason" value={reason} onChange={(event) => setReason(event.target.value)} />
                  <button type="button" className="button-secondary machinery-delete-button" disabled={working} onClick={() => decide('reject')}>Reject</button>
                  <button type="button" className="button-primary" disabled={working} onClick={() => decide('approve')}>Approve</button>
                </footer>
              )}
            </div>
          </section>
        </div>
      )}
    </section>
  );
};

export default VyavasthaPurchaseRequestsPage;

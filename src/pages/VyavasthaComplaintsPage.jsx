import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { getCurrentUserInfo, isAdmin } from '../utils/permissions.js';
import {
  createComplaint,
  getComplaint,
  getComplaintAttachment,
  getComplaintMasters,
  listComplaints,
  updateComplaint
} from '../services/vyavasthaComplaintApi.js';
import './vyavastha-complaints.css';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const newDraft = () => ({
  date: new Date().toISOString().slice(0, 10),
  customerId: '',
  partName: '',
  drawingNumber: '',
  invoiceNumber: '',
  invoiceDate: '',
  lotQuantity: '',
  rejectedQuantity: '',
  status: 'Open',
  priority: 'Medium',
  departmentId: '',
  detailsOfComplaint: '',
  rootCauseAnalysis: '',
  correctiveAction: '',
  preventiveAction: '',
  remarks: '',
  customFields: []
});

const isAllowedFile = (file) => {
  if (file.size > 100 * 1024 * 1024) return false;
  return /\.(jpe?g|png|gif|webp|pdf|xls|xlsx|csv)$/i.test(file.name);
};

const VyavasthaComplaintsPage = () => {
  const { mode } = useParams();
  const navigate = useNavigate();
  const admin = isAdmin();
  const user = getCurrentUserInfo();
  const [records, setRecords] = useState([]);
  const [masters, setMasters] = useState({ customers: [], departments: [], employees: [] });
  const [draft, setDraft] = useState(newDraft());
  const [customerAttachment, setCustomerAttachment] = useState(null);
  const [drawingAttachment, setDrawingAttachment] = useState(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [priority, setPriority] = useState('');
  const [detail, setDetail] = useState(null);
  const [staffDraft, setStaffDraft] = useState({});
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);

  const loadRecords = async () => {
    setLoading(true);
    try {
      const result = await listComplaints({ search, status, priority });
      setRecords(result.records || []);
      setError('');
    } catch (loadError) {
      setError(loadError.message);
    } finally { setLoading(false); }
  };

  useEffect(() => { loadRecords(); }, [search, status, priority]);
  useEffect(() => {
    getComplaintMasters().then(setMasters).catch((loadError) => setError(loadError.message));
  }, []);

  const updateDraft = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const addCustomField = () => setDraft((current) => ({
    ...current,
    customFields: [...current.customFields, { id: crypto.randomUUID(), name: '', value: '' }]
  }));
  const updateCustomField = (id, key, value) => setDraft((current) => ({
    ...current,
    customFields: current.customFields.map((field) => field.id === id ? { ...field, [key]: value } : field)
  }));
  const removeCustomField = (id) => setDraft((current) => ({
    ...current,
    customFields: current.customFields.filter((field) => field.id !== id)
  }));

  const submitComplaint = async (event) => {
    event.preventDefault();
    if (!draft.date) return setError('Date is required.');
    if (!draft.customerId) return setError('Customer is required.');
    if (!draft.partName.trim()) return setError('Part name is required.');
    if (!draft.departmentId) return setError('Department is required.');
    if (!draft.detailsOfComplaint.trim()) return setError('Complaint details are required.');
    for (const key of ['lotQuantity', 'rejectedQuantity']) {
      if (draft[key] !== '' && (!Number.isInteger(Number(draft[key])) || Number(draft[key]) < 0)) {
        return setError(`${key === 'lotQuantity' ? 'Lot' : 'Rejected'} quantity must be a whole number that is not negative.`);
      }
    }
    if (draft.lotQuantity !== '' && draft.rejectedQuantity !== '' && Number(draft.rejectedQuantity) > Number(draft.lotQuantity)) {
      return setError('Rejected quantity cannot exceed lot quantity.');
    }
    if (customerAttachment && !isAllowedFile(customerAttachment)) return setError('Customer attachment must be a supported file of 100 MB or less.');
    if (drawingAttachment && !isAllowedFile(drawingAttachment)) return setError('Drawing attachment must be a supported file of 100 MB or less.');
    if (draft.customFields.some((field) => !field.name.trim())) return setError('Every additional field requires a name.');
    setWorking(true);
    setError('');
    try {
      await createComplaint(draft, customerAttachment, drawingAttachment, `complaint-create-${crypto.randomUUID()}`);
      navigate('/vyavastha/complaints');
    } catch (submitError) {
      setError(submitError.message);
    } finally { setWorking(false); }
  };

  const openDetail = async (record) => {
    setWorking(true);
    try {
      const result = await getComplaint(record.id);
      setDetail(result.record);
      setStaffDraft({
        rootCauseAnalysis: result.record.rootCauseAnalysis || '',
        correctiveAction: result.record.correctiveAction || '',
        preventiveAction: result.record.preventiveAction || '',
        remarks: result.record.remarks || ''
      });
    } catch (detailError) { setError(detailError.message); }
    finally { setWorking(false); }
  };

  const saveStaffFields = async () => {
    if (!detail) return;
    setWorking(true);
    setError('');
    try {
      await updateComplaint(detail.id, staffDraft);
      await openDetail(detail);
      await loadRecords();
    } catch (saveError) { setError(saveError.message); }
    finally { setWorking(false); }
  };

  const downloadAttachment = async (attachment) => {
    if (!detail) return;
    setWorking(true);
    try {
      const blob = await getComplaintAttachment(detail.id, attachment.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.fileName;
      link.click();
      URL.revokeObjectURL(url);
    } catch (downloadError) { setError(downloadError.message); }
    finally { setWorking(false); }
  };

  if (mode === 'add') {
    return (
      <section className="page-section vy-complaint-page">
        <div className="page-header"><div><h1 className="page-title">Add New Complaint</h1></div></div>
        {error && <div className="alert alert-error" role="alert">{error}</div>}
        <form className="content-block vy-complaint-form" onSubmit={submitComplaint}>
          <section><h2>Basic Complaint Details</h2><div className="vy-complaint-grid">
            <label>Date *<input type="date" required value={draft.date} onChange={(e) => updateDraft('date', e.target.value)} /></label>
            <label>Customer *<select required value={draft.customerId} onChange={(e) => updateDraft('customerId', e.target.value)}><option value="">Select customer</option>{masters.customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}</select></label>
            <label>Part Name *<input required value={draft.partName} onChange={(e) => updateDraft('partName', e.target.value)} /></label>
            <label>Drawing Number<input value={draft.drawingNumber} onChange={(e) => updateDraft('drawingNumber', e.target.value)} /></label>
            <label>Invoice Number<input value={draft.invoiceNumber} onChange={(e) => updateDraft('invoiceNumber', e.target.value)} /></label>
            <label>Invoice Date<input type="date" value={draft.invoiceDate} onChange={(e) => updateDraft('invoiceDate', e.target.value)} /></label>
            <label>Lot Quantity<input type="number" min="0" step="1" value={draft.lotQuantity} onChange={(e) => updateDraft('lotQuantity', e.target.value)} /></label>
            <label>Rejected Quantity<input type="number" min="0" step="1" value={draft.rejectedQuantity} onChange={(e) => updateDraft('rejectedQuantity', e.target.value)} /></label>
            <label>Status<select value={draft.status} onChange={(e) => updateDraft('status', e.target.value)}>{['Open','In Progress','Resolved','Closed'].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>Priority<select value={draft.priority} onChange={(e) => updateDraft('priority', e.target.value)}>{['Low','Medium','High','Critical'].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>Department *<select required value={draft.departmentId} onChange={(e) => updateDraft('departmentId', e.target.value)}><option value="">Select department</option>{masters.departments.map((department) => <option key={department.id} value={department.id}>{department.name}</option>)}</select></label>
            <label className="vy-complaint-span-two">Details of Complaint *<textarea required rows="5" value={draft.detailsOfComplaint} onChange={(e) => updateDraft('detailsOfComplaint', e.target.value)} /></label>
          </div></section>
          <section><h2>Staff-only fields</h2><p className="muted-text">{admin ? 'Assigned staff will complete these fields after assignment.' : 'Only assigned staff may update these fields.'}</p><div className="vy-complaint-grid">
            {['rootCauseAnalysis','correctiveAction','preventiveAction','remarks'].map((key) => <label key={key}>{key === 'rootCauseAnalysis' ? 'Root Cause Analysis' : key === 'correctiveAction' ? 'Corrective Action' : key === 'preventiveAction' ? 'Preventive Action' : 'Remarks'} (Staff Only)<textarea readOnly rows="3" value={draft[key]} placeholder="Assigned staff will fill this field" /></label>)}
          </div></section>
          <section><h2>File Attachments</h2><div className="vy-complaint-grid">
            <label>Customer Complaint Attachment (Image, PDF or Excel)<input type="file" accept=".jpg,.jpeg,.png,.gif,.webp,.pdf,.xls,.xlsx,.csv" onChange={(e) => setCustomerAttachment(e.target.files?.[0] || null)} /><span className="muted-text">{customerAttachment?.name || 'No file selected'}</span></label>
            <label>Drawing Attachment (Image, PDF or Excel)<input type="file" accept=".jpg,.jpeg,.png,.gif,.webp,.pdf,.xls,.xlsx,.csv" onChange={(e) => setDrawingAttachment(e.target.files?.[0] || null)} /><span className="muted-text">{drawingAttachment?.name || 'No file selected'}</span></label>
          </div></section>
          <section><div className="vy-complaint-section-heading"><div><h2>Additional Complaint Fields</h2><p className="muted-text">Add custom fields specific to this complaint.</p></div><button type="button" className="button" onClick={addCustomField}>Add Field</button></div>
            {draft.customFields.map((field) => <div className="vy-complaint-custom-field" key={field.id}><input aria-label="Field name" placeholder="Field name" value={field.name} onChange={(e) => updateCustomField(field.id, 'name', e.target.value)} /><input aria-label="Field value" placeholder="Field value" value={field.value} onChange={(e) => updateCustomField(field.id, 'value', e.target.value)} /><DeleteIconButton type="button" className="button" onClick={() => removeCustomField(field.id)} /></div>)}
          </section>
          <div className="vy-complaint-footer"><button type="button" className="button" onClick={() => navigate('/vyavastha/complaints')}>Close</button><button type="submit" className="button-primary" disabled={working}>Add Complaint</button></div>
        </form>
      </section>
    );
  }

  const assigned = Boolean(user.employee?.employeeId && detail?.assignedTo && String(detail.assignedTo).toLowerCase() === String(user.employee.employeeId).toLowerCase());
  return (
    <section className="page-section vy-complaint-page">
      <div className="page-header"><div><h1 className="page-title">Complaint List</h1></div><button type="button" className="button-primary" onClick={() => navigate('/vyavastha/complaints/add')}>Add Complaint</button></div>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      <div className="content-block">
        <div className="vy-complaint-filters"><input placeholder="Search complaints..." value={search} onChange={(e) => setSearch(e.target.value)} /><select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All Status</option>{['Open','In Progress','Resolved','Closed'].map((value) => <option key={value}>{value}</option>)}</select><select value={priority} onChange={(e) => setPriority(e.target.value)}><option value="">All Priority</option>{['Low','Medium','High','Critical'].map((value) => <option key={value}>{value}</option>)}</select></div>
        {loading ? <p><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p> : records.length === 0 ? <div className="vy-complaint-empty"><h2>No Complaints Found</h2><p>No complaint records are available for this view.</p></div> : (
          <div className="vy-complaint-table-wrapper"><table className="history-table"><thead><tr><th>Complaint ID</th><th>Date</th><th>Customer</th><th>Department</th><th>Details</th><th>Attachments</th><th>Remarks</th><th>Status</th><th>Priority</th><th>Actions</th></tr></thead><tbody>{records.map((record) => <tr key={record.id}><td>{record.complaintId}</td><td>{record.date || record.complaintDate || '-'}</td><td>{record.customerName || record.customer || '-'}</td><td>{record.department || '-'}</td><td>{record.detailsOfComplaint || record.details || '-'}</td><td>{Number(record.attachments?.length || 0)}</td><td>{record.remarks || '-'}</td><td>{record.status}</td><td>{record.priority}</td><td><button type="button" className="button" onClick={() => openDetail(record)}>View</button></td></tr>)}</tbody></table></div>
        )}
      </div>
      {detail && <div className="vy-complaint-backdrop" role="dialog" aria-modal="true"><div className="vy-complaint-modal"><div className="vy-complaint-modal-header"><h2>{detail.complaintId}</h2><button type="button" className="button" onClick={() => setDetail(null)}>Close</button></div><div className="vy-complaint-detail">
        <p><strong>Customer:</strong> {detail.customerName || detail.customer}</p><p><strong>Part:</strong> {detail.partName}</p><p><strong>Department:</strong> {detail.department}</p><p><strong>Status:</strong> {detail.status} · <strong>Priority:</strong> {detail.priority}</p>
        <h3>Details</h3><p>{detail.detailsOfComplaint || detail.details}</p>
        <h3>Staff-only fields</h3><div className="vy-complaint-grid">{['rootCauseAnalysis','correctiveAction','preventiveAction','remarks'].map((key) => <label key={key}>{key === 'rootCauseAnalysis' ? 'Root Cause Analysis' : key === 'correctiveAction' ? 'Corrective Action' : key === 'preventiveAction' ? 'Preventive Action' : 'Remarks'} (Staff Only)<textarea rows="3" readOnly={!(admin || assigned)} value={staffDraft[key] || ''} onChange={(e) => setStaffDraft((current) => ({...current,[key]:e.target.value}))} /></label>)}</div>
        {(admin || assigned) && <button type="button" className="button-primary" disabled={working} onClick={saveStaffFields}>Save Staff Fields</button>}
        <h3>Attachments</h3>{detail.attachments?.length ? detail.attachments.map((attachment) => <button type="button" className="button" key={attachment.id} onClick={() => downloadAttachment(attachment)}>{attachment.attachmentType}: {attachment.fileName}</button>) : <p className="muted-text">No attachments.</p>}
        {detail.customFields?.length > 0 && <><h3>Additional Complaint Fields</h3>{detail.customFields.map((field) => <p key={field.id}><strong>{field.name}:</strong> {field.value}</p>)}</>}
      </div></div></div>}
    </section>
  );
};

export default VyavasthaComplaintsPage;

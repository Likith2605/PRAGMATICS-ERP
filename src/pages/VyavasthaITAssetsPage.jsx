import React, { useEffect, useMemo, useState } from 'react';
import { Download, Eye, Paperclip, Pencil, Plus } from 'lucide-react';
import { getCurrentUserInfo, isAdmin } from '../utils/permissions.js';
import {
  deleteITAsset,
  getITAsset,
  getITAssetAttachment,
  getITAssetMasters,
  listITAssetAttachments,
  listITAssets,
  saveITAsset
} from '../services/vyavasthaITAssetApi.js';
import './vyavastha-it-assets.css';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const emptyAsset = () => ({
  name: '',
  serialNumber: '',
  modelNumber: '',
  location: '',
  departmentId: '',
  department: '',
  assignedEmployeeId: '',
  purchaseCost: '',
  purchaseDate: '',
  warrantyPeriodDays: '',
  maintenanceFrequencyDays: 180,
  nextMaintenanceDate: '',
  status: 'Active',
  description: '',
  customFields: []
});

const supportedFile = (file) =>
  file.size <= 100 * 1024 * 1024 && /\.(pdf|jpe?g|png|gif|webp|xls|xlsx|csv)$/i.test(file.name);

const employeeIdentity = (employee) => employee.employeeId || employee.employee_id || employee.id || '';
const employeeDisplayName = (employee) => employee.name || employee.employeeName || employee.employee_id || employee.employeeId || '';

const VyavasthaITAssetsPage = () => {
  const info = getCurrentUserInfo();
  const admin = isAdmin();
  const isManager = /manager|in-charge/i.test(`${info.employee?.roleKey || ''} ${info.employee?.role || ''}`);
  const canManage = admin || isManager;
  const [records, setRecords] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [statusChoices, setStatusChoices] = useState(['Active', 'Inactive', 'Under Maintenance', 'Retired']);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState('');
  const [assetId, setAssetId] = useState('');
  const [detail, setDetail] = useState(null);
  const [draft, setDraft] = useState(emptyAsset());
  const [selectedFile, setSelectedFile] = useState(null);
  const [attachments, setAttachments] = useState([]);
  const [removeAttachment, setRemoveAttachment] = useState(false);
  const [dirty, setDirty] = useState(false);

  const loadAssets = async () => {
    setLoading(true);
    try {
      const result = await listITAssets({ search, status: statusFilter, department: departmentFilter });
      setRecords(result.records || []);
      const statuses = [...new Set((result.records || []).map((record) => record.status).filter(Boolean))];
      setStatusChoices((existing) => [...new Set([...existing, ...statuses])]);
      setError('');
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAssets();
  }, [search, statusFilter, departmentFilter]);

  useEffect(() => {
    getITAssetMasters()
      .then((result) => {
        setDepartments((result.departmentRecords || []).filter((item) => item.active !== false && !item.deletedAt));
        setEmployees((result.employees || []).filter((item) => item.active !== false && !item.deletedAt));
      })
      .catch((loadError) => setError(loadError.message));
  }, []);

  useEffect(() => {
    if (!draft.departmentId && draft.department && departments.length) {
      const match = departments.find((item) => item.name.toLowerCase() === draft.department.toLowerCase());
      if (match) setDraft((current) => ({ ...current, departmentId: match.id }));
    }
  }, [departments, draft.department, draft.departmentId]);

  const filteredEmployees = useMemo(() => {
    if (!draft.department) return employees;
    return employees.filter((employee) => {
      const assignedDepartments = employee.departments || employee.departmentAssignments?.map((item) => item.department) || [];
      return String(employee.department || '').toLowerCase() === draft.department.toLowerCase() ||
        assignedDepartments.some((name) => String(name || '').toLowerCase() === draft.department.toLowerCase());
    });
  }, [employees, draft.department]);

  const updateDraft = (key, value) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
  };

  const addCustomField = () => {
    setDraft((current) => ({
      ...current,
      customFields: [...current.customFields, { id: crypto.randomUUID(), name: '', value: '' }]
    }));
    setDirty(true);
  };

  const updateCustomField = (id, key, value) => {
    setDraft((current) => ({
      ...current,
      customFields: current.customFields.map((field) => field.id === id ? { ...field, [key]: value } : field)
    }));
    setDirty(true);
  };

  const removeCustomField = (id) => {
    setDraft((current) => ({ ...current, customFields: current.customFields.filter((field) => field.id !== id) }));
    setDirty(true);
  };

  const closeDialog = () => {
    if (working) return;
    if (dialog === 'form' && dirty && !window.confirm('Discard unsaved IT asset changes?')) return;
    setDialog('');
    setAssetId('');
    setDetail(null);
    setAttachments([]);
    setSelectedFile(null);
    setRemoveAttachment(false);
    setDirty(false);
    setError('');
  };

  const startCreate = () => {
    setDraft(emptyAsset());
    setAssetId('');
    setAttachments([]);
    setSelectedFile(null);
    setRemoveAttachment(false);
    setDirty(false);
    setError('');
    setDialog('form');
  };

  const loadAssetDetails = async (record, nextDialog) => {
    setWorking(true);
    setError('');
    try {
      const [assetResult, attachmentResult] = await Promise.all([
        getITAsset(record.id),
        listITAssetAttachments(record.id)
      ]);
      setDetail(assetResult.record);
      setAttachments(attachmentResult.records || []);
      setDialog(nextDialog);
      if (nextDialog === 'form') {
        const value = assetResult.record;
        const selectedDepartment = departments.find((item) =>
          item.id === value.departmentRecordId || item.name.toLowerCase() === String(value.department || '').toLowerCase()
        );
        setDraft({
          ...emptyAsset(),
          ...value,
          departmentId: selectedDepartment?.id || value.departmentId || '',
          assignedEmployeeId: value.employeeId || '',
          customFields: Array.isArray(value.customFields) ? value.customFields : []
        });
        setAssetId(value.id);
        setSelectedFile(null);
        setRemoveAttachment(false);
        setDirty(false);
      }
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setWorking(false);
    }
  };

  const save = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    if (selectedFile && !supportedFile(selectedFile)) {
      setError('Attachment must be a supported file no larger than 100 MB.');
      return;
    }
    if (draft.customFields.some((field) => !field.name.trim())) {
      setError('Every additional field requires a name.');
      return;
    }
    if (draft.warrantyPeriodDays !== '' && (!Number.isInteger(Number(draft.warrantyPeriodDays)) || Number(draft.warrantyPeriodDays) < 0)) {
      setError('Warranty period must be a non-negative whole number.');
      return;
    }
    if (draft.maintenanceFrequencyDays !== '' && (!Number.isInteger(Number(draft.maintenanceFrequencyDays)) || Number(draft.maintenanceFrequencyDays) < 0)) {
      setError('Maintenance frequency must be a non-negative whole number.');
      return;
    }
    setWorking(true);
    setError('');
    try {
      await saveITAsset({
        id: assetId,
        data: {
          ...draft,
          assetType: 'it',
          department: departments.find((item) => item.id === draft.departmentId)?.name || draft.department,
          assignedEmployeeId: draft.assignedEmployeeId,
          purchaseCost: draft.purchaseCost === '' ? '' : Number(draft.purchaseCost),
          warrantyPeriodDays: draft.warrantyPeriodDays === '' ? '' : Number(draft.warrantyPeriodDays),
          maintenanceFrequencyDays: draft.maintenanceFrequencyDays === '' ? '' : Number(draft.maintenanceFrequencyDays)
        },
        file: selectedFile,
        removeAttachment
      });
      setDialog('');
      setDirty(false);
      setSelectedFile(null);
      setAttachments([]);
      await loadAssets();
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setWorking(false);
    }
  };

  const deleteAsset = async (record) => {
    if (!window.confirm(`Delete IT asset "${record.name}" (${record.assetId})?`)) return;
    setWorking(true);
    setError('');
    try {
      await deleteITAsset(record.id, 'Deleted from the IT Assets page.');
      await loadAssets();
    } catch (deleteError) {
      setError(deleteError.message);
    } finally {
      setWorking(false);
    }
  };

  const openAttachment = async (attachment) => {
    if (!detail) return;
    setWorking(true);
    try {
      const blob = await getITAssetAttachment(detail.id, attachment.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.target = /^(application\/pdf|image\/)/i.test(attachment.mimeType) ? '_blank' : '';
      link.rel = 'noopener noreferrer';
      if (link.target !== '_blank') link.download = attachment.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (downloadError) {
      setError(downloadError.message);
    } finally {
      setWorking(false);
    }
  };

  const departmentForRecord = (record) => record.department || '-';

  return (
    <section className="page-section vy-it-assets-page">
      <div className="page-header">
        <div>
          <h1 className="page-title">IT Assets</h1>
          <p className="page-description">Register and manage IT asset records.</p>
        </div>
        {admin && <button type="button" className="button-primary" onClick={startCreate}><Plus size={16} /> Add IT Asset</button>}
      </div>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      <div className="content-block">
        <div className="vy-it-filters">
          <input aria-label="Search IT assets" placeholder="Search IT assets..." value={search} onChange={(event) => setSearch(event.target.value)} />
          <select aria-label="Filter by status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            <option value="">All Status</option>
            {statusChoices.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
          </select>
          <select aria-label="Filter by department" value={departmentFilter} onChange={(event) => setDepartmentFilter(event.target.value)}>
            <option value="">All Departments</option>
            {departments.map((department) => <option key={department.id || department.name} value={department.name}>{department.name}</option>)}
          </select>
        </div>
        {loading ? <p className="muted-text" role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p> : records.length === 0 ? (
          <div className="vy-it-empty">No IT assets found.</div>
        ) : (
          <div className="vy-it-table-wrapper">
            <table className="history-table">
              <thead><tr><th>Asset Name</th><th>Serial Number</th><th>Model Number</th><th>Department</th><th>Assigned Employee</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>{records.map((record) => (
                <tr key={record.id}>
                  <td>{record.name}</td>
                  <td>{record.serialNumber || '-'}</td>
                  <td>{record.modelNumber || '-'}</td>
                  <td>{departmentForRecord(record)}</td>
                  <td>{record.employeeName || record.employeeId || '-'}</td>
                  <td><span className={`vy-it-status vy-it-status-${String(record.status || '').toLowerCase().replace(/[^a-z]+/g, '-')}`}>{record.status}</span></td>
                  <td><div className="vy-it-actions">
                    <button type="button" className="button" aria-label={`View ${record.name}`} disabled={working} onClick={() => loadAssetDetails(record, 'view')}><Eye size={15} /> View</button>
                    {canManage && <button type="button" className="button" aria-label={`Edit ${record.name}`} disabled={working} onClick={() => loadAssetDetails(record, 'form')}><Pencil size={15} /> Edit</button>}
                    {admin && <DeleteIconButton type="button" className="button vy-it-delete" aria-label={`Delete ${record.name}`} disabled={working} onClick={() => deleteAsset(record)} />}
                  </div></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </div>

      {dialog === 'form' && (
        <div className="vy-it-backdrop" role="presentation">
          <div className="vy-it-modal" role="dialog" aria-modal="true" aria-labelledby="vy-it-form-title">
            <h2 className="vy-it-modal-title" id="vy-it-form-title">{assetId ? 'Edit IT Asset' : 'Add New IT Asset'}</h2>
            {error && <div className="alert alert-error" role="alert">{error}</div>}
            <form className="vy-it-form" onSubmit={save}>
              <section className="vy-it-form-section">
                <h3>{assetId ? 'Edit IT Asset' : 'Add New IT Asset'}</h3>
                <div className="vy-it-grid">
                  <label>Asset Name *<input required maxLength="240" placeholder="Enter asset name" value={draft.name} onChange={(event) => updateDraft('name', event.target.value)} /></label>
                  <label>Serial Number *<input required maxLength="120" placeholder="Enter serial number" value={draft.serialNumber} onChange={(event) => updateDraft('serialNumber', event.target.value)} /></label>
                  <label>Model Number<input maxLength="120" placeholder="Enter model number" value={draft.modelNumber} onChange={(event) => updateDraft('modelNumber', event.target.value)} /></label>
                  <label>Location<input maxLength="240" placeholder="Enter location" value={draft.location} onChange={(event) => updateDraft('location', event.target.value)} /></label>
                  <label>Department *<select required value={draft.departmentId} onChange={(event) => {
                    const selected = departments.find((item) => item.id === event.target.value);
                    setDraft((current) => ({ ...current, departmentId: event.target.value, department: selected?.name || '', assignedEmployeeId: '' }));
                    setDirty(true);
                  }}><option value="">Select Department</option>{departments.map((department) => <option key={department.id || department.name} value={department.id}>{department.name}</option>)}</select></label>
                  <label>Assigned Employee<select value={draft.assignedEmployeeId} onChange={(event) => updateDraft('assignedEmployeeId', event.target.value)}><option value="">Select Employee</option>{filteredEmployees.map((employee) => <option key={employee.id || employeeIdentity(employee)} value={employeeIdentity(employee)}>{employeeDisplayName(employee)}</option>)}</select></label>
                  <label>Purchase Cost<input type="number" min="0" step="0.01" placeholder="Enter purchase cost" value={draft.purchaseCost ?? ''} onChange={(event) => updateDraft('purchaseCost', event.target.value)} /></label>
                  <label>Purchase Date<input type="date" value={draft.purchaseDate || ''} onChange={(event) => updateDraft('purchaseDate', event.target.value)} /></label>
                  <label>Warranty Period (days)<input type="number" min="0" step="1" placeholder="Enter warranty period in days" value={draft.warrantyPeriodDays ?? ''} onChange={(event) => updateDraft('warrantyPeriodDays', event.target.value)} /></label>
                  <label>Maintenance Frequency (days)<input type="number" min="0" step="1" value={draft.maintenanceFrequencyDays ?? 180} onChange={(event) => updateDraft('maintenanceFrequencyDays', event.target.value)} /></label>
                  <label>Next Maintenance Date<input type="date" value={draft.nextMaintenanceDate || ''} onChange={(event) => updateDraft('nextMaintenanceDate', event.target.value)} /></label>
                  <label>Status<select value={draft.status} onChange={(event) => updateDraft('status', event.target.value)}>{statusChoices.map((choice) => <option key={choice}>{choice}</option>)}</select></label>
                  <label className="vy-it-span-two">Description<textarea rows="3" placeholder="Enter asset description" value={draft.description} onChange={(event) => updateDraft('description', event.target.value)} /></label>
                </div>
              </section>

              <section className="vy-it-form-section">
                <h3><Paperclip size={18} /> Attachment</h3>
                <label className="vy-it-file-label">Attachment (Optional)
                  <input type="file" accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.xls,.xlsx,.csv" onChange={(event) => {
                    const file = event.target.files?.[0] || null;
                    setSelectedFile(file);
                    setRemoveAttachment(false);
                    if (file) setDirty(true);
                  }} />
                </label>
                <p className="vy-it-file-help">Supported formats: PDF, JPG, PNG, GIF, WebP, Excel (XLS, XLSX), CSV (Max 100MB)</p>
                {selectedFile && <p className="vy-it-file-current">Selected: {selectedFile.name}</p>}
                {attachments.map((attachment) => (
                  <div className="vy-it-existing-file" key={attachment.id}>
                    <span>{removeAttachment ? 'Will be removed: ' : selectedFile ? 'Will be replaced: ' : 'Current attachment: '}{attachment.fileName}</span>
                    {!removeAttachment && !selectedFile && <button type="button" className="button" onClick={() => { setRemoveAttachment(true); setDirty(true); }}>Remove</button>}
                  </div>
                ))}
              </section>

              <section className="vy-it-custom-section">
                <div className="vy-it-custom-heading"><div><h3><Plus size={18} /> Additional IT Asset Fields</h3><p>Add custom fields specific to this IT asset</p></div><button type="button" className="button-primary" onClick={addCustomField}><Plus size={16} /> Add Field</button></div>
                {draft.customFields.map((field) => <div className="vy-it-custom-row" key={field.id}>
                  <input aria-label="Custom field name" maxLength="120" placeholder="Field name" value={field.name} onChange={(event) => updateCustomField(field.id, 'name', event.target.value)} />
                  <input aria-label="Custom field value" maxLength="4000" placeholder="Field value" value={field.value} onChange={(event) => updateCustomField(field.id, 'value', event.target.value)} />
                  <DeleteIconButton type="button" className="button vy-it-delete" label="Delete custom field" onClick={() => removeCustomField(field.id)} />
                </div>)}
              </section>
              <div className="vy-it-form-footer"><button type="button" className="button vy-it-close" onClick={closeDialog}>Close</button><button type="submit" className="button-primary" disabled={working}>{(working) && <ButtonLoader />}{working ? 'Saving' : assetId ? 'Save Changes' : 'Create IT Asset'}</button></div>
            </form>
          </div>
        </div>
      )}

      {dialog === 'view' && detail && (
        <div className="vy-it-backdrop" role="presentation">
          <div className="vy-it-modal vy-it-view-modal" role="dialog" aria-modal="true" aria-labelledby="vy-it-view-title">
            <div className="vy-it-view-header"><h2 id="vy-it-view-title">{detail.name}</h2><button type="button" className="button" onClick={closeDialog}>Close</button></div>
            <dl className="vy-it-details">
              <div><dt>Asset ID</dt><dd>{detail.assetId}</dd></div><div><dt>Serial Number</dt><dd>{detail.serialNumber || '-'}</dd></div>
              <div><dt>Model Number</dt><dd>{detail.modelNumber || '-'}</dd></div><div><dt>Department</dt><dd>{detail.department || '-'}</dd></div>
              <div><dt>Assigned Employee</dt><dd>{detail.employeeName || detail.employeeId || '-'}</dd></div><div><dt>Status</dt><dd>{detail.status}</dd></div>
              <div><dt>Purchase Cost</dt><dd>{detail.purchaseCost === '' ? '-' : detail.purchaseCost}</dd></div><div><dt>Purchase Date</dt><dd>{detail.purchaseDate || '-'}</dd></div>
              <div><dt>Warranty Period</dt><dd>{detail.warrantyPeriodDays || '-'}</dd></div><div><dt>Maintenance Frequency</dt><dd>{detail.maintenanceFrequencyDays || '-'}</dd></div>
              <div><dt>Next Maintenance Date</dt><dd>{detail.nextMaintenanceDate || '-'}</dd></div><div><dt>Location</dt><dd>{detail.location || '-'}</dd></div>
              <div className="vy-it-detail-span"><dt>Description</dt><dd>{detail.description || '-'}</dd></div>
            </dl>
            {detail.customFields?.length > 0 && <section><h3>Additional IT Asset Fields</h3>{detail.customFields.map((field) => <p key={field.id}><strong>{field.name}:</strong> {field.value || '-'}</p>)}</section>}
            <section><h3>Attachments</h3>{attachments.length ? attachments.map((attachment) => <button type="button" className="button vy-it-attachment-button" key={attachment.id} disabled={working} onClick={() => openAttachment(attachment)}><Download size={15} /> {attachment.fileName}</button>) : <p className="muted-text">No attachment.</p>}</section>
            {canManage && <button type="button" className="button-primary" onClick={() => loadAssetDetails(detail, 'form')}><Pencil size={15} /> Edit IT Asset</button>}
          </div>
        </div>
      )}
    </section>
  );
};

export default VyavasthaITAssetsPage;

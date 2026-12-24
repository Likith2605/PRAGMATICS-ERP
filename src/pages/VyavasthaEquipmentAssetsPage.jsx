import React, { useEffect, useMemo, useState } from 'react';
import { Download, Eye, Paperclip, Pencil, Plus } from 'lucide-react';
import { getCurrentUserInfo, isAdmin } from '../utils/permissions.js';
import {
  createEquipmentCategory,
  createEquipmentType,
  deleteEquipmentAsset,
  getEquipmentAsset,
  getEquipmentAssetAttachment,
  getEquipmentAssetMasters,
  getEquipmentReferences,
  listEquipmentAssetAttachments,
  listEquipmentAssets,
  saveEquipmentAsset
} from '../services/vyavasthaEquipmentAssetApi.js';
import './vyavastha-equipment-assets.css';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const emptyAsset = () => ({
  name: '', serialNumber: '', modelNumber: '', location: '', departmentId: '', department: '',
  assignedEmployeeId: '', equipmentTypeId: '', equipmentType: '', equipmentCategoryId: '',
  equipmentCategory: '', equipmentMake: '', purchaseCost: '', purchaseDate: '',
  warrantyPeriodDays: '', maintenanceFrequencyDays: 180, nextMaintenanceDate: '',
  status: 'Active', calibrationRange: '', lastCalibratedOn: '', calibrationDueDate: '',
  certificateNumber: '', description: '', customFields: []
});

const supportedFile = (file) =>
  file.size <= 100 * 1024 * 1024 && /\.(pdf|jpe?g|png|gif|webp|xls|xlsx|csv)$/i.test(file.name);
const employeeIdentity = (employee) => employee.employeeId || employee.employee_id || employee.id || '';
const employeeDisplayName = (employee) => employee.name || employee.employeeName || employee.employee_id || employee.employeeId || '';

const VyavasthaEquipmentAssetsPage = () => {
  const info = getCurrentUserInfo();
  const admin = isAdmin();
  const manager = /manager|in-charge/i.test(`${info.employee?.roleKey || ''} ${info.employee?.role || ''}`);
  const canManage = admin || manager;
  const [records, setRecords] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [types, setTypes] = useState([]);
  const [categories, setCategories] = useState([]);
  const [statusChoices, setStatusChoices] = useState(['Active', 'Inactive', 'Under Maintenance', 'Retired']);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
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
      const result = await listEquipmentAssets({
        search, status: statusFilter, equipmentType: typeFilter,
        equipmentCategory: categoryFilter, department: departmentFilter
      });
      setRecords(result.records || []);
      setStatusChoices((current) => [...new Set([...current, ...(result.records || []).map((record) => record.status).filter(Boolean)])]);
      setError('');
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadAssets(); }, [search, statusFilter, typeFilter, categoryFilter, departmentFilter]);

  const loadMasters = async () => {
    const [references, equipmentMasters] = await Promise.all([getEquipmentReferences(), getEquipmentAssetMasters()]);
    setDepartments((references.departmentRecords || []).filter((item) => item.active !== false && !item.deletedAt));
    setEmployees((references.employees || []).filter((item) => item.active !== false && !item.deletedAt));
    setTypes(equipmentMasters.equipmentTypes || []);
    setCategories(equipmentMasters.equipmentCategories || []);
    setStatusChoices((current) => [...new Set([...current, ...(equipmentMasters.statuses || [])])]);
  };

  useEffect(() => {
    loadMasters().catch((loadError) => setError(loadError.message));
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
      const assigned = employee.departments || employee.departmentAssignments?.map((item) => item.department) || [];
      return String(employee.department || '').toLowerCase() === draft.department.toLowerCase() ||
        assigned.some((name) => String(name || '').toLowerCase() === draft.department.toLowerCase());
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
    if (dialog === 'form' && dirty && !window.confirm('Discard unsaved equipment asset changes?')) return;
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
        getEquipmentAsset(record.id), listEquipmentAssetAttachments(record.id)
      ]);
      const value = assetResult.record;
      setDetail(value);
      setAttachments(attachmentResult.records || []);
      setDialog(nextDialog);
      if (nextDialog === 'form') {
        const selectedDepartment = departments.find((item) =>
          item.id === value.departmentRecordId || item.name.toLowerCase() === String(value.department || '').toLowerCase()
        );
        const selectedType = types.find((item) => item.id === value.equipmentTypeId);
        const selectedCategory = categories.find((item) => item.id === value.equipmentCategoryId);
        setDraft({
          ...emptyAsset(), ...value,
          departmentId: selectedDepartment?.id || value.departmentId || '',
          assignedEmployeeId: value.employeeId || '',
          equipmentTypeId: selectedType?.id || value.equipmentTypeId || '',
          equipmentCategoryId: selectedCategory?.id || value.equipmentCategoryId || '',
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
    if (!event.currentTarget.reportValidity()) return;
    if (selectedFile && !supportedFile(selectedFile)) {
      setError('Attachment must be a supported file no larger than 100 MB.');
      return;
    }
    if (draft.customFields.some((field) => !field.name.trim())) {
      setError('Every additional field requires a name.');
      return;
    }
    for (const [value, label] of [[draft.warrantyPeriodDays, 'Warranty period'], [draft.maintenanceFrequencyDays, 'Maintenance frequency']]) {
      if (value !== '' && (!Number.isInteger(Number(value)) || Number(value) < 0)) {
        setError(`${label} must be a non-negative whole number.`);
        return;
      }
    }
    setWorking(true);
    setError('');
    try {
      await saveEquipmentAsset({
        id: assetId,
        data: {
          ...draft, assetType: 'equipment',
          department: departments.find((item) => item.id === draft.departmentId)?.name || draft.department,
          equipmentType: types.find((item) => item.id === draft.equipmentTypeId)?.name || '',
          equipmentCategory: categories.find((item) => item.id === draft.equipmentCategoryId)?.name || '',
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
    if (!window.confirm(`Delete equipment asset "${record.name}" (${record.assetId})?`)) return;
    setWorking(true);
    setError('');
    try {
      await deleteEquipmentAsset(record.id, 'Deleted from the Equipment Assets page.');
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
      const blob = await getEquipmentAssetAttachment(detail.id, attachment.id);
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

  const addMaster = async (kind) => {
    const name = window.prompt(`New equipment ${kind} name:`);
    if (!name?.trim()) return;
    setWorking(true);
    try {
      const result = kind === 'type' ? await createEquipmentType(name.trim()) : await createEquipmentCategory(name.trim());
      await loadMasters();
      if (kind === 'type') updateDraft('equipmentTypeId', result.record.id);
      else updateDraft('equipmentCategoryId', result.record.id);
      setError('');
    } catch (masterError) {
      setError(masterError.message);
    } finally {
      setWorking(false);
    }
  };

  return (
    <section className="page-section vy-eq-assets-page">
      <div className="page-header">
        <div><h1 className="page-title">Equipment Assets</h1><p className="page-description">Register and manage equipment asset records.</p></div>
        {admin && <button type="button" className="button-primary" onClick={startCreate}><Plus size={16} /> Add Equipment Asset</button>}
      </div>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      <div className="content-block">
        <div className="vy-eq-filters">
          <input aria-label="Search equipment assets" placeholder="Search assets..." value={search} onChange={(event) => setSearch(event.target.value)} />
          <select aria-label="Filter by status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}><option value="">All Status</option>{statusChoices.map((choice) => <option key={choice}>{choice}</option>)}</select>
          <select aria-label="Filter by equipment type" value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)}><option value="">All Equipment Types</option>{types.map((item) => <option key={item.id} value={item.name}>{item.name}</option>)}</select>
          <select aria-label="Filter by equipment category" value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}><option value="">All Categories</option>{categories.map((item) => <option key={item.id} value={item.name}>{item.name}</option>)}</select>
          <select aria-label="Filter by department" value={departmentFilter} onChange={(event) => setDepartmentFilter(event.target.value)}><option value="">All Departments</option>{departments.map((item) => <option key={item.id || item.name} value={item.name}>{item.name}</option>)}</select>
        </div>
        {loading ? <p className="muted-text" role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p> : records.length === 0 ? (
          <div className="vy-eq-empty">No equipment assets found.</div>
        ) : (
          <div className="vy-eq-table-wrapper"><table className="history-table">
            <thead><tr><th>Asset Name</th><th>Serial Number</th><th>Equipment Type</th><th>Category</th><th>Department</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>{records.map((record) => <tr key={record.id}>
              <td>{record.name}</td><td>{record.serialNumber || '-'}</td><td>{record.equipmentType || '-'}</td>
              <td>{record.equipmentCategory || '-'}</td><td>{record.department || '-'}</td>
              <td><span className={`vy-eq-status vy-eq-status-${String(record.status || '').toLowerCase().replace(/[^a-z]+/g, '-')}`}>{record.status}</span></td>
              <td><div className="vy-eq-actions">
                <button type="button" className="button" aria-label={`View ${record.name}`} disabled={working} onClick={() => loadAssetDetails(record, 'view')}><Eye size={15} /> View</button>
                {canManage && <button type="button" className="button" aria-label={`Edit ${record.name}`} disabled={working} onClick={() => loadAssetDetails(record, 'form')}><Pencil size={15} /> Edit</button>}
                {admin && <DeleteIconButton type="button" className="button vy-eq-delete" aria-label={`Delete ${record.name}`} disabled={working} onClick={() => deleteAsset(record)} />}
              </div></td>
            </tr>)}</tbody>
          </table></div>
        )}
      </div>

      {dialog === 'form' && <div className="vy-eq-backdrop" role="presentation"><div className="vy-eq-modal" role="dialog" aria-modal="true" aria-labelledby="vy-eq-form-title">
        <h2 className="vy-eq-modal-title" id="vy-eq-form-title">{assetId ? 'Edit Equipment Asset' : 'Add New Equipment Asset'}</h2>
        {error && <div className="alert alert-error" role="alert">{error}</div>}
        <form className="vy-eq-form" onSubmit={save}>
          <section className="vy-eq-section"><h3>{assetId ? 'Edit Equipment Asset' : 'Add New Equipment Asset'}</h3>
            <div className="vy-eq-grid">
              <label>Asset Name *<input required maxLength="240" placeholder="Enter asset name" value={draft.name} onChange={(event) => updateDraft('name', event.target.value)} /></label>
              <label>Serial Number *<input required maxLength="120" placeholder="Enter serial number" value={draft.serialNumber} onChange={(event) => updateDraft('serialNumber', event.target.value)} /></label>
              <label>Model Number<input maxLength="120" placeholder="Enter model number" value={draft.modelNumber} onChange={(event) => updateDraft('modelNumber', event.target.value)} /></label>
              <label>Location<input maxLength="240" placeholder="Enter location" value={draft.location} onChange={(event) => updateDraft('location', event.target.value)} /></label>
              <label>Department *<select required value={draft.departmentId} onChange={(event) => {
                const item = departments.find((entry) => entry.id === event.target.value);
                setDraft((current) => ({ ...current, departmentId: event.target.value, department: item?.name || '', assignedEmployeeId: '' }));
                setDirty(true);
              }}><option value="">Select Department</option>{departments.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
              <label>Assigned Employee<select value={draft.assignedEmployeeId} onChange={(event) => updateDraft('assignedEmployeeId', event.target.value)}><option value="">Select Employee</option>{filteredEmployees.map((employee) => <option key={employee.id || employeeIdentity(employee)} value={employeeIdentity(employee)}>{employeeDisplayName(employee)}</option>)}</select></label>
              <label>Equipment Type<div className="vy-eq-master-select"><select value={draft.equipmentTypeId} onChange={(event) => updateDraft('equipmentTypeId', event.target.value)}><option value="">Select Equipment Type</option>{types.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>{admin && <button type="button" className="button" aria-label="Add equipment type" onClick={() => addMaster('type')}><Plus size={15} /></button>}</div></label>
              <label>Equipment Category<div className="vy-eq-master-select"><select value={draft.equipmentCategoryId} onChange={(event) => updateDraft('equipmentCategoryId', event.target.value)}><option value="">Select Equipment Category</option>{categories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>{admin && <button type="button" className="button" aria-label="Add equipment category" onClick={() => addMaster('category')}><Plus size={15} /></button>}</div></label>
              <label>Equipment Make<input maxLength="160" placeholder="Enter equipment make" value={draft.equipmentMake} onChange={(event) => updateDraft('equipmentMake', event.target.value)} /></label>
              <label>Purchase Cost<input type="number" min="0" step="0.01" value={draft.purchaseCost ?? ''} onChange={(event) => updateDraft('purchaseCost', event.target.value)} /></label>
              <label>Purchase Date<input type="date" value={draft.purchaseDate || ''} onChange={(event) => updateDraft('purchaseDate', event.target.value)} /></label>
              <label>Warranty Period (days)<input type="number" min="0" step="1" value={draft.warrantyPeriodDays ?? ''} onChange={(event) => updateDraft('warrantyPeriodDays', event.target.value)} /></label>
              <label>Maintenance Frequency (days)<input type="number" min="0" step="1" value={draft.maintenanceFrequencyDays ?? 180} onChange={(event) => updateDraft('maintenanceFrequencyDays', event.target.value)} /></label>
              <label>Next Maintenance Date<input type="date" value={draft.nextMaintenanceDate || ''} onChange={(event) => updateDraft('nextMaintenanceDate', event.target.value)} /></label>
              <label>Status<select value={draft.status} onChange={(event) => updateDraft('status', event.target.value)}>{statusChoices.map((choice) => <option key={choice}>{choice}</option>)}</select></label>
            </div>
          </section>
          <section className="vy-eq-section"><h3>Equipment Calibration Details</h3>
            <div className="vy-eq-grid">
              <label>Calibration Range<input maxLength="240" placeholder="e.g., 10mm to 100mm" value={draft.calibrationRange} onChange={(event) => updateDraft('calibrationRange', event.target.value)} /></label>
              <label>Last Calibrated On<input type="date" value={draft.lastCalibratedOn || ''} onChange={(event) => updateDraft('lastCalibratedOn', event.target.value)} /></label>
              <label>Calibration Due Date<input type="date" value={draft.calibrationDueDate || ''} onChange={(event) => updateDraft('calibrationDueDate', event.target.value)} /></label>
              <label>Certificate Number<input maxLength="160" value={draft.certificateNumber} onChange={(event) => updateDraft('certificateNumber', event.target.value)} /></label>
              <label className="vy-eq-span-two">Description<textarea rows="3" placeholder="Enter equipment description" value={draft.description} onChange={(event) => updateDraft('description', event.target.value)} /></label>
            </div>
          </section>
          <section className="vy-eq-section"><h3><Paperclip size={18} /> Attachment</h3>
            <label className="vy-eq-file-label">Attachment (Optional)<input type="file" accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.xls,.xlsx,.csv" onChange={(event) => {
              const file = event.target.files?.[0] || null;
              setSelectedFile(file); setRemoveAttachment(false); if (file) setDirty(true);
            }} /></label>
            <p className="vy-eq-file-help">Supported formats: PDF, JPG, PNG, GIF, WebP, Excel (XLS, XLSX), CSV (Max 100MB)</p>
            {selectedFile && <p className="vy-eq-file-current">Selected: {selectedFile.name}</p>}
            {attachments.map((attachment) => <div className="vy-eq-existing-file" key={attachment.id}>
              <span>{removeAttachment ? 'Will be removed: ' : selectedFile ? 'Will be replaced: ' : 'Current attachment: '}{attachment.fileName}</span>
              {!removeAttachment && !selectedFile && <button type="button" className="button" onClick={() => { setRemoveAttachment(true); setDirty(true); }}>Remove</button>}
            </div>)}
          </section>
          <section className="vy-eq-custom-section"><div className="vy-eq-custom-heading"><div><h3><Plus size={18} /> Additional Equipment Asset Fields</h3><p>Add custom fields specific to this equipment asset</p></div><button type="button" className="button-primary" onClick={addCustomField}><Plus size={16} /> Add Field</button></div>
            {draft.customFields.map((field) => <div className="vy-eq-custom-row" key={field.id}>
              <input aria-label="Custom field name" maxLength="120" placeholder="Field name" value={field.name} onChange={(event) => updateCustomField(field.id, 'name', event.target.value)} />
              <input aria-label="Custom field value" maxLength="4000" placeholder="Field value" value={field.value} onChange={(event) => updateCustomField(field.id, 'value', event.target.value)} />
              <DeleteIconButton type="button" className="button vy-eq-delete" label="Delete custom field" onClick={() => removeCustomField(field.id)} />
            </div>)}
          </section>
          <div className="vy-eq-form-footer"><button type="button" className="button vy-eq-close" onClick={closeDialog}>Close</button><button type="submit" className="button-primary" disabled={working}>{(working) && <ButtonLoader />}{working ? 'Saving' : assetId ? 'Save Changes' : 'Add Equipment Asset'}</button></div>
        </form>
      </div></div>}

      {dialog === 'view' && detail && <div className="vy-eq-backdrop" role="presentation"><div className="vy-eq-modal vy-eq-view-modal" role="dialog" aria-modal="true" aria-labelledby="vy-eq-view-title">
        <div className="vy-eq-view-header"><h2 id="vy-eq-view-title">{detail.name}</h2><button type="button" className="button" onClick={closeDialog}>Close</button></div>
        <dl className="vy-eq-details">
          <div><dt>Asset ID</dt><dd>{detail.assetId}</dd></div><div><dt>Serial Number</dt><dd>{detail.serialNumber || '-'}</dd></div>
          <div><dt>Model Number</dt><dd>{detail.modelNumber || '-'}</dd></div><div><dt>Location</dt><dd>{detail.location || '-'}</dd></div>
          <div><dt>Department</dt><dd>{detail.department || '-'}</dd></div><div><dt>Assigned Employee</dt><dd>{detail.employeeName || detail.employeeId || '-'}</dd></div>
          <div><dt>Equipment Type</dt><dd>{detail.equipmentType || '-'}</dd></div><div><dt>Equipment Category</dt><dd>{detail.equipmentCategory || '-'}</dd></div>
          <div><dt>Equipment Make</dt><dd>{detail.equipmentMake || '-'}</dd></div><div><dt>Status</dt><dd>{detail.status}</dd></div>
          <div><dt>Purchase Cost</dt><dd>{detail.purchaseCost ?? '-'}</dd></div><div><dt>Purchase Date</dt><dd>{detail.purchaseDate || '-'}</dd></div>
          <div><dt>Warranty Period</dt><dd>{detail.warrantyPeriodDays || '-'}</dd></div><div><dt>Maintenance Frequency</dt><dd>{detail.maintenanceFrequencyDays || '-'}</dd></div>
          <div><dt>Next Maintenance Date</dt><dd>{detail.nextMaintenanceDate || '-'}</dd></div><div><dt>Calibration Range</dt><dd>{detail.calibrationRange || '-'}</dd></div>
          <div><dt>Last Calibrated On</dt><dd>{detail.lastCalibratedOn || '-'}</dd></div><div><dt>Calibration Due Date</dt><dd>{detail.calibrationDueDate || '-'}</dd></div>
          <div><dt>Certificate Number</dt><dd>{detail.certificateNumber || '-'}</dd></div>
          <div className="vy-eq-detail-span"><dt>Description</dt><dd>{detail.description || '-'}</dd></div>
        </dl>
        {detail.customFields?.length > 0 && <section><h3>Additional Equipment Asset Fields</h3>{detail.customFields.map((field) => <p key={field.id}><strong>{field.name}:</strong> {field.value || '-'}</p>)}</section>}
        <section><h3>Attachments</h3>{attachments.length ? attachments.map((attachment) => <button type="button" className="button vy-eq-attachment-button" key={attachment.id} disabled={working} onClick={() => openAttachment(attachment)}><Download size={15} /> {attachment.fileName}</button>) : <p className="muted-text">No attachment.</p>}</section>
        {canManage && <button type="button" className="button-primary" onClick={() => loadAssetDetails(detail, 'form')}><Pencil size={15} /> Edit Equipment Asset</button>}
      </div></div>}
    </section>
  );
};

export default VyavasthaEquipmentAssetsPage;

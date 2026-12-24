import React, { useEffect, useMemo, useState } from 'react';
import { getCurrentUserInfo, isAdmin } from '../utils/permissions.js';
import {
  createMachineryAsset,
  createMachineryCategory,
  createMachineryType,
  deleteMachineryAsset,
  deleteMachineryAttachment,
  getMachineryAttachment,
  getMachineryMasters,
  listMachineryAssets,
  listMachineryAttachments,
  updateMachineryAsset,
  uploadMachineryAttachment
} from '../services/vyavasthaMachineryApi.js';
import { blankMachineryAsset, machineryAssetFormValue } from '../utils/machineryAssetForm.js';
import './vyavastha-machinery-assets.css';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const assetCanEdit = (user) => {
  const roleKey = String(user.roleKey || '').toLowerCase();
  const role = String(user.role || '').toLowerCase();
  return isAdmin() || roleKey.endsWith('_manager') || roleKey === 'store_incharge' || /manager|in-charge/.test(role);
};

const VyavasthaMachineryAssetsPage = () => {
  const user = getCurrentUserInfo();
  const admin = isAdmin();
  const canEdit = assetCanEdit(user);
  const [records, setRecords] = useState([]);
  const [masters, setMasters] = useState({ departments: [], employees: [], machineTypes: [], machineCategories: [], statuses: [] });
  const [filters, setFilters] = useState({ search: '', status: '', machineType: '', department: '' });
  const [error, setError] = useState('');
  const [masterError, setMasterError] = useState('');
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [dialog, setDialog] = useState(null);
  const [form, setForm] = useState(blankMachineryAsset);
  const [editingAsset, setEditingAsset] = useState(null);
  const [attachments, setAttachments] = useState([]);
  const [newFiles, setNewFiles] = useState([]);
  const [categoryName, setCategoryName] = useState('');
  const [typeName, setTypeName] = useState('');
  const [showCategoryInput, setShowCategoryInput] = useState(false);
  const [showTypeInput, setShowTypeInput] = useState(false);
  const [deleteReason, setDeleteReason] = useState('');
  const [preview, setPreview] = useState(null);

  useEffect(() => {
    let active = true;
    getMachineryMasters()
      .then((result) => {
        if (active) {
          setMasters({
            departments: result.departments || [],
            employees: result.employees || [],
            machineTypes: result.machineTypes || [],
            machineCategories: result.machineCategories || [],
            statuses: result.statuses || []
          });
          setMasterError('');
        }
      })
      .catch((loadError) => { if (active) setMasterError(loadError.message); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    const timer = window.setTimeout(() => {
      listMachineryAssets(filters)
        .then((result) => {
          if (active) {
            setRecords(result.records || []);
            setError('');
          }
        })
        .catch((loadError) => { if (active) setError(loadError.message); })
        .finally(() => { if (active) setLoading(false); });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [filters, refreshKey]);

  const departmentOptions = useMemo(() => masters.departments || [], [masters.departments]);
  const statusOptions = useMemo(() => [...new Set(['Active', 'Inactive', 'Under Maintenance', 'Retired', ...masters.statuses])], [masters.statuses]);
  const closeDialog = () => {
    setDialog(null);
    setEditingAsset(null);
    setAttachments([]);
    setNewFiles([]);
    setShowCategoryInput(false);
    setShowTypeInput(false);
    setPreview(null);
  };

  const showAsset = async (asset, mode) => {
    setEditingAsset(asset);
    setForm(machineryAssetFormValue(asset));
    setDialog(mode);
    setNewFiles([]);
    setPreview(null);
    if (!asset?.id) {
      setAttachments([]);
      return;
    }
    try {
      const result = await listMachineryAttachments(asset.id);
      setAttachments(result.records || []);
    } catch (loadError) {
      setError(loadError.message);
    }
  };

  const updateForm = (key, value) => setForm((current) => ({ ...current, [key]: value }));

  const saveAsset = async (event) => {
    event.preventDefault();
    if (!form.name.trim() || !form.serialNumber.trim() || !form.department) {
      setError('Asset Name, Serial Number, and Department are required.');
      return;
    }
    setWorking(true);
    setError('');
    let savedAsset;
    try {
      const payload = {
        ...form,
        machineType: masters.machineTypes.find((item) => item.id === form.machineTypeId)?.name || '',
        machineCategory: masters.machineCategories.find((item) => item.id === form.machineCategoryId)?.name || '',
        employeeName: masters.employees.find((item) => item.employeeId === form.employeeId)?.name || ''
      };
      const response = editingAsset
        ? await updateMachineryAsset(editingAsset.id, payload)
        : await createMachineryAsset(payload);
      savedAsset = response.record;
      setEditingAsset(savedAsset);
      for (const file of [...newFiles]) {
        await uploadMachineryAttachment(savedAsset.id, file);
        setNewFiles((current) => current.filter((entry) => entry !== file));
      }
      setRefreshKey((current) => current + 1);
      closeDialog();
    } catch (saveError) {
      setError(savedAsset
        ? `Machinery asset saved, but an attachment could not be uploaded: ${saveError.message}`
        : saveError.message);
      if (savedAsset) setRefreshKey((current) => current + 1);
    } finally {
      setWorking(false);
    }
  };

  const addMachineCategory = async () => {
    const name = categoryName.trim();
    if (!name) return;
    setWorking(true);
    setError('');
    try {
      const { record } = await createMachineryCategory(name);
      setMasters((current) => ({
        ...current,
        machineCategories: [...current.machineCategories, record].sort((a, b) => a.name.localeCompare(b.name))
      }));
      updateForm('machineCategoryId', record.id);
      setCategoryName('');
      setShowCategoryInput(false);
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setWorking(false);
    }
  };

  const addMachineType = async () => {
    const name = typeName.trim();
    if (!name) return;
    setWorking(true);
    setError('');
    try {
      const { record } = await createMachineryType(name);
      setMasters((current) => ({
        ...current,
        machineTypes: [...current.machineTypes, record].sort((a, b) => a.name.localeCompare(b.name))
      }));
      updateForm('machineTypeId', record.id);
      setTypeName('');
      setShowTypeInput(false);
    } catch (saveError) {
      setError(saveError.message);
    } finally {
      setWorking(false);
    }
  };

  const addCustomField = () => setForm((current) => ({
    ...current,
    customFields: [...current.customFields, { id: crypto.randomUUID(), name: '', value: '' }]
  }));
  const updateCustomField = (id, key, value) => setForm((current) => ({
    ...current,
    customFields: current.customFields.map((field) => field.id === id ? { ...field, [key]: value } : field)
  }));
  const removeCustomField = (id) => setForm((current) => ({
    ...current,
    customFields: current.customFields.filter((field) => field.id !== id)
  }));

  const saveDelete = async () => {
    if (!editingAsset || !deleteReason.trim()) {
      setError('A deletion reason is required.');
      return;
    }
    setWorking(true);
    setError('');
    try {
      await deleteMachineryAsset(editingAsset.id, deleteReason.trim());
      setDialog(null);
      setEditingAsset(null);
      setDeleteReason('');
      setRefreshKey((current) => current + 1);
    } catch (deleteError) {
      setError(deleteError.message);
    } finally {
      setWorking(false);
    }
  };

  const removeAttachment = async (attachment) => {
    if (!editingAsset) return;
    setWorking(true);
    setError('');
    try {
      await deleteMachineryAttachment(editingAsset.id, attachment.id);
      setAttachments((current) => current.filter((file) => file.id !== attachment.id));
    } catch (removeError) {
      setError(removeError.message);
    } finally {
      setWorking(false);
    }
  };

  const openAttachment = async (attachment) => {
    if (!editingAsset) return;
    setWorking(true);
    try {
      const blob = await getMachineryAttachment(editingAsset.id, attachment.id);
      const url = URL.createObjectURL(blob);
      setPreview({ url, fileName: attachment.fileName, mimeType: attachment.mimeType });
    } catch (previewError) {
      setError(previewError.message);
    } finally {
      setWorking(false);
    }
  };

  useEffect(() => () => {
    if (preview?.url) URL.revokeObjectURL(preview.url);
  }, [preview?.url]);

  return (
    <section className="page-section machinery-assets-page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Machinery Assets</h1>
          <p className="page-description">Register and manage machinery asset records.</p>
        </div>
        {admin && <button type="button" className="button-primary" onClick={() => showAsset(null, 'create')}>Add Machinery Asset</button>}
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}

      <div className="machinery-filter-row">
        <input
          type="search"
          className="form-input machinery-search"
          placeholder="Search machinery assets..."
          value={filters.search}
          onChange={(event) => setFilters((current) => ({ ...current, search: event.target.value }))}
          aria-label="Search machinery assets"
        />
        <select className="action-select" aria-label="Filter by status" value={filters.status}
          onChange={(event) => setFilters((current) => ({ ...current, status: event.target.value }))}>
          <option value="">All statuses</option>
          {statusOptions.map((status) => <option key={status} value={status}>{status}</option>)}
        </select>
        <select className="action-select" aria-label="Filter by machine type" value={filters.machineType}
          onChange={(event) => setFilters((current) => ({ ...current, machineType: event.target.value }))}>
          <option value="">All machine types</option>
          {masters.machineTypes.map((type) => <option key={type.id} value={type.name}>{type.name}</option>)}
        </select>
        <select className="action-select" aria-label="Filter by department" value={filters.department}
          onChange={(event) => setFilters((current) => ({ ...current, department: event.target.value }))}>
          <option value="">All departments</option>
          {departmentOptions.map((department) => <option key={department.id || department.name} value={department.name}>{department.name}</option>)}
        </select>
      </div>

      <div className="content-block">
        {loading ? <p className="muted-text" role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p> : records.length === 0 ? (
          <div className="machinery-empty-state">No machinery assets found.</div>
        ) : (
          <div className="history-table-wrapper machinery-table-wrapper">
            <table className="history-table machinery-table">
              <thead>
                <tr>
                  <th>Asset Name</th><th>Serial Number</th><th>Machine Type</th>
                  <th>Department</th><th>Location</th><th>Status</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {records.map((asset) => (
                  <tr key={asset.id}>
                    <td>{asset.name}</td>
                    <td>{asset.serialNumber || '—'}</td>
                    <td>{asset.machineType || '—'}</td>
                    <td>{asset.department || '—'}</td>
                    <td>{asset.location || '—'}</td>
                    <td>{asset.status || '—'}</td>
                    <td className="machinery-row-actions">
                      <button type="button" className="button-secondary button-small" onClick={() => showAsset(asset, 'view')}>View</button>
                      {canEdit && <button type="button" className="button-secondary button-small" onClick={() => showAsset(asset, 'edit')}>Edit</button>}
                      {admin && <DeleteIconButton type="button" className="button-secondary button-small machinery-delete-button" onClick={() => {
                        setEditingAsset(asset);
                        setDeleteReason('');
                        setDialog('delete');
                      }} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {(dialog === 'create' || dialog === 'edit' || dialog === 'view') && (
        <div className="machinery-modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !working) closeDialog();
        }}>
          <section className="machinery-modal" role="dialog" aria-modal="true" aria-labelledby="machinery-form-title">
            <header className="machinery-modal-header">
              <div>
                <h2 id="machinery-form-title">{dialog === 'view' ? 'Machinery Asset Details' : dialog === 'edit' ? 'Edit Machinery Asset' : 'Add Machinery Asset'}</h2>
                {editingAsset && <p>{editingAsset.assetId || ''}</p>}
              </div>
              <button type="button" className="button-secondary" onClick={closeDialog} aria-label="Close dialog">Close</button>
            </header>
            <form onSubmit={saveAsset} className="machinery-form">
              {masterError && <div className="alert alert-error" role="alert">Unable to load machinery master data: {masterError}</div>}
              <div className="machinery-form-grid">
                <label>Asset Name <span className="required-mark">*</span>
                  <input required maxLength={240} value={form.name} readOnly={dialog === 'view'} onChange={(event) => updateForm('name', event.target.value)} />
                </label>
                <label>Serial Number <span className="required-mark">*</span>
                  <input required maxLength={120} value={form.serialNumber} readOnly={dialog === 'view'} onChange={(event) => updateForm('serialNumber', event.target.value)} />
                </label>
                <label>Model Number
                  <input maxLength={120} value={form.modelNumber} readOnly={dialog === 'view'} onChange={(event) => updateForm('modelNumber', event.target.value)} />
                </label>
                <label>Location
                  <input maxLength={240} value={form.location} readOnly={dialog === 'view'} onChange={(event) => updateForm('location', event.target.value)} />
                </label>
                <label>Department <span className="required-mark">*</span>
                  <select required disabled={dialog === 'view'} value={form.department} onChange={(event) => {
                    updateForm('department', event.target.value);
                    updateForm('employeeId', '');
                  }}>
                    <option value="">Select department</option>
                    {departmentOptions.map((department) => <option key={department.id || department.name} value={department.name}>{department.name}</option>)}
                  </select>
                </label>
                <label>Assigned Employee
                  <select disabled={dialog === 'view'} value={form.employeeId} onChange={(event) => updateForm('employeeId', event.target.value)}>
                    <option value="">Unassigned</option>
                    {masters.employees.filter((employee) => !form.department || (employee.departments || [employee.department]).includes(form.department)).map((employee) => (
                      <option key={employee.id} value={employee.employeeId}>{employee.name} ({employee.employeeId})</option>
                    ))}
                  </select>
                </label>
                <label>Machine Type
                  <select disabled={dialog === 'view'} value={form.machineTypeId} onChange={(event) => updateForm('machineTypeId', event.target.value)}>
                    <option value="">Select machine type</option>
                    {masters.machineTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                  </select>
                  {admin && dialog !== 'view' && <button type="button" className="machinery-add-option" onClick={() => setShowTypeInput((current) => !current)}>+ Add type</button>}
                  {showTypeInput && admin && <span className="machinery-inline-add"><input aria-label="New machine type" value={typeName} onChange={(event) => setTypeName(event.target.value)} /><button type="button" disabled={working} onClick={addMachineType}>Add</button></span>}
                </label>
                <label>Machine Category
                  <span className="machinery-category-control">
                    <select disabled={dialog === 'view'} value={form.machineCategoryId} onChange={(event) => updateForm('machineCategoryId', event.target.value)}>
                      <option value="">Select machine category</option>
                      {masters.machineCategories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
                    </select>
                    {admin && dialog !== 'view' && <button type="button" className="button-secondary button-small" onClick={() => setShowCategoryInput((current) => !current)} aria-label="Add machine category">+</button>}
                  </span>
                  {showCategoryInput && admin && <span className="machinery-inline-add"><input aria-label="New machine category" value={categoryName} onChange={(event) => setCategoryName(event.target.value)} /><button type="button" disabled={working} onClick={addMachineCategory}>Add</button></span>}
                </label>
                <label>Machine Make
                  <input maxLength={160} value={form.machineMake} readOnly={dialog === 'view'} onChange={(event) => updateForm('machineMake', event.target.value)} />
                </label>
                <label>Purchase Cost
                  <input type="number" min="0" step="0.01" value={form.purchaseCost} readOnly={dialog === 'view'} onChange={(event) => updateForm('purchaseCost', event.target.value)} />
                </label>
                <label>Purchase Date
                  <input type="date" value={form.purchaseDate} readOnly={dialog === 'view'} onChange={(event) => updateForm('purchaseDate', event.target.value)} />
                </label>
                <label>Warranty Period (days)
                  <input type="number" min="0" step="1" value={form.warrantyPeriodDays} readOnly={dialog === 'view'} onChange={(event) => updateForm('warrantyPeriodDays', event.target.value)} />
                </label>
                <label>Maintenance Frequency (days)
                  <input type="number" min="0" step="1" value={form.maintenanceFrequencyDays} readOnly={dialog === 'view'} onChange={(event) => updateForm('maintenanceFrequencyDays', event.target.value)} />
                </label>
                <label>Next Maintenance Date
                  <input type="date" value={form.nextMaintenanceDate} readOnly={dialog === 'view'} onChange={(event) => updateForm('nextMaintenanceDate', event.target.value)} />
                </label>
                <label>Status
                  <select disabled={dialog === 'view'} value={form.status} onChange={(event) => updateForm('status', event.target.value)}>
                    {[...new Set([...statusOptions, form.status])].filter(Boolean).map((status) => <option key={status} value={status}>{status}</option>)}
                  </select>
                </label>
              </div>

              <label className="machinery-description">Description
                <textarea rows="4" maxLength={4000} value={form.description} readOnly={dialog === 'view'} onChange={(event) => updateForm('description', event.target.value)} />
              </label>

              <section className="machinery-additional-fields">
                <div className="machinery-section-title">
                  <h3>Additional Machinery Asset Fields</h3>
                  {dialog !== 'view' && <button type="button" className="button-secondary button-small" onClick={addCustomField}>Add Field</button>}
                </div>
                {form.customFields.length === 0 ? <p className="muted-text">No additional fields.</p> : form.customFields.map((field) => (
                  <div className="machinery-custom-field" key={field.id}>
                    <input aria-label="Custom field name" placeholder="Field name" value={field.name} readOnly={dialog === 'view'} onChange={(event) => updateCustomField(field.id, 'name', event.target.value)} />
                    <input aria-label="Custom field value" placeholder="Value" value={field.value} readOnly={dialog === 'view'} onChange={(event) => updateCustomField(field.id, 'value', event.target.value)} />
                    {dialog !== 'view' && <button type="button" className="button-secondary button-small machinery-delete-button" onClick={() => removeCustomField(field.id)}>Remove</button>}
                  </div>
                ))}
              </section>

              <section className="machinery-attachments">
                <div className="machinery-section-title">
                  <h3>Attachments</h3>
                  {dialog !== 'view' && <span className="muted-text">Optional · up to 100 MB per file</span>}
                </div>
                {dialog !== 'view' && (
                  <input
                    type="file"
                    multiple
                    accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.xls,.xlsx,.csv,application/pdf,image/jpeg,image/png,image/gif,image/webp,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
                    onChange={(event) => setNewFiles((current) => [...current, ...Array.from(event.target.files || [])])}
                  />
                )}
                {newFiles.map((file, index) => (
                  <div className="machinery-file-row" key={`${file.name}-${file.lastModified}-${index}`}>
                    <span>{file.name} ({Math.ceil(file.size / 1024)} KB)</span>
                    {dialog !== 'view' && <button type="button" className="button-secondary button-small" onClick={() => setNewFiles((current) => current.filter((_, fileIndex) => fileIndex !== index))}>Remove</button>}
                  </div>
                ))}
                {attachments.map((attachment) => (
                  <div className="machinery-file-row" key={attachment.id}>
                    <span>{attachment.fileName}</span>
                    <div className="machinery-row-actions">
                      <button type="button" className="button-secondary button-small" onClick={() => openAttachment(attachment)}>Preview / Download</button>
                      {dialog !== 'view' && <button type="button" className="button-secondary button-small machinery-delete-button" disabled={working} onClick={() => removeAttachment(attachment)}>Remove</button>}
                    </div>
                  </div>
                ))}
              </section>
              {dialog !== 'view' && (
                <footer className="machinery-modal-footer">
                  <button type="button" className="button-secondary" disabled={working} onClick={closeDialog}>Cancel</button>
                  <button type="submit" className="button-primary" disabled={working}>{(working) && <ButtonLoader />}{working ? 'Saving' : 'Save Machinery Asset'}</button>
                </footer>
              )}
            </form>
          </section>
        </div>
      )}

      {dialog === 'delete' && (
        <div className="machinery-modal-backdrop">
          <section className="machinery-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="machinery-delete-title">
            <h2 id="machinery-delete-title">Delete Machinery Asset?</h2>
            <p>This will remove <strong>{editingAsset?.name}</strong> from active listings.</p>
            <label>Reason for deletion
              <textarea rows="3" maxLength={1000} value={deleteReason} onChange={(event) => setDeleteReason(event.target.value)} />
            </label>
            <div className="machinery-modal-footer">
              <button type="button" className="button-secondary" disabled={working} onClick={() => setDialog(null)}>Cancel</button>
              <DeleteIconButton busy={working} label="Confirm Delete" className="button-primary machinery-danger" disabled={working || !deleteReason.trim()} onClick={saveDelete} style={{ width: 38, height: 38, minWidth: 38 }} />
            </div>
          </section>
        </div>
      )}

      {preview && (
        <div className="machinery-modal-backdrop machinery-preview-backdrop">
          <section className="machinery-preview-dialog" role="dialog" aria-modal="true" aria-label="Attachment preview">
            <header className="machinery-modal-header">
              <strong>{preview.fileName}</strong>
              <div className="machinery-row-actions">
                <a className="button-secondary button-small" href={preview.url} download={preview.fileName}>Download</a>
                <button type="button" className="button-secondary" onClick={() => setPreview(null)}>Close</button>
              </div>
            </header>
            {preview.mimeType?.startsWith('image/') ? <img className="machinery-preview-image" src={preview.url} alt={preview.fileName} />
              : preview.mimeType === 'application/pdf' ? <iframe title={preview.fileName} src={preview.url} className="machinery-preview-frame" />
                : <p className="machinery-preview-message">This file type is available to download.</p>}
          </section>
        </div>
      )}
    </section>
  );
};

export default VyavasthaMachineryAssetsPage;

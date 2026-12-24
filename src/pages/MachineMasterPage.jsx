import React, { useEffect, useMemo, useRef, useState } from 'react';
import { isAdmin } from '../utils/auth.js';
import { createMachineBatch, createMaster, deleteMaster, getMasterReferences, listMasters, newMasterToken, updateMaster } from '../services/masterApi.js';
import * as XLSX from 'xlsx';
import { buildMachineImportTemplateWorkbook, isMachineExcelFile, parseMachineImportWorkbook, submitMachineImport } from '../utils/machineExcelImport.js';
import { TableSkeletonRows } from '../components/loading/TableSkeleton.jsx';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const EMPTY_FORM = {
  machineId: '',
  name: '',
  type: 'CNC',
  workCenter: '',
  department: 'Production Department',
  location: '',
  capacity: '',
  status: 'Active',
  remarks: ''
};

const MachineMasterPage = () => {
  const [machines, setMachines] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [editId, setEditId] = useState('');
  const [editVersion, setEditVersion] = useState(0);
  const [form, setForm] = useState(EMPTY_FORM);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [importPreview, setImportPreview] = useState(null);
  const [importResult, setImportResult] = useState(null);
  const [importError, setImportError] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [showImportDialog, setShowImportDialog] = useState(false);
  const importInputRef = useRef(null);
  const admin = isAdmin();

  const refresh = async () => {
    const records = await listMasters('machines');
    setMachines(records);
    setLoadError('');
    return records;
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    refresh()
      .catch((err) => { if (active) setLoadError(err.message || 'Machines could not be loaded from PostgreSQL.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const openAdd = () => {
    setEditId('');
    setEditVersion(0);
    setForm({ ...EMPTY_FORM, machineId: newMasterToken('MC').slice(0, 28).toUpperCase(), status: 'Active' });
    setError('');
    setShowModal(true);
  };

  const openEdit = (m) => {
    setEditId(m.id || m.machineId);
    setEditVersion(Number(m.version) || 1);
    setForm({ ...EMPTY_FORM, ...m, machineId: m.machineId || m.id, status: m.status || 'Active' });
    setError('');
    setShowModal(true);
  };

  const handleSave = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    setError('');
    const machineId = String(form.machineId || '').trim().toUpperCase();
    const name = String(form.name || '').trim();
    if (!name) return setError('Machine name is required.');
    if (!machineId) return setError('Machine ID is required.');
    const payload = {
      machineId,
      name,
      type: form.type || '',
      workCenter: form.workCenter || '',
      department: form.department || '',
      location: form.location || '',
      capacity: form.capacity || '',
      status: form.status || 'Active',
      remarks: form.remarks || ''
    };
    setBusy(true);
    try {
      if (editId) await updateMaster('machines', editId, payload, editVersion);
      else await createMaster('machines', payload);
      await refresh();
      setShowModal(false);
    } catch (err) {
      setError(err.message || 'Machine could not be saved. Please try again.');
      if (err.status === 409) refresh().catch(() => {});
    } finally { setBusy(false); }
  };

  const toggleStatus = async (m) => {
    setBusy(true);
    try {
      const active = m.status === 'Active';
      await updateMaster('machines', m.id, { ...m, status: active ? 'Inactive' : 'Active', active: !active }, Number(m.version) || 1);
      await refresh();
    } catch (err) {
      setLoadError(err.message || 'Machine status could not be updated.');
      if (err.status === 409) refresh().catch(() => {});
    } finally { setBusy(false); }
  };

  const handleDelete = async (m) => {
    if (!window.confirm(`Delete machine ${m.machineId}? This keeps its PostgreSQL delete history.`)) return;
    const reason = window.prompt('Reason for deleting this machine:')?.trim();
    if (!reason) return;
    setBusy(true);
    try {
      await deleteMaster('machines', m.id, Number(m.version) || 1, reason);
      await refresh();
    } catch (err) {
      setLoadError(err.message || 'Machine could not be deleted.');
      if (err.status === 409) refresh().catch(() => {});
    } finally { setBusy(false); }
  };

  const downloadTemplate = () => {
    try {
      const workbook = buildMachineImportTemplateWorkbook();
      XLSX.writeFile(workbook, 'machine-master-import-template.xlsx');
    } catch (downloadError) {
      setLoadError(downloadError.message || 'The Machine Master Excel template could not be downloaded.');
    }
  };

  const openImportPicker = () => {
    setShowImportDialog(true);
    setImportPreview(null);
    setImportResult(null);
    setImportError('');
    importInputRef.current?.click();
  };

  const handleImportFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportPreview(null);
    setImportResult(null);
    setImportError('');
    if (!isMachineExcelFile(file.name)) {
      setImportError('Choose an Excel workbook with an .xlsx or .xls extension.');
      return;
    }

    setImportBusy(true);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false });
      const [existingMachines, references] = await Promise.all([
        listMasters('machines', { includeDeleted: true }),
        getMasterReferences()
      ]);
      const parsed = parseMachineImportWorkbook(workbook, {
        existingMachines,
        departments: references.departments || [],
        generateMachineId: () => newMasterToken('MC').slice(0, 28).toUpperCase()
      });
      if (parsed.fileError) {
        setImportError(parsed.fileError);
        return;
      }
      setImportPreview({ fileName: file.name, ...parsed });
    } catch (parseError) {
      setImportError(parseError.message || 'The selected file could not be read as an Excel workbook.');
    } finally {
      setImportBusy(false);
    }
  };

  const confirmImport = async () => {
    if (!importPreview || importBusy) return;
    setImportBusy(true);
    try {
      const summary = await submitMachineImport(
        importPreview.rows,
        (records) => createMachineBatch(records)
      );
      if (summary.imported) {
        try {
          await refresh();
        } catch (refreshFailure) {
          setLoadError(refreshFailure.message || 'Machines were imported, but the list could not be refreshed.');
        }
      }
      setImportResult(summary);
    } finally {
      setImportBusy(false);
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return machines;
    return machines.filter((m) => [m.machineId, m.name, m.type, m.workCenter, m.department, m.location, m.status].join(' ').toLowerCase().includes(q));
  }, [machines, search]);

  return (
    <section className="page-section">
      {loadError && (
        <div role="alert" className="form-error" style={{ marginBottom: 12 }}>
          {loadError}{' '}
          <button type="button" className="button-secondary button-small" onClick={() => refresh().catch((err) => setLoadError(err.message))}>Retry</button>
        </div>
      )}
      <div className="page-header">
        <div>
          <h1 className="page-title">Machine Master</h1>
        </div>
        <div className="header-actions">
          {admin && (
            <>
              <button type="button" className="button-primary" onClick={openAdd} disabled={loading || busy || importBusy}>+ Add Machine</button>
              <button type="button" className="button-secondary" onClick={openImportPicker} disabled={loading || busy || importBusy}>Import Excel</button>
              <button type="button" className="button-secondary" onClick={downloadTemplate} disabled={importBusy}>Download Excel Template</button>
              <input
                ref={importInputRef}
                type="file"
                accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
                onChange={handleImportFile}
                style={{ display: 'none' }}
                aria-label="Select Machine Master Excel file"
              />
            </>
          )}
        </div>
      </div>

      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">Machines</h3>
          <span className="muted-text">{filtered.length} shown / {machines.length} total</span>
        </div>

        <input
          type="text"
          className="action-select form-input search-input"
          placeholder="Search by ID, name, type, work center..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />

        <div className="history-table-wrapper">
          <table className="history-table">
            <thead>
              <tr>
                <th>Machine ID</th>
                <th>Machine Name</th>
                <th>Type</th>
                <th>Work Center</th>
                <th>Department</th>
                <th>Location</th>
                <th>Capacity</th>
                <th>Status</th>
                {admin && <th>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <TableSkeletonRows columns={admin ? 9 : 8} rows={6} />
              ) : filtered.length === 0 ? (
                <tr><td colSpan={admin ? 9 : 8} className="no-history-row">{machines.length === 0 ? 'No machines on record. Add the first machine.' : 'No machines match the search.'}</td></tr>
              ) : (
                filtered.map((m) => (
                  <tr key={m.id}>
                    <td><strong>{m.machineId}</strong></td>
                    <td>{m.name}</td>
                    <td>{m.type}</td>
                    <td>{m.workCenter}</td>
                    <td>{m.department}</td>
                    <td>{m.location}</td>
                    <td>{m.capacity || '–'}</td>
                    <td>
                      <span className={`status-badge ${m.status === 'Inactive' ? 'st-cancelled' : 'active'}`}>{m.status || 'Active'}</span>
                    </td>
                    {admin && (
                      <td>
                        <div className="table-actions">
                          <button type="button" className="button-secondary button-small" onClick={() => openEdit(m)} disabled={busy || importBusy}>Edit</button>
                          <button type="button" className="button-secondary button-small" onClick={() => toggleStatus(m)} disabled={busy || importBusy}>
                            {m.status === 'Inactive' ? 'Activate' : 'Deactivate'}
                          </button>
                          <DeleteIconButton type="button" className="button-secondary button-small danger" onClick={() => handleDelete(m)} disabled={busy || importBusy} />
                        </div>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showModal && (
        <div className="template-modal-backdrop" onClick={() => setShowModal(false)}>
          <form className="template-modal" onSubmit={handleSave} onClick={(e) => e.stopPropagation()}>
            <div className="template-modal-header">
              <h3>{editId ? `Edit ${form.machineId}` : 'Add Machine'}</h3>
              <button type="button" className="template-modal-close" onClick={() => setShowModal(false)} aria-label="Close">&times;</button>
            </div>

            <div className="form-grid">
              <div className="form-field">
                <label>Machine ID</label>
                <input type="text" className="action-select form-input" value={form.machineId} readOnly={Boolean(editId)} onChange={(e) => setForm({ ...form, machineId: e.target.value })} />
              </div>
              <div className="form-field">
                <label>Machine Name *</label>
                <input type="text" className="action-select form-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="form-field">
                <label>Machine Type</label>
                <input type="text" className="action-select form-input" placeholder="e.g. CNC, VMC, Grinder" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })} />
              </div>
              <div className="form-field">
                <label>Work Center</label>
                <input type="text" className="action-select form-input" placeholder="e.g. Turning, Milling, Grinding" value={form.workCenter} onChange={(e) => setForm({ ...form, workCenter: e.target.value })} />
              </div>
              <div className="form-field">
                <label>Department</label>
                <input type="text" className="action-select form-input" value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} />
              </div>
              <div className="form-field">
                <label>Location</label>
                <input type="text" className="action-select form-input" placeholder="e.g. Shop Floor 1" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} />
              </div>
              <div className="form-field">
                <label>Capacity</label>
                <input type="text" className="action-select form-input" value={form.capacity} onChange={(e) => setForm({ ...form, capacity: e.target.value })} />
              </div>
              <div className="form-field">
                <label>Status</label>
                <select className="action-select" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                  <option value="Active">Active</option>
                  <option value="Inactive">Inactive</option>
                </select>
              </div>
              <div className="form-field" style={{ gridColumn: '1 / -1' }}>
                <label>Remarks</label>
                <input type="text" className="action-select form-input" value={form.remarks} onChange={(e) => setForm({ ...form, remarks: e.target.value })} />
              </div>
            </div>

            {error && <div className="form-error" role="alert">{error}</div>}

            <div className="template-modal-actions">
              <button type="button" className="button-secondary" onClick={() => setShowModal(false)} disabled={busy}>Cancel</button>
              <button type="submit" className="button-primary" disabled={busy}>{(busy) && <ButtonLoader />}{busy ? 'Saving' : 'Save Machine'}</button>
            </div>
          </form>
        </div>
      )}

      {admin && showImportDialog && (
        <div
          className="template-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !importBusy) setShowImportDialog(false);
          }}
        >
          <div
            className="template-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="machine-import-title"
            style={{ width: 'min(1100px, 96vw)', maxWidth: '1100px' }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="template-modal-header">
              <h3 id="machine-import-title">Import Machines from Excel</h3>
              <button
                type="button"
                className="template-modal-close"
                onClick={() => setShowImportDialog(false)}
                disabled={importBusy}
                aria-label="Close"
              >&times;</button>
            </div>

            <p className="muted-text">
              Select an .xlsx or .xls workbook. Review the preview before importing. Invalid rows are skipped and never submitted.
            </p>
            {importBusy && <p role="status">Reading workbook or importing machine records…</p>}
            {importError && <div className="form-error" role="alert">{importError}</div>}

            {!importPreview && !importBusy && (
              <div className="form-actions" style={{ justifyContent: 'flex-start' }}>
                <button type="button" className="button-secondary" onClick={() => importInputRef.current?.click()}>
                  Choose Excel File
                </button>
              </div>
            )}

            {importPreview && (
              <>
                <div className="block-header" style={{ marginTop: 16 }}>
                  <h4 className="block-title">{importPreview.fileName}</h4>
                </div>
                <div className="store-metric-grid" style={{ margin: '12px 0' }}>
                  <div className="content-block"><strong>Total records:</strong> {importPreview.total}</div>
                  <div className="content-block"><strong>Valid records:</strong> {importPreview.valid}</div>
                  <div className="content-block"><strong>Invalid records:</strong> {importPreview.total - importPreview.valid}</div>
                  <div className="content-block"><strong>Duplicate records:</strong> {importPreview.duplicates}</div>
                </div>
                <div className="history-table-wrapper" style={{ maxHeight: '42vh', overflow: 'auto' }}>
                  <table className="history-table">
                    <thead>
                      <tr>
                        <th>Excel Row</th>
                        <th>Machine ID</th>
                        <th>Machine Name</th>
                        <th>Type</th>
                        <th>Work Center</th>
                        <th>Department</th>
                        <th>Location</th>
                        <th>Capacity</th>
                        <th>Status</th>
                        <th>Remarks</th>
                        <th>Validation</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importPreview.rows.map((row) => (
                        <tr key={row.rowNumber}>
                          <td>{row.rowNumber}</td>
                          <td>{row.data.machineId}</td>
                          <td>{row.data.name || '—'}</td>
                          <td>{row.data.type}</td>
                          <td>{row.data.workCenter}</td>
                          <td>{row.data.department}</td>
                          <td>{row.data.location}</td>
                          <td>{row.data.capacity}</td>
                          <td>{row.data.status}</td>
                          <td>{row.data.remarks}</td>
                          <td style={{ color: row.errors.length ? '#b91c1c' : '#166534', minWidth: 240 }}>
                            {row.errors.length ? row.errors.join(' ') : 'Valid'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {importResult && (
              <div className="content-block" role="status" style={{ marginTop: 16 }}>
                <h4>Import result</h4>
                <p>
                  Total rows: {importResult.total} · Successfully imported: {importResult.imported} ·
                  Skipped: {importResult.skipped} · Failed: {importResult.failed} · Duplicates: {importResult.duplicates}
                </p>
                {importResult.issues.length > 0 && (
                  <div className="history-table-wrapper">
                    <table className="history-table">
                      <thead><tr><th>Excel Row</th><th>Result</th><th>Reason</th></tr></thead>
                      <tbody>
                        {importResult.issues.map((issue) => (
                          <tr key={`${issue.rowNumber}-${issue.status}`}>
                            <td>{issue.rowNumber}</td><td>{issue.status}</td><td>{issue.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            <div className="template-modal-actions">
              <button
                type="button"
                className="button-secondary"
                onClick={() => importInputRef.current?.click()}
                disabled={importBusy}
              >
                Choose Another File
              </button>
              {importPreview && !importResult && (
                <button
                  type="button"
                  className="button-primary"
                  onClick={confirmImport}
                  disabled={importBusy || importPreview.valid === 0}
                >
                  {(importBusy) && <ButtonLoader />}{importBusy ? 'Importing' : `Import ${importPreview.valid} Valid Record${importPreview.valid === 1 ? '' : 's'}${importPreview.total > importPreview.valid ? ` · Skip ${importPreview.total - importPreview.valid} Invalid` : ''}`}
                </button>
              )}
              <button type="button" className="button-secondary" onClick={() => setShowImportDialog(false)} disabled={importBusy}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export default MachineMasterPage;

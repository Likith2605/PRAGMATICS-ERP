import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { isAdmin, getCurrentUserInfo } from '../utils/permissions.js';
import { authHeaders } from '../utils/auth.js';
import { LEGACY_SKILL_ASSESSMENT_RATINGS, SKILL_ASSESSMENT_RATINGS } from '../../shared/skillAssessmentRatings.js';
import './vyavastha-skill-matrix.css';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const baseApi = () => window.location.port === '5173'
  ? `http://${window.location.hostname || 'localhost'}:3001/api`
  : '/api';

const MODULE_TABS = new Set([
  'it-assets', 'equipment-assets', 'complaints', 'purchase-requests',
  'maintenance', 'profile', 'skill-matrix', 'import', 'reports'
]);
const SKILL_CATEGORIES = ['General Skills', 'Operational Skills'];
const SKILL_FIELDS = [
  ['isoKnowledge', 'ISO Knowledge'],
  ['computerSkills', 'Computer Skills'],
  ['productKnowledge', 'Product Knowledge'],
  ['qualityActivity', 'Quality Activity']
];
const emptySkillRatings = () => Object.fromEntries(SKILL_FIELDS.map(([key]) => [key, 'N/A']));
const skillRatingOptions = (value) => [
  ...SKILL_ASSESSMENT_RATINGS,
  ...(value && !SKILL_ASSESSMENT_RATINGS.includes(value) ? [value] : [])
];
const newAssessmentId = () => globalThis.crypto?.randomUUID?.() || `skill-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const newSkillAssessment = () => ({
  id: newAssessmentId(),
  year: '',
  category: SKILL_CATEGORIES[0],
  skillsByCategory: Object.fromEntries(SKILL_CATEGORIES.map((category) => [category, emptySkillRatings()]))
});
const normalizeSkillMatrix = (record = {}) => {
  const savedAssessments = Array.isArray(record.skillMatrix?.assessments)
    ? record.skillMatrix.assessments
    : Array.isArray(record.years) ? record.years : [];
  return {
    employeeId: record.employeeId || '',
    version: Number.isInteger(Number(record.version)) ? Number(record.version) : null,
    years: savedAssessments.map((assessment) => {
      const category = SKILL_CATEGORIES.includes(assessment.category) ? assessment.category : SKILL_CATEGORIES[0];
      const sourceByCategory = assessment.skillsByCategory || assessment.categorySkills || {};
      const skillsByCategory = Object.fromEntries(SKILL_CATEGORIES.map((skillCategory) => [
        skillCategory,
        Object.fromEntries(SKILL_FIELDS.map(([field]) => [
          field,
          sourceByCategory[skillCategory]?.[field] || 'N/A'
        ]))
      ]));
      const directRatings = Object.fromEntries(SKILL_FIELDS.map(([key]) => [
        key,
        assessment[key] ?? assessment.skills?.[key] ?? 'N/A'
      ]));
      skillsByCategory[category] = { ...skillsByCategory[category], ...directRatings };
      return {
        ...assessment,
        id: assessment.id || newAssessmentId(),
        year: assessment.year == null ? '' : String(assessment.year),
        category,
        skillsByCategory
      };
    })
  };
};

const VyavasthaModulePage = () => {
  const { tab: routeTab } = useParams();
  const navigate = useNavigate();
  const admin = isAdmin();
  const info = getCurrentUserInfo();
  const canManageSkillMatrix = admin || info.employee?.roleKey?.includes('manager') || /manager|in-charge/i.test(info.employee?.role || '');
  const [tab, setTab] = useState(MODULE_TABS.has(routeTab) ? routeTab : 'complaints');
  const [records, setRecords] = useState([]);
  const [summary, setSummary] = useState(null);
  const [profile, setProfile] = useState(null);
  const [skillMatrix, setSkillMatrix] = useState({ employeeId: info.employee?.employeeId || '', version: null, years: [] });
  const [skillMatrixEmployeeId, setSkillMatrixEmployeeId] = useState(info.employee?.employeeId || '');
  const [skillMatrixEmployees, setSkillMatrixEmployees] = useState([]);
  const [skillMatrixError, setSkillMatrixError] = useState('');
  const [skillMatrixNotice, setSkillMatrixNotice] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [draft, setDraft] = useState({});
  const [selectedId, setSelectedId] = useState('');
  const [comment, setComment] = useState('');

  const load = async (kind) => {
    if (kind === 'skill-matrix') {
      if (admin) {
        setSkillMatrix({ employeeId: '', version: null, years: [] });
        setSkillMatrixError('');
        return;
      }
      const ownEmployeeId = info.employee?.employeeId;
      if (!ownEmployeeId) {
        setSkillMatrix({ employeeId: '', version: null, years: [] });
        return;
      }
      await loadSkillMatrix(ownEmployeeId);
      return;
    }
    setError('');
    try {
      const path = kind === 'it-assets' ? '/vyavastha/assets?assetType=it'
        : kind === 'equipment-assets' ? '/vyavastha/assets?assetType=equipment'
        : kind === 'complaints' ? '/complaints'
        : kind === 'purchase-requests' ? '/vyavastha/purchase-requests'
        : kind === 'maintenance' ? '/vyavastha/assets'
        : kind === 'reports' ? '/reports'
        : kind === 'profile' ? '/employees/me/profile'
        : null;
      if (!path) return;
      const response = await fetch(`${baseApi()}${path}`, { headers: authHeaders() });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Unable to load Vyavastha data.');
      if (kind === 'profile') setProfile(payload.record);
      else if (kind === 'reports') setSummary(payload.records);
      else setRecords(payload.records || []);
    } catch (loadError) {
      setError(loadError.message);
    }
  };

  useEffect(() => { load(tab); }, [tab]);
  const loadSkillMatrix = async (employeeCode) => {
    const identity = String(employeeCode || '').trim();
    if (!identity) {
      setSkillMatrixError('Select or enter an Employee ID first.');
      return false;
    }
    setWorking(true);
    setSkillMatrixError('');
    setSkillMatrixNotice('');
    try {
      const response = await fetch(`${baseApi()}/vyavastha/skill-matrices/${encodeURIComponent(identity)}`, {
        headers: authHeaders()
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Unable to load Skill Matrix (${response.status}).`);
      setSkillMatrix(normalizeSkillMatrix(payload.record || { employeeId: identity, years: [] }));
      setSkillMatrixEmployeeId(identity);
      return true;
    } catch (loadError) {
      setSkillMatrixError(loadError.message || 'Skill Matrix could not be loaded.');
      return false;
    } finally {
      setWorking(false);
    }
  };

  useEffect(() => {
    if (!admin || tab !== 'skill-matrix') return;
    let active = true;
    fetch(`${baseApi()}/employees`, { headers: authHeaders() })
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || `Employee records could not be loaded (${response.status}).`);
        if (active) setSkillMatrixEmployees(Array.isArray(payload.records) ? payload.records.filter((row) => !row.deletedAt) : []);
      })
      .catch((loadError) => { if (active) setSkillMatrixError(loadError.message || 'Employee choices could not be loaded.'); });
    return () => { active = false; };
  }, [admin, tab]);
  useEffect(() => {
    if (!MODULE_TABS.has(routeTab)) {
      navigate('/vyavastha/it-assets', { replace: true });
      return;
    }
    setTab(routeTab);
  }, [routeTab, navigate]);

  const apiRequest = async (path, options = {}) => {
    setWorking(true);
    setError('');
    try {
      const response = await fetch(`${baseApi()}${path}`, {
        ...options,
        headers: { ...authHeaders(), 'Content-Type': 'application/json', ...(options.headers || {}) }
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Operation failed.');
      await load(tab);
      return payload;
    } catch (operationError) {
      setError(operationError.message);
      return null;
    } finally {
      setWorking(false);
    }
  };

  const assetTypeForTab = tab === 'equipment-assets' ? 'equipment' : 'it';
  const createAsset = () => apiRequest('/vyavastha/assets', {
    method: 'POST',
    body: JSON.stringify({ data: { assetType: assetTypeForTab, name: draft.name, department: draft.department || info.employee?.department, employeeId: draft.employeeId, status: draft.status || 'Active', location: draft.location } })
  });
  const completeMaintenance = (id) => apiRequest(`/vyavastha/assets/${encodeURIComponent(id)}/maintenance`, {
    method: 'POST',
    body: JSON.stringify({ status: 'Active', notes: draft.notes || 'Maintenance completed', lastMaintenanceDate: new Date().toISOString().slice(0, 10) })
  });
  const createComplaint = () => apiRequest('/complaints', {
    method: 'POST',
    body: JSON.stringify({ data: { customer: draft.customer, partName: draft.partName, detailsOfComplaint: draft.details, department: draft.department || info.employee?.department, attachments: draft.attachments || [] } })
  });
  const postComment = (id) => apiRequest(`/complaints/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    body: JSON.stringify({ comment })
  });
  const createPurchaseRequest = () => apiRequest('/vyavastha/purchase-requests', {
    method: 'POST',
    body: JSON.stringify({ createToken: `create-${crypto.randomUUID()}`, data: { department: draft.department || info.employee?.department, items: [{ materialName: draft.materialName, requiredQty: Number(draft.quantity || 1), shortageQty: 0, unit: draft.unit || 'Nos' }], attachments: draft.attachments || [] } })
  });
  const decidePurchase = (id, decision) => apiRequest(`/vyavastha/purchase-requests/${encodeURIComponent(id)}/${decision}`, {
    method: 'POST',
    body: JSON.stringify({ reason: decision === 'reject' ? (draft.reason || 'Rejected by administrator') : '' })
  });
  const saveSkillMatrix = async () => {
    const identity = String(skillMatrixEmployeeId || info.employee?.employeeId || '').trim();
    if (!identity || String(skillMatrix.employeeId || '').toLowerCase() !== identity.toLowerCase()) {
      setSkillMatrixError('Load the selected employee Skill Matrix before saving.');
      return;
    }
    const pairs = new Set();
    for (const assessment of skillMatrix.years) {
      if (!/^\d{4}$/.test(String(assessment.year))) {
        setSkillMatrixError('Enter a four-digit year for each assessment.');
        return;
      }
      const year = Number(assessment.year);
      if (year < 1900 || year > 2200) {
        setSkillMatrixError('Assessment years must be between 1900 and 2200.');
        return;
      }
      if (!SKILL_CATEGORIES.includes(assessment.category)) {
        setSkillMatrixError('Select General Skills or Operational Skills for each assessment.');
        return;
      }
      const key = `${year}:${assessment.category}`;
      if (pairs.has(key)) {
        setSkillMatrixError(`Only one ${assessment.category} assessment is allowed for ${year}.`);
        return;
      }
      pairs.add(key);
      const ratings = assessment.skillsByCategory?.[assessment.category] || {};
      for (const [field, label] of SKILL_FIELDS) {
        if (!SKILL_ASSESSMENT_RATINGS.includes(ratings[field] || '') &&
            !LEGACY_SKILL_ASSESSMENT_RATINGS.includes(ratings[field] || '')) {
          setSkillMatrixError(`Choose a valid rating for ${label} in ${year}.`);
          return;
        }
      }
    }
    setWorking(true);
    setSkillMatrixError('');
    setSkillMatrixNotice('');
    try {
      const response = await fetch(`${baseApi()}/vyavastha/skill-matrices/${encodeURIComponent(identity)}`, {
        method: 'PUT',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          data: {
            employeeId: identity,
            version: skillMatrix.version,
            years: skillMatrix.years.map((assessment) => ({
              id: assessment.id,
              year: Number(assessment.year),
              category: assessment.category,
              skillsByCategory: assessment.skillsByCategory,
              ...(assessment.skillsByCategory[assessment.category] || {})
            }))
          }
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Skill Matrix could not be saved (${response.status}).`);
      setSkillMatrix(normalizeSkillMatrix(payload.record || {}));
      setSkillMatrixNotice('Skill Matrix saved successfully.');
    } catch (saveError) {
      setSkillMatrixError(saveError.message || 'Skill Matrix could not be saved.');
    } finally {
      setWorking(false);
    }
  };
  const addSkillAssessment = () => {
    setSkillMatrix((current) => ({ ...current, years: [...current.years, newSkillAssessment()] }));
    setSkillMatrixError('');
    setSkillMatrixNotice('');
  };
  const updateSkillAssessment = (id, updates) => {
    setSkillMatrix((current) => ({
      ...current,
      years: current.years.map((assessment) => assessment.id === id ? { ...assessment, ...updates } : assessment)
    }));
    setSkillMatrixError('');
    setSkillMatrixNotice('');
  };
  const updateSkillRating = (id, category, field, value) => {
    setSkillMatrix((current) => ({
      ...current,
      years: current.years.map((assessment) => assessment.id === id ? {
        ...assessment,
        skillsByCategory: {
          ...assessment.skillsByCategory,
          [category]: { ...assessment.skillsByCategory[category], [field]: value }
        }
      } : assessment)
    }));
    setSkillMatrixError('');
    setSkillMatrixNotice('');
  };
  const removeSkillAssessment = (assessment) => {
    const ratings = Object.values(assessment.skillsByCategory || {}).flatMap((category) => Object.values(category || {}));
    const hasEntries = Boolean(assessment.year) || ratings.some(Boolean);
    if (hasEntries && !window.confirm(`Remove the ${assessment.year || 'new'} ${assessment.category} assessment?`)) return;
    setSkillMatrix((current) => ({ ...current, years: current.years.filter((item) => item.id !== assessment.id) }));
    setSkillMatrixError('');
  };
  const attachFiles = async (event) => {
    const files = Array.from(event.target.files || []);
    const attachments = await Promise.all(files.map((file) => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, type: file.type, size: file.size, data: String(reader.result || '') });
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    })));
    setDraft((previous) => ({ ...previous, attachments }));
  };
  const importFile = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const entityType = draft.importEntityType || 'employees';
    const textContent = await file.text();
    const lines = textContent.split(/\r?\n/).filter((line) => line.trim());
    if (!lines.length) return setError('The CSV file is empty.');
    const headers = lines[0].split(',').map((value) => value.trim());
    const records = lines.slice(1).map((line) => {
      const values = line.split(',').map((value) => value.trim());
      return Object.fromEntries(headers.map((header, index) => [header, values[index] || '']));
    });
    await apiRequest(`/import/${entityType}`, {
      method: 'POST',
      body: JSON.stringify({ fileName: file.name, records })
    });
  };

  const tabs = [
    ['complaints', 'Complaints'],
    ['purchase-requests', 'Purchase Requests'],
    ['maintenance', 'Maintenance'],
    ['profile', 'My Profile'],
    ['skill-matrix', 'Skill Matrix'],
    ...(admin ? [['import', 'Data Import'], ['reports', 'Administrative Reports']] : [])
  ];

  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <h1 className="page-title">Vyavastha {admin ? 'Administration' : 'Employee Portal'}</h1>
          <p className="page-description">
            {admin ? 'Manage complaints, purchase requests and employee information.' : 'View and manage only your assigned employee data.'}
          </p>
        </div>
      </div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {tabs.map(([key, label]) => (
            <button key={key} type="button" className={tab === key ? 'button button-primary' : 'button'} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {error && <div className="alert alert-error" role="alert">{error}</div>}

      {tab === 'profile' && profile && (
        <div className="card">
          <h2>{profile.name}</h2>
          <p>Employee ID: {profile.employeeId}</p>
          <p>Email: {profile.email || '-'}</p>
          <p>Department: {profile.department || '-'}</p>
          <p>Designation: {profile.designation || '-'}</p>
        </div>
      )}

      {tab === 'skill-matrix' && (
        <div className="card vyavastha-skill-matrix">
          <div className="vyavastha-skill-matrix__header">
            <div>
              <h2>Employee Skill Matrix</h2>
              <p>Assess and maintain year-wise employee skills.</p>
            </div>
            {admin && (
              <label className="vyavastha-skill-matrix__employee">
                Employee
                <select
                  className="form-control"
                  value={skillMatrixEmployeeId}
                  disabled={working}
                  onChange={(event) => {
                    const selected = event.target.value;
                    setSkillMatrixEmployeeId(selected);
                    setSkillMatrix({ employeeId: '', version: null, years: [] });
                    setSkillMatrixError('');
                    setSkillMatrixNotice('');
                    if (selected) loadSkillMatrix(selected);
                  }}
                >
                  <option value="">Select an employee</option>
                  {skillMatrixEmployees.map((employee) => (
                    <option key={employee.id} value={employee.employeeId}>{employee.employeeId} · {employee.name}</option>
                  ))}
                </select>
              </label>
            )}
            {!admin && canManageSkillMatrix && (
              <div className="vyavastha-skill-matrix__employee">
                <label htmlFor="skill-matrix-employee-id">Employee ID</label>
                <div className="vyavastha-skill-matrix__employee-picker">
                  <input
                    id="skill-matrix-employee-id"
                    className="form-control"
                    value={skillMatrixEmployeeId}
                    disabled={working}
                    onChange={(event) => setSkillMatrixEmployeeId(event.target.value)}
                  />
                  <button type="button" className="button" disabled={working || !skillMatrixEmployeeId.trim()} onClick={() => loadSkillMatrix(skillMatrixEmployeeId)}>Load</button>
                </div>
              </div>
            )}
          </div>
          {skillMatrixError && <div className="alert alert-error" role="alert">{skillMatrixError}</div>}
          {skillMatrixNotice && <div className="vyavastha-skill-matrix__notice" role="status">{skillMatrixNotice}</div>}
          {skillMatrix.years.length === 0 ? (
            <p className="vyavastha-skill-matrix__empty">
              {canManageSkillMatrix ? 'No skill assessments have been added for this employee.' : 'No skill assessments are available for your employee record.'}
            </p>
          ) : (
            <div className="vyavastha-skill-matrix__assessments">
              {skillMatrix.years.map((assessment) => (
                <section className="vyavastha-skill-assessment" key={assessment.id}>
                  <div className="vyavastha-skill-assessment__header">
                    <h3>Skill Assessment – Year {assessment.year || '—'}</h3>
                    <label className="vyavastha-skill-assessment__year">
                      Year
                      <input
                        type="number"
                        min="1900"
                        max="2200"
                        placeholder="Enter year (e.g., 2024)"
                        value={assessment.year}
                        readOnly={!canManageSkillMatrix}
                        onChange={(event) => updateSkillAssessment(assessment.id, { year: event.target.value })}
                      />
                    </label>
                    {canManageSkillMatrix && (
                      <button type="button" className="vyavastha-skill-assessment__remove" onClick={() => removeSkillAssessment(assessment)} aria-label={`Remove ${assessment.year || 'new'} assessment`}>Remove</button>
                    )}
                  </div>
                  <label className="vyavastha-skill-assessment__category">
                    Skill Category
                    <select
                      className="form-control"
                      value={assessment.category}
                      disabled={!canManageSkillMatrix}
                      onChange={(event) => updateSkillAssessment(assessment.id, { category: event.target.value })}
                    >
                      {SKILL_CATEGORIES.map((category) => <option key={category}>{category}</option>)}
                    </select>
                  </label>
                  <div className="vyavastha-skill-assessment__ratings">
                    {SKILL_FIELDS.map(([key, label]) => (
                      <label className="vyavastha-skill-rating" key={key}>
                        <span>{label}</span>
                        <select
                          className="form-control"
                          value={assessment.skillsByCategory?.[assessment.category]?.[key] || 'N/A'}
                          disabled={!canManageSkillMatrix}
                          onChange={(event) => updateSkillRating(assessment.id, assessment.category, key, event.target.value)}
                        >
                          {skillRatingOptions(assessment.skillsByCategory?.[assessment.category]?.[key]).map((rating) => <option key={rating || 'legacy-empty'} value={rating}>{rating || 'Unrated (existing)'}</option>)}
                        </select>
                      </label>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
          <div className="vyavastha-skill-matrix__actions">
            {canManageSkillMatrix && <button type="button" className="vyavastha-skill-matrix__add" disabled={working || !skillMatrix.employeeId} onClick={addSkillAssessment}>Add Another Year Assessment</button>}
            <div className="vyavastha-skill-matrix__actions-end">
              {canManageSkillMatrix && <button type="button" className="vyavastha-skill-matrix__save" disabled={working || !skillMatrix.employeeId} onClick={saveSkillMatrix}>{(working) && <ButtonLoader />}{(working) && <ButtonLoader />}{working ? 'Saving' : 'Save Skill Matrix'}</button>}
              <button type="button" className="button" disabled={working} onClick={() => window.print()}>Print</button>
              <button type="button" className="button" disabled={working} onClick={() => navigate('/vyavastha/it-assets')}>Close</button>
            </div>
          </div>
        </div>
      )}

      {tab === 'reports' && summary && (
        <div className="card">
          <h2>Administrative reports</h2>
          <p>Assets: {summary.assets}</p>
          <p>Complaints: {summary.complaints}</p>
          <p>Purchase Requests: {summary.purchaseRequests}</p>
        </div>
      )}

      {['it-assets','equipment-assets','complaints','purchase-requests','maintenance'].includes(tab) && (
        <div className="card">
          <h2>{tab === 'it-assets' ? 'IT Assets' : tab === 'equipment-assets' ? 'Equipment Assets' : tabs.find(([key]) => key === tab)?.[1]}</h2>
          {['it-assets','equipment-assets'].includes(tab) && admin && (
            <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', marginBottom: 12 }}>
              <input className="form-control" placeholder="Asset name" value={draft.name || ''} onChange={(event) => setDraft((p) => ({...p,name:event.target.value}))}/>
              <input className="form-control" placeholder="Employee ID" value={draft.employeeId || ''} onChange={(event) => setDraft((p) => ({...p,employeeId:event.target.value}))}/>
              <input className="form-control" placeholder="Location" value={draft.location || ''} onChange={(event) => setDraft((p) => ({...p,location:event.target.value}))}/>
              <button type="button" className="button button-primary" disabled={working} onClick={createAsset}>Create asset</button>
            </div>
          )}
          {tab === 'maintenance' && (
            <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <input className="form-control" placeholder="Maintenance notes" value={draft.notes || ''} onChange={(event) => setDraft((p) => ({...p,notes:event.target.value}))}/>
            </div>
          )}
          {tab === 'complaints' && (
            <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', marginBottom: 12 }}>
              <input className="form-control" placeholder="Customer" value={draft.customer || ''} onChange={(event) => setDraft((p) => ({...p,customer:event.target.value}))}/>
              <input className="form-control" placeholder="Part name" value={draft.partName || ''} onChange={(event) => setDraft((p) => ({...p,partName:event.target.value}))}/>
              <input className="form-control" placeholder="Complaint details" value={draft.details || ''} onChange={(event) => setDraft((p) => ({...p,details:event.target.value}))}/>
              <input type="file" multiple onChange={attachFiles}/>
              <button type="button" className="button button-primary" disabled={working} onClick={createComplaint}>Create complaint</button>
            </div>
          )}
          {tab === 'purchase-requests' && (
            <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', marginBottom: 12 }}>
              <input className="form-control" placeholder="Material name" value={draft.materialName || ''} onChange={(event) => setDraft((p) => ({...p,materialName:event.target.value}))}/>
              <input className="form-control" type="number" min="1" placeholder="Quantity" value={draft.quantity || ''} onChange={(event) => setDraft((p) => ({...p,quantity:event.target.value}))}/>
              <input type="file" multiple onChange={attachFiles}/>
              <button type="button" className="button button-primary" disabled={working} onClick={createPurchaseRequest}>Create purchase request</button>
            </div>
          )}
          {records.length === 0 ? <p>No records found.</p> : (
            <div style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead><tr>{Object.keys(records[0]).slice(0, 8).map((key) => <th key={key}>{key}</th>)}<th>Actions</th></tr></thead>
                <tbody>{records.map((record) => (
                  <tr key={record.id}>
                    {Object.keys(records[0]).slice(0, 8).map((key) => <td key={key}>{typeof record[key] === 'object' ? JSON.stringify(record[key]) : String(record[key] ?? '')}</td>)}
                    <td>
                      {tab === 'maintenance' && <button type="button" className="button" disabled={working} onClick={() => completeMaintenance(record.id)}>Complete</button>}
                      {tab === 'complaints' && <div style={{ display:'flex',gap:6 }}>
                        <input className="form-control" placeholder="Comment" value={comment} onChange={(event)=>setComment(event.target.value)} />
                        <button type="button" className="button" disabled={working || !comment} onClick={() => postComment(record.id)}>Post</button>
                      </div>}
                      {tab === 'purchase-requests' && admin && <div style={{ display:'flex',gap:6 }}>
                        <button type="button" className="button" disabled={working} onClick={() => decidePurchase(record.id,'approve')}>Approve</button>
                        <button type="button" className="button" disabled={working} onClick={() => decidePurchase(record.id,'reject')}>Reject</button>
                      </div>}
                    </td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'import' && (
        <div className="card">
          <h2>Data Import</h2>
          <p>Supported imports: employees, IT assets, machinery assets, equipment assets, customers and vendors.</p>
          <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
            <select className="form-control" value={draft.importEntityType || 'employees'} onChange={(event)=>setDraft((p)=>({...p,importEntityType:event.target.value}))}>
              <option value="employees">Employees</option>
              <option value="it-assets">IT Assets</option>
              <option value="machinery-assets">Machinery Assets</option>
              <option value="equipment-assets">Equipment Assets</option>
              <option value="customers">Customers</option>
              <option value="vendors">Vendors</option>
            </select>
            <input type="file" accept=".csv,text/csv" onChange={importFile}/>
          </div>
        </div>
      )}
    </section>
  );
};

export default VyavasthaModulePage;

import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { authHeaders } from '../utils/auth.js';
import './data-import.css';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const baseApi = () => window.location.port === '5173'
  ? `http://${window.location.hostname || 'localhost'}:3001/api`
  : '/api';

const importTypes = [
  { value: 'employees', label: 'Employees', description: 'Import employee data with automatic login account creation for valid, unique company email addresses.' },
  { value: 'it-assets', label: 'IT Assets', description: 'Import IT equipment and devices with technical specifications.' },
  { value: 'machinery-assets', label: 'Machinery Assets', description: 'Import machinery and heavy equipment with maintenance details.' },
  { value: 'equipment-assets', label: 'Equipment Assets', description: 'Import general equipment and tools with calibration and maintenance information.' },
  { value: 'customers', label: 'Customers', description: 'Import customer information for the existing Customer Master.' },
  { value: 'vendors', label: 'Vendors', description: 'Import vendor and supplier information for the existing Vendor Master.' }
];

const guidelines = [
  ['Employees', 'Import employee data with automatic user account creation. Login credentials are sent to the employee company email when SMTP is configured.'],
  ['IT Assets', 'Import IT equipment like computers, laptops, servers, and network devices with technical specifications.'],
  ['Machinery Assets', 'Import heavy machinery, manufacturing equipment, and industrial tools with maintenance details.'],
  ['Equipment Assets', 'Import general equipment, tools, and instruments with calibration and maintenance information.'],
  ['Customers', 'Import customer information into the existing Customer Master.'],
  ['Vendors', 'Import vendor and supplier information into the existing Vendor Master.']
];

export default function DataImportPage() {
  const navigate = useNavigate();
  const [selectedType, setSelectedType] = useState('employees');
  const [fields, setFields] = useState([]);
  const [file, setFile] = useState(null);
  const [csvText, setCsvText] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);

  useEffect(() => {
    let active = true;
    setFields([]);
    setError('');
    setPreview(null);
    setResult(null);
    fetch(`${baseApi()}/vyavastha/import/field-definitions/${selectedType}`, { headers: authHeaders() })
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || 'Field definitions could not be loaded.');
        if (active) setFields(payload.fields || []);
      })
      .catch((loadError) => { if (active) setError(loadError.message); });
    return () => { active = false; };
  }, [selectedType]);

  const selectedDescription = useMemo(
    () => importTypes.find((type) => type.value === selectedType)?.description || '',
    [selectedType]
  );

  const selectedLabel = useMemo(
    () => importTypes.find((type) => type.value === selectedType)?.label || '',
    [selectedType]
  );

  const handleFileChange = async (event) => {
    const nextFile = event.target.files?.[0];
    setPreview(null);
    setResult(null);
    setError('');
    if (!nextFile) {
      setFile(null);
      setCsvText('');
      return;
    }
    if (!/\.csv$/i.test(nextFile.name)) {
      setError('Please select a valid CSV file.');
      setFile(null);
      setCsvText('');
      event.target.value = '';
      return;
    }
    if (nextFile.size > 10 * 1024 * 1024) {
      setError('CSV file exceeds the 10 MB maximum size.');
      setFile(null);
      setCsvText('');
      event.target.value = '';
      return;
    }
    try {
      setFile(nextFile);
      setCsvText(await nextFile.text());
    } catch (readError) {
      setError(readError.message || 'The CSV file could not be read.');
    }
  };

  const requestImport = async (previewImport) => {
    if (!file || !csvText) {
      setError('Please select a CSV file.');
      return;
    }
    setWorking(true);
    setError('');
    try {
      const response = await fetch(`${baseApi()}/vyavastha/import/${selectedType}`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: file.name, csvText, preview: previewImport })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Import failed.');
      if (previewImport) {
        setPreview(payload.record);
        setResult(null);
      } else {
        setResult(payload.record);
        setPreview(null);
      }
    } catch (importError) {
      setError(importError.message || 'Import failed.');
    } finally {
      setWorking(false);
    }
  };

  const downloadTemplate = async () => {
    setError('');
    try {
      const response = await fetch(`${baseApi()}/vyavastha/import/template/${selectedType}`, { headers: authHeaders() });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || 'Template could not be downloaded.');
      }
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${selectedType}-import-template.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
    } catch (downloadError) {
      setError(downloadError.message || 'Template could not be downloaded.');
    }
  };

  const closePage = () => navigate(-1);

  return (
    <section className="page-section data-import-page">
      <div className="page-header">
        <div>
          <h1>Data Import</h1>
          <p>Import your organization&apos;s data using CSV files. Each import type has specific requirements and will process your data accordingly.</p>
        </div>
      </div>

      <div className="data-import-layout">
        <div className="card data-import-card">
          <h2>CSV Data Import</h2>

          <label className="data-import-label" htmlFor="import-type">Select Import Type</label>
          <select
            id="import-type"
            className="form-control"
            value={selectedType}
            onChange={(event) => {
              setSelectedType(event.target.value);
              setPreview(null);
              setResult(null);
            }}
          >
            {importTypes.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
          </select>
          <p className="data-import-description">{selectedDescription}</p>

          <label className="data-import-label" htmlFor="csv-file">Upload CSV File</label>
          <input id="csv-file" className="data-import-file" type="file" accept=".csv,text/csv" onChange={handleFileChange} />
          <p className="data-import-file-help">Only CSV files are allowed. Maximum file size: 10MB</p>

          {fields.length > 0 && (
            <div className="data-import-fields">
              <h3>{selectedLabel} Fields</h3>
              <div className="data-import-field-grid">
                {fields.map((field) => (
                  <div className="data-import-field" key={field.name}>
                    <div className="data-import-field-head">
                      <strong>{field.label}</strong>
                      <span className="data-import-field-badges">
                        {field.required && <span className="data-import-required">Required</span>}
                        <span className="data-import-type">{field.type}</span>
                      </span>
                    </div>
                    <code>{field.name}</code>
                    {field.options?.length > 0 && <small>Options: {field.options.join(', ')}</small>}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="data-import-template">
            <h3>Need a template?</h3>
            <button type="button" className="data-import-template-link" onClick={downloadTemplate} disabled={!selectedType}>
              Download {selectedLabel} CSV Template
            </button>
            {fields.length > 0 && <p>Template includes all {fields.length} fields with sample data.</p>}
          </div>

          {error && <div className="form-error data-import-error" role="alert">{error}</div>}

          {preview && (
            <div className="data-import-review" role="region" aria-label="Import preview">
              <h3>Review Import</h3>
              <div className="data-import-summary">
                <span><strong>{preview.summary.total}</strong> Total rows</span>
                <span><strong>{preview.summary.imported}</strong> Ready</span>
                <span><strong>{preview.summary.failed}</strong> Failed</span>
                <span><strong>{preview.summary.skipped}</strong> Skipped duplicates</span>
              </div>
              {preview.summary.errors.length > 0 && (
                <ul className="data-import-errors">
                  {preview.summary.errors.map((item, index) => (
                    <li key={`${item.row}-${index}`}>Row {item.row}: {item.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {result && (
            <div className="data-import-review" role="status">
              <h3>Import Summary</h3>
              <div className="data-import-summary">
                <span><strong>{result.summary.total}</strong> Total rows</span>
                <span><strong>{result.summary.imported}</strong> Successfully imported</span>
                <span><strong>{result.summary.failed}</strong> Failed</span>
                <span><strong>{result.summary.skipped}</strong> Skipped duplicates</span>
              </div>
              {result.summary.errors.length > 0 && (
                <ul className="data-import-errors">
                  {result.summary.errors.map((item, index) => (
                    <li key={`${item.row}-${index}`}>Row {item.row}: {item.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="data-import-actions">
            {preview
              ? <button type="button" className="button-primary" disabled={working} onClick={() => requestImport(false)}>
                  {(working) && <ButtonLoader />}{working ? 'Importing' : `Confirm Import (${preview.summary.imported})`}
                </button>
              : <button type="button" className="button-primary" disabled={working || !file} onClick={() => requestImport(true)}>
                  {(working) && <ButtonLoader />}{working ? 'Validating' : 'Import Data'}
                </button>}
            <button type="button" className="button-secondary" onClick={closePage} disabled={working}>Close</button>
          </div>
        </div>

        <aside className="card data-import-guidelines">
          <h2>Import Guidelines</h2>
          <div className="data-import-guideline-list">
            {guidelines.map(([label, description]) => (
              <div className="data-import-guideline" key={label}>
                <h3>{label}</h3>
                <p>{description}</p>
              </div>
            ))}
          </div>
          <div className="data-import-important">
            <h3>Important Notes</h3>
            <ul>
              <li>Download templates for the correct CSV format.</li>
              <li>Employee IDs must be unique.</li>
              <li>Email addresses must be valid.</li>
              <li>Large files may take time to process.</li>
              <li>Check import results for every row.</li>
            </ul>
          </div>
        </aside>
      </div>
    </section>
  );
}

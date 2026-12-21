import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as XLSX from 'xlsx';
import { Download, FileSpreadsheet, Upload, X } from 'lucide-react';
import {
  CUSTOMER_PO_ITEM_EXCEL_COLUMNS,
  downloadCustomerPOItemImportTemplate,
  readCustomerPOItemExcelWorkbook
} from '../utils/customerPOItemExcelImport.js';

const displayValue = (value) => {
  if (value == null) return '';
  if (value instanceof Date) return value.toLocaleDateString();
  return String(value);
};

const COLUMN_FIELDS = [
  'serialNumber',
  'partNumber',
  'itemName',
  'hsnSac',
  'quantity',
  'unit',
  'unitPrice',
  'gst',
  'dueDate',
  'amount'
];

export default function CustomerPOItemImportDialog({ onClose, onImport }) {
  const inputRef = useRef(null);
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const readFile = async (file) => {
    if (!file) return;
    setResult(null);
    setErrorMessage('');
    setFileName(file.name);
    if (!/\.(xlsx|xls)$/i.test(file.name)) {
      setErrorMessage('Choose an .xlsx or .xls Excel file.');
      return;
    }
    setBusy(true);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
      const parsed = readCustomerPOItemExcelWorkbook(workbook);
      if (parsed.message) {
        setResult(null);
        setErrorMessage(parsed.message);
        return;
      }
      setResult({ fileName: file.name, ...parsed });
    } catch (error) {
      setResult(null);
      setErrorMessage(`Could not read this Excel workbook: ${error.message || 'Unknown file error'}`);
    } finally {
      setBusy(false);
    }
  };

  const canImport = Boolean(
    result && result.items.length > 0 && result.errors.length === 0 && !busy
  );

  return createPortal(
    <div
      role="presentation"
      className="template-modal-backdrop"
      style={{ zIndex: 1400 }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="customer-po-item-import-title"
        className="template-modal"
        style={{ width: 'min(1120px, 100%)' }}
      >
        <div className="template-modal-header">
          <div>
            <h3 id="customer-po-item-import-title">Import PO Items from Excel</h3>
            <p>Upload an .xlsx or .xls file. Imported rows are appended to the existing PO items.</p>
          </div>
          <button
            type="button"
            className="template-modal-close"
            onClick={onClose}
            disabled={busy}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
          <button
            type="button"
            className="button-secondary"
            onClick={downloadCustomerPOItemImportTemplate}
          >
            <Download size={16} /> Download Template
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
          >
            <Upload size={16} /> Choose File
          </button>
          <input
            ref={inputRef}
            hidden
            type="file"
            accept=".xlsx,.xls"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              readFile(file);
            }}
          />
          <span style={{ alignSelf: 'center', color: '#475569', fontSize: 13 }}>{fileName}</span>
        </div>

        <div
          style={{
            border: '1px dashed #94a3b8',
            borderRadius: 8,
            padding: 12,
            color: '#64748b',
            marginBottom: 12,
            textAlign: 'center',
            fontSize: 13
          }}
        >
          <FileSpreadsheet size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
          Headers: {CUSTOMER_PO_ITEM_EXCEL_COLUMNS.join(' | ')}
        </div>

        {busy && (
          <div role="status" style={{ margin: '12px 0', color: '#1d4ed8', fontSize: 13 }}>
            Reading spreadsheet…
            <progress style={{ width: '100%', display: 'block', marginTop: 6 }} />
          </div>
        )}

        {errorMessage && (
          <div role="alert" className="form-error" style={{ margin: '12px 0' }}>
            {errorMessage}
          </div>
        )}

        {result && (
          <>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', margin: '12px 0', color: '#334155', fontSize: 13 }}>
              <span>Worksheet: <strong>{result.sheetName}</strong></span>
              <span>Item rows: <strong>{result.entries.length}</strong></span>
              <span>Valid rows: <strong>{result.entries.length - result.errors.length}</strong></span>
              <span>Invalid rows: <strong>{result.errors.length}</strong></span>
            </div>

            {result.errors.length > 0 && (
              <div role="alert" className="form-error" style={{ margin: '12px 0' }}>
                <strong>Fix these row errors in Excel, then choose the corrected file again:</strong>
                {result.errors.map((row) => (
                  <div key={row.rowNumber}>
                    Row {row.rowNumber}: {row.messages.join(' ')}
                  </div>
                ))}
              </div>
            )}

            <div className="item-table-wrapper" style={{ maxHeight: '48vh', overflow: 'auto' }}>
              <table className="item-table">
                <thead>
                  <tr>
                    {CUSTOMER_PO_ITEM_EXCEL_COLUMNS.map((column) => (
                      <th key={column}>{column}</th>
                    ))}
                    <th>Validation</th>
                  </tr>
                </thead>
                <tbody>
                  {result.entries.map((entry) => (
                    <tr
                      key={entry.rowNumber}
                      style={entry.errors.length ? { background: '#fef2f2' } : undefined}
                    >
                      {CUSTOMER_PO_ITEM_EXCEL_COLUMNS.map((column, columnIndex) => {
                        const value = entry.values[COLUMN_FIELDS[columnIndex]];
                        return (
                          <td key={column} title={`Excel row ${entry.rowNumber}`}>
                            {displayValue(value)}
                          </td>
                        );
                      })}
                      <td style={{ color: entry.errors.length ? '#b91c1c' : '#15803d', minWidth: 180 }}>
                        {entry.errors.length ? entry.errors.join(' ') : 'Ready to import'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        <div className="template-modal-actions">
          <button type="button" className="button-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="button-primary"
            disabled={!canImport}
            onClick={() => {
              if (!canImport) return;
              onImport(result.items, { fileName: result.fileName || fileName });
            }}
          >
            {result ? `Add ${result.items.length} Item${result.items.length === 1 ? '' : 's'}` : 'Add Items'}
          </button>
        </div>
      </section>
    </div>,
    document.body
  );
}

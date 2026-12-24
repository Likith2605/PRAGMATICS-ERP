import re

# Read the file
with open('D:/Pragmatics1/src/pages/ConsumablesStorePage.jsx', 'r', encoding='utf-8') as f:
    content = f.read()

# Restore the inventory import preview functionality (not purchase request)
content = content.replace("  const [importFile, setImportFile] = useState(null);", """  const [importFile, setImportFile] = useState(null);
  const [importPreview, setImportPreview] = useState([]);""")

content = content.replace("  const [importing, setImporting] = useState(false);", """  const [importing, setImporting] = useState(false);""")

content = content.replace("  const [importErrors, setImportErrors] = useState([]);", """  const [importErrors, setImportErrors] = useState([]);""")

# Restore the prepareInventoryImport function
content = content.replace("""  const importConsumablesInventory = async (file) => {
    setImporting(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const response = await fetch('/api/consumables/inventory/import', {
        method: 'POST',
        headers: authHeaders(),
        body: formData
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Import failed');
      if (result.successCount > 0) {
        window.alert(`Import complete: ${result.successCount} item(s) added successfully.${result.failCount > 0 ? `\n${result.failCount} row(s) had errors.` : ''}`);
      }
      if (result.errors && result.errors.length > 0) {
        result.errors.forEach((err) => window.alert(`Row ${err.row}: ${err.reason}`));
      }
      setImporting(false);
      // Refresh inventory data
      const refreshed = await fetch('/api/consumables/stock', { headers: authHeaders() });
      const refreshedBody = await refreshed.json();
      if (refreshed.ok) setData(prev => ({ ...prev, stock: refreshedBody.records || [] }));
    } catch (error) {
      setImporting(false);
      window.alert('Import failed: ' + error.message);
    }
  };""", '''  const prepareInventoryImport = async (file) => {
    setImportFile(file);
    setImportPreview([]);
    setImportErrors([]);
    if (!file) return;
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const sheet = workbook.Sheets['Inventory Import'] || workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
      const response = await fetch('/api/consumables/inventory/import/preview', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows })
      });
      const result = await response.json();
      setImportPreview(result.records || rows);
      setImportErrors(result.errors || []);
      if (!response.ok) setError(result.error || 'Unable to preview Excel file');
    } catch (importError) {
      setImportErrors([{ row: 0, reason: importError.message || 'Unable to read this Excel file' }]);
    }
  };

  const importConsumablesInventory = async (file) => {
    setImporting(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const response = await fetch('/api/consumables/inventory/import', {
        method: 'POST',
        headers: authHeaders(),
        body: formData
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Import failed');
      if (result.successCount > 0) {
        window.alert(`Import complete: ${result.successCount} item(s) added successfully.${result.failCount > 0 ? \`\\n${result.failCount} row(s) had errors.\` : \'\'}`);
      }
      if (result.errors && result.errors.length > 0) {
        result.errors.forEach((err) => window.alert(\`Row ${err.row}: ${err.reason}\`));
      }
      setImporting(false);
      // Refresh inventory data
      const refreshed = await fetch('/api/consumables/stock', { headers: authHeaders() });
      const refreshedBody = await refreshed.json();
      if (refreshed.ok) setData(prev => ({ ...prev, stock: refreshedBody.records || [] }));
    } catch (error) {
      setImporting(false);
      window.alert('Import failed: ' + error.message);
    }
  };''')

# Restore the importPreview usage in the UI
# Find the import modal section and update it
content = content.replace("""{importFile && (
        <div className="import-modal">
          <div className="import-modal-header">
            <h3>Import Consumables Inventory</h3>
            <button className="button-secondary" onClick={() => setImportFile(null)}>Close</button>
          </div>
          <div className="import-modal-body">
            <p>Upload an Excel file to import consumables inventory items.</p>
            <p>Required columns: SL No., Part Number, Description, Quantity, Material, Unit, Unit Price (INR)</p>
            {importing && <p>Importing...</p>}
            <input type="file" accept=".xlsx,.xls" onChange={(event) => setImportFile(event.target.files[0])} />
            {importFile && (
              <div>
                <p>File: {importFile.name} ({Math.ceil(importFile.size / 1024)} KB)</p>
                <button className="button-primary" onClick={() => importConsumablesInventory(importFile)} disabled={importing}>Import</button>
                <button className="button-secondary" onClick={() => setImportFile(null)}>Cancel</button>
              </div>
            )}
            {importErrors && importErrors.length > 0 && (
              <div className="import-error-list">
                <p>Validation errors:</p>
                <ul>
                  {importErrors.map((err, idx) => (
                    <li key={idx}>Row {err.row}: {err.reason}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}""", '''{importFile && (
        <div className="import-modal">
          <div className="import-modal-header">
            <h3>Import Consumables Inventory</h3>
            <button className="button-secondary" onClick={() => setImportFile(null)}>Close</button>
          </div>
          <div className="import-modal-body">
            <p>Upload an Excel file to import consumables inventory items.</p>
            <p>Required columns: SL No., Part Number, Description, Quantity, Material, Unit, Unit Price (INR)</p>
            {importing && <p>Importing...</p>}
            <input type="file" accept=".xlsx,.xls" onChange={(event) => setImportFile(event.target.files[0])} />
            {importFile && (
              <div>
                <p>File: {importFile.name} ({Math.ceil(importFile.size / 1024)} KB)</p>
                <button className="button-primary" onClick={() => importConsumablesInventory(importFile)} disabled={importing}>Import</button>
                <button className="button-secondary" onClick={() => setImportFile(null)}>Cancel</button>
              </div>
            )}
            {importPreview.length > 0 && (
              <div>
                <p>Preview rows: {importPreview.length}</p>
                {importErrors && importErrors.length > 0 && (
                  <div className="import-error-list">
                    <p>Validation errors:</p>
                    <ul>
                      {importErrors.map((err, idx) => (
                        <li key={idx}>Row {err.row}: {err.reason}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <button className="button-primary" onClick={() => importConsumablesInventory(importFile)} disabled={importing}>Import</button>
              </div>
            )}
            {importErrors && importErrors.length > 0 && importPreview.length === 0 && (
              <div className="import-error-list">
                <p>Validation errors:</p>
                <ul>
                  {importErrors.map((err, idx) => (
                    <li key={idx}>Row {err.row}: {err.reason}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}''')

# Restore the load function to include 'requests' for material requests
content = content.replace("""  const load = async () => {
    try {
      const names = ['stock', 'movements'];""", """  const load = async () => {
    try {
      const names = ['stock', 'requests', 'movements'];""")

# Restore the data initial state
content = content.replace("""  const [data, setData] = useState({ stock: [], movements: [] });""", """  const [data, setData] = useState({ stock: [], requests: [], movements: [] });""")

# Write the modified file
with open('D:/Pragmatics1/src/pages/ConsumablesStorePage.jsx', 'w', encoding='utf-8') as f:
    f.write(content)

print('Inventory import restored, length:', len(content))
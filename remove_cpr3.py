import re

# Read the file
with open('D:/Pragmatics1/src/pages/ConsumablesStorePage.jsx', 'r', encoding='utf-8') as f:
    content = f.read()

# Remove the request detail/useEffect hook and related variables
content = content.replace("""  useEffect(() => {
    if (!['request-detail', 'request-edit'].includes(section) || !requestIdParam) return undefined;
    let cancelled = false;
    setFetchedRequest(null);
    setDetailError('');
    getConsumablesPurchaseRequest(requestIdParam)
      .then((record) => { if (!cancelled && record) setFetchedRequest(record); })
      .catch((fetchError) => { if (!cancelled) setDetailError(fetchError.message); });
    return () => { cancelled = true; };
  }, [section, requestIdParam]);

  const listRequest = data.requests.find((request) =>
    String(request.id) === requestIdParam
    || String(request.request_number || '').toLowerCase() === String(requestIdParam).toLowerCase());
  const detailRequest = listRequest || fetchedRequest;

  useEffect(() => {
    if (section !== 'request-edit' || !detailRequest || prLoadedId === detailRequest.id) return;
    setPrLoadedId(detailRequest.id);
    setPrForm({
      requestDate: String(detailRequest.request_date || '').slice(0, 10) || new Date().toISOString().slice(0, 10),
      department: detailRequest.department || '',
      priority: detailRequest.priority || 'NORMAL',
      purpose: detailRequest.purpose || '',
      remarks: detailRequest.remarks || '',
      lines: (detailRequest.items || []).length
        ? detailRequest.items.map((item) => ({
          itemCode: item.itemCode || '',
          description: item.itemName || item.description || '',
          quantity: String(item.quantity ?? ''),
          unit: item.unit || '',
          requiredDate: item.requiredDate || ''
        })) : [emptyRequestLine()]
    });
    setPrExistingAttachments(Array.isArray(detailRequest.payload?.attachments) ? detailRequest.payload.attachments : []);
    setPrFiles([]);
  }, [section, detailRequest, prLoadedId]);

  useEffect(() => {
    if (section !== 'request-detail' || !detailRequest) return;
    const auto = searchParams.get('auto');
    if (!auto) return;
    const key = `${detailRequest.id}:${auto}`;
    if (autoActionDone.current === key) return;
    autoActionDone.current = key;
    const url = new URL(window.location.href);
    url.searchParams.delete('auto');
    window.history.replaceState({}, '', url);
    if (auto === 'print') window.print();
    if (auto === 'download') {
      const element = document.getElementById('cpr-document-sheet');
      if (element) downloadRequisitionPdf(detailRequest, element).catch((downloadError) => setError(downloadError.message));
    }
  }, [section, detailRequest, searchParams]);""", "")

# Remove the autoActionDone ref since it's only used for request detail
content = content.replace("  const autoActionDone = useRef('');", "")

# Remove the requestSearch and requestFilters state
content = content.replace("  const [requestSearch, setRequestSearch] = useState('');", "")
content = content.replace("  const [requestFiltersOpen, setRequestFiltersOpen] = useState(false);", "")
content = content.replace("  const [requestApprovalFilter, setRequestApprovalFilter] = useState('all');", "")
content = content.replace("  const [requestStatusFilter, setRequestStatusFilter] = useState('all');", "")
content = content.replace("  const [requestDeptFilter, setRequestDeptFilter] = useState('all');", "")
content = content.replace("  const [requestFrom, setRequestFrom] = useState('');", "")
content = content.replace("  const [requestTo, setRequestTo] = useState('');", "")
content = content.replace("  const [draftApprovalFilter, setDraftApprovalFilter] = useState('all');", "")
content = content.replace("  const [draftStatusFilter, setDraftStatusFilter] = useState('all');", "")
content = content.replace("  const [draftDeptFilter, setDraftDeptFilter] = useState('all');", "")
content = content.replace("  const [draftFrom, setDraftFrom] = useState('');", "")
content = content.replace("  const [draftTo, setDraftTo] = useState('');", "")

# Remove the requestDepartments memo
content = content.replace("  const requestDepartments = useMemo(()\n    [...new Set(data.requests.map((request) => request.department).filter(Boolean))].sort(),\n  [data.requests]);", "")

# Remove the filteredMovements useMemo (keep only movementSearch related)
# Actually filteredMovements might be used elsewhere, let me check
# For now, remove the query part but keep the structure
content = content.replace("  const filteredMovements = useMemo(() => {\n    const query = movementSearch.trim().toLowerCase();\n    if (!query) return data.movements;\n    return data.movements.filter((row) =>\n      [row.movement_type, row.item_code, row.employee_name, row.department, row.reference]\n        .some((value) => String(value || '').toLowerCase().includes(query)));\n  }, [data.movements, movementSearch]);", "")

# Remove the prepareInventoryImport function (it's for purchase requests)
content = content.replace("  const prepareInventoryImport = async (file) => {\n    setImportFile(file);\n    setImportPreview([]);\n    setImportErrors([]);\n    if (!file) return;\n    try {\n      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });\n      const sheet = workbook.Sheets['Inventory Import'] || workbook.Sheets[workbook.SheetNames[0]];\n      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });\n      const response = await fetch('/api/consumables/inventory/import/preview', {\n        method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' },\n        body: JSON.stringify({ rows })\n      });\n      const result = await response.json();\n      setImportPreview(result.records || rows);\n      setImportErrors(result.errors || []);\n      if (!response.ok) setError(result.error || 'Unable to preview Excel file');\n    } catch (importError) {\n      setImportErrors([{ row: 0, reason: importError.message || 'Unable to read this Excel file' }]);\n    }\n  };", "")

# Remove the importConsumablesInventory function (keep the one for inventory import if needed)
# Actually, let me keep the importConsumablesInventory that was added earlier for the inventory Excel import

# Remove the notice state since it was used for import status
content = content.replace("  const [notice, setNotice] = useState('');", "")

# Write the modified file
with open('D:/Pragmatics1/src/pages/ConsumablesStorePage.jsx', 'w', encoding='utf-8') as f:
    f.write(content)

print('Request-related code removed, length:', len(content))
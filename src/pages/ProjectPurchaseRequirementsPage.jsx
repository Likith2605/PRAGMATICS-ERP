import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import NotificationsPanel from '../components/NotificationsPanel.jsx';
import { listProjectPurchaseRequirements } from '../services/productionApi.js';
import { createProjectPurchaseIndent } from '../services/procurementIntakeApi.js';
import { openWorkflowDocument } from '../utils/workflowFiles.js';
import { TableSkeletonRows } from '../components/loading/TableSkeleton.jsx';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const badgeClass = (status) =>
  `status-badge st-${String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
const qty = (value) => Number(value) || 0;
const indentNumberFor = (record) =>
  String(record?.projectPurchaseWorkflow?.indentNumber || '').trim();

const ProjectPurchaseRequirementsPage = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [records, setRecords] = useState([]);
  const [selectedNumber, setSelectedNumber] = useState(searchParams.get('req') || '');
  const [purchaseQuantities, setPurchaseQuantities] = useState({});
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    try {
      const nextRecords = await listProjectPurchaseRequirements();
      setRecords(nextRecords);
      setLoadFailed(false);
      return nextRecords;
    } catch (loadError) {
      setLoadFailed(true);
      throw loadError;
    }
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadFailed(false);
    setError('');
    load().catch((loadError) => {
      if (active) setError(`Project PO requirements could not be loaded: ${loadError.message}`);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [load]);

  useEffect(() => {
    const wanted = searchParams.get('req') || '';
    if (wanted) setSelectedNumber(wanted);
  }, [searchParams]);

  const selected = useMemo(
    () => records.find((record) => record.requirementNumber === selectedNumber) || null,
    [records, selectedNumber]
  );

  useEffect(() => {
    if (!selected) return;
    setPurchaseQuantities(Object.fromEntries((selected.items || []).map((item, index) => [
      String(index + 1),
      String(qty(item.purchaseQty ?? item.quantity))
    ])));
  }, [selected]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return records;
    return records.filter((record) => [
      record.requirementNumber, record.projectId, record.soNumber, record.customer
    ].join(' ').toLowerCase().includes(needle));
  }, [records, search]);

  const selectRequirement = (record) => {
    setSelectedNumber(record.requirementNumber);
    setMessage('');
    setSearchParams({ req: record.requirementNumber }, { replace: true });
  };

  const createIndent = async () => {
    if (!selected) return;
    const items = (selected.items || []).map((item, index) => ({
      sourceRequirementLineId: String(item.id || ''),
      sourceRequirementStableLineId: String(item.lineId || ''),
      purchaseQty: qty(purchaseQuantities[String(index + 1)])
    }));
    if (!items.some((item) => item.purchaseQty > 0)) {
      setError('Enter a positive Purchase quantity for at least one item.');
      return;
    }

    setSaving(true);
    setError('');
    setMessage('');
    try {
      const createToken = globalThis.crypto?.randomUUID?.() || `project-indent-${Date.now()}-${Math.random()}`;
      const result = await createProjectPurchaseIndent(selected.requirementNumber, items, createToken);
      setError('');
      await load();
      setMessage(`Purchase Indent ${result.record.indentNumber} was submitted for Admin approval.`);
      navigate(`/store/project/purchase-indents?indent=${encodeURIComponent(result.record.indentNumber)}`);
    } catch (createError) {
      setError(`Purchase Indent could not be created: ${createError.message}`);
      await load().catch((loadError) => {
        setError(`Purchase Indent could not be created: ${createError.message}. Refresh failed: ${loadError.message}`);
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <h1 className="page-title">Project PO Requirements</h1>
          <p className="page-description">Review Production Project PO requests and create Purchase Indents for Admin approval.</p>
        </div>
        <div className="header-actions">
          <NotificationsPanel />
        </div>
      </div>

      {error && <div className="content-block" role="alert">{error}</div>}
      {message && <div className="content-block" role="status">{message}</div>}

      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">Submitted Project PO Requirements ({filtered.length})</h3>
        </div>
        <div className="list-filters">
          <input
            type="text"
            className="action-select form-input search-input"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search requirement / project / Sales Order / customer"
          />
        </div>
        <div className="history-table-wrapper">
          <table className="history-table">
            <thead>
              <tr>
                <th>Requirement</th>
                <th>Project ID</th>
                <th>Sales Order</th>
                <th>Customer</th>
                <th>Items</th>
                <th>Purchase Type</th>
                <th>Workflow</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <TableSkeletonRows columns={8} rows={6} />
              ) : loadFailed ? (
                <tr><td colSpan="8" className="no-history-row">Requirements are unavailable because loading failed.</td></tr>
              ) : filtered.length === 0 ? (
                <tr><td colSpan="8" className="no-history-row">No submitted Project PO requirements.</td></tr>
              ) : filtered.map((record) => (
                <tr key={record.requirementNumber}>
                  <td><strong>{record.requirementNumber}</strong></td>
                  <td>{record.projectId || '—'}</td>
                  <td>{record.soNumber || '—'}</td>
                  <td>{record.customer || '—'}</td>
                  <td>{record.items?.length || 0}</td>
                  <td><span className={badgeClass('Project PO')}>Project PO</span></td>
                  <td>{record.projectPurchaseWorkflow?.status || 'Awaiting Purchase review'}</td>
                  <td>
                    <button className="button-small button-secondary" onClick={() => selectRequirement(record)}>
                      {indentNumberFor(record) ? 'View Indent' : 'Review'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {selected && (
        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Requirement {selected.requirementNumber}</h3>
            <span className={badgeClass('Project PO')}>Project PO</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', marginBottom: '16px' }}>
            <div><strong>Project ID:</strong> {selected.projectId || '—'}</div>
            <div><strong>Sales Order:</strong> {selected.soNumber || '—'}</div>
            <div><strong>Customer:</strong> {selected.customer || '—'}</div>
            <div><strong>Submitted:</strong> {selected.submittedAt || '—'}</div>
            <div><strong>Workflow:</strong> {selected.projectPurchaseWorkflow?.status || 'Awaiting Purchase review'}</div>
            {indentNumberFor(selected) && <div><strong>Purchase Indent:</strong> {indentNumberFor(selected)}</div>}
          </div>

          {(selected.attachments || []).length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '14px' }}>
              <strong>Attachments:</strong>
              {selected.attachments.map((attachment) => (
                <button
                  type="button"
                  className="button-small button-secondary"
                  key={attachment.id}
                  onClick={() => openWorkflowDocument(attachment, (openError) => setError(openError.message))}
                >
                  {attachment.name || 'Open attachment'}
                </button>
              ))}
            </div>
          )}

          <div className="history-table-wrapper">
            <table className="history-table">
              <thead>
                <tr>
                  <th>SL.No</th>
                  <th>Item / Part No.</th>
                  <th>Material Description</th>
                  <th>Required Qty</th>
                  <th>Project Stock</th>
                  <th>Pending Supply</th>
                  <th>Purchase Qty</th>
                  <th>Unit</th>
                  <th>HSN Code</th>
                  <th>Size</th>
                  <th>Purpose</th>
                </tr>
              </thead>
              <tbody>
                {(selected.items || []).map((item, index) => (
                  <tr key={item.lineId || index}>
                    <td>{index + 1}</td>
                    <td>{item.itemPartNo || '—'}</td>
                    <td>{item.materialDescription || item.itemName || '—'}</td>
                    <td>{qty(item.requiredQty ?? item.quantity)}</td>
                    <td>{qty(item.availableQty)}</td>
                    <td>{qty(item.pendingSupplyQty)}</td>
                    <td>
                      <input
                        type="number"
                        className="form-input"
                        min="0"
                        max={qty(item.requiredQty ?? item.quantity)}
                        step="any"
                        value={purchaseQuantities[String(index + 1)] ?? String(qty(item.purchaseQty ?? item.quantity))}
                        onChange={(event) => setPurchaseQuantities((values) => ({
                          ...values, [String(index + 1)]: event.target.value
                        }))}
                        aria-label={`Purchase quantity for item ${index + 1}`}
                        disabled={Boolean(indentNumberFor(selected))}
                      />
                    </td>
                    <td>{item.unit || 'Nos'}</td>
                    <td>{item.hsnCode || '—'}</td>
                    <td>{item.size || '—'}</td>
                    <td>{item.purpose || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="form-actions" style={{ justifyContent: 'flex-start', marginTop: '14px' }}>
            {indentNumberFor(selected) ? (
              <button
                className="button-primary"
                onClick={() => navigate(`/store/project/purchase-indents?indent=${encodeURIComponent(indentNumberFor(selected))}`)}
              >
                Open Purchase Indent
              </button>
            ) : (
              <button className="button-primary" onClick={createIndent} disabled={saving || loading}>
                {(saving) && <ButtonLoader />}{(saving) && <ButtonLoader />}{saving ? 'Creating Indent' : 'Create Purchase Indent & Send for Admin Approval'}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
};

export default ProjectPurchaseRequirementsPage;

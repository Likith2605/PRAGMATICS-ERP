import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { hasPermission, isAdmin } from '../utils/permissions.js';
import ProjectIdAutocomplete from '../components/ProjectIdAutocomplete.jsx';
import ProjectReceiptForm from '../components/ProjectReceiptForm.jsx';
import RecordSearchBar from '../components/RecordSearchBar.jsx';
import { listProductionInventoryItems } from '../services/productionApi.js';
import './project-store.css';
import {
  acknowledgeProjectStoreIssue,
  mapProjectStoreItem,
  createProjectStoreAdjustment,
  createProjectStoreIssue,
  listProjectStoreMaterialRequests,
  actOnProjectStoreMaterialRequest,
  createProjectStoreReceipt,
  createProjectStoreReturn,
  getMyPendingProjectStoreIssues,
  getProjectStoreDashboard,
  getProjectStoreReports,
  listProjectStoreBalances,
  listProjectStoreEmployees,
  listProjectStoreIssues,
  listProjectStoreItems,
  listProjectStoreJobCards,
  listProjectStoreProjects,
  listProjectStorePurchaseOrders,
  listProjectStoreReceipts,
  listProjectStoreTransactions,
  postProjectStoreReceiptQC,
  resolveProjectStoreRejection
} from '../services/projectStoreApi.js';

const SECTIONS = {
  dashboard: 'Dashboard',
  inventory: 'Project-wise Inventory',
  'material-receipts': 'Project Material Receipts',
  'quality-inspection': 'Project Quality Inspection',
  stock: 'Project Stock',
  'material-issues': 'Project Material Issues',
  transactions: 'Project Stock Transactions',
  reports: 'Project-wise Reports'
};

const emptyData = {
  projects: null,
  dashboard: null,
  purchaseOrders: null,
  balances: null,
  receipts: null,
  issues: null,
  materialRequests: null,
  pendingAcknowledgements: null,
  jobCards: null,
  employees: null,
  transactions: null,
  reports: null
};

const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const dateText = (value) => value ? new Date(value).toLocaleDateString() : '—';
const statusClass = (status) => `status-badge st-${String(status || 'draft')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
const createIdempotencyKey = () => {
  const id = globalThis.crypto?.randomUUID?.();
  if (!id) throw new Error('This browser does not support secure idempotency keys.');
  return `project-store:${id}`;
};

const ProjectStorePage = ({ productionIssuesView = false }) => {
  const { section: routeSection } = useParams();
  const section = routeSection || (productionIssuesView ? 'material-issues' : 'dashboard');
  const title = SECTIONS[section] || SECTIONS.dashboard;
  const isStoreUser = hasPermission('store.module');
  // Issuing and returning project material is a Project Store action only.
  // The Production & QC view of this page is limited to history and acknowledgements.
  const canIssue = isStoreUser && hasPermission('material_issue.create') && !productionIssuesView;
  const canApproveRequests = isStoreUser && hasPermission('material_issue.confirm') && !productionIssuesView;
  const canReturn = isStoreUser && hasPermission('material_return.create') && !productionIssuesView;
  const canAdjust = isStoreUser && hasPermission('inventory.adjust');
  const canReceive = isStoreUser && hasPermission('receipt.create');
  const canInspect = isStoreUser && hasPermission('receipt.quality.manage');
  const [data, setData] = useState(emptyData);
  const [masterItems, setMasterItems] = useState([]);
  const [mappingCodes, setMappingCodes] = useState({});
  const [loadErrors, setLoadErrors] = useState({});
  const [loading, setLoading] = useState(true);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [showReceiptForm, setShowReceiptForm] = useState(false);
  const [receiptInitialPO, setReceiptInitialPO] = useState('');
  const [receiptFormKey, setReceiptFormKey] = useState(0);
  const [receiptSearch, setReceiptSearch] = useState('');
  const [selectedReceiptNumber, setSelectedReceiptNumber] = useState('');
  const [selectedIssueNumber, setSelectedIssueNumber] = useState('');
  const [qcQuantities, setQcQuantities] = useState({});
  const [rejectionDrafts, setRejectionDrafts] = useState({});
  const [issueQuantities, setIssueQuantities] = useState({});
  const [returnQuantities, setReturnQuantities] = useState({});
  const [adjustmentItemCode, setAdjustmentItemCode] = useState('');
  const [jobCardNumber, setJobCardNumber] = useState('');
  const [receiverEmployeeId, setReceiverEmployeeId] = useState('');
  const [remarks, setRemarks] = useState('');
  const [returnReason, setReturnReason] = useState('');
  const [adjustmentReason, setAdjustmentReason] = useState('');
  const [adjustmentQuantity, setAdjustmentQuantity] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const [inventorySearch, setInventorySearch] = useState('');
  const [inventoryStockFilter, setInventoryStockFilter] = useState('all');

  useEffect(() => {
    let active = true;
    const loaders = [];
    const add = (key, load) => loaders.push([key, load]);
    const selectedProject = selectedProjectId;

    if (isStoreUser && section !== 'material-issues') add('projects', listProjectStoreProjects);
    if (section === 'dashboard' && isStoreUser) {
      add('dashboard', getProjectStoreDashboard);
      add('balances', () => listProjectStoreBalances(''));
    }
    if (['inventory', 'stock'].includes(section) && isStoreUser) {
      add('balances', () => listProjectStoreBalances(''));
      add('projectItems',listProjectStoreItems);
      if(canAdjust)add('masterItems',listProductionInventoryItems);
    }
    if (section === 'stock' && isStoreUser) {
      add('issues', () => listProjectStoreIssues(selectedProject));
    }
    if (section === 'material-receipts' && isStoreUser) {
      add('purchaseOrders', () => listProjectStorePurchaseOrders(''));
      add('receipts', () => listProjectStoreReceipts(''));
    }
    if (section === 'quality-inspection' && isStoreUser) {
      add('receipts', () => listProjectStoreReceipts(selectedProject));
    }
    if (section === 'material-issues') {
      add('issues', () => listProjectStoreIssues(isStoreUser ? selectedProject : ''));
      if (isStoreUser) {
        if (canApproveRequests) add('materialRequests', listProjectStoreMaterialRequests);
        add('projects', listProjectStoreProjects);
        add('balances', () => listProjectStoreBalances(selectedProject));
        if (canIssue && selectedProject) {
          add('jobCards', () => listProjectStoreJobCards(selectedProject));
          add('employees', () => listProjectStoreEmployees());
        }
      }
      if (!isAdmin()) add('pendingAcknowledgements', getMyPendingProjectStoreIssues);
    }
    if (section === 'transactions' && isStoreUser) {
      add('projects', listProjectStoreProjects);
      add('transactions', () => listProjectStoreTransactions(selectedProject));
    }
    if (section === 'reports' && isStoreUser) add('reports', getProjectStoreReports);

    if (!loaders.length) {
      setLoading(false);
      return () => { active = false; };
    }
    setLoading(true);
    setLoadErrors({});
    setData((previous) => loaders.reduce((next, [key]) => ({ ...next, [key]: null }), previous));
    Promise.all(loaders.map(async ([key, load]) => {
      try {
        const result = await load();
        if (active) setData((previous) => ({
          ...previous,
          [key]: Array.isArray(result) ? result : result
        }));
        if(active&&key==='masterItems')setMasterItems(Array.isArray(result)?result:[]);
        if(active&&key==='projectItems')setData((previous)=>({...previous,projectItems:result||[]}));
      } catch (error) {
        if (active) setLoadErrors((previous) => ({ ...previous, [key]: error.message }));
      }
    })).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [canAdjust, canApproveRequests, canIssue, isStoreUser, refreshKey, section, selectedProjectId]);

  useEffect(() => {
    if (section === 'inventory') return;
    if (!selectedProjectId && data.projects?.length) setSelectedProjectId(data.projects[0].project_id);
  }, [data.projects, section, selectedProjectId]);

  const pendingReceipts = useMemo(() => (data.receipts || [])
    .filter((receipt) => receipt.status === 'QC_PENDING'), [data.receipts]);
  const selectedReceipt = useMemo(() =>
    (data.receipts || []).find((receipt) => receipt.receipt_number === selectedReceiptNumber),
  [data.receipts, selectedReceiptNumber]);
  const selectedIssue = useMemo(() =>
    (data.issues || []).find((issue) => issue.issue_number === selectedIssueNumber),
  [data.issues, selectedIssueNumber]);
  const selectedEmployee = useMemo(() =>
    (data.employees || []).find((employee) => employee.employee_id === receiverEmployeeId),
  [data.employees, receiverEmployeeId]);
  const projectOptions = useMemo(() => (data.projects || []).map((project) => ({
    projectId: project.project_id,
    projectName: project.project_name || '',
    customerName: project.customer || project.customer_name || project.customerName || '',
    status: project.active ? 'Active' : 'Inactive'
  })), [data.projects]);
  const selectedProjectName = useMemo(() =>
    (data.projects || []).find((project) => project.project_id === selectedProjectId)?.project_name || '',
  [data.projects, selectedProjectId]);
  const projectStockItems = useMemo(() =>
    new Set((data.balances || []).map((row) => row.item_code).filter(Boolean)).size,
  [data.balances]);

  useEffect(() => {
    if (section !== 'material-receipts') setShowReceiptForm(false);
  }, [section]);

  useEffect(() => {
    if (!pendingReceipts.length) {
      setSelectedReceiptNumber('');
      return;
    }
    if (!pendingReceipts.some((receipt) => receipt.receipt_number === selectedReceiptNumber)) {
      setSelectedReceiptNumber(pendingReceipts[0].receipt_number);
    }
  }, [pendingReceipts, selectedReceiptNumber]);

  useEffect(() => {
    if (!selectedReceipt) {
      setQcQuantities({});
      return;
    }
    setQcQuantities(Object.fromEntries((selectedReceipt.items || []).map((item) => [
      String(item.lineNumber),
      { acceptedQty: '', rejectedQty: '' }
    ])));
  }, [selectedReceiptNumber]);

  useEffect(() => {
    if (data.jobCards && !data.jobCards.some((card) => card.job_card_number === jobCardNumber)) {
      setJobCardNumber(data.jobCards[0]?.job_card_number || '');
    }
  }, [data.jobCards, jobCardNumber]);

  useEffect(() => {
    if (!data.issues?.length) {
      setSelectedIssueNumber('');
      return;
    }
    if (!data.issues.some((issue) => issue.issue_number === selectedIssueNumber)) {
      setSelectedIssueNumber(data.issues.find((issue) => issue.items?.some((item) =>
        numeric(item.issuedQty) > numeric(item.returnedQty)))?.issue_number || '');
    }
  }, [data.issues, selectedIssueNumber]);

  useEffect(() => {
    if (data.balances && !data.balances.some((row) => row.item_code === adjustmentItemCode)) {
      setAdjustmentItemCode(data.balances.find((row) => numeric(row.quantity) > 0)?.item_code || '');
    }
  }, [adjustmentItemCode, data.balances]);

  const perform = async (action, successMessage) => {
    setBusy(true);
    setActionError('');
    setActionMessage('');
    try {
      await action();
      setActionMessage(successMessage);
      setRefreshKey((value) => value + 1);
    } catch (error) {
      setActionError(error.message);
    } finally {
      setBusy(false);
    }
  };

  const projectPicker = data.projects?.length > 0 && (
    <div className="project-store-picker">
      <label>Project ID *</label>
      <ProjectIdAutocomplete
        value={selectedProjectId}
        onChange={setSelectedProjectId}
        placeholder="Search Project ID or project name"
        autoLinkMsg={selectedProjectName ? `Selected: ${selectedProjectName}` : ''}
        excludeLegacy={false}
        source="projectLifecycle"
        projectOptions={projectOptions}
        projectOptionsLoading={data.projects === null && loading}
        projectOptionsError={loadErrors.projects || ''}
        projectDirectoryTitle="Project Store Project Directory"
        resolveProjectData={() => null}
      />
    </div>
  );

  const stateMessage = (key, emptyText) => {
    if (loadErrors[key]) return <p role="alert">{emptyText} {loadErrors[key]}</p>;
    if (data[key] === null) return <p role="status">{loading ? 'Loading Project Store data…' : `${emptyText} Data is unavailable.`}</p>;
    return null;
  };

  const openProjectReceiptForm = (poNumber = '') => {
    setActionError('');
    setActionMessage('');
    setReceiptInitialPO(poNumber);
    setReceiptFormKey((value) => value + 1);
    setShowReceiptForm(true);
  };

  const saveProjectReceipt = async (payload) => {
    setBusy(true);
    setActionError('');
    setActionMessage('');
    try {
      const result = await createProjectStoreReceipt(payload);
      const receiptNumber = result?.record?.receipt_number;
      setActionMessage(receiptNumber
        ? `Project Store receipt ${receiptNumber} recorded and sent to QC.`
        : 'Project Store receipt recorded and sent to QC.');
      setShowReceiptForm(false);
      setReceiptInitialPO('');
      setRefreshKey((value) => value + 1);
      return true;
    } catch (error) {
      setActionError(error.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const submitQC = (event) => {
    event.preventDefault();
    if (!selectedReceipt) return;
    const lines = (selectedReceipt.items || []).map((item) => ({
      lineNumber: Number(item.lineNumber),
      acceptedQty: Number(qcQuantities[String(item.lineNumber)]?.acceptedQty),
      rejectedQty: Number(qcQuantities[String(item.lineNumber)]?.rejectedQty),
      rejectionReason: qcQuantities[String(item.lineNumber)]?.rejectionReason || ''
    }));
    perform(() => postProjectStoreReceiptQC(selectedReceipt.receipt_number, {
      lines,
      idempotencyKey: createIdempotencyKey()
    }), 'Project Store QC posted. Accepted quantities are now in project stock.');
  };

  const rejectionDraft = (receipt, item) => rejectionDrafts[`${receipt.receipt_number}:${item.lineNumber}`] || {};
  const resolveRejectedLine = (receipt, item) => {
    const draft = rejectionDraft(receipt, item);
    perform(() => resolveProjectStoreRejection(receipt.receipt_number, item.lineNumber, {
      replacementQty: Number(draft.replacementQty || 0),
      debitNoteQty: Number(draft.debitNoteQty || 0),
      reason: draft.reason || '',
      idempotencyKey: createIdempotencyKey()
    }), 'Project rejection follow-up recorded.');
  };
  const receiveReplacement = (receipt, item) => {
    const draft = rejectionDraft(receipt, item);
    const qty = Number(draft.replacementReceiveQty || 0);
    perform(() => createProjectStoreReceipt({
      projectId: receipt.project_id,
      poNumber: receipt.po_number,
      invoiceNumber: draft.replacementInvoiceNumber || '',
      receiptDate: new Date().toISOString().slice(0, 10),
      replacementForReceiptNumber: receipt.receipt_number,
      replacementForLineNumber: item.lineNumber,
      lines: [{ poItemKey: item.poItemKey, quantity: qty }],
      idempotencyKey: createIdempotencyKey()
    }), 'Replacement receipt recorded and sent to QC.');
  };

  const submitIssue = (event) => {
    event.preventDefault();
    const items = Object.entries(issueQuantities)
      .filter(([, value]) => Number(value) > 0)
      .map(([itemCode, value]) => ({ itemCode, quantity: Number(value) }));
    perform(() => createProjectStoreIssue({
      projectId: selectedProjectId,
      jobCardNumber,
      receiverEmployeeId,
      receiverName: selectedEmployee?.name || '',
      issueDate: new Date().toISOString().slice(0, 10),
      remarks,
      items,
      idempotencyKey: createIdempotencyKey()
    }), 'Project Store issue posted and linked to its Job Card.');
    setIssueQuantities({});
    setRemarks('');
  };

  const submitReturn = (event) => {
    event.preventDefault();
    const items = Object.entries(returnQuantities)
      .filter(([, value]) => Number(value) > 0)
      .map(([issueLineNumber, value]) => ({ issueLineNumber: Number(issueLineNumber), quantity: Number(value) }));
    perform(() => createProjectStoreReturn({
      issueNumber: selectedIssueNumber,
      reason: returnReason,
      items,
      idempotencyKey: createIdempotencyKey()
    }), 'Project Store material return recorded.');
    setReturnReason('');
    setReturnQuantities({});
  };

  const submitAdjustment = (event) => {
    event.preventDefault();
    perform(() => createProjectStoreAdjustment({
      projectId: selectedProjectId,
      reason: adjustmentReason,
      items: [{ itemCode: adjustmentItemCode, quantityDelta: Number(adjustmentQuantity) }],
      idempotencyKey: createIdempotencyKey()
    }), 'Project Store adjustment recorded.');
    setAdjustmentReason('');
    setAdjustmentQuantity('');
  };

  const renderBalances = (rows) => stateMessage('balances', 'Project-wise inventory could not be loaded.') || (
    rows.length === 0
      ? <p>No Project Store balances are recorded for this selection.</p>
      : <div className="table-responsive"><table><thead><tr>
        <th>Project ID</th><th>Project Name</th><th>Item Code</th><th>Material</th><th>On hand</th><th>Reserved</th><th>Available</th><th>Unit</th><th>Item Master mapping</th>
      </tr></thead><tbody>{rows.map((row) => <tr key={`${row.project_id}-${row.item_code}`}>
        <td>{row.project_id}</td><td>{row.project_name || '—'}</td><td>{row.item_code}</td>
        <td>{row.material_name}</td><td>{numeric(row.quantity)}</td><td>{numeric(row.reserved_qty)}</td><td>{numeric(row.available_qty)}</td><td>{row.unit}</td>
        <td>{row.inventory_item_code ? <span>{row.inventory_item_code} (mapped)</span> : canAdjust ? <div style={{ display:'flex', gap:6, minWidth:260 }}>
          <select value={mappingCodes[row.item_code]||''} onChange={(event)=>setMappingCodes((prev)=>({...prev,[row.item_code]:event.target.value}))}>
            <option value="">Map existing master item…</option>{masterItems.map((item)=><option key={item.itemCode||item.item_code} value={item.itemCode||item.item_code}>{item.itemCode||item.item_code} — {item.itemName||item.material_name}</option>)}
          </select>
          <button className="button-secondary button-small" type="button" disabled={busy} onClick={()=>{
            const selectedCode=mappingCodes[row.item_code];
            const action=selectedCode
              ? mapProjectStoreItem({projectItemCode:row.item_code,inventoryItemCode:selectedCode})
              : mapProjectStoreItem({projectItemCode:row.item_code,inventoryItemCode:row.item_code,createMaster:true,materialName:row.material_name,unit:row.unit});
            void perform(()=>action,selectedCode?'Project item mapped to Item Master.':'Item Master record created and mapped.');
          }}>{mappingCodes[row.item_code]?'Map':'Create & Map'}</button>
        </div> : <span>Unmapped</span>}</td>
      </tr>)}</tbody></table></div>
  );

  const receiptTable = (rows) => stateMessage('receipts', 'Project receipts could not be loaded.') || (
    rows.length === 0
      ? <p>No Project Store receipts are recorded.</p>
      : <div className="table-responsive"><table><thead><tr>
        <th>Receipt</th><th>Project</th><th>PO</th><th>Invoice</th><th>Date</th><th>Received</th><th>Accepted</th><th>Rejected</th><th>QC</th>
      </tr></thead><tbody>{rows.map((receipt) => {
        const totals = (receipt.items || []).reduce((value, item) => ({
          received: value.received + numeric(item.receivedQty),
          accepted: value.accepted + numeric(item.acceptedQty),
          rejected: value.rejected + numeric(item.rejectedQty)
        }), { received: 0, accepted: 0, rejected: 0 });
        return <tr key={receipt.receipt_number}>
          <td>{receipt.receipt_number}</td><td>{receipt.project_id}</td><td>{receipt.po_number}</td>
          <td>{receipt.invoice_number}</td><td>{dateText(receipt.receipt_date)}</td>
          <td>{totals.received}</td><td>{totals.accepted}</td><td>{totals.rejected}</td>
          <td>{receipt.qc_status || receipt.status}</td>
        </tr>;
      })}</tbody></table></div>
  );

  const issueTable = (rows) => stateMessage('issues', 'Project Store issues could not be loaded.') || (
    rows.length === 0
      ? <p>No Project Store material issues are recorded.</p>
      : <div className="table-responsive"><table><thead><tr>
        <th>Issue</th><th>Project</th><th>Job Card</th><th>Receiver</th><th>Date</th><th>Materials</th><th>Acknowledgement</th>
      </tr></thead><tbody>{rows.map((issue) => <tr key={issue.issue_number}>
        <td>{issue.issue_number}</td><td>{issue.project_id} — {issue.project_name || '—'}</td>
        <td>{issue.job_card_number}</td><td>{issue.receiver_name} ({issue.receiver_employee_id})</td>
        <td>{dateText(issue.issue_date)}</td>
        <td>{(issue.items || []).map((item) =>
          `${item.materialName} (${item.itemCode}): ${item.issuedQty} ${item.unit}`
        ).join(', ')}</td>
        <td>{issue.acknowledgement_status}</td>
      </tr>)}</tbody></table></div>
  );

  const renderDashboard = () => {
    const summary = data.dashboard?.summary;
    const movements = data.dashboard?.recentMovements || [];
    return <>
      {projectPicker}
      {stateMessage('dashboard', 'Project Store dashboard could not be loaded.')}
      {summary && <div className="store-summary-grid">
        <article className="store-summary-card"><span>Active Projects</span><strong>{numeric(summary.active_projects)}</strong></article>
        <article className="store-summary-card"><span>Project Stock Items</span><strong>{projectStockItems}</strong></article>
        <article className="store-summary-card"><span>Project Stock Units</span><strong>{numeric(summary.available_stock)}</strong></article>
        <article className="store-summary-card"><span>Project Receipts Pending QC</span><strong>{numeric(summary.pending_receipts)}</strong></article>
        <article className="store-summary-card"><span>QC Pending</span><strong>{numeric(summary.pending_qc)}</strong></article>
        <article className="store-summary-card"><span>Issues Today</span><strong>{numeric(summary.issues_today)}</strong></article>
      </div>}
      <section className="content-block project-store-section">
        <div className="project-store-section-header">
          <div><h2>Project Directory</h2><p>Active Project Store project records.</p></div>
        </div>
        {stateMessage('projects', 'Project directory could not be loaded.') ||
          (data.projects?.length
            ? <div className="table-responsive"><table><thead><tr><th>Project ID</th><th>Project Name</th><th>Customer</th><th>Project Status</th><th>Action</th></tr></thead><tbody>
              {data.projects.map((project) => <tr key={project.project_id}>
                <td>{project.project_id}</td><td>{project.project_name || '—'}</td>
                <td>{project.customer || project.customer_name || project.customerName || '—'}</td>
                <td><span className={statusClass(project.active ? 'Active' : 'Inactive')}>{project.active ? 'Active' : 'Inactive'}</span></td>
                <td><button type="button" className="button-secondary button-small" onClick={() => setSelectedProjectId(project.project_id)}>Select</button></td>
              </tr>)}
            </tbody></table></div>
            : <p>No active projects are available.</p>)}
      </section>
      <section className="content-block project-store-section">
        <div className="project-store-section-header">
          <div><h2>Recent Project Stock Movements</h2><p>Latest posted Project Store transactions.</p></div>
        </div>
        {!movements.length
          ? <p>{loading ? 'Loading Project Store activity…' : 'No Project Store stock movements are recorded.'}</p>
          : <div className="table-responsive"><table><thead><tr><th>Date</th><th>Transaction Reference</th><th>Project</th><th>Material</th><th>Transaction Type</th><th>Quantity</th><th>Status</th></tr></thead><tbody>
            {movements.map((row) => <tr key={row.movement_id}>
              <td>{dateText(row.created_at)}</td><td>{row.source_doc_ref || '—'}</td>
              <td>{row.project_id} — {row.project_name}</td>
              <td>{row.material_name} ({row.item_code})</td><td>{row.movement_type}</td>
              <td>{numeric(row.quantity)}</td><td><span className={statusClass('Completed')}>Posted</span></td>
            </tr>)}
          </tbody></table></div>}
      </section>
    </>;
  };

  const inventoryRows = useMemo(() => {
    const rows = (data.balances || []).map((row) => {
      const totals = (data.issues || []).reduce((value, issue) => {
        if (issue.project_id?.toLowerCase() !== row.project_id?.toLowerCase()) return value;
        for (const item of issue.items || []) {
          if (item.itemCode === row.item_code) {
            value.issued += numeric(item.issuedQty);
            value.returned += numeric(item.returnedQty);
          }
        }
        return value;
      }, { issued: 0, returned: 0 });
      const available = numeric(row.available_qty ?? row.quantity);
      return { ...row, _available: available, _issued: totals.issued, _returned: totals.returned };
    });
    const q = inventorySearch.trim().toLowerCase();
    return rows.filter((row) => {
      if (inventoryStockFilter === 'in') return row._available > 0;
      if (inventoryStockFilter === 'out') return row._available <= 0;
      return true;
    }).filter((row) => {
      if (!q) return true;
      return [row.project_id, row.project_name, row.item_code, row.material_name]
        .some((v) => String(v || '').toLowerCase().includes(q));
    });
  }, [data.balances, data.issues, inventorySearch, inventoryStockFilter]);

  const inventorySummary = useMemo(() => {
    const rows = data.balances || [];
    const totalItems = new Set(rows.map((r) => r.item_code).filter(Boolean)).size;
    const availableQty = rows.reduce((sum, r) => sum + numeric(r.available_qty ?? r.quantity), 0);
    const outOfStock = rows.filter((r) => numeric(r.available_qty ?? r.quantity) <= 0).length;
    return {
      totalItems,
      availableQty,
      outOfStock,
      projects: new Set(rows.map((row) => row.project_id).filter(Boolean)).size
    };
  }, [data.balances]);

  const renderInventory = () => <>
    <div className="store-summary-grid project-store-summary-grid">
      <article className="store-summary-card"><span>Projects in Scope</span><strong>{inventorySummary.projects}</strong></article>
      <article className="store-summary-card"><span>Stock Items</span><strong>{inventorySummary.totalItems}</strong></article>
      <article className="store-summary-card"><span>Total Available Qty</span><strong>{inventorySummary.availableQty.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong></article>
      <article className="store-summary-card"><span>Out of Stock Items</span><strong>{inventorySummary.outOfStock}</strong></article>
    </div>

    <section className="content-block project-store-section">
      <div className="project-store-section-header inventory-section-header">
        <div>
          <h2>{section === 'stock' ? 'Project Stock Position' : 'Project-wise Inventory'}</h2>
          <p>Balances are maintained separately by Project ID and item; Regular Store and Consumables balances are not included.</p>
        </div>
      </div>

      <div className="inventory-toolbar">
        <div className="inventory-toolbar-left">
          <label className="inventory-filter-label">
            <span>Search</span>
            <input type="search" className="inventory-search-input" value={inventorySearch}
              onChange={(e) => setInventorySearch(e.target.value)}
              placeholder="Search by Project ID, Project Name, Item Code or Material Name" aria-label="Search project inventory" />
          </label>
        </div>
        <div className="inventory-toolbar-right">
          <label className="inventory-filter-label">
            <span>Stock Status</span>
            <select className="inventory-filter-select" value={inventoryStockFilter} onChange={(e) => setInventoryStockFilter(e.target.value)}>
              <option value="all">All items</option>
              <option value="in">In stock</option>
              <option value="out">Out of stock</option>
            </select>
          </label>
        </div>
      </div>

      {section !== 'stock' ? (
        stateMessage('balances', 'Project-wise inventory could not be loaded.') || (
          inventoryRows.length === 0
            ? <div className="inventory-empty-state"><p className="inventory-empty-title">No inventory records found</p><p className="inventory-empty-text">{(data.balances || []).length === 0 ? 'No Project Store balances are recorded for this selection.' : 'No items match the current search or filter.'}</p></div>
            : <div className="table-responsive"><table className="inventory-table"><thead><tr>
                <th>Project ID</th><th>Project Name</th><th>Item Code</th><th>Material</th><th>Available</th><th>Reserved</th><th>On Hand</th><th>Unit</th><th>Status</th><th>Item Master Mapping</th>
              </tr></thead><tbody>{inventoryRows.map((row) => {
                const available = numeric(row.available_qty ?? row.quantity);
                const onHand = numeric(row.quantity);
                const reserved = numeric(row.reserved_qty);
                const out = available <= 0;
                return <tr key={`${row.project_id}-${row.item_code}`}>
                  <td>{row.project_id}</td>
                  <td>{row.project_name || '?'}</td>
                  <td><span className="inventory-code">{row.item_code}</span></td>
                  <td>{row.material_name}</td>
                  <td className="inventory-qty">{available.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                  <td className="inventory-qty">{reserved.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                  <td className="inventory-qty">{onHand.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                  <td>{row.unit}</td>
                  <td><span className={`inventory-stock-pill ${out ? 'is-out' : 'is-in'}`}>{out ? 'Out of stock' : 'In stock'}</span></td>
                  <td>{row.inventory_item_code ? <span className="inventory-mapped">{row.inventory_item_code}</span> : canAdjust ? <div className="inventory-map-actions">
                    <select className="inventory-inline-select" value={mappingCodes[row.item_code]||''} onChange={(event)=>setMappingCodes((prev)=>({...prev,[row.item_code]:event.target.value}))}>
                      <option value="">Map existing master item...</option>{masterItems.map((item)=><option key={item.itemCode||item.item_code} value={item.itemCode||item.item_code}>{item.itemCode||item.item_code} ? {item.itemName||item.material_name}</option>)}
                    </select>
                    <button className="button-secondary button-small" type="button" disabled={busy} onClick={()=>{
                      const selectedCode=mappingCodes[row.item_code];
                      const action=selectedCode
                        ? mapProjectStoreItem({projectItemCode:row.item_code,inventoryItemCode:selectedCode})
                        : mapProjectStoreItem({projectItemCode:row.item_code,inventoryItemCode:row.item_code,createMaster:true,materialName:row.material_name,unit:row.unit});
                      void perform(()=>action,selectedCode?'Project item mapped to Item Master.':'Item Master record created and mapped.');
                    }}>{mappingCodes[row.item_code]?'Map':'Create & Map'}</button>
                  </div> : <span className="muted-text">Unmapped</span>}</td>
                </tr>;
              })}</tbody></table></div>
        )
      ) : (
        stateMessage('balances', 'Project stock could not be loaded.') ||
        stateMessage('issues', 'Issued Project Store quantities could not be loaded.') ||
        (inventoryRows.length
          ? <div className="table-responsive"><table className="inventory-table"><thead><tr>
            <th>Project ID</th><th>Project Name</th><th>Item Code</th><th>Material</th>
            <th>Available</th><th>Issued</th><th>Returned</th><th>Unit</th><th>Status</th>
          </tr></thead><tbody>{inventoryRows.map((row) => {
            const out = row._available <= 0;
            return <tr key={`${row.project_id}-${row.item_code}`}>
              <td>{row.project_id}</td><td>{row.project_name || '?'}</td><td><span className="inventory-code">{row.item_code}</span></td>
              <td>{row.material_name}</td>
              <td className="inventory-qty">{numeric(row.quantity).toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
              <td className="inventory-qty">{row._issued.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
              <td className="inventory-qty">{row._returned.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
              <td>{row.unit}</td>
              <td><span className={`inventory-stock-pill ${out ? 'is-out' : 'is-in'}`}>{out ? 'Out of stock' : 'In stock'}</span></td>
            </tr>;
          })}</tbody></table></div>
          : <div className="inventory-empty-state"><p className="inventory-empty-title">No stock records found</p><p className="inventory-empty-text">{(data.balances || []).length === 0 ? 'No Project Store stock is recorded for this project.' : 'No items match the current search or filter.'}</p></div>)
      )}
    </section>

    {canAdjust && (data.projectItems || []).length > 0 && <section className="content-block project-store-section">
      <h2>Project PO Item Master Mapping</h2>
      <p>Unmapped Project PO lines can be linked or created here. Receipt acceptance and project stock balances remain independent of Item Master mapping.</p>
      <div className="table-responsive"><table><thead><tr><th>Project Store item</th><th>Description</th><th>Item Master mapping</th></tr></thead><tbody>
        {data.projectItems.map((row)=><tr key={row.item_code}><td>{row.item_code}</td><td>{row.material_name} · {row.unit}</td><td>{row.inventory_item_code
          ? `${row.inventory_item_code} (mapped)`
          : <div style={{display:'flex',gap:6,minWidth:260}}><select value={mappingCodes[row.item_code]||''} onChange={(event)=>setMappingCodes((prev)=>({...prev,[row.item_code]:event.target.value}))}>
            <option value="">Select existing Item Master code…</option>{masterItems.map((item)=><option key={item.itemCode||item.item_code} value={item.itemCode||item.item_code}>{item.itemCode||item.item_code} — {item.itemName||item.material_name}</option>)}
          </select><button className="button-secondary button-small" type="button" disabled={busy} onClick={()=>{const code=mappingCodes[row.item_code];const action=code?mapProjectStoreItem({projectItemCode:row.item_code,inventoryItemCode:code}):mapProjectStoreItem({projectItemCode:row.item_code,inventoryItemCode:row.item_code,createMaster:true,materialName:row.material_name,unit:row.unit});void perform(()=>action,code?'Project item mapped to Item Master.':'Item Master record created and mapped.')}}>{mappingCodes[row.item_code]?'Map':'Create & Map'}</button></div>}</td></tr>)}
      </tbody></table></div>
    </section>}
    {canAdjust && data.balances?.length > 0 && <section className="content-block project-store-section">
      <h2>Authorized Project Stock Adjustment</h2>
      <form className="form-grid" onSubmit={submitAdjustment}>
        <label>Project Store item<select value={adjustmentItemCode} onChange={(event) => setAdjustmentItemCode(event.target.value)} required>
          <option value="">Select an item</option>
          {data.balances.map((row) => <option key={row.item_code} value={row.item_code}>{row.item_code} — {row.material_name}</option>)}
        </select></label>
        <label>Quantity change (+/-)<input type="number" step="0.0001" value={adjustmentQuantity} onChange={(event) => setAdjustmentQuantity(event.target.value)} required /></label>
        <label>Reason<input value={adjustmentReason} onChange={(event) => setAdjustmentReason(event.target.value)} required /></label>
        <button className="button-primary" type="submit" disabled={busy}>Post adjustment</button>
      </form>
    </section>}
  </>;

  const renderReceipts = () => {
    const allReceipts = data.receipts || [];
    const search = receiptSearch.trim().toLowerCase();
    const searchedReceipts = allReceipts.filter((receipt) => !search || [
      receipt.receipt_number,
      receipt.po_number,
      receipt.project_id,
      receipt.vendor_name,
      receipt.invoice_number,
      receipt.receipt_date,
      receipt.replacement_for_receipt_number,
      (receipt.items || []).map((item) => `${item.itemCode} ${item.materialName} ${item.salesOrderNumber} ${item.sourceRequirementNumber} ${item.batchNumber || ''} ${item.lotNumber || ''}`).join(' ')
    ].some((value) => String(value || '').toLowerCase().includes(search)));
    if (showReceiptForm && canReceive) {
      return <section className="content-block project-store-section project-receipt-form-section">
        <ProjectReceiptForm
          key={receiptFormKey}
          initialPO={receiptInitialPO}
          orders={data.purchaseOrders || []}
          receipts={allReceipts}
          busy={busy}
          onSubmit={saveProjectReceipt}
          onCancel={() => { setShowReceiptForm(false); setReceiptInitialPO(''); }}
        />
      </section>;
    }
    return <>
      {stateMessage('receipts', 'Project receipts could not be loaded.') || (
        <div className="content-block project-store-section">
          <div className="block-header">
            <h3 className="block-title">Receipts ({allReceipts.length})</h3>
            {canReceive && (
              <button className="button-primary" type="button" onClick={() => openProjectReceiptForm('')}>
                + New Tax Invoice / Material Receipt
              </button>
            )}
          </div>
          <RecordSearchBar
            value={receiptSearch}
            onChange={setReceiptSearch}
            placeholder="Search receipt, PO, SO, vendor, invoice..."
            label="Search project material receipts"
          />
          <div className="history-table-wrapper">
            <table className="history-table project-receipt-history-table">
              <thead>
                <tr>
                  <th>Receipt No</th><th>Type</th><th>Date</th><th>PO No</th><th>Project ID</th>
                  <th>SO</th><th>Vendor</th><th>Invoice No</th><th>Materials</th><th>QC Status</th>
                </tr>
              </thead>
              <tbody>
                {searchedReceipts.length === 0 ? (
                  <tr><td colSpan={10} className="no-history-row">{allReceipts.length ? 'No project material receipts match your search.' : 'No material receipts recorded yet.'}</td></tr>
                ) : searchedReceipts.map((receipt) => {
                  const isReplacement = Boolean(receipt.replacement_for_receipt_number);
                  const soNumbers = [...new Set((receipt.items || []).map((item) => item.salesOrderNumber).filter(Boolean))];
                  return <tr key={receipt.receipt_number}>
                    <td><strong>{receipt.receipt_number}</strong></td>
                    <td>
                      <span className={`status-badge ${isReplacement ? 'st-replacement' : 'st-received'}`}>
                        {isReplacement ? 'Replacement' : 'Original'}
                      </span>
                    </td>
                    <td>{dateText(receipt.receipt_date)}</td>
                    <td>{receipt.po_number}</td>
                    <td>{receipt.project_id}</td>
                    <td>{soNumbers.join(', ') || '—'}</td>
                    <td>{receipt.vendor_name || '—'}</td>
                    <td>{receipt.invoice_number || '—'}</td>
                    <td>{(receipt.items || []).length}</td>
                    <td><span className={statusClass(receipt.qc_status || receipt.status)}>{receipt.qc_status || receipt.status}</span></td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <section className="content-block project-store-section">
        <h2>Project PO-wise Receipt Progress</h2>
        {stateMessage('purchaseOrders', 'Project Purchase Order progress could not be loaded.') ||
          (data.purchaseOrders?.length
            ? <div className="table-responsive"><table><thead><tr><th>Project</th><th>PO</th><th>Item</th><th>Ordered</th><th>Received</th><th>Accepted</th><th>Rejected</th><th>Replacement received</th><th>Replacement accepted</th><th>Replacement pending</th><th>Debit note status</th><th>Outstanding</th></tr></thead><tbody>
              {data.purchaseOrders.flatMap((order) => order.items.map((item) => <tr key={`${order.poNumber}-${item.poItemKey}`}>
                <td>{order.projectId} — {order.projectName || '—'}</td><td>{order.poNumber}</td>
                <td>{item.itemCode} — {item.materialName}</td><td>{numeric(item.orderedQty)} {item.unit}</td>
                <td>{numeric(item.receivedQty)}</td><td>{numeric(item.acceptedQty)}</td>
                <td>{numeric(item.rejectedQty)}</td><td>{numeric(item.replacementReceivedQty)}</td>
                <td>{numeric(item.replacementAcceptedQty)}</td><td>{numeric(item.replacementPendingQty)}</td>
                <td>{item.debitNoteStatus || 'NOT_REQUIRED'}</td><td>{numeric(item.outstandingQty)}</td>
              </tr>))}
            </tbody></table></div>
            : <p>No Project Purchase Orders are available.</p>)}
      </section>
      {canInspect && (data.receipts || []).flatMap((receipt) => (receipt.items || [])
        .filter((item) => numeric(item.rejectedQty) > 0)
        .map((item) => {
          const key = `${receipt.receipt_number}:${item.lineNumber}`;
          const draft = rejectionDraft(receipt, item);
          const resolution = item.rejectionResolution;
          return <section className="content-block project-store-section" key={key}>
            <h3>Rejected material · {receipt.receipt_number} · {item.itemCode}</h3>
            <p>Rejected {numeric(item.rejectedQty)} {item.unit}; PO {receipt.po_number}; project {receipt.project_id}.</p>
            {!resolution ? <form className="form-grid" onSubmit={(event) => { event.preventDefault(); resolveRejectedLine(receipt, item); }}>
              <label>Replacement quantity<input type="number" min="0" max={item.rejectedQty} step="0.0001" value={draft.replacementQty || ''}
                onChange={(event) => setRejectionDrafts((old) => ({ ...old, [key]: { ...old[key], replacementQty: event.target.value } }))} /></label>
              <label>Debit note quantity<input type="number" min="0" max={item.rejectedQty} step="0.0001" value={draft.debitNoteQty || ''}
                onChange={(event) => setRejectionDrafts((old) => ({ ...old, [key]: { ...old[key], debitNoteQty: event.target.value } }))} /></label>
              <label>Decision reason<input value={draft.reason || ''}
                onChange={(event) => setRejectionDrafts((old) => ({ ...old, [key]: { ...old[key], reason: event.target.value } }))} /></label>
              <button className="button-primary" type="submit" disabled={busy}>Record replacement / debit decision</button>
            </form> : <>
              <p>Replacement: {numeric(resolution.replacementAcceptedQty)} accepted / {numeric(resolution.replacementReceivedQty)} received; {numeric(resolution.replacementPendingQty)} pending. Debit note: {resolution.debitNoteStatus} ({numeric(resolution.debitNoteRequiredQty)}).</p>
              {numeric(resolution.debitNoteRequiredQty) > 0 && <a className="button-secondary" href="/debit-notes">Open authorised Debit Note workflow</a>}
              {numeric(resolution.replacementPendingQty) > 0 && <form className="form-grid" onSubmit={(event) => { event.preventDefault(); receiveReplacement(receipt, item); }}>
                <label>Replacement invoice number<input required value={draft.replacementInvoiceNumber || ''}
                  onChange={(event) => setRejectionDrafts((old) => ({ ...old, [key]: { ...old[key], replacementInvoiceNumber: event.target.value } }))} /></label>
                <label>Replacement quantity<input required type="number" min="0.0001" max={resolution.replacementPendingQty} step="0.0001" value={draft.replacementReceiveQty || ''}
                  onChange={(event) => setRejectionDrafts((old) => ({ ...old, [key]: { ...old[key], replacementReceiveQty: event.target.value } }))} /></label>
                <button className="button-primary" type="submit" disabled={busy}>Receive replacement for original PO</button>
              </form>}
            </>}
          </section>;
        }))}
    </>;
  };

  const renderQC = () => <>
    {projectPicker}
    <section className="content-block project-store-section">
      <h2>Post Project Receipt Inspection</h2>
      {canInspect && stateMessage('receipts', 'Pending Project Store QC could not be loaded.')}
      {canInspect && !loadErrors.receipts && data.receipts?.length === 0 && <p>No Project Store receipts are awaiting QC.</p>}
      {canInspect && selectedReceipt && <form className="form-grid" onSubmit={submitQC}>
        <label>Receipt awaiting QC<select value={selectedReceiptNumber} onChange={(event) => setSelectedReceiptNumber(event.target.value)} required>
          {pendingReceipts.map((receipt) => <option key={receipt.receipt_number} value={receipt.receipt_number}>
            {receipt.receipt_number} — {receipt.po_number} — {receipt.project_id}
          </option>)}
        </select></label>
        <div className="table-responsive"><table><thead><tr><th>Material</th><th>Batch No</th><th>Lot No</th><th>Received</th><th>Accepted</th><th>Rejected</th><th>Rejection reason</th></tr></thead><tbody>
          {(selectedReceipt.items || []).map((item) => <tr key={item.lineNumber}>
            <td>{item.materialName} ({item.itemCode})</td>
            <td>{item.batchNumber || '—'}</td>
            <td>{item.lotNumber || '—'}</td>
            <td>{numeric(item.receivedQty)} {item.unit}</td>
            <td><input aria-label={`Accepted quantity for line ${item.lineNumber}`} type="number" min="0" max={item.receivedQty} step="0.0001"
              value={qcQuantities[String(item.lineNumber)]?.acceptedQty ?? ''}
              onChange={(event) => setQcQuantities((previous) => ({
                ...previous,
                [String(item.lineNumber)]: { ...previous[String(item.lineNumber)], acceptedQty: event.target.value }
              }))} /></td>
            <td><input aria-label={`Rejected quantity for line ${item.lineNumber}`} type="number" min="0" max={item.receivedQty} step="0.0001"
              value={qcQuantities[String(item.lineNumber)]?.rejectedQty ?? ''}
              onChange={(event) => setQcQuantities((previous) => ({
                ...previous,
                [String(item.lineNumber)]: { ...previous[String(item.lineNumber)], rejectedQty: event.target.value }
              }))} /></td>
            <td><input aria-label={`Rejection reason for line ${item.lineNumber}`}
              value={qcQuantities[String(item.lineNumber)]?.rejectionReason || ''}
              onChange={(event) => setQcQuantities((previous) => ({
                ...previous,
                [String(item.lineNumber)]: { ...previous[String(item.lineNumber)], rejectionReason: event.target.value }
              }))} /></td>
          </tr>)}
        </tbody></table></div>
        <button className="button-primary" type="submit" disabled={busy}>Post QC Result</button>
      </form>}
      {!canInspect && <p role="status">Receipt QC posting requires the existing receipt.quality.manage permission.</p>}
    </section>
    <section className="content-block project-store-section"><h2>Project Receipt QC History</h2>{receiptTable(data.receipts || [])}</section>
  </>;

  const renderIssues = () => <>
    {isStoreUser && projectPicker}
    {canApproveRequests && <section className="content-block project-store-section">
      <h2>Production Material Requests Awaiting Project Store Approval</h2>
      {(data.materialRequests || []).filter((request) => request.status === 'SUBMITTED' && (!selectedProjectId || request.project_id === selectedProjectId)).length === 0
        ? <p>No Project Store Material Requests are awaiting approval.</p>
        : <div className="table-responsive"><table><thead><tr><th>Request</th><th>Project / Job Card</th><th>Sales Order</th><th>Requested materials</th><th>Submitted</th><th>Actions</th></tr></thead><tbody>
          {(data.materialRequests || []).filter((request) => request.status === 'SUBMITTED' && (!selectedProjectId || request.project_id === selectedProjectId)).map((request) => <tr key={request.request_id}>
            <td>{request.request_number}</td><td>{request.project_id} / {request.job_card_number}</td><td>{request.sales_order_ref}</td>
            <td>{(request.items || []).map((item) => `${item.itemCode}: ${item.quantity}`).join(', ')}</td><td>{dateText(request.created_at)}</td>
            <td><button className="button-primary button-small" type="button" disabled={busy} onClick={() => perform(() => actOnProjectStoreMaterialRequest(request.request_number, 'approve'), 'Project request approved and issued.')}>Approve &amp; Issue</button>{' '}
              <button className="button-secondary button-small" type="button" disabled={busy} onClick={() => { const reason=window.prompt('Reason for rejection'); if(reason) void perform(() => actOnProjectStoreMaterialRequest(request.request_number, 'reject', {reason}), 'Project request rejected and reservation released.'); }}>Reject</button></td>
          </tr>)}
        </tbody></table></div>}
    </section>}
    {canIssue && <section className="content-block project-store-section">
      <h2>Issue Project Material to a Job Card</h2>
      {loadErrors.jobCards && <p role="alert">Job Cards could not be loaded: {loadErrors.jobCards}</p>}
      {loadErrors.employees && <p role="alert">Employees could not be loaded: {loadErrors.employees}</p>}
      <form className="form-grid" onSubmit={submitIssue}>
        <label>Project ID<input value={selectedProjectId} readOnly required /></label>
        <label>Job Card<select value={jobCardNumber} onChange={(event) => setJobCardNumber(event.target.value)} required>
          <option value="">Select Job Card</option>
          {(data.jobCards || []).map((card) => <option key={card.job_card_number} value={card.job_card_number}>
            {card.job_card_number} — {card.part_name || card.customer_name || card.status}
          </option>)}
        </select></label>
        <label>Receiving employee<select value={receiverEmployeeId} onChange={(event) => setReceiverEmployeeId(event.target.value)} required>
          <option value="">Select employee</option>
          {(data.employees || []).map((employee) => <option key={employee.employee_id} value={employee.employee_id}>
            {employee.name} ({employee.employee_id}) — {employee.department}
          </option>)}
        </select></label>
        <label>Remarks<input value={remarks} onChange={(event) => setRemarks(event.target.value)} /></label>
        {(data.balances || []).filter((row) => row.project_id?.toLowerCase() === selectedProjectId.toLowerCase() && numeric(row.available_qty) > 0)
          .map((row) => <label key={row.item_code}>
            {row.item_code} — {row.material_name}; available {numeric(row.available_qty)} {row.unit} (reserved {numeric(row.reserved_qty)})
            <input type="number" min="0" max={row.available_qty} step="0.0001"
              value={issueQuantities[row.item_code] || ''}
              onChange={(event) => setIssueQuantities((previous) => ({ ...previous, [row.item_code]: event.target.value }))} />
          </label>)}
        <button className="button-primary" type="submit" disabled={busy || !data.jobCards?.length || !data.employees?.length}>Post Project Issue</button>
      </form>
    </section>}
    {canReturn && <section className="content-block project-store-section">
      <h2>Record Project Material Return</h2>
      {(data.issues || []).length === 0
        ? <p>No Project Store issues are available for return.</p>
        : <form className="form-grid" onSubmit={submitReturn}>
          <label>Project Store issue<select value={selectedIssueNumber} onChange={(event) => setSelectedIssueNumber(event.target.value)} required>
            <option value="">Select issue</option>
            {(data.issues || []).filter((issue) => issue.items?.some((item) => numeric(item.issuedQty) > numeric(item.returnedQty)))
              .map((issue) => <option key={issue.issue_number} value={issue.issue_number}>
                {issue.issue_number} — {issue.project_id} — Job Card {issue.job_card_number}
              </option>)}
          </select></label>
          <label>Return reason<input value={returnReason} onChange={(event) => setReturnReason(event.target.value)} required /></label>
          {(selectedIssue?.items || []).filter((item) => numeric(item.issuedQty) > numeric(item.returnedQty))
            .map((item) => <label key={item.lineNumber}>
              {item.materialName} ({item.itemCode}); unreturned {numeric(item.issuedQty) - numeric(item.returnedQty)} {item.unit}
              <input type="number" min="0" max={numeric(item.issuedQty) - numeric(item.returnedQty)} step="0.0001"
                value={returnQuantities[item.lineNumber] || ''}
                onChange={(event) => setReturnQuantities((previous) => ({ ...previous, [item.lineNumber]: event.target.value }))} />
            </label>)}
          <button className="button-primary" type="submit" disabled={busy || !selectedIssueNumber}>Post return</button>
        </form>}
    </section>}
    {data.pendingAcknowledgements?.length > 0 && <section className="content-block project-store-section">
      <h2>My Pending Project Issue Acknowledgements</h2>
      <div className="table-responsive"><table><thead><tr><th>Issue</th><th>Project</th><th>Job Card</th><th>Materials</th><th></th></tr></thead><tbody>
        {data.pendingAcknowledgements.map((issue) => <tr key={issue.issue_number}>
          <td>{issue.issue_number}</td><td>{issue.project_id} — {issue.project_name}</td><td>{issue.job_card_number}</td>
          <td>{issue.items.map((item) => `${item.materialName}: ${item.issuedQty} ${item.unit}`).join(', ')}</td>
          <td><button className="button-secondary button-small" type="button" disabled={busy}
            onClick={() => perform(() => acknowledgeProjectStoreIssue(issue.issue_number), 'Project Store issue acknowledged.')}>
            Acknowledge receipt
          </button></td>
        </tr>)}
      </tbody></table></div>
    </section>}
    {!isStoreUser && <p>Production users can view project-linked issues and acknowledge only issues assigned to their authenticated employee ID.</p>}
    <section className="content-block project-store-section"><h2>Project Store Issue Register</h2>{issueTable(data.issues || [])}</section>
  </>;

  const renderTransactions = () => <>
    {projectPicker}
    <section className="content-block project-store-section"><h2>Project Store Stock Movements</h2>
      {stateMessage('transactions', 'Project Store transactions could not be loaded.') ||
        (data.transactions?.length
          ? <div className="table-responsive"><table><thead><tr><th>Date</th><th>Project</th><th>Item</th><th>Batch No</th><th>Lot No</th><th>Movement</th><th>Quantity</th><th>Before</th><th>After</th><th>Reference</th><th>Actor</th></tr></thead><tbody>
            {data.transactions.map((row) => <tr key={row.movement_id}>
              <td>{dateText(row.created_at)}</td><td>{row.project_id} — {row.project_name}</td>
              <td>{row.item_code} — {row.material_name}</td><td>{row.batch_number || '—'}</td><td>{row.lot_number || '—'}</td><td>{row.movement_type}</td>
              <td>{numeric(row.quantity)} {row.unit}</td><td>{numeric(row.balance_before)}</td>
              <td>{numeric(row.balance_after)}</td><td>{row.source_doc_ref}</td><td>{row.actor_email}</td>
            </tr>)}
          </tbody></table></div>
          : <p>No Project Store stock movements are recorded.</p>)}
    </section>
  </>;

  const renderReports = () => {
    const report = data.reports;
    return <section className="content-block project-store-section project-store-reports">
      <h2>Project Stock Report</h2>
      {stateMessage('reports', 'Project Store reports could not be loaded.') ||
        (report
          ? report.stock.length === 0
            ? <p>No Project Store balances are available for reporting.</p>
            : <div className="table-responsive"><table><thead><tr><th>Project ID</th><th>Project</th><th>Item</th><th>Available</th><th>Unit</th></tr></thead><tbody>
              {report.stock.map((row) => <tr key={`${row.project_id}-${row.item_code}`}>
                <td>{row.project_id}</td><td>{row.project_name}</td><td>{row.item_code} — {row.material_name}</td>
                <td>{numeric(row.available_qty)}</td><td>{row.unit}</td>
              </tr>)}
            </tbody></table></div>
          : null)}
      <h2>Project PO Receipt Report</h2>
      {report?.purchaseOrders?.length
        ? <div className="table-responsive"><table><thead><tr><th>Project</th><th>PO</th><th>Item</th><th>Received</th><th>Accepted</th><th>Rejected</th><th>Outstanding</th></tr></thead><tbody>
          {report.purchaseOrders.flatMap((order) => order.items.map((item) => <tr key={`${order.poNumber}-${item.poItemKey}`}>
            <td>{order.projectId} — {order.projectName}</td><td>{order.poNumber}</td>
            <td>{item.itemCode} — {item.materialName}</td><td>{numeric(item.receivedQty)}</td>
            <td>{numeric(item.acceptedQty)}</td><td>{numeric(item.rejectedQty)}</td><td>{numeric(item.outstandingQty)}</td>
          </tr>))}
        </tbody></table></div>
        : report && <p>No Project PO receipt quantities are recorded.</p>}
      <h2>Project Job Card Issues Report</h2>
      {report?.issues?.length
        ? <div className="table-responsive"><table><thead><tr><th>Project</th><th>Job Card</th><th>Item</th><th>Issued</th><th>Returned</th></tr></thead><tbody>
          {report.issues.map((row) => <tr key={`${row.project_id}-${row.job_card_number}-${row.item_code}`}>
            <td>{row.project_id} — {row.project_name}</td><td>{row.job_card_number}</td>
            <td>{row.item_code} — {row.material_name}</td><td>{numeric(row.issued_qty)} {row.unit}</td>
            <td>{numeric(row.returned_qty)} {row.unit}</td>
          </tr>)}
        </tbody></table></div>
        : report && <p>No Project Store issue quantities are recorded.</p>}
    </section>;
  };

  const renderSection = () => {
    if (section === 'dashboard') return renderDashboard();
    if (section === 'inventory' || section === 'stock') return renderInventory();
    if (section === 'material-receipts') return renderReceipts();
    if (section === 'quality-inspection') return renderQC();
    if (section === 'material-issues') return renderIssues();
    if (section === 'transactions') return renderTransactions();
    if (section === 'reports') return renderReports();
    return <p role="status">This Project Store section is not available.</p>;
  };

  return (
    <section className="page-section store-module-page project-store-page">
      <div className="page-header">
        <div>
          <p className="page-eyebrow">{productionIssuesView ? 'Production & QC · Project Material Issues' : 'Store · Project Store'}</p>
          <h1>{section === 'dashboard' ? 'Project Store Dashboard' : title}</h1>
          <p>{productionIssuesView
            ? 'View project material issue history and acknowledge issues assigned to you. Project Store handles material issuing and returns in Store → Project Store → Material Issues.'
            : 'Project-specific balances, receipts, QC and issues are stored separately from Regular Store and Consumables Store.'}</p>
        </div>
      </div>
      {Object.keys(loadErrors).length > 0 && <div className="form-error" role="alert">
        <strong>Some Project Store data could not be loaded.</strong>
        <ul>{Object.entries(loadErrors).map(([key, message]) => <li key={key}>{key}: {message}</li>)}</ul>
      </div>}
      {actionError && <p className="form-error" role="alert">{actionError}</p>}
      {actionMessage && <p className="form-success" role="status">{actionMessage}</p>}
      {renderSection()}
    </section>
  );
};

export default ProjectStorePage;

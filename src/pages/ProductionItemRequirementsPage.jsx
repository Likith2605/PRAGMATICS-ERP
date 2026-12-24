import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import NotificationsPanel from '../components/NotificationsPanel.jsx';
import { hasPermission, isAdmin } from '../utils/permissions.js';
import { hydrateInventoryItemAuthority } from '../utils/storeService.js';
import ProductionRequirementPartNumberInput from '../components/ProductionRequirementPartNumberInput.jsx';
import { computeRequirementLines, getRequirementIndents } from '../utils/productionRequirementService.js';
import {
  listRequirements,
  getRequirement as fetchRequirement,
  createRequirement as createRequirementApi,
  updateRequirement as updateRequirementApi,
  deleteRequirement as deleteRequirementApi,
  requirementAction
} from '../services/productionApi.js';
import { normalizeSalesOrderItemLines } from '../services/salesOrderApi.js';
import { getProductionSalesOrderReference, listProductionSalesOrderReferences } from '../services/productionApi.js';
import { buildSalesOrderRequirementItems } from '../utils/salesOrderRequirementItems.js';
import { saveWorkflowDocument, deleteWorkflowDocument, openWorkflowDocument } from '../utils/workflowFiles.js';
import { getDrawingInfo, openDrawing, attachDrawing, hasEnquiryDrawing } from '../utils/drawingLookup.js';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const REQUIREMENT_STATUS = Object.freeze({
  DRAFT: 'Draft',
  PENDING_REVIEW: 'Pending Review',
  STOCK_AVAILABLE: 'Stock Available',
  SHORTAGE_IDENTIFIED: 'Shortage Identified',
  PURCHASE_REQUIRED: 'Purchase Required',
  PURCHASE_COMPLETED: 'Purchase Completed',
  MATERIAL_AVAILABLE: 'Material Available',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled'
});

const newCreateToken = () =>
  globalThis.crypto?.randomUUID?.() || `pr-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

const badgeClass = (status) =>
  `status-badge st-${String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
const purchaseTypeLabel = (purchaseType) => ({
  REGULAR_PO: 'Regular PO',
  PROJECT_PO: 'Project PO'
}[purchaseType] || 'Regular PO');

/* Draft / Cancelled requirements can be edited and deleted outright; any other
   status has to be cancelled first (the action buttons guide the user). */
const isRequirementEditable = (rec) =>
  !!rec && (rec.status === REQUIREMENT_STATUS.DRAFT || rec.status === REQUIREMENT_STATUS.CANCELLED);

const qty = (v) => Number(v) || 0;
const requirementInventoryCodes = (rows) => (rows || []).flatMap((record) =>
  (record.items || []).flatMap((item) => [item.itemPartNo, item.itemCode, item.itemId, item.materialDescription, item.itemName])
);

const emptyLine = () => ({
  lineId: undefined,
  itemId: '',
  itemPartNo: '',
  materialDescription: '',
  itemName: '',
  itemCode: '',
  description: '',
  specification: '',
  hsnCode: '',
  size: '',
  purpose: '',
  quantity: '',
  unit: 'Nos',
  requiredDate: '',
  remarks: ''
});

/* Units offered in the "Unit" column (a value coming from an older record or
   the Item Master that is not listed is kept as an extra option). */
const UNIT_OPTIONS = [
  'Nos', 'Set', 'Pair', 'Kit', 'Assembly', 'Kg', 'g', 'm', 'mm', 'L', 'Box', 'Pack', 'Roll', 'Bundle'
];
const DECIMAL_QUANTITY_UNITS = new Set(['kg', 'g', 'm', 'mm', 'l']);

const blankForm = () => ({
  projectId: '',
  purchaseType: '',
  soNumber: '',
  jobCardNumber: '',
  customer: '',
  partName: '',
  productionJob: '',
  drawingNo: '',
  enquiryRef: '',
  qty: '',
  requiredDate: '',
  attachments: [],
  items: [emptyLine()]
});

/** Drawing No + total enquiry quantity for a project (Enquiry / Sales Order line items). */
const projectSalesOrderItems = (pid, orders) => (orders || [])
  .filter((order) => String(order.payload?.soDetails?.projectId || '') === String(pid || ''))
  .flatMap((order) => normalizeSalesOrderItemLines(order));

const enquiryDrawingInfo = (pid, orders) => {
  const items = projectSalesOrderItems(pid, orders);
  const drawingNo = items.map((it) => String(it.drawingNo || '').trim()).find(Boolean) || '';
  const totalQty = items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
  return { drawingNo, qty: totalQty > 0 ? String(totalQty) : '' };
};

/** Every drawing number of a project, in enquiry order (no duplicates). */
const enquiryDrawingNumbers = (pid, orders) => {
  const items = projectSalesOrderItems(pid, orders);
  return [...new Set(items.map((it) => String(it.drawingNo || '').trim()).filter(Boolean))];
};

const ProductionItemRequirementsPage = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const [mode, setMode] = useState('list'); // list | form | view
  const [viewNo, setViewNo] = useState(null);
  const [editingNo, setEditingNo] = useState(null);
  const [form, setForm] = useState(blankForm());
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  const [message, setMessage] = useState(null);
  const [tick, setTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [inventoryLoading, setInventoryLoading] = useState(true);
  const [inventoryError, setInventoryError] = useState('');
  const [salesOrders, setSalesOrders] = useState([]);
  const [salesOrdersLoading, setSalesOrdersLoading] = useState(true);
  const [salesOrderItemsLoading, setSalesOrderItemsLoading] = useState(false);
  const [salesOrderError, setSalesOrderError] = useState('');
  const salesOrderRequestRef = useRef(0);

  /* The page, its API and service-layer mutations all require this scoped
     permission; it is granted only to Production roles and Admin. */
  const canManage = hasPermission('production.requirement.manage');
  const denyManage = () => flash('err', 'Only a Production role or an Admin can manage Item Requirements.');

  const [requirements, setRequirements] = useState([]);
  useEffect(() => {
    let active = true;
    setSalesOrdersLoading(true);
    setSalesOrderError('');
    listProductionSalesOrderReferences()
      .then((records) => { if (active) setSalesOrders(records); })
      .catch((error) => {
        if (!active) return;
        setSalesOrders([]);
        setSalesOrderError(`Sales Orders could not be loaded from PostgreSQL: ${error.message}`);
      })
      .finally(() => { if (active) setSalesOrdersLoading(false); });
    return () => { active = false; };
  }, [tick]);

  const refresh = async () => {
    setLoading(true);
    setLoadError('');
    setInventoryLoading(true);
    setInventoryError('');
    try {
      const rows = await listRequirements();
      setRequirements(rows);
      await hydrateInventoryItemAuthority(requirementInventoryCodes(rows)).catch((error) => {
        setInventoryError(error.message || 'Inventory could not be loaded.');
      });
      setTick((t) => t + 1);
    } catch (err) {
      setLoadError(err.message || 'Could not load item requirements from PostgreSQL.');
    } finally {
      setLoading(false);
      setInventoryLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, []);

  /** PostgreSQL-issued records are authoritative; this is a local lookup only. */
  const findRequirement = (no) =>
    requirements.find((r) => r.requirementNumber === no || r.id === no) || null;

  /* Drawings of the selected project: several → user picks one, one → read-only. */
  const drawingOptions = useMemo(() => {
    const list = enquiryDrawingNumbers(form.projectId, salesOrders);
    const current = String(form.drawingNo || '').trim();
    if (current && !list.includes(current)) list.push(current);
    return list;
  }, [form.projectId, form.drawingNo, salesOrders]);

  /* Deep links: /production/item-requirements?req=PR-0001 (?edit=PR-0001 opens the form) or location state. */
  useEffect(() => {
    (async () => {
      const wanted =
        searchParams.get('req') ||
        location.state?.openRequirement ||
        location.state?.requirementNumber;
      if (wanted) {
        try {
          const rec = await fetchRequirement(wanted);
          if (rec) {
            setViewNo(rec.requirementNumber);
            setMode('view');
            if (searchParams.get('req')) setSearchParams({}, { replace: true });
          }
        } catch { /* a missing deep-linked requirement simply falls back to the list */ }
      }
      const wantedEdit = searchParams.get('edit');
      if (wantedEdit) {
        try {
          const rec = await fetchRequirement(wantedEdit);
          if (rec) {
            await refresh();
            await handleEditClick(wantedEdit, rec);
            setSearchParams({}, { replace: true });
          }
        } catch { /* ignore invalid deep links */ }
      }
      if (location.state?.newRequirement) openCreate();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const flash = (type, text) => {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 6000);
  };

  const requirement = mode === 'view' && viewNo ? findRequirement(viewNo) : null;

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim();
    return requirements.filter((r) => {
      if (statusFilter !== 'All' && r.status !== statusFilter) return false;
      if (!q) return true;
      return [r.requirementNumber, r.projectId, r.productionJob, r.soNumber, r.customer, r.partName]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [requirements, search, statusFilter]);

  const setField = (key, value) => setForm((f) => ({ ...f, [key]: value }));

  const setLine = (idx, key, value) =>
    setForm((f) => {
      const items = f.items.map((it, i) => (i === idx ? { ...it, [key]: value } : it));
      return { ...f, items };
    });

  const addLine = () => setForm((f) => ({ ...f, items: [...f.items, emptyLine()] }));

  const removeLine = (idx) =>
    setForm((f) => ({
      ...f,
      items: f.items.length > 1 ? f.items.filter((_, i) => i !== idx) : f.items
    }));

  /**
   * Project ID / Drawing No chosen → copy the drawing PDF the Sales team
   * uploaded with the Enquiry onto the record's attachments (a previous
   * auto-fetched drawing is replaced, a file the user attached by hand is
   * never touched).
   */
  const syncDrawingPdf = async (projectId, drawingNo) => {
    const pid = String(projectId || '').trim();
    const dwg = String(drawingNo || '').trim();
    if (!pid || !dwg) return;

    /* drop the auto-fetched file of the drawing we are switching away from */
    setForm((f) => {
      const stale = (f.attachments || []).filter(
        (d) => d && d.source === 'enquiry drawing' && String(d.drawingNo) !== dwg
      );
      if (!stale.length) return f;
      stale.forEach((d) => deleteWorkflowDocument(d.id));
      return {
        ...f,
        attachments: (f.attachments || []).filter(
          (d) => !(d && d.source === 'enquiry drawing' && String(d.drawingNo) !== dwg)
        )
      };
    });

    let info = { found: false, drawingNo: dwg, fileName: '' };
    try {
      info = await getDrawingInfo(pid, dwg);
    } catch (err) {
      console.error('Drawing auto-fetch failed', err);
    }
    if (!info.found) return;

    const meta = await attachDrawing(pid, dwg);
    if (!meta) return;
    setForm((f) => {
      const current = f.attachments || [];
      const alreadyAuto = current.some(
        (d) => d && d.source === 'enquiry drawing' && String(d.drawingNo) === dwg
      );
      const sameFileManually = current.some((d) => d && d.name === meta.name);
      if (alreadyAuto || sameFileManually) {
        deleteWorkflowDocument(meta.id);
        return f;
      }
      return { ...f, attachments: [...current, meta] };
    });
  };

  const handleSOChange = async (ref) => {
    const requestId = ++salesOrderRequestRef.current;
    const currentRef = String(form.soNumber || '').trim();
    const nextRef = String(ref || '').trim();
    if (nextRef === currentRef) return;

    const sourcedRows = form.items.filter((item) =>
      String(item.sourceSalesOrderRef || item.source_sales_order_ref || '').trim()
    );

    if (sourcedRows.length && !window.confirm(
      nextRef
        ? `Changing the Sales Order replaces previously fetched Sales Order rows. Manually entered rows will be kept. Continue with ${nextRef}?`
        : 'Clearing the Sales Order removes previously fetched Sales Order rows. Manually entered rows will be kept. Continue?'
    )) return;

    setSalesOrderError('');
    if (!nextRef) {
      setSalesOrderItemsLoading(false);
      setForm((current) => {
        const manualRows = current.items.filter((item) =>
          !String(item.sourceSalesOrderRef || item.source_sales_order_ref || '').trim()
        );
        return {
          ...current,
          soNumber: '',
          enquiryRef: '',
          items: manualRows.some((item) => [
            item.itemPartNo, item.itemCode, item.materialDescription, item.specification, item.hsnCode,
            item.size, item.purpose, item.quantity, item.remarks
          ].some((value) => String(value || '').trim())) ? manualRows : [emptyLine()]
        };
      });
      return;
    }

    setSalesOrderItemsLoading(true);
    setSalesOrderError('');
    setForm((current) => ({ ...current, soNumber: nextRef }));
    try {
      const so = await getProductionSalesOrderReference(nextRef);
      if (requestId !== salesOrderRequestRef.current) return;
      if (!so?.payload) {
        throw new Error(`Sales Order ${nextRef} could not be retrieved from PostgreSQL.`);
      }
      const lines = normalizeSalesOrderItemLines(so);
      const projectId = so.payload.soDetails?.projectId || form.projectId;
      const drawingNo = lines.map((item) => String(item.drawingNo || '').trim()).find(Boolean) || '';
      const orderQuantity = lines.reduce((total, item) => total + (Number(item.quantity) || 0), 0);
      const importedItems = buildSalesOrderRequirementItems(
        lines,
        nextRef,
        so.payload.soDetails?.deliveryDate
      );
      setForm((current) => {
        const manualRows = current.items.filter((item) =>
          !String(item.sourceSalesOrderRef || item.source_sales_order_ref || '').trim()
        );
        const nonEmptyManualRows = manualRows.filter((item) => [
          item.itemPartNo, item.itemCode, item.inventoryItemId, item.materialDescription,
          item.specification, item.hsnCode, item.size, item.purpose, item.quantity, item.requiredDate, item.remarks
        ].some((value) => String(value || '').trim()));
        return {
          ...current,
          soNumber: nextRef,
          projectId: projectId || current.projectId,
          customer:
            so.payload.customerDetails?.companyName ||
            so.payload.customerDetails?.customerName ||
            so.company ||
            current.customer,
          requiredDate: current.requiredDate || so.payload.soDetails?.deliveryDate || '',
          partName: current.partName || lines[0]?.itemName || '',
          drawingNo: drawingNo || current.drawingNo,
          enquiryRef:
            so.payload.soDetails?.quotationRef ||
            so.payload.soDetails?.enquiryRef ||
            so.payload.enquiryRef ||
            current.enquiryRef,
          qty: orderQuantity > 0 ? String(orderQuantity) : current.qty,
          items: [
            ...nonEmptyManualRows,
            ...(importedItems.length ? importedItems : (nonEmptyManualRows.length ? [] : [emptyLine()]))
          ]
        };
      });
      syncDrawingPdf(projectId, drawingNo);
      if (lines.length) flash('ok', `${importedItems.length} item(s) fetched from Sales Order ${nextRef}.`);
      else setSalesOrderError(`Sales Order ${nextRef} has no retrievable item lines.`);
    } catch (error) {
      if (requestId !== salesOrderRequestRef.current) return;
      setForm((current) => ({ ...current, soNumber: currentRef }));
      setSalesOrderError(`Sales Order could not be loaded from PostgreSQL: ${error.message}`);
    } finally {
      if (requestId === salesOrderRequestRef.current) setSalesOrderItemsLoading(false);
    }
  };

  /** Project ID typed → pull Drawing No & Qty from the enquiry automatically. */
  const handleProjectIdChange = (value) => {
    const info = enquiryDrawingInfo(value, salesOrders);
    setForm((f) => ({ ...f, projectId: value, ...info }));
    syncDrawingPdf(value, info.drawingNo);
  };

  /** A project holds several drawings → switch which one the requirement is for. */
  const handleDrawingChange = (drawingNo) => {
    setForm((f) => ({ ...f, drawingNo }));
    syncDrawingPdf(form.projectId, drawingNo);
  };

  /* ------------------------------ attachments ------------------------------ */
  const handleAttachmentUpload = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    try {
      const metas = await Promise.all(files.map((file) => saveWorkflowDocument(file)));
      setForm((f) => ({ ...f, attachments: [...(f.attachments || []), ...metas] }));
      flash('ok', `${metas.length} file(s) attached.`);
    } catch (e) {
      flash('err', `Could not save the file: ${e.message}`);
    }
  };

  const removeAttachment = async (docId) => {
    await deleteWorkflowDocument(docId);
    setForm((f) => ({ ...f, attachments: (f.attachments || []).filter((d) => d.id !== docId) }));
  };

  /** Files uploaded while editing but never saved are removed from storage. */
  const discardUnsavedAttachments = () => {
    const saved = editingNo ? findRequirement(editingNo) : null;
    const savedIds = new Set((saved?.attachments || []).map((d) => d && d.id));
    (form.attachments || []).forEach((d) => {
      if (d && d.id && !savedIds.has(d.id)) deleteWorkflowDocument(d.id);
    });
  };

  const validate = () => {
    if (!form.projectId.trim()) return 'Project ID is required.';
    if (!['REGULAR_PO', 'PROJECT_PO'].includes(form.purchaseType)) return 'Select Regular PO or Project PO.';
    if (qty(form.qty) <= 0) return 'Total required quantity must be greater than zero.';
    if (!form.items.length) return 'Add at least one item.';
    for (let i = 0; i < form.items.length; i += 1) {
      const it = form.items[i];
      if (!String(it.itemPartNo || it.itemCode || '').trim()) return `Item / Part No. is required for row ${i + 1}.`;
      if (qty(it.quantity) <= 0) return `Item #${i + 1}: quantity must be greater than zero.`;
      if (!String(it.unit || '').trim()) return `Item #${i + 1}: unit is required.`;
      if (!DECIMAL_QUANTITY_UNITS.has(String(it.unit).trim().toLowerCase()) && !Number.isInteger(qty(it.quantity))) {
        return `Item #${i + 1}: quantity must be a whole number for ${it.unit}.`;
      }
    }
    return null;
  };

  const payload = () => ({
    projectId: form.projectId.trim(),
    purchaseType: form.purchaseType,
    soNumber: form.soNumber.trim(),
    jobCardNumber: form.jobCardNumber.trim(),
    customer: form.customer.trim(),
    partName: form.partName.trim(),
    productionJob: form.productionJob.trim(),
    drawingNo: form.drawingNo.trim(),
    enquiryRef: form.enquiryRef.trim(),
    qty: qty(form.qty),
    requiredDate: form.requiredDate,
    attachments: form.attachments || [],
    items: form.items.map((it) => ({
      lineId: it.lineId,
      itemId: it.inventoryItemId || it.itemId || '',
      inventoryItemId: it.inventoryItemId || it.itemId || '',
      itemPartNo: String(it.itemPartNo || it.itemCode || '').trim(),
      materialDescription: String(it.materialDescription || it.description || it.itemName || '').trim(),
      sourceSalesOrderRef: String(it.sourceSalesOrderRef || it.source_sales_order_ref || '').trim(),
      sourceSalesOrderLineId: String(it.sourceSalesOrderLineId || it.source_sales_order_line_id || '').trim(),
      itemName: String(it.materialDescription || it.description || it.itemName || '').trim(),
      itemCode: String(it.itemCode || it.itemPartNo || '').trim(),
      description: String(it.materialDescription || it.description || it.itemName || '').trim(),
      specification: it.specification,
      ...(form.purchaseType === 'PROJECT_PO' ? { hsnCode: String(it.hsnCode || '').trim() } : {}),
      size: it.size,
      purpose: it.purpose,
      quantity: qty(it.quantity),
      unit: it.unit,
      requiredDate: it.requiredDate,
      remarks: it.remarks
    }))
  });

  const openCreate = () => {
    if (!canManage) return denyManage();
    setForm(blankForm());
    setEditingNo(null);
    setMode('form');
    setMessage(null);
  };

  const openEdit = (no, record = findRequirement(no)) => {
    if (!canManage) return denyManage();
    const rec = record;
    if (!rec) return;
    setForm({
      projectId: rec.projectId || '',
      purchaseType: rec.purchaseType || 'REGULAR_PO',
      soNumber: rec.soNumber || '',
      jobCardNumber: rec.jobCardNumber || '',
      customer: rec.customer || '',
      partName: rec.partName || '',
      productionJob: rec.productionJob || '',
      drawingNo: rec.drawingNo || '',
      enquiryRef: rec.enquiryRef || '',
      qty: rec.qty === undefined || rec.qty === null ? '' : String(rec.qty),
      requiredDate: rec.requiredDate || '',
      attachments: rec.attachments || [],
      items: (rec.items || []).map((it) => {
        const itemPartNo =
          it.itemPartNo || it.item_part_no || it.itemCode || it.item_code || it.materialCode || it.itemName || it.materialName || '';
        const materialDescription =
          it.materialDescription || it.material_description || it.description || it.itemName || it.materialName || '';
        return {
          ...it,
          itemPartNo,
          materialDescription,
          itemCode: it.itemCode || it.item_code || it.materialCode || itemPartNo,
          inventoryItemId: it.inventoryItemId || it.inventory_item_id || it.itemId || '',
          itemId: it.inventoryItemId || it.inventory_item_id || it.itemId || '',
          sourceSalesOrderRef: it.sourceSalesOrderRef || it.source_sales_order_ref || '',
          sourceSalesOrderLineId: it.sourceSalesOrderLineId || it.source_sales_order_line_id || '',
          hsnCode: it.hsnCode || it.hsn_code || '',
          itemName: materialDescription,
          description: materialDescription,
          quantity: String(it.quantity ?? it.requiredQty ?? it.required_qty ?? ''),
          fromSaved: true
        };
      })
    });
    setEditingNo(no);
    setMode('form');
    setMessage(null);
    /* never re-attach the enquiry drawing silently when reopening a saved
       record — the copy is already on it, or the user removed it */
  };

  const openView = (no) => {
    setViewNo(no);
    setMode('view');
    setMessage(null);
  };

  const handleSave = async (thenSubmit = false) => {
    if (!canManage) return denyManage();
    const err = validate();
    if (err) {
      flash('err', err);
      return;
    }
    try {
      let rec;
      if (editingNo) {
        const current = findRequirement(editingNo);
        const originalStatus = current?.status;
        rec = (await updateRequirementApi(editingNo, Number(current?.version) || 1, payload())).record;
        // When editing a previously submitted requirement (not DRAFT), re-submit it
        // so the status becomes Pending Review and it appears in the Purchase queue again.
        // DRAFT requirements are saved as-is without auto-submit.
        if (!thenSubmit && originalStatus && originalStatus !== REQUIREMENT_STATUS.DRAFT) {
          await requirementAction(editingNo, 'submit', Number(rec.version) || 1);
          await refresh();
          flash('ok', `Item Requirement ${rec.requirementNumber} updated and submitted to Purchase.`);
          setMode('list');
          setEditingNo(null);
          return;
        }
      } else {
        rec = (await createRequirementApi(payload(), newCreateToken())).record;
      }
      if (thenSubmit) {
        await requirementAction(rec.requirementNumber, 'submit', Number(rec.version) || 1);
      }
      await refresh();
      flash('ok', `Item Requirement ${rec.requirementNumber} ${thenSubmit ? 'submitted to Store' : 'saved as draft'}.`);
      setMode('list');
      setEditingNo(null);
    } catch (e) {
      flash('err', e.message || 'Could not save the item requirement.');
    }
  };

  const handleSubmitOnly = async () => {
    if (!editingNo) {
      await handleSave(true);
      return;
    }
    try {
      const err = validate();
      if (err) {
        flash('err', err);
        return;
      }
      const current = findRequirement(editingNo);
      const saved = (await updateRequirementApi(editingNo, Number(current?.version) || 1, payload())).record;
      await requirementAction(editingNo, 'submit', Number(saved.version) || 1);
      await refresh();
      flash('ok', `Item Requirement ${editingNo} submitted to Store.`);
      setMode('list');
      setEditingNo(null);
    } catch (e) {
      flash('err', e.message || 'Could not submit the item requirement.');
    }
  };

  const handleDelete = async (no) => {
    if (!canManage) return denyManage();
    if (!isAdmin()) return flash('err', 'Only an Admin can delete an Item Requirement.');
    const rec = findRequirement(no);
    if (!rec) return;
    if (rec.status === REQUIREMENT_STATUS.COMPLETED) {
      flash('err', `${no} is Completed and cannot be deleted.`);
      return;
    }
    const editable = isRequirementEditable(rec);
    const linkedIndent = (rec.indentNumbers || [])[0];
    if (!editable && linkedIndent) {
      flash('err', `Cannot delete ${no} - Purchase Indent ${linkedIndent} was raised from it.`);
      return;
    }
    const confirmMsg = editable
      ? `Delete ${no}? This cannot be undone.`
      : `${no} is "${rec.status}".\n\nThe requirement will be cancelled and then deleted.\n\nContinue?`;
    if (!window.confirm(confirmMsg)) return;
    const reason = window.prompt(`Reason for deleting ${no}:`)?.trim();
    if (!reason) return;
    try {
      let version = Number(rec.version) || 1;
      if (!editable) {
        const cancelled = await requirementAction(no, 'cancel', version, { reason: 'Cancelled before deletion' });
        version = Number(cancelled.record.version) || version + 1;
      }
      await deleteRequirementApi(no, version, reason);
      await refresh();
      flash('ok', `Item Requirement ${no} deleted.`);
      setMode('list');
    } catch (e) {
      flash('err', e.message || 'Could not delete the item requirement.');
      await refresh();
    }
  };

  const handleEditClick = async (no, sourceRecord = null) => {
    if (!canManage) return denyManage();
    const rec = sourceRecord || findRequirement(no);
    if (!rec) return;
    if (isRequirementEditable(rec)) {
      openEdit(no, rec);
      return;
    }
    if (rec.status === REQUIREMENT_STATUS.COMPLETED) {
      flash('err', `${no} is Completed and cannot be edited.`);
      return;
    }
    // For requirements already submitted (PENDING_REVIEW or higher), allow
    // direct editing without cancelling. The status will be reset to Pending
    // Review after saving, so the requirement remains visible in the Purchase queue.
    if (rec.status === REQUIREMENT_STATUS.PENDING_REVIEW) {
      openEdit(no, rec);
      return;
    }
    // For other non-editable statuses, show the cancel confirmation
    // (existing behaviour for DRAFT/CANCELLED is handled by isRequirementEditable above).
    const ok = window.confirm(
      `${no} is "${rec.status}".\n\nEditing will cancel this requirement and re-open it as a Draft, so Store must review it again.\n\nContinue?`
    );
    if (!ok) return;
    try {
      const cancelled = await requirementAction(no, 'cancel', Number(rec.version) || 1, { reason: 'Editing started - re-opened for revision' });
      await refresh();
      openEdit(no, cancelled.record || rec);
    } catch (e) {
      flash('err', e.message || 'Could not re-open the item requirement.');
    }
  };

  const handleSubmit = async (no) => {
    try {
      const rec = findRequirement(no);
      await requirementAction(no, 'submit', Number(rec?.version) || 1);
      await refresh();
      flash('ok', `Item Requirement ${no} submitted to Store.`);
      setMode('list');
    } catch (e) {
      flash('err', e.message || 'Could not submit the item requirement.');
    }
  };

  const handleCancelRequirement = async (no) => {
    if (!isAdmin()) return;
    const reason = window.prompt(`Reason for cancelling Item Requirement ${no}:`)?.trim();
    if (!reason) return;
    try {
      const rec = findRequirement(no);
      await requirementAction(no, 'cancel', Number(rec?.version) || 1, { reason });
      await refresh();
      flash('ok', `Item Requirement ${no} cancelled.`);
    } catch (e) {
      flash('err', e.message || 'Could not cancel the item requirement.');
    }
  };

  const messageBox = message && (
    <div
      style={{
        padding: '10px 14px',
        borderRadius: '8px',
        marginBottom: '16px',
        fontWeight: 600,
        background: message.type === 'ok' ? '#dcfce7' : '#fee2e2',
        color: message.type === 'ok' ? '#166534' : '#b91c1c'
      }}
    >
      {message.text}
    </div>
  );

  const statusBanner = (
    <>
      {loading && <div role="status" aria-label="Loading" style={{ marginBottom: '12px' }}><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></div>}
      {loadError && <div className="form-error" style={{ marginBottom: '12px' }}>{loadError}</div>}
      {inventoryError && <div className="form-error" role="alert" style={{ marginBottom: '12px' }}>Inventory not loaded. {inventoryError}</div>}
    </>
  );

  /* --------------------------------- form view --------------------------------- */
  if (mode === 'form') {
    return (
      <section className="page-section">
        <div className="page-header">
          <div>
            <h1 className="page-title">
              {editingNo ? `Edit Item Requirement ${editingNo}` : 'New Item Requirement (Required Item List)'}
            </h1>
          </div>
          <div className="header-actions">
            <NotificationsPanel />
            <button className="button-secondary" onClick={() => { discardUnsavedAttachments(); setMode('list'); setMessage(null); }}>
              ← Back
            </button>
          </div>
        </div>

        {messageBox}
        {statusBanner}

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Requirement Details</h3>
            <span className={badgeClass(REQUIREMENT_STATUS.DRAFT)}>Draft</span>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label>Project ID *</label>
              <input
                type="text"
                value={form.projectId}
                onChange={(e) => handleProjectIdChange(e.target.value)}
                placeholder="e.g. PRJ-2026-001"
              />
            </div>
            <div className="field-group">
              <label>Purchase Type *</label>
              <select
                required
                value={form.purchaseType}
                onChange={(e) => setField('purchaseType', e.target.value)}
              >
                <option value="">— Select Purchase Type —</option>
                <option value="REGULAR_PO">Regular PO</option>
                <option value="PROJECT_PO">Project PO</option>
              </select>
            </div>
            <div className="field-group">
              <label>Sales Order Ref</label>
              <select value={form.soNumber} onChange={(e) => void handleSOChange(e.target.value)} disabled={salesOrdersLoading || salesOrderItemsLoading}>
                <option value="">— Select Sales Order —</option>
                {salesOrders.map((so) => (
                  <option key={so.reference} value={so.reference}>
                    {so.reference} — {so.company}
                  </option>
                ))}
              </select>
              {salesOrderItemsLoading && <p role="status" aria-label="Loading"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(300px, 85%)' }} aria-hidden="true" /></p>}
              {salesOrderError && <p className="form-error" role="alert">{salesOrderError}</p>}
            </div>
            <div className="field-group">
              <label>Customer</label>
              <input type="text" value={form.customer} onChange={(e) => setField('customer', e.target.value)} />
            </div>
            <div className="field-group">
              <label>Enquiry Ref</label>
              <input
                type="text"
                value={form.enquiryRef}
                readOnly
                placeholder="Auto-filled from Sales Order"
                style={{ background: '#f1f5f9', cursor: 'default' }}
              />
            </div>
            <div className="field-group">
              <label>
                Drawing No <span style={{ color: '#64748b', fontWeight: 400 }}>(from enquiry)</span>
                {drawingOptions.length > 1 && (
                  <span style={{ color: '#2563eb', fontWeight: 500 }}> · pick one</span>
                )}
              </label>
              {drawingOptions.length > 1 ? (
                <select
                  value={form.drawingNo}
                  onChange={(e) => handleDrawingChange(e.target.value)}
                  title="Choose which drawing of this project the requirement is for"
                >
                  <option value="">Select drawing</option>
                  {drawingOptions.map((dn) => (
                    <option key={dn} value={dn}>
                      {dn}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={form.drawingNo}
                  readOnly
                  placeholder="Auto-filled from enquiry"
                  style={{ background: '#f1f5f9', cursor: 'default' }}
                />
              )}
            </div>
            <div className="field-group">
              <label>Qty <span style={{ color: '#64748b', fontWeight: 400 }}>(from enquiry)</span></label>
              <input
                type="text"
                value={form.qty}
                readOnly
                placeholder="Auto-filled from enquiry"
                style={{ background: '#f1f5f9', cursor: 'default' }}
              />
            </div>
            <div className="field-group">
              <label>Required Date</label>
              <input
                type="date"
                value={form.requiredDate}
                onChange={(e) => setField('requiredDate', e.target.value)}
              />
            </div>
            <div className="field-group" style={{ gridColumn: '1 / -1' }}>
              <label>Attachment</label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                <label
                  className="button-small button-secondary"
                  style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                  title="Attach enquiry PDF / drawing / supporting file"
                >
                  📎 Upload File
                  <input
                    type="file"
                    multiple
                    accept=".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx,.csv"
                    style={{ display: 'none' }}
                    onChange={handleAttachmentUpload}
                  />
                </label>
                {(form.attachments || []).map((d) => (
                  <span key={d.id} className="status-badge st-attached" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <button
                      type="button"
                      onClick={() => openWorkflowDocument(d)}
                      title="Open attachment"
                      style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}
                    >
                      {d.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => removeAttachment(d.id)}
                      title="Remove attachment"
                      style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', fontWeight: 700 }}
                    >
                      ✕
                    </button>
                  </span>
                ))}
                {!(form.attachments || []).length && (
                  <span className="muted-text" style={{ fontSize: '11.5px' }}>No file attached</span>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Required Items ({form.items.length})</h3>
            <button className="button-small button-secondary" onClick={addLine}>+ Add Material</button>
          </div>
          <div className="history-table-wrapper">
            <table className="history-table item-req-table">
              <thead>
                <tr>
                  <th style={{ width: '68px' }}>SL.No</th>
                  <th>Item / Part No. *</th>
                  <th>Material Description</th>
                  <th style={{ width: '90px' }}>Qty *</th>
                  <th style={{ width: '110px' }}>Unit</th>
                  {form.purchaseType === 'PROJECT_PO'
                    ? <th style={{ width: '130px' }}>HSN Code</th>
                    : <th style={{ width: '130px' }}>Grade / Spec</th>}
                  <th style={{ width: '130px' }}>Size</th>
                  <th style={{ width: '130px' }}>Purpose</th>
                  <th style={{ width: '90px' }}>Action (Remove)</th>
                </tr>
              </thead>
              <tbody>
                {form.items.map((it, idx) => {
                  return (
                  <tr key={it.lineId || `new-${idx}`}>
                    <td style={{ textAlign: 'center', color: '#94a3b8', fontWeight: 600 }}>{idx + 1}</td>
                    <td>
                      <ProductionRequirementPartNumberInput
                        value={it.itemPartNo || ''}
                        onChange={(value) => setForm((current) => ({
                          ...current,
                          items: current.items.map((line, lineIndex) => lineIndex === idx
                            ? { ...line, itemPartNo: value, itemCode: value, itemId: '', inventoryItemId: '' }
                            : line)
                        }))}
                        onSelect={(selected) => setForm((current) => ({
                          ...current,
                          items: current.items.map((line, lineIndex) => lineIndex === idx
                            ? { ...line, ...selected }
                            : line)
                        }))}
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        className="action-select form-input"
                        value={it.materialDescription || ''}
                        placeholder="Enter material description"
                        onChange={(e) => setLine(idx, 'materialDescription', e.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min="0"
                        step={DECIMAL_QUANTITY_UNITS.has(String(it.unit || '').trim().toLowerCase()) ? 'any' : '1'}
                        className="action-select form-input"
                        value={it.quantity}
                        onChange={(e) => setLine(idx, 'quantity', e.target.value)}
                      />
                    </td>
                    <td>
                      <select
                        className="action-select form-input"
                        value={it.unit}
                        onChange={(e) => setLine(idx, 'unit', e.target.value)}
                      >
                        {!it.unit && <option value="">— Unit —</option>}
                        {it.unit && !UNIT_OPTIONS.includes(it.unit) && (
                          <option value={it.unit}>{it.unit}</option>
                        )}
                        {UNIT_OPTIONS.map((u) => (
                          <option key={u} value={u}>{u}</option>
                        ))}
                      </select>
                    </td>
                    {form.purchaseType === 'PROJECT_PO' ? (
                      <td>
                        <input
                          type="text"
                          className="action-select form-input"
                          value={it.hsnCode || ''}
                          maxLength={32}
                          placeholder="Enter HSN Code"
                          onChange={(e) => setLine(idx, 'hsnCode', e.target.value)}
                        />
                      </td>
                    ) : (
                      <td>
                        <input
                          type="text"
                          className="action-select form-input"
                          value={it.specification}
                          placeholder="e.g. EN8"
                          onChange={(e) => setLine(idx, 'specification', e.target.value)}
                        />
                      </td>
                    )}
                    <td>
                      <input
                        type="text"
                        className="action-select form-input"
                        value={it.size}
                        placeholder="e.g. 50mm dia"
                        onChange={(e) => setLine(idx, 'size', e.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        type="text"
                        className="action-select form-input"
                        value={it.purpose}
                        placeholder="e.g. Main body"
                        onChange={(e) => setLine(idx, 'purpose', e.target.value)}
                      />
                    </td>
                    <td>
                      <button
                        className="button-small button-secondary"
                        onClick={() => removeLine(idx)}
                        title="Remove item"
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="form-actions" style={{ justifyContent: 'flex-start', marginTop: '14px' }}>
            <button className="button-primary" onClick={() => handleSave(false)} disabled={salesOrderItemsLoading}>
              {editingNo ? 'Save Changes' : 'Save Draft'}
            </button>
            <button className="button-primary" onClick={handleSubmitOnly} disabled={salesOrderItemsLoading}>
              {form.purchaseType === 'PROJECT_PO' ? 'Submit to Purchase' : 'Submit to Store'}
            </button>
            <button
              className="button-secondary"
              onClick={() => { discardUnsavedAttachments(); setMode('list'); setMessage(null); }}
            >
              Cancel
            </button>
          </div>
        </div>
      </section>
    );
  }

  /* --------------------------------- view --------------------------------- */
  if (mode === 'view') {
    if (!requirement) {
      setMode('list');
      return null;
    }
    const inventoryReady = !inventoryLoading && !inventoryError;
    const lines = inventoryReady ? computeRequirementLines(requirement) : [];
    const indents = getRequirementIndents(requirement.requirementNumber);
    const isDraft = requirement.status === REQUIREMENT_STATUS.DRAFT;
    const shortage = lines.filter((l) => l.shortageQty > 0).length;

    return (
      <section className="page-section">
        <div className="page-header">
          <div>
            <h1 className="page-title">Item Requirement {requirement.requirementNumber}</h1>
            <p className="page-description">
              Project {requirement.projectId}
              {requirement.productionJob ? ` · Production Job: ${requirement.productionJob}` : ''} ·{' '}
              {requirement.items?.length || 0} item(s)
            </p>
          </div>
          <div className="header-actions">
            <NotificationsPanel />
            {canManage && requirement.status !== REQUIREMENT_STATUS.COMPLETED && (
              <button className="button-primary" onClick={() => handleEditClick(requirement.requirementNumber)}>
                Edit
              </button>
            )}
            {isDraft && (
              <button
                className="button-primary"
                onClick={() => handleSubmit(requirement.requirementNumber)}
              >
                {requirement.purchaseType === 'PROJECT_PO' ? 'Submit to Purchase' : 'Submit to Store'}
              </button>
            )}
            <button className="button-secondary" onClick={() => { setMode('list'); setMessage(null); }}>
              ← Back
            </button>
          </div>
        </div>

        {messageBox}
        {statusBanner}
        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Requirement Details</h3>
            <span className={badgeClass(requirement.status)}>{requirement.status}</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
            <div><strong>Requirement No:</strong> {requirement.requirementNumber}</div>
            <div><strong>Created:</strong> {requirement.requirementDate} by {requirement.createdBy}</div>
            <div><strong>Project ID:</strong> {requirement.projectId || '—'}</div>
            <div><strong>Purchase Type:</strong> <span className={badgeClass(requirement.purchaseType)}>{purchaseTypeLabel(requirement.purchaseType)}</span></div>
            <div><strong>Sales Order:</strong> {requirement.soNumber || '—'}</div>
            <div><strong>Customer:</strong> {requirement.customer || '—'}</div>
            <div>
              <strong>Drawing No:</strong> {requirement.drawingNo || '—'}
              {requirement.projectId && requirement.drawingNo && (
                <>
                  {' '}
                  <button
                    type="button"
                    className="button-small"
                    style={{ color: '#1d4ed8' }}
                    title="Open the enquiry drawing PDF for this Project ID"
                    onClick={() => openDrawing(requirement.projectId, requirement.drawingNo)}
                  >
                    ⧉ View drawing
                  </button>
                </>
              )}
            </div>
            <div><strong>Qty:</strong> {requirement.qty || '—'}</div>
            <div><strong>Part / Product:</strong> {requirement.partName || '—'}</div>
            <div><strong>Required Date:</strong> {requirement.requiredDate || '—'}</div>
            <div><strong>Submitted At:</strong> {requirement.submittedAt || '—'}</div>
            <div>
              <strong>{requirement.purchaseType === 'PROJECT_PO' ? 'Purchase Workflow:' : 'Store Review:'}</strong>{' '}
              {requirement.purchaseType === 'PROJECT_PO'
                ? (requirement.projectPurchaseWorkflow?.status || 'Awaiting Purchase review')
                : requirement.storeReview
                  ? `${requirement.storeReview.reviewedBy} · ${requirement.storeReview.reviewedAt}`
                  : 'Pending'}
            </div>
            {(requirement.attachments || []).length > 0 && (
              <div style={{ gridColumn: '1 / -1', display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                <strong>Attachments:</strong>
                {requirement.attachments.map((d) => (
                  <span key={d.id} className="status-badge st-attached">
                    <button
                      type="button"
                      onClick={() => openWorkflowDocument(d)}
                      title="Open attachment"
                      style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}
                    >
                      {d.name}
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
          {requirement.storeReview?.remarks && (
            <p style={{ marginTop: '10px' }}>
              <strong>Store remarks:</strong> {requirement.storeReview.remarks}
            </p>
          )}
        </div>

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">
              Required Items ({lines.length}{shortage > 0 ? ` · ${shortage} with shortage` : ''})
            </h3>
            <span className={badgeClass(inventoryReady ? (shortage > 0 ? 'Shortage' : 'Available') : 'Pending')}>
              {inventoryLoading ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : inventoryError ? 'Inventory not loaded' : shortage > 0 ? `${shortage} item(s) in shortage` : 'Availability to be checked'}
            </span>
          </div>
          {inventoryLoading ? <p className="muted-text"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p> : inventoryError ? null : <div className="history-table-wrapper">
            <table className="history-table">
              <thead>
                <tr>
                  <th>SL.No</th>
                  <th>Material</th>
                  {requirement.purchaseType === 'PROJECT_PO' ? <th>HSN Code</th> : <th>Grade / Spec</th>}
                  <th>Size</th>
                  <th>Purpose</th>
                  <th>Qty</th>
                  <th>Unit</th>
                  <th>Stock</th>
                  <th>Available</th>
                  <th>Shortage</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.lineId}>
                    <td>{l.lineNo}</td>
                    <td>
                      <strong>{l.itemName}</strong>
                      {!l.inventoryMatched && <span className={badgeClass('Not In Stock')}>Not in inventory</span>}
                    </td>
                    <td>{requirement.purchaseType === 'PROJECT_PO' ? (l.hsnCode || '—') : (l.specification || '—')}</td>
                    <td>{l.size || '—'}</td>
                    <td>{l.purpose || '—'}</td>
                    <td>{qty(l.requiredQty)}</td>
                    <td>{l.unit}</td>
                    <td>{l.inventoryMatched ? qty(l.currentStock) : '—'}</td>
                    <td style={{ color: '#166534', fontWeight: 700 }}>{qty(l.availableQty)}</td>
                    <td style={{ color: l.shortageQty > 0 ? '#b91c1c' : '#166534', fontWeight: 700 }}>
                      {qty(l.shortageQty)}
                    </td>
                    <td><span className={badgeClass(l.lineStatus)}>{l.lineStatus}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </div>

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">Linked Purchase Indents ({indents.length})</h3>
          </div>
          {indents.length === 0 ? (
            <p className="muted-text">No Purchase Indent raised yet — Store raises indents for shortages.</p>
          ) : (
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr>
                    <th>Indent No</th>
                    <th>Date</th>
                    <th>Materials</th>
                    <th>Purchase Qty</th>
                    <th>Status</th>
                    <th>PO</th>
                  </tr>
                </thead>
                <tbody>
                  {indents.map((i) => (
                    <tr key={i.indentNumber}>
                      <td><strong>{i.indentNumber}</strong></td>
                      <td>{i.indentDate}</td>
                      <td>{i.items}</td>
                      <td>{i.purchaseQty}</td>
                      <td><span className={badgeClass(i.status)}>{i.status}</span></td>
                      <td>{i.poNumber || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="content-block">
          <div className="block-header">
            <h3 className="block-title">History</h3>
          </div>
          <div className="history-table-wrapper">
            <table className="history-table">
              <thead>
                <tr>
                  <th>Action</th>
                  <th>Details</th>
                  <th>By</th>
                  <th>At</th>
                </tr>
              </thead>
              <tbody>
                {(requirement.history || []).map((h, idx) => (
                  <tr key={`${h.at}-${idx}`}>
                    <td><strong>{h.action}</strong></td>
                    <td>{h.details || '—'}</td>
                    <td>{h.name || '—'}</td>
                    <td>{h.at || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {requirement.status !== REQUIREMENT_STATUS.COMPLETED && (
            <div className="form-actions" style={{ justifyContent: 'flex-start', marginTop: '14px' }}>
              {isAdmin() && requirement.status !== REQUIREMENT_STATUS.CANCELLED && (
                <button
                  className="button-secondary"
                  onClick={() => handleCancelRequirement(requirement.requirementNumber)}
                >
                  Cancel Requirement
                </button>
              )}
              {isAdmin() && <DeleteIconButton
                className="button-secondary"
                style={{ color: '#dc2626', borderColor: '#fca5a5' }}
                onClick={() => handleDelete(requirement.requirementNumber)}
               />}
            </div>
          )}
        </div>
      </section>
    );
  }

  /* --------------------------------- list --------------------------------- */
  return (
    <section className="page-section">
      <div className="page-header">
        <div>
          <h1 className="page-title">Item Requirements</h1>
        </div>
        <div className="header-actions">
          <NotificationsPanel />
          {canManage && (
            <button className="button-primary" onClick={openCreate}>+ New Item Requirement</button>
          )}
        </div>
      </div>

      {messageBox}
      {statusBanner}

      <div className="content-block">
        <div className="block-header">
          <h3 className="block-title">Requirements ({filtered.length})</h3>
        </div>
        <div className="list-filters">
          <input
            type="text"
            className="action-select form-input search-input"
            placeholder="Search requirement / project / production job..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="action-select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="All">All Statuses</option>
            {Object.values(REQUIREMENT_STATUS).map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </div>

        <div className="history-table-wrapper">
          <table className="history-table">
            <thead>
              <tr>
                <th>Req No</th>
                <th>Date</th>
                <th>Project ID</th>
                <th>Production Job</th>
                <th>Sales Order</th>
                <th>Purchase Type</th>
                <th>Items</th>
                <th>Store Review</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan="10" className="no-history-row">
                    No item requirements yet. Create one with “+ New Item Requirement”.
                  </td>
                </tr>
              ) : (
                filtered.map((r) => (
                  <tr key={r.requirementNumber}>
                    <td><strong>{r.requirementNumber}</strong></td>
                    <td>{r.requirementDate}</td>
                    <td>{r.projectId || '—'}</td>
                    <td>{r.productionJob || '—'}</td>
                    <td>{r.soNumber || '—'}</td>
                    <td><span className={badgeClass(r.purchaseType)}>{purchaseTypeLabel(r.purchaseType)}</span></td>
                    <td>{r.items?.length || 0}</td>
                    <td>
                      <span className={badgeClass(r.storeReview ? 'Reviewed' : 'Pending')}>
                        {r.storeReview ? `Reviewed ${r.storeReview.reviewedAt}` : 'Not Reviewed'}
                      </span>
                    </td>
                    <td><span className={badgeClass(r.status)}>{r.status}</span></td>
                    <td>
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <button className="button-small button-secondary" onClick={() => openView(r.requirementNumber)}>
                          View
                        </button>
                        {canManage && (
                          <button className="button-small button-secondary" onClick={() => handleEditClick(r.requirementNumber)}>
                            Edit
                          </button>
                        )}
                        {canManage && isAdmin() && (
                          <DeleteIconButton
                            className="button-small button-secondary"
                            style={{ color: '#dc2626', borderColor: '#fca5a5' }}
                            onClick={() => handleDelete(r.requirementNumber)}
                           />
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
};

export default ProductionItemRequirementsPage;

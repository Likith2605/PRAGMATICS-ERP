import React, { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { NEUTRAL_LOGO_DATA_URI as defaultLogoUrl } from '../utils/companyBranding.js';
import { useCompanyBranding } from '../utils/companyBranding.js';
import { isAdmin } from '../utils/auth.js';
import { hasPermission } from '../utils/permissions.js';
import {
  getAllVendorQuotations,
  dateOnly
} from '../utils/storeService.js';
import {
  getIndents,
  INDENT_STATUS
} from '../utils/workflowService.js';
import VendorMasterAutocomplete from '../components/VendorMasterAutocomplete.jsx';
import RecordSearchBar from '../components/RecordSearchBar.jsx';
import { filterMaterialRecords } from '../utils/historySearch.js';
import { hasPendingEnquiryVendor } from '../utils/vendorQuotationVendor.js';
import { getIndentReferenceDetails } from '../utils/indentReferenceDetails.js';
import { createProcurementRecord, createVendorEnquiriesFromIndent, deleteProcurementRecord, getProcurementRecord, listProcurementRecords, reserveProcurementNumber, searchVendorEnquiryVendors, updateProcurementRecord } from '../services/procurementIntakeApi.js';
import { listPurchaseRequestsApi } from '../services/purchaseRequestApi.js';

const STATUS_COLORS = {
  Draft: { bg: '#f1f5f9', color: '#475569' },
  Invited: { bg: '#f1f5f9', color: '#475569' },
  Sent: { bg: '#eff6ff', color: '#1d4ed8' },
  'Quotations Received': { bg: '#f0fdf4', color: '#166534' },
  Closed: { bg: '#f8fafc', color: '#6b7280' },
  Cancelled: { bg: '#fef2f2', color: '#991b1b' }
};

const StatusBadge = ({ status }) => {
  const c = STATUS_COLORS[status] || STATUS_COLORS.Draft;
  return (
    <span className="status-badge" style={{ background: c.bg, color: c.color }}>
      {status}
    </span>
  );
};

const toQuotationEnquiry = (enq) => ({
  ...enq,
  vendors: enq.vendors || [],
  items: (enq.items || []).map((it) => ({
    materialId: it.materialId || '',
    materialName: it.materialName || '',
    unit: it.unit || 'Nos',
    requiredQty: Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
    shortageQty: Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
    allocatedQty: Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
    sourceLineNumber: it.sourceLineNumber,
    materialCode: it.materialCode || '',
    description: it.description || '',
    specification: it.specification || ''
  }))
});

const createVendorDraft = () => ({
  clientId: crypto.randomUUID(),
  vendorId: '',
  name: '',
  contact: '',
  email: '',
  phone: '',
  termsOverride: '',
  remarks: ''
});

const createAllocationDraft = () => ({ id: crypto.randomUUID(), vendorKey: '', quantity: '' });

const sameIndentItem = (left, right) => {
  const leftCode = String(left?.materialCode || left?.itemCode || '').trim().toLowerCase();
  const rightCode = String(right?.materialCode || right?.itemCode || '').trim().toLowerCase();
  if (leftCode && rightCode) return leftCode === rightCode;
  const leftName = String(left?.materialName || left?.partName || '').trim().toLowerCase();
  const rightName = String(right?.materialName || right?.partName || '').trim().toLowerCase();
  return Boolean(leftName && rightName && leftName === rightName);
};

const findIndentItemIndex = (sourceItems, item, fallbackIndex) => {
  const explicitLine = Number(item?.sourceLineNumber || item?.indentLineNumber || 0);
  let sourceIndex = Number.isInteger(explicitLine) ? sourceItems.findIndex((source, index) =>
    index + 1 === explicitLine && sameIndentItem(source, item)
  ) : -1;
  if (sourceIndex < 0 && sourceItems[fallbackIndex] && sameIndentItem(sourceItems[fallbackIndex], item)) {
    sourceIndex = fallbackIndex;
  }
  if (sourceIndex < 0) {
    const matches = sourceItems.map((source, index) => ({ source, index }))
      .filter(({ source }) => sameIndentItem(source, item));
    if (matches.length === 1) sourceIndex = matches[0].index;
  }
  return sourceIndex;
};

const priorIndentAllocations = (indent, enquiries) => {
  const sourceItems = indent.items || [];
  const totals = new Array(sourceItems.length).fill(0);
  let unmapped = false;
  for (const enquiry of enquiries.filter((row) => row.indentNumber === indent.indentNumber && row.status !== 'Cancelled')) {
    const lines = Array.isArray(enquiry.items) ? enquiry.items : [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const quantity = [line.allocatedQty, line.shortageQty, line.requiredQty, line.purchaseQty]
        .map(Number)
        .find((value) => Number.isFinite(value) && value > 0) || 0;
      if (!quantity) continue;
      const sourceIndex = findIndentItemIndex(sourceItems, line, index);
      if (sourceIndex < 0) unmapped = true;
      else totals[sourceIndex] += quantity;
    }
  }
  return { totals, unmapped };
};

const VendorEnquiryPage = () => {
  const { logoUrl, companyName: brandName, company: brandCompany } = useCompanyBranding(defaultLogoUrl);
  const navigate = useNavigate();
  const location = useLocation();
  const canCreate = hasPermission('vendor_enquiry.create');

  const [enquiries, setEnquiries] = useState([]);
  const [approvedPRs, setApprovedPRs] = useState([]);
  const [view, setView] = useState('list');
  const [selectedPR, setSelectedPR] = useState(null);
  const [editingEnquiry, setEditingEnquiry] = useState(null);
  const [vendors, setVendors] = useState([createVendorDraft()]);
  const [remarks, setRemarks] = useState('');
  const [batchToken, setBatchToken] = useState(() => `vendor-enquiry-batch:${crypto.randomUUID()}`);
  const [validUntil, setValidUntil] = useState(() =>
    new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10)
  );
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('All');
  const [enquirySearch, setEnquirySearch] = useState('');
  const [prPickerOpen, setPrPickerOpen] = useState(false);
  // Purchase Indents awaiting a vendor enquiry (raw-material procurement chain)
  const [openIndents, setOpenIndents] = useState([]);
  // Shared by Store but not yet approved by the Admin — enquiry cannot start.
  const [awaitingApproval, setAwaitingApproval] = useState([]);
  const [allocationReviewIndents, setAllocationReviewIndents] = useState([]);

  // Load once on mount. Writing enquiries here while also depending on
  // [enquiries] retriggered this effect forever (fresh array each run),
  // which starved React's route transition and froze navigation away from
  // this page (the + VQ click changed the URL but never re-rendered).
  useEffect(() => {
    let active = true;
    Promise.all([listProcurementRecords('vendorEnquiry'), listProcurementRecords('purchaseIndent'), listProcurementRecords('vendorQuotation'), listPurchaseRequestsApi()])
      .then(([records, , , purchaseRequests]) => { if (active) { setApprovedPRs(purchaseRequests.filter((p) => p.status === 'Approved')); setEnquiries(records); } })
      .catch((error) => { if (active) alert(`Vendor Enquiries could not be loaded from PostgreSQL: ${error.message}`); });
    return () => { active = false; };
  }, []);

  // Refresh from PostgreSQL when Purchase opens this page and when the tab
  // regains focus, so an Admin approval made in another session is visible.
  useEffect(() => {
    let active = true;
    const refreshIndents = async () => {
      try {
        const latest = await listProcurementRecords('purchaseIndent');
        if (!active) return;
        if (Array.isArray(latest)) localStorage.setItem('purchaseIndents', JSON.stringify(latest));
      } catch (error) {
        if (active) alert(`Purchase Indents could not be refreshed from PostgreSQL: ${error.message}`);
        return;
      }
      if (!active) return;
      try {
        const purchaseRequests = await listPurchaseRequestsApi();
        if (active) setApprovedPRs(purchaseRequests.filter((request) => request.status === 'Approved'));
      } catch (error) {
        if (active) alert(`Purchase Requests could not be refreshed from PostgreSQL: ${error.message}`);
      }
      if (!active) return;
      try {
        const indents = getIndents();
        const candidates = indents.filter((i) =>
          i.sourceType !== 'storeDirect' &&
          [INDENT_STATUS.SUBMITTED, INDENT_STATUS.UNDER_REVIEW].includes(i.status)
        );
        const withRemaining = candidates.map((indent) => {
          const previous = priorIndentAllocations(indent, enquiries || []);
          const hasRemaining = (indent.items || []).some((item, index) =>
            Number(item.purchaseQty || item.requiredQty || 0) - previous.totals[index] > 0.00005
          );
          return { indent, previous, hasRemaining };
        });
        setOpenIndents(withRemaining
          .filter(({ indent, previous, hasRemaining }) => Boolean(indent.adminApprovedAt) && hasRemaining && !previous.unmapped)
          .map(({ indent }) => indent));
        setAwaitingApproval(withRemaining
          .filter(({ indent, previous, hasRemaining }) => !indent.adminApprovedAt && hasRemaining && !previous.unmapped)
          .map(({ indent }) => indent));
        setAllocationReviewIndents(withRemaining
          .filter(({ previous, hasRemaining }) => hasRemaining && previous.unmapped)
          .map(({ indent }) => indent));
      } catch {
        setOpenIndents([]);
        setAwaitingApproval([]);
        setAllocationReviewIndents([]);
      }
    };
    refreshIndents();
    window.addEventListener('focus', refreshIndents);
    document.addEventListener('visibilitychange', refreshIndents);
    return () => {
      active = false;
      window.removeEventListener('focus', refreshIndents);
      document.removeEventListener('visibilitychange', refreshIndents);
    };
  }, [enquiries]);

  // Deep link from the Purchase Indent screen: /vendor-enquiry?state.purchaseIndent=IND-0001
  useEffect(() => {
    const indentNumber = location.state?.purchaseIndent;
    if (!indentNumber) return;
    const ind = openIndents.find((item) => item.indentNumber === indentNumber);
    if (ind) handleSelectIndent(ind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state, openIndents]);

  useEffect(() => {
    const enquiryNumber = location.state?.editVendorEnquiryNumber;
    if (!enquiryNumber) return undefined;
    let active = true;
    const loadEnquiryForEdit = async () => {
      setBusy(true);
      try {
        const record = await getProcurementRecord('vendorEnquiry', enquiryNumber);
        if (!record.indentNumber) {
          throw new Error('Only Purchase Indent Vendor Enquiries can be edited in this form.');
        }
        const [indent, allEnquiries] = await Promise.all([
          getProcurementRecord('purchaseIndent', record.indentNumber),
          listProcurementRecords('vendorEnquiry')
        ]);
        if (!active) return;
        const sourceItems = Array.isArray(indent.items) ? indent.items : [];
        const allocationBySourceIndex = new Map();
        (record.items || []).forEach((item, index) => {
          const sourceIndex = findIndentItemIndex(sourceItems, item, index);
          if (sourceIndex < 0 || allocationBySourceIndex.has(sourceIndex)) {
            throw new Error('Saved materials cannot be matched safely to the Purchase Indent.');
          }
          allocationBySourceIndex.set(sourceIndex, item);
        });
        const otherAllocations = priorIndentAllocations(
          indent,
          allEnquiries.filter((row) => row.enquiryNumber !== record.enquiryNumber)
        );
        if (otherAllocations.unmapped) {
          throw new Error('Other enquiries contain materials that cannot be matched safely to this Purchase Indent.');
        }

        const savedVendor = record.vendors?.[0] || {};
        const vendorKey = crypto.randomUUID();
        setEnquiries(allEnquiries);
        setEditingEnquiry(record);
        setSelectedPR({
          sourceType: 'purchaseIndent',
          ...getIndentReferenceDetails(indent),
          indentNumber: indent.indentNumber,
          projectId: indent.projectId || '',
          soNumber: indent.soNumber || '',
          customer: indent.customer || '',
          requiredDate: indent.requiredDate || '',
          items: sourceItems.map((item, index) => {
            const requiredQty = Number(item.purchaseQty) || Number(item.requiredQty) || 0;
            const savedAllocation = allocationBySourceIndex.get(index);
            const allocatedQty = Number(savedAllocation?.allocatedQty) ||
              Number(savedAllocation?.shortageQty) ||
              Number(savedAllocation?.requiredQty) || 0;
            return {
              ...item,
              sourceLineNumber: index + 1,
              materialCode: item.materialCode || item.itemCode || '',
              materialName: item.materialName || item.partName || '',
              description: item.description || '',
              drawingNo: item.drawingNo || '',
              hsnSac: item.hsnSac || '',
              requiredQty,
              shortageQty: Number(item.shortageQty) || requiredQty,
              previouslyAllocatedQty: otherAllocations.totals[index],
              remainingQty: Math.max(0, requiredQty - otherAllocations.totals[index]),
              unit: item.unit || 'Nos',
              specification: item.specifications || item.specification || '',
              allocations: savedAllocation
                ? [{ id: crypto.randomUUID(), vendorKey, quantity: String(allocatedQty) }]
                : [{ ...createAllocationDraft(), vendorKey }]
            };
          })
        });
        setVendors([{
          ...createVendorDraft(),
          vendorId: savedVendor.vendorId || record.vendorId || '',
          name: savedVendor.name || savedVendor.vendorName || record.vendorName || '',
          contact: savedVendor.contact || '',
          email: savedVendor.email || '',
          phone: savedVendor.phone || '',
          termsOverride: record.termsAndConditions || '',
          remarks: record.remarks || ''
        }]);
        setRemarks('');
        setValidUntil(record.validUntil || '');
        setView('create');
      } catch (error) {
        if (active) {
          setEditingEnquiry(null);
          setView('list');
          alert(`Vendor Enquiry could not be loaded for editing: ${error.message}`);
        }
      } finally {
        if (active) setBusy(false);
      }
    };
    loadEnquiryForEdit();
    return () => { active = false; };
  }, [location.state]);

  /** Loads a Purchase Indent into the enquiry form, inheriting the full SO/project chain. */
  const handleSelectIndent = (indent) => {
    const previous = priorIndentAllocations(indent, enquiries);
    if (previous.unmapped) {
      alert(`Existing Vendor Enquiries for ${indent.indentNumber} contain materials that cannot be matched safely. Reconcile those enquiries before allocating more.`);
      return;
    }
    const referenceDetails = getIndentReferenceDetails(indent);
    setSelectedPR({
      sourceType: 'purchaseIndent',
      ...referenceDetails,
      indentNumber: indent.indentNumber,
      projectId: indent.projectId || '',
      soNumber: indent.soNumber || '',
      customer: indent.customer || '',
      requiredDate: indent.requiredDate || '',
      items: (indent.items || []).map((it, idx) => {
        const requiredQty = Number(it.purchaseQty) || Number(it.requiredQty) || 0;
        const remainingQty = Math.max(0, requiredQty - previous.totals[idx]);
        return {
        sourceLineNumber: idx + 1,
        materialCode: it.materialCode || '',
        materialName: it.materialName || it.partName || '',
        description: it.description || '',
        drawingNo: it.drawingNo || '',
        hsnSac: it.hsnSac || '',
        requiredQty,
        shortageQty: Number(it.shortageQty) || requiredQty,
        previouslyAllocatedQty: previous.totals[idx],
        remainingQty,
        unit: it.unit || 'Nos',
        specification: it.specifications || it.specification || '',
        allocations: [createAllocationDraft()]
        };
      })
    });
    setEditingEnquiry(null);
    setVendors([createVendorDraft()]);
    setRemarks(`Purchase Indent ${indent.indentNumber}${indent.soNumber ? ` raised against Sales Order ${indent.soNumber}` : '.'}`);
    setBatchToken(`vendor-enquiry-batch:${crypto.randomUUID()}`);
    setView('create');
  };

  const statusFiltered = filter === 'All' ? enquiries : enquiries.filter((e) => e.status === filter);
  const filtered = filterMaterialRecords(statusFiltered, enquirySearch, ['enquiryNumber','indentNumber','prNumber','projectId','customerName','vendorName','date','createdAt','status', (e) => (e.vendors || []).map((v) => typeof v === 'string' ? v : v.name || v.vendorName)]);

  const handleSelectPR = (pr) => {
    setSelectedPR({
      ...pr,
      origin: pr.origin || pr.sourceLabel || pr.sourceType || '',
      requestedBy: pr.requestedBy || pr.createdBy || '',
      indentDate: pr.indentDate || pr.date || ''
    });
    setEditingEnquiry(null);
    setVendors([createVendorDraft()]);
    setRemarks('');
    setBatchToken(`vendor-enquiry-batch:${crypto.randomUUID()}`);
    setView('create');
  };

  const addVendor = () => setVendors((current) => [...current, createVendorDraft()]);
  const removeVendor = (idx) => {
    const removed = vendors[idx];
    setVendors((current) => current.filter((_, i) => i !== idx));
    if (removed?.clientId) {
      setSelectedPR((current) => current && current.indentNumber ? {
        ...current,
        items: current.items.map((item) => {
          const allocations = (item.allocations || []).filter((allocation) => allocation.vendorKey !== removed.clientId);
          return { ...item, allocations: allocations.length ? allocations : [createAllocationDraft()] };
        })
      } : current);
    }
  };
  const updateVendor = (idx, field, val) => setVendors((current) => current.map((v, i) => i === idx
    ? { ...v, [field]: val, ...(field === 'name' ? { vendorId: '' } : {}) }
    : v));
  const addLineAllocation = (itemIndex) => setSelectedPR((current) => ({
    ...current,
    items: current.items.map((item, index) => index === itemIndex
      ? { ...item, allocations: [...(item.allocations || []), createAllocationDraft()] }
      : item)
  }));
  const updateLineAllocation = (itemIndex, allocationId, field, value) => setSelectedPR((current) => ({
    ...current,
    items: current.items.map((item, index) => index === itemIndex
      ? {
          ...item,
          allocations: (item.allocations || []).map((allocation) => allocation.id === allocationId
            ? { ...allocation, [field]: value }
            : allocation)
        }
      : item)
  }));
  const removeLineAllocation = (itemIndex, allocationId) => setSelectedPR((current) => ({
    ...current,
    items: current.items.map((item, index) => {
      if (index !== itemIndex) return item;
      const allocations = (item.allocations || []).filter((allocation) => allocation.id !== allocationId);
      return {
          ...item,
          allocations: allocations.length ? allocations : [createAllocationDraft()]
      };
    })
  }));

  const handleCreate = async () => {
    if (!selectedPR) return;
    const validVendors = vendors.filter((v) => String(v.name || '').trim());
    if (validVendors.length === 0) return alert('Add at least one vendor.');
    if (selectedPR.indentNumber) {
      const groups = new Map();
      const vendorIdentities = new Map();
      for (let itemIndex = 0; itemIndex < selectedPR.items.length; itemIndex += 1) {
        const item = selectedPR.items[itemIndex];
        let allocatedQty = 0;
        const assignedVendors = new Set();
        for (const allocation of item.allocations || []) {
          if (String(allocation.quantity || '').trim() === '') continue;
          const quantity = Number(allocation.quantity);
          if (!Number.isFinite(quantity) || quantity <= 0) return alert(`Enter a positive allocation quantity for ${item.materialName}.`);
          const vendor = validVendors.find((entry) => entry.clientId === allocation.vendorKey);
          if (!vendor) return alert(`Choose a valid vendor for the allocation of ${item.materialName}.`);
          const vendorIdentity = String(vendor.vendorId || vendor.name).trim().toLowerCase();
          if (vendorIdentities.has(vendorIdentity) && vendorIdentities.get(vendorIdentity) !== vendor.clientId) {
            return alert(`${vendor.name} is listed more than once. Keep one vendor entry for each supplier.`);
          }
          vendorIdentities.set(vendorIdentity, vendor.clientId);
          if (assignedVendors.has(vendor.clientId)) return alert(`${item.materialName} has duplicate allocations to ${vendor.name}.`);
          assignedVendors.add(vendor.clientId);
          allocatedQty += quantity;
          if (!groups.has(vendor.clientId)) {
            groups.set(vendor.clientId, {
              vendor: {
                vendorId: vendor.vendorId || vendor.vendorMasterId || vendor.seq || '',
                name: vendor.name.trim(),
                contact: vendor.contact.trim(),
                email: vendor.email.trim(),
                phone: vendor.phone.trim()
              },
              allocations: [],
              termsAndConditions: vendor.termsOverride.trim(),
              remarks: vendor.remarks.trim(),
              validUntil
            });
          }
          groups.get(vendor.clientId).allocations.push({
            sourceLineNumber: item.sourceLineNumber,
            allocatedQty: quantity
          });
        }
        const availableQty = Number(item.remainingQty) || 0;
        if (allocatedQty > availableQty + 0.00005) {
          return alert(`${item.materialName} allocations exceed the remaining quantity of ${availableQty} ${item.unit || ''}.`);
        }
      }
      if (!groups.size) return alert('Assign a positive quantity to at least one vendor before creating enquiries.');
      if (editingEnquiry) {
        if (groups.size !== 1) return alert('Edit one vendor enquiry at a time.');
        const group = Array.from(groups.values())[0];
        const savedVendor = editingEnquiry.vendors?.[0] || {};
        const updatedVendor = { ...savedVendor, ...group.vendor };
        const items = group.allocations.map(({ sourceLineNumber, allocatedQty }) => {
          const source = selectedPR.items.find((item) => item.sourceLineNumber === sourceLineNumber) || {};
          const {
            allocations: _allocations,
            previouslyAllocatedQty: _previouslyAllocatedQty,
            remainingQty: _remainingQty,
            ...sourceData
          } = source;
          return {
            ...sourceData,
            sourceLineNumber,
            allocatedQty,
            purchaseQty: allocatedQty,
            requiredQty: allocatedQty,
            shortageQty: allocatedQty
          };
        });
        try {
          setBusy(true);
          const saved = await updateProcurementRecord(
            'vendorEnquiry',
            editingEnquiry.enquiryNumber,
            {
              vendorId: group.vendor.vendorId,
              vendorName: group.vendor.name,
              vendors: [updatedVendor],
              items,
              termsAndConditions: group.termsAndConditions,
              remarks: group.remarks || remarks.trim(),
              validUntil: group.validUntil || validUntil,
              status: editingEnquiry.status
            },
            editingEnquiry.version
          );
          setBusy(false);
          alert(`Vendor Enquiry ${saved.record.enquiryNumber} updated.`);
          setEditingEnquiry(null);
          navigate('/vendor-enquiry/preview', { state: { enquiry: saved.record } });
        } catch (err) {
          setBusy(false);
          alert(err.message);
        }
        return;
      }
      try {
        setBusy(true);
        const result = await createVendorEnquiriesFromIndent({
          indentNumber: selectedPR.indentNumber,
          groups: Array.from(groups.values()),
          remarks,
          validUntil
        }, batchToken);
        setBusy(false);
        alert(`${result.records.length} Vendor Enquir${result.records.length === 1 ? 'y' : 'ies'} created and linked to Purchase Indent ${selectedPR.indentNumber}.`);
        setEnquiries(await listProcurementRecords('vendorEnquiry'));
        setView('list');
      } catch (err) {
        setBusy(false);
        alert(err.message);
      }
      return;
    }
    try {
      setBusy(true);
      const enquiryNumber = await reserveProcurementNumber('vendorEnquiry');
      const info = JSON.parse(localStorage.getItem('erp_auth') || '{}');
      const record = {
        enquiryNumber,
        prNumber: selectedPR.prNumber || '',
        indentNumber: selectedPR.indentNumber || '',
        soNumber: selectedPR.soNumber || '',
        sourceType: selectedPR.indentNumber ? 'Purchase Indent' : 'Purchase Request',
        projectId: selectedPR.projectId || '', projectName: selectedPR.projectName || '',
        partName: selectedPR.partName || '', jobCardNumber: selectedPR.jobCardNumber || '',
        customer: selectedPR.customer || '', requiredDate: selectedPR.requiredDate || '',
        requestedBy: info.user?.name || info.username || 'Purchase', department: 'Purchase Department',
        items: (selectedPR.items || []).filter((it) => Number(it.requiredQty || it.shortageQty) > 0).map((it) => ({
          materialId: it.materialId || '', materialCode: it.materialCode || '', materialName: it.materialName || '',
          description: it.description || '', unit: it.unit || 'Nos', requiredQty: Number(it.requiredQty) || 0,
          shortageQty: Number(it.shortageQty) || 0, specification: it.specification || it.specifications || '', remarks: it.remarks || ''
        })),
        vendors: validVendors.map((v) => ({ vendorId: v.vendorId || v.vendorMasterId || v.seq || '', name: v.name || '', contact: v.contact || '', email: v.email || '', phone: v.phone || '', status: 'Invited' })),
        remarks, validUntil, status: 'Draft', quotationNumbers: [], poNumber: '', createdAt: new Date().toISOString()
      };
      const saved = await createProcurementRecord('vendorEnquiry', record, `vendor-enquiry:${crypto.randomUUID()}`);
      const confirmed = saved.record;
      setBusy(false);
      alert(`Vendor Enquiry ${confirmed.enquiryNumber} saved to PostgreSQL. Send it to the vendors manually.`);
      setEnquiries(await listProcurementRecords('vendorEnquiry'));
      setView('list');
    } catch (err) {
      setBusy(false);
      alert(err.message);
    }
  };

  const handleCancelForm = () => {
    setView('list');
    if (editingEnquiry) {
      setEditingEnquiry(null);
      navigate('/vendor-enquiry', { replace: true, state: null });
    }
  };

  const handleSend = async (enquiryNumber) => {
    if (!window.confirm(`Mark ${enquiryNumber} as Sent to vendors?`)) return;
    try {
      const record = enquiries.find((e) => e.enquiryNumber === enquiryNumber);
      await updateProcurementRecord('vendorEnquiry', enquiryNumber, { status: 'Sent', sentAt: new Date().toISOString() }, record.version);
      setEnquiries(await listProcurementRecords('vendorEnquiry'));
    } catch (err) {
      alert(err.message);
    }
  };

  const handleViewEnquiry = (enq) => {
    localStorage.setItem('currentVendorEnquiry', JSON.stringify(enq));
    navigate('/vendor-enquiry/preview', { state: { enquiry: enq } });
  };

  const handleReceive = (enq) => {
    navigate('/vendor-quotations', {
      state: {
        fromVendorEnquiry: true,
        vendorEnquiry: toQuotationEnquiry(enq)
      }
    });
  };

  const handleClose = async (enquiryNumber) => {
    if (!window.confirm(`Close enquiry ${enquiryNumber}? No more quotations will be accepted.`)) return;
    try {
      const record = enquiries.find((e) => e.enquiryNumber === enquiryNumber);
      await updateProcurementRecord('vendorEnquiry', enquiryNumber, { status: 'Closed', closedAt: new Date().toISOString() }, record.version);
      setEnquiries(await listProcurementRecords('vendorEnquiry'));
    } catch (err) {
      alert(err.message);
    }
  };

  const handleDelete = async (enquiryNumber) => {
    if (!window.confirm(`Delete enquiry ${enquiryNumber}?`)) return;
    try {
      const reason = window.prompt(`Reason for deleting ${enquiryNumber}?`);
      if (!reason?.trim()) return;
      const record = enquiries.find((e) => e.enquiryNumber === enquiryNumber);
      await deleteProcurementRecord('vendorEnquiry', enquiryNumber, record.version, reason);
      setEnquiries(await listProcurementRecords('vendorEnquiry'));
    } catch (err) {
      alert(err.message);
    }
  };

  const handleCreateQuotation = (enq) => {
    navigate('/vendor-quotations', {
      state: {
        fromVendorEnquiry: true,
        vendorEnquiry: toQuotationEnquiry(enq)
      }
    });
  };

  if (view === 'create' && selectedPR) {
    return (
      <div className="page-section">
        <div className="page-header">
          <div>
            <h1>{editingEnquiry ? 'Edit Vendor Enquiry' : 'Create Vendor Enquiry'}</h1>
            <p className="page-description">
              {editingEnquiry
                ? `Vendor Enquiry: ${editingEnquiry.enquiryNumber}`
                : selectedPR.indentNumber ? `Purchase Indent: ${selectedPR.indentNumber}` : `Purchase Request: ${selectedPR.prNumber}`}
            </p>
          </div>
          <div className="header-actions">
            <img className="page-header-logo" src={logoUrl} alt={`${brandName} logo`} />
            <button className="button-secondary" onClick={handleCancelForm}>
              Back to Enquiries
            </button>
          </div>
        </div>

        <div className="content-block vendor-enquiry-create">
          <div className="form-section vendor-enquiry-reference-section">
            <div className="section-heading">
              <h3>{selectedPR.indentNumber ? 'Purchase Indent Reference Details' : 'PR Reference Details'}</h3>
            </div>
            <div className="section-grid pr-reference-grid vendor-enquiry-reference-grid">
              <div className="field-group">
                <label>{selectedPR.indentNumber ? 'Purchase Indent Number' : 'PR Number'}</label>
                <input type="text" className="action-select" value={selectedPR.indentNumber || selectedPR.prNumber} readOnly />
              </div>
              <div className="field-group">
                <label>Origin</label>
                <input type="text" className="action-select" value={selectedPR.origin || ''} readOnly />
              </div>
              <div className="field-group">
                <label>Requested By</label>
                <input type="text" className="action-select" value={selectedPR.requestedBy || ''} readOnly />
              </div>
              <div className="field-group">
                <label>Indent Date</label>
                <input type="text" className="action-select" value={selectedPR.indentDate || ''} readOnly />
              </div>
              {editingEnquiry && (
                <div className="field-group">
                  <label>Enquiry Status</label>
                  <input type="text" className="action-select" value={editingEnquiry.status || ''} readOnly />
                </div>
              )}
            </div>
          </div>

          <div className="form-section vendor-enquiry-materials-section">
            <div className="section-heading">
              <h3>Materials Required</h3>
              <span className="count-badge">{selectedPR.items?.length || 0} Items</span>
            </div>
            <div className="history-table-wrapper">
              <table className="history-table vendor-enquiry-materials-table">
                <thead>
                  <tr>
                    <th>SL.No</th>
                    <th>Material</th>
                    <th>Description</th>
                    <th>Unit</th>
                    <th>Required</th>
                    <th>Shortage</th>
                    <th>Specification</th>
                    {selectedPR.indentNumber && <th>Vendor Allocation</th>}
                  </tr>
                </thead>
                <tbody>
                  {(selectedPR.items || []).map((item, idx) => (
                    <tr key={idx}>
                      <td data-label="SL.No">{idx + 1}</td>
                      <td data-label="Material"><strong>{item.materialName || item.materialId}</strong></td>
                      <td data-label="Description">{item.description || '—'}</td>
                      <td data-label="Unit">{item.unit || '-'}</td>
                      <td data-label="Required">{item.requiredQty || 0}</td>
                      <td data-label="Shortage" className="vendor-enquiry-shortage">{item.shortageQty || 0}</td>
                      <td data-label="Specification">{item.specification || item.specifications || item.spec || '-'}</td>
                      {selectedPR.indentNumber && (
                        <td data-label="Vendor Allocation" className="vendor-enquiry-allocation-cell">
                          {(() => {
                            const allocations = item.allocations || [];
                            const currentAllocated = allocations.reduce((sum, allocation) => sum + (Number(allocation.quantity) || 0), 0);
                            const remaining = Math.max(0, (Number(item.remainingQty) || 0) - currentAllocated);
                            return (
                              <>
                                <div className="vendor-enquiry-allocation-summary">
                                  Available {Number(item.remainingQty) || 0} {item.unit || ''} · Allocated {currentAllocated} · Remaining {remaining}
                                </div>
                                {allocations.map((allocation) => (
                                  <div className="vendor-enquiry-allocation-entry" key={allocation.id}>
                                    <select
                                      className="action-select"
                                      value={allocation.vendorKey}
                                      aria-label={`Vendor for ${item.materialName}`}
                                      onChange={(event) => updateLineAllocation(idx, allocation.id, 'vendorKey', event.target.value)}
                                    >
                                      <option value="">Select vendor</option>
                                      {vendors.map((vendor, vendorIndex) => (
                                        <option key={vendor.clientId} value={vendor.clientId}>
                                          {vendor.name.trim() || `Vendor ${vendorIndex + 1}`}
                                        </option>
                                      ))}
                                    </select>
                                    <input
                                      type="number"
                                      min="0"
                                      step="any"
                                      className="action-select"
                                      value={allocation.quantity}
                                      aria-label={`Allocated quantity for ${item.materialName}`}
                                      onChange={(event) => updateLineAllocation(idx, allocation.id, 'quantity', event.target.value)}
                                    />
                                    <button
                                      type="button"
                                      className="button-small danger"
                                      aria-label={`Remove allocation for ${item.materialName}`}
                                      onClick={() => removeLineAllocation(idx, allocation.id)}
                                    >
                                      ×
                                    </button>
                                  </div>
                                ))}
                                <button type="button" className="button-secondary button-small" onClick={() => addLineAllocation(idx)}>
                                  + Add split
                                </button>
                              </>
                            );
                          })()}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="form-section vendor-enquiry-vendors-section">
            <div className="section-heading">
              <h3>{editingEnquiry ? 'Vendor Details' : 'Vendors to Invite'}</h3>
              {!editingEnquiry && <button type="button" className="button-secondary button-small" onClick={addVendor}>+ Add Vendor</button>}
            </div>
            <div className="field-group vendor-enquiry-valid-until">
              <label>Quote Valid Until</label>
              <input type="date" className="action-select" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
            </div>
            {vendors.map((v, idx) => (
              <section key={v.clientId} className="vendor-enquiry-vendor-card">
                <div className="vendor-enquiry-vendor-card-heading">
                  <h4>Vendor {idx + 1}</h4>
                  {vendors.length > 1 && (
                    <button type="button" className="button-secondary button-small danger" onClick={() => removeVendor(idx)}>Remove</button>
                  )}
                </div>
                <div className="vendor-enquiry-vendor-fields">
                  <div className="field-group">
                    <label>Vendor Name *</label>
                  <VendorMasterAutocomplete
                    className="action-select"
                    searchRecords={searchVendorEnquiryVendors}
                    value={v.name}
                    onChange={(val) => updateVendor(idx, 'name', val)}
                    onSelect={(vm) =>
                      setVendors((prev) =>
                        prev.map((row, i) =>
                          i === idx
                            ? {
                                ...row,
                                vendorId: vm.seq,
                                email: row.email || vm.email || '',
                                phone: row.phone || vm.phone || '',
                                contact: row.contact || vm.contactPerson || ''
                              }
                            : row
                        )
                      )
                    }
                    placeholder="Vendor name"
                  />
                  </div>
                  <div className="field-group">
                    <label>Contact Person</label>
                    <input type="text" className="action-select" value={v.contact} onChange={(e) => updateVendor(idx, 'contact', e.target.value)} />
                  </div>
                  <div className="field-group">
                    <label>Email</label>
                    <input type="email" className="action-select" value={v.email} onChange={(e) => updateVendor(idx, 'email', e.target.value)} />
                  </div>
                  <div className="field-group">
                    <label>Phone</label>
                    <input type="tel" name="phone" className="action-select" value={v.phone} onChange={(e) => updateVendor(idx, 'phone', e.target.value)} />
                  </div>
                </div>
                {selectedPR.indentNumber && (
                  <details className="vendor-enquiry-vendor-overrides">
                    <summary>Vendor-specific terms and remarks</summary>
                    <div className="vendor-enquiry-vendor-overrides-grid">
                      <div className="field-group">
                        <label>Terms override (optional)</label>
                        <textarea className="form-input" rows={2} value={v.termsOverride} onChange={(e) => updateVendor(idx, 'termsOverride', e.target.value)} placeholder="Optional terms for this vendor" />
                      </div>
                      <div className="field-group">
                        <label>Vendor-specific remarks</label>
                        <textarea className="form-input" rows={2} value={v.remarks} onChange={(e) => updateVendor(idx, 'remarks', e.target.value)} placeholder="Optional notes for this vendor" />
                      </div>
                    </div>
                  </details>
                )}
              </section>
            ))}
            {selectedPR.indentNumber && (
              <div className="vendor-enquiry-allocation-summary-section">
                <h4>Allocation Summary</h4>
                <div className="vendor-enquiry-allocation-summary-grid">
                  {vendors.map((vendor, vendorIndex) => {
                    const lines = selectedPR.items.flatMap((item) =>
                      (item.allocations || [])
                        .filter((allocation) => allocation.vendorKey === vendor.clientId && Number(allocation.quantity) > 0)
                        .map((allocation) => ({ name: item.materialName, unit: item.unit, quantity: Number(allocation.quantity) || 0 }))
                    );
                    return lines.length ? (
                      <div className="vendor-enquiry-allocation-summary-card" key={vendor.clientId}>
                        <strong>{vendor.name.trim() || `Vendor ${vendorIndex + 1}`}</strong>
                        <ul>
                          {lines.map((line, index) => <li key={`${line.name}-${index}`}>{line.name}: {line.quantity} {line.unit}</li>)}
                        </ul>
                      </div>
                    ) : null;
                  })}
                  {!selectedPR.items.some((item) => (item.allocations || []).some((allocation) => Number(allocation.quantity) > 0 && allocation.vendorKey)) && (
                    <span className="vendor-enquiry-allocation-summary-empty">Assign materials to see the vendor-wise summary.</span>
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="form-section vendor-enquiry-remarks-section">
            <div className="section-heading">
              <h3>Remarks</h3>
            </div>
            <div className="field-group full-width">
              <textarea
                className="form-input"
                rows={2}
                value={remarks}
                onChange={(e) => setRemarks(e.target.value)}
                placeholder="Optional notes for vendors"
                style={{ resize: 'vertical', width: '100%', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', wordBreak: 'break-word', lineHeight: '1.5' }}
              />
            </div>
          </div>

          <div className="form-actions vendor-enquiry-sticky-actions">
            <button type="button" className="button-secondary" onClick={handleCancelForm}>Cancel</button>
            <button type="button" className="button-primary" onClick={handleCreate} disabled={busy}>{busy ? editingEnquiry ? 'Saving...' : 'Creating...' : editingEnquiry ? 'Save Changes' : selectedPR.indentNumber ? 'Create Vendor Enquiries' : 'Create Vendor Enquiry'}</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page-section">
      <div className="page-header">
        <div>
          <h1>Vendor Enquiries</h1>
        </div>
        <div className="header-actions">
          <img className="page-header-logo" src={logoUrl} alt={`${brandName} logo`} />
          {canCreate && <div style={{ position: 'relative' }}>
            <button className="button-primary" onClick={() => setPrPickerOpen((open) => !open)}>
              + Create Vendor Enquiry
            </button>
              {prPickerOpen && (
                <>
                  <div style={{ position: 'fixed', inset: 0, zIndex: 999 }} onClick={() => setPrPickerOpen(false)} />
                  <div
                    style={{
                      position: 'absolute',
                      top: '100%',
                      right: 0,
                      marginTop: '8px',
                      width: '420px',
                      maxHeight: '360px',
                      overflowY: 'auto',
                      background: '#fff',
                      border: '1px solid #e2e8f0',
                      borderRadius: '10px',
                      boxShadow: '0 12px 30px rgba(15,23,42,0.18)',
                      zIndex: 1000,
                      padding: '8px'
                    }}
                  >
                    <div style={{ fontSize: '12px', fontWeight: 700, color: '#64748b', padding: '6px 10px', textTransform: 'uppercase' }}>
                      Select an Approved Purchase Request
                    </div>
                    {approvedPRs.map((pr) => (
                      <button
                        key={pr.prNumber}
                        type="button"
                        onClick={() => {
                          setPrPickerOpen(false);
                          handleSelectPR(pr);
                        }}
                        style={{
                          display: 'block',
                          width: '100%',
                          textAlign: 'left',
                          padding: '10px 12px',
                          border: 'none',
                          borderBottom: '1px solid #f1f5f9',
                          background: 'transparent',
                          cursor: 'pointer',
                          fontSize: '13px',
                          color: '#0f172a'
                        }}
                        onMouseEnter={(e) => (e.currentTarget.style.background = '#f8fafc')}
                        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      >
                        <strong>{pr.prNumber}</strong>
                        <span style={{ color: '#64748b' }}> · {pr.projectId || '-'} · {pr.partName || '-'} · {pr.items?.length || 0} item(s)</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
          </div>}
        </div>
    </div>
    {/* Shared by Store, awaiting Admin approval */}
    {awaitingApproval.length > 0 && (
      <div className="content-block" style={{ background: '#fffbeb', border: '1px solid #fde68a' }}>
        <div className="block-header">
          <div>
            <h2>Awaiting Admin approval</h2>
            <p className="section-description">
              These Purchase Indents were shared by Store. The Admin must approve them before Purchase can raise the
              vendor enquiry.
            </p>
          </div>
          <span className="count-badge">{awaitingApproval.length} Indents</span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          {awaitingApproval.map((i) => (
            <button
              key={i.indentNumber}
              className="button-secondary button-small"
              onClick={() => navigate('/purchase-indents', { state: { openIndent: i.indentNumber } })}
            >
              {i.indentNumber} · {i.projectId || i.soNumber || '-'} · open
            </button>
          ))}
        </div>
      </div>
    )}

    {allocationReviewIndents.length > 0 && (
      <div className="content-block vendor-enquiry-allocation-warning" role="status">
        <strong>Some Purchase Indents need allocation review.</strong>
        <span>Existing enquiry material lines could not be matched safely, so additional allocations are blocked.</span>
        {allocationReviewIndents.map((indent) => <span key={indent.indentNumber}>{indent.indentNumber}</span>)}
      </div>
    )}

    {/* Indents Ready for Enquiry */}
    {openIndents.length > 0 && (
      <div className="content-block">
        <div className="block-header">
          <div>
            <h2>Indents Ready for Enquiry</h2>
            <p className="section-description">Approved Purchase Indents with quantities still available for vendor allocation.</p>
          </div>
          <span className="count-badge">{openIndents.length} Indents</span>
        </div>
        <div className="history-table-wrapper">
          <table className="history-table">
            <thead>
              <tr>
                <th style={{ minWidth: '120px' }}>Indent No</th>
                <th style={{ minWidth: '100px' }}>Date</th>
                <th style={{ minWidth: '130px' }}>Department / Source</th>
                <th style={{ minWidth: '110px' }}>SO / Project</th>
                <th style={{ minWidth: '140px' }}>Status</th>
                <th style={{ minWidth: '200px' }}>Action</th>
              </tr>
            </thead>
            <tbody>
              {openIndents.map((ind) => (
                <tr key={ind.indentNumber}>
                  <td><strong>{ind.indentNumber}</strong></td>
                  <td>{ind.indentDate}</td>
                  <td>{ind.sourceLabel || (ind.requirementNumber ? 'Production Requirement' : ind.soNumber ? 'Sales Order' : '—')}</td>
                  <td>{[ind.soNumber, ind.projectId].filter(Boolean).join(' / ') || '—'}</td>
                  <td><StatusBadge status={ind.status} /></td>
                  <td>
                    <button
                      type="button"
                      className="button-small"
                      style={{ background: '#2563eb', color: '#ffffff', borderColor: '#1d4ed8' }}
                      onClick={() => handleSelectIndent(ind)}
                    >
                      Create Enquiry
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    )}

    <div className="content-block">
      <div className="block-header">
        <div>
          <h2>Vendor Enquiry List</h2>
          <p className="section-description">Each vendor enquiry is listed separately with its Purchase Indent and allocated materials.</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <select className="action-select" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 'auto' }}>
            <option value="All">All Statuses</option>
            <option value="Draft">Draft</option>
            <option value="Sent">Sent</option>
            <option value="Quotations Received">Quotations Received</option>
            <option value="Closed">Closed</option>
          </select>
          <span className="count-badge">
            {filtered.length} Enquir{filtered.length === 1 ? 'y' : 'ies'}
          </span>
        </div>
      </div>
      <RecordSearchBar value={enquirySearch} onChange={setEnquirySearch} placeholder="Search enquiry, PR / indent, vendor, project, customer..." label="Search vendor enquiries" />

        {filtered.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">+</div>
            <h3>No vendor enquiries yet</h3>
            <p>Create a vendor enquiry from an approved purchase request to start procurement.</p>
            {approvedPRs.length > 0 && (
              <div className="field-group" style={{ minWidth: '320px' }}>
                <label>Select Approved PR</label>
                <select
                  className="action-select"
                  value=""
                  onChange={(e) => {
                    const pr = approvedPRs.find((p) => p.prNumber === e.target.value);
                    if (pr) handleSelectPR(pr);
                  }}
                >
                  <option value="" disabled>
                    Choose a purchase request…
                  </option>
                  {approvedPRs.map((pr) => (
                    <option key={pr.prNumber} value={pr.prNumber}>
                      {pr.prNumber} · {pr.projectId || '-'} · {pr.partName || '-'}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {openIndents.length > 0 && (
              <div className="field-group" style={{ minWidth: '320px' }}>
                <label>Or raise enquiry for a Purchase Indent</label>
                <select
                  className="action-select"
                  value=""
                  onChange={(e) => {
                    const ind = openIndents.find((i) => i.indentNumber === e.target.value);
                    if (ind) handleSelectIndent(ind);
                  }}
                >
                  <option value="" disabled>
                    Choose a purchase indent…
                  </option>
                  {openIndents.map((i) => (
                    <option key={i.indentNumber} value={i.indentNumber}>
                      {i.indentNumber} · {i.projectId || '-'} · {i.soNumber || '-'} · {(i.items || []).length} material(s)
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        ) : (
          <div className="history-table-wrapper">
            <table className="history-table">
              <thead>
                <tr>
                  <th style={{ minWidth: '120px' }}>Enquiry No</th>
                  <th style={{ minWidth: '100px' }}>Date</th>
                  <th style={{ minWidth: '100px' }}>PR Ref</th>
                  <th style={{ minWidth: '110px' }}>Indent</th>
                  <th style={{ minWidth: '100px' }}>SO</th>
                  <th style={{ minWidth: '120px' }}>Project</th>
                  <th style={{ minWidth: '150px' }}>Vendor</th>
                  <th style={{ minWidth: '110px' }}>Allocated Items</th>
                  <th style={{ minWidth: '140px' }}>Status</th>
                  <th style={{ minWidth: '200px' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((enq) => (
                  <tr key={enq.enquiryNumber}>
                    <td><strong>{enq.enquiryNumber}</strong></td>
                    <td>{dateOnly(enq.createdAt) || '-'}</td>
                    <td>{enq.prNumber}</td>
                    <td>{enq.indentNumber || '-'}</td>
                    <td>{enq.soNumber || '-'}</td>
                    <td>{enq.projectId || '-'}</td>
                    <td>{enq.vendorName || (enq.vendors || []).map((vendor) => typeof vendor === 'string' ? vendor : vendor.name || vendor.vendorName).filter(Boolean).join(', ') || '-'}</td>
                    <td>{enq.items?.length || 0}</td>
                    <td><StatusBadge status={enq.status} /></td>
                    <td>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="button-small"
                          onClick={() => handleViewEnquiry(enq)}
                        >
                          View
                        </button>
                        {enq.status === 'Draft' && (
                          <button
                            type="button"
                            className="button-small"
                            style={{ background: '#2563eb', color: '#ffffff', borderColor: '#1d4ed8' }}
                            onClick={() => handleSend(enq.enquiryNumber)}
                          >
                            Mark Sent
                          </button>
                        )}
                        {enq.status !== 'Closed' && enq.status !== 'Cancelled' &&
                          hasPendingEnquiryVendor(enq, getAllVendorQuotations()) && (
                          <button
                            type="button"
                            className="button-small"
                            style={{ background: '#2563eb', color: '#ffffff', borderColor: '#1d4ed8' }}
                            onClick={() => handleCreateQuotation(enq)}
                          >
                            + VQ
                          </button>
                        )}
                        {enq.status !== 'Closed' && enq.status !== 'Cancelled' && (
                          <button
                            type="button"
                            className="button-small"
                            style={{ color: '#6b7280', borderColor: '#d1d5db' }}
                            onClick={() => handleClose(enq.enquiryNumber)}
                          >
                            Close
                          </button>
                        )}
                        {isAdmin() && enq.status === 'Draft' && (
                          <button
                            type="button"
                            className="button-small danger"
                            onClick={() => handleDelete(enq.enquiryNumber)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Approved PRs available for creating enquiries */}
      {approvedPRs.length > 0 && (
        <div className="content-block">
          <div className="block-header">
            <div>
              <h2>Approved Purchase Requests</h2>
              <p className="section-description">Select a PR to create a vendor enquiry.</p>
            </div>
            <span className="count-badge">{approvedPRs.length} PRs</span>
          </div>
          <div className="history-table-wrapper">
            <table className="history-table">
              <thead>
                <tr>
                  <th>PR No</th>
                  <th>Date</th>
                  <th>Project</th>
                  <th>Part</th>
                  <th>Materials</th>
                  <th>Priority</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {approvedPRs.map((pr) => (
                  <tr key={pr.prNumber}>
                    <td><strong>{pr.prNumber}</strong></td>
                    <td>{pr.prDate}</td>
                    <td>{pr.projectId || '-'}</td>
                    <td>{pr.partName || '-'}</td>
                    <td>{pr.items?.length || 0} material(s)</td>
                    <td>{pr.priority || 'Normal'}</td>
                    <td>
                      <button
                        type="button"
                        className="button-small"
                        style={{ background: '#2563eb', color: '#ffffff', borderColor: '#1d4ed8' }}
                        onClick={() => handleSelectPR(pr)}
                      >
                        Create Enquiry
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};

export default VendorEnquiryPage;

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import * as XLSX from 'xlsx';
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
import {
  buildVendorEnquiryInviteTemplateWorkbook,
  parseVendorEnquiryInviteWorkbook
} from '../utils/vendorEnquiryInviteExcel.js';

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
    requiredQty: Number(it.enquiryQty) || Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
    shortageQty: Number(it.enquiryQty) || Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
    allocatedQty: Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
    sourceLineNumber: it.sourceLineNumber,
    materialCode: it.materialCode || '',
    description: it.description || '',
    specification: it.specification || '',
    hsnCode: it.hsnCode || it.hsn_code || ''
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
  remarks: '',
  enquiryQuantities: {}
});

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

const enquiryCoversVendorLine = (enquiry, indentNumber, vendorId, vendorName, sourceLineNumber, excludeNumber = '') => {
  if (String(enquiry.enquiryNumber || '') === String(excludeNumber || '') ||
      String(enquiry.indentNumber || '').toLowerCase() !== String(indentNumber || '').toLowerCase() ||
      ['Cancelled'].includes(String(enquiry.status || ''))) return false;
  const entry = enquiry.vendors?.[0] || {};
  const currentId = String(enquiry.vendorId || entry.vendorId || entry.vendorMasterId || entry.seq || '').trim().toLowerCase();
  const currentName = String(enquiry.vendorName || entry.name || entry.vendorName || '').trim().toLowerCase();
  const wantedId = String(vendorId || '').trim().toLowerCase();
  const wantedName = String(vendorName || '').trim().toLowerCase();
  const sameVendor = wantedId && currentId ? wantedId === currentId : Boolean(wantedName && currentName === wantedName);
  return sameVendor && (enquiry.items || []).some((item) => Number(item.sourceLineNumber || item.indentLineNumber) === Number(sourceLineNumber));
};

const VendorFormModal = ({
  mode,
  v,
  items,
  indentNumber,
  enquiries,
  editingEnquiryNumber,
  onFieldChange,
  onVendorSelect,
  onQuantityChange,
  onSave,
  onCancel
}) => {
  const isEditingEnquiry = Boolean(editingEnquiryNumber);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  return (
    <div
      className="vendor-enquiry-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <section
        className="vendor-enquiry-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="vendor-enquiry-modal-title"
      >
        <div className="vendor-enquiry-modal-header">
          <div>
            <h3 id="vendor-enquiry-modal-title">{mode === 'edit' ? 'Edit Vendor' : 'Add Vendor'}</h3>
            <p>Enter vendor contact details and select the materials to request.</p>
          </div>
          <button type="button" className="button-secondary button-small" onClick={onCancel}>
            Close
          </button>
        </div>

        <div className="vendor-enquiry-modal-body">
          <div className="vendor-enquiry-modal-fields">
            <div className="field-group vendor-enquiry-modal-field-wide">
              <label htmlFor="vendor-modal-name">Vendor Name *</label>
              <VendorMasterAutocomplete
                id="vendor-modal-name"
                className="action-select"
                searchRecords={searchVendorEnquiryVendors}
                value={v.name}
                onChange={(val) => onFieldChange('name', val)}
                onSelect={onVendorSelect}
                placeholder="Vendor name"
              />
            </div>
            <div className="field-group">
              <label htmlFor="vendor-modal-contact">Contact Person</label>
              <input
                id="vendor-modal-contact"
                type="text"
                className="action-select"
                value={v.contact}
                onChange={(event) => onFieldChange('contact', event.target.value)}
              />
            </div>
            <div className="field-group">
              <label htmlFor="vendor-modal-email">Email</label>
              <input
                id="vendor-modal-email"
                type="email"
                className="action-select"
                value={v.email}
                onChange={(event) => onFieldChange('email', event.target.value)}
              />
            </div>
            <div className="field-group">
              <label htmlFor="vendor-modal-phone">Phone</label>
              <input
                id="vendor-modal-phone"
                type="tel"
                name="phone"
                className="action-select"
                value={v.phone}
                onChange={(event) => onFieldChange('phone', event.target.value)}
              />
            </div>
          </div>

          {items.length > 0 && (
            <div className="vendor-enquiry-modal-items">
              <h4>Materials and Enquiry Quantities</h4>
              <div className="vendor-enquiry-modal-items-wrapper">
                <table className="vendor-enquiry-modal-items-table">
                  <thead>
                    <tr>
                      <th aria-label="Select material"></th>
                      <th>Material</th>
                      <th>Enquiry Quantity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item, itemIndex) => {
                      const sourceLineNumber = Number(item.sourceLineNumber || itemIndex + 1);
                      const alreadyCovered = Boolean(indentNumber) && enquiries.some((enquiry) =>
                        enquiryCoversVendorLine(
                          enquiry,
                          indentNumber,
                          v.vendorId,
                          v.name,
                          sourceLineNumber,
                          editingEnquiryNumber
                        )
                      );
                      const storedQuantity = v.enquiryQuantities?.[sourceLineNumber];
                      const quantity = storedQuantity ?? (isEditingEnquiry
                        ? ''
                        : String(Number(item.requiredQty) || Number(item.purchaseQty) || ''));
                      const selected = !alreadyCovered && quantity !== '';
                      return (
                        <tr key={sourceLineNumber}>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`Select ${item.materialName || item.materialCode || `Line ${sourceLineNumber}`}`}
                              checked={selected}
                              disabled={alreadyCovered}
                              onChange={(event) => {
                                const nextQuantity = event.target.checked
                                  ? String(Number(item.requiredQty) || Number(item.purchaseQty) || '')
                                  : '';
                                onQuantityChange(sourceLineNumber, nextQuantity);
                              }}
                            />
                          </td>
                          <td>
                            <strong>{item.materialName || item.materialCode || `Line ${sourceLineNumber}`}</strong>
                            <span className="vendor-enquiry-modal-item-meta">
                              Indent Qty: {item.requiredQty || 0} {item.unit || 'Nos'}
                              {alreadyCovered ? ' · already enquired from this vendor' : ''}
                            </span>
                          </td>
                          <td>
                            {alreadyCovered ? (
                              <span className="vq-secondary-text">Already enquired</span>
                            ) : selected ? (
                              <div className="field-group">
                                <label htmlFor={`vendor-modal-qty-${sourceLineNumber}`}>
                                  Enquiry Quantity ({item.unit || 'Nos'})
                                </label>
                                <input
                                  id={`vendor-modal-qty-${sourceLineNumber}`}
                                  type="number"
                                  min="0.000001"
                                  step="any"
                                  className="action-select"
                                  value={quantity}
                                  onChange={(event) => onQuantityChange(sourceLineNumber, event.target.value)}
                                />
                              </div>
                            ) : (
                              <span className="vq-secondary-text">Not selected</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <details className="vendor-enquiry-vendor-overrides">
            <summary>Vendor-specific terms and remarks</summary>
            <div className="vendor-enquiry-vendor-overrides-grid">
              <div className="field-group">
                <label htmlFor="vendor-modal-terms">Terms override (optional)</label>
                <textarea
                  id="vendor-modal-terms"
                  className="form-input"
                  rows={2}
                  value={v.termsOverride}
                  onChange={(event) => onFieldChange('termsOverride', event.target.value)}
                  placeholder="Optional terms for this vendor"
                />
              </div>
              <div className="field-group">
                <label htmlFor="vendor-modal-remarks">Vendor-specific remarks</label>
                <textarea
                  id="vendor-modal-remarks"
                  className="form-input"
                  rows={2}
                  value={v.remarks}
                  onChange={(event) => onFieldChange('remarks', event.target.value)}
                  placeholder="Optional notes for this vendor"
                />
              </div>
            </div>
          </details>
        </div>

        <div className="vendor-enquiry-modal-footer">
          <button type="button" className="button-secondary" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="button-primary" onClick={onSave}>
            Save Vendor
          </button>
        </div>
      </section>
    </div>
  );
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
  const [vendors, setVendors] = useState([]);
  const [selectedVendorIds, setSelectedVendorIds] = useState([]);
  const [vendorModal, setVendorModal] = useState(null);
  const importInputRef = useRef(null);
  const selectAllVendorsRef = useRef(null);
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
        setOpenIndents(candidates.filter((indent) => Boolean(indent.adminApprovedAt)));
        setAwaitingApproval(candidates.filter((indent) => !indent.adminApprovedAt));
      } catch {
        setOpenIndents([]);
        setAwaitingApproval([]);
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
  }, []);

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
        const indent = await getProcurementRecord('purchaseIndent', record.indentNumber);
        if (!active) return;
        const sourceItems = Array.isArray(indent.items) ? indent.items : [];
        (record.items || []).forEach((item, index) => {
          const sourceIndex = findIndentItemIndex(sourceItems, item, index);
          if (sourceIndex < 0) {
            throw new Error('Saved materials cannot be matched safely to the Purchase Indent.');
          }
        });

        const savedVendor = record.vendors?.[0] || {};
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
            return {
              ...item,
              sourceLineNumber: index + 1,
              materialCode: item.materialCode || item.itemCode || '',
              materialName: item.materialName || item.partName || '',
              description: item.description || '',
              drawingNo: item.drawingNo || '',
              hsnSac: item.hsnSac || '',
              requiredQty,
              shortageQty: requiredQty,
              unit: item.unit || 'Nos',
              specification: item.specifications || item.specification || ''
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
          remarks: record.remarks || '',
          enquiryQuantities: {
            ...Object.fromEntries(sourceItems.map((item, index) => [index + 1, ''])),
            ...Object.fromEntries((record.items || []).map((item) => [
              Number(item.sourceLineNumber), String(item.enquiryQty ?? item.requiredQty ?? item.allocatedQty ?? '')
            ]))
          }
        }]);
        setSelectedVendorIds([]);
        setVendorModal(null);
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
        return {
        sourceLineNumber: idx + 1,
        materialCode: it.materialCode || '',
        materialName: it.materialName || it.partName || '',
        description: it.description || '',
        drawingNo: it.drawingNo || '',
        hsnSac: it.hsnSac || '',
        hsnCode: it.hsnCode || it.hsn_code || it.hsnSac || '',
        requiredQty,
        shortageQty: requiredQty,
        unit: it.unit || 'Nos',
        specification: it.specifications || it.specification || ''
        };
      })
    });
    setEditingEnquiry(null);
    setVendors([]);
    setSelectedVendorIds([]);
    setVendorModal(null);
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
    setVendors([]);
    setSelectedVendorIds([]);
    setVendorModal(null);
    setRemarks('');
    setBatchToken(`vendor-enquiry-batch:${crypto.randomUUID()}`);
    setView('create');
  };

  const openAddVendorModal = () => setVendorModal({ mode: 'add', draft: createVendorDraft() });

  const openEditVendorModal = (clientId) => {
    const existing = vendors.find((row) => row.clientId === clientId);
    if (!existing) return;
    setVendorModal({
      mode: 'edit',
      draft: { ...existing, enquiryQuantities: { ...(existing.enquiryQuantities || {}) } }
    });
  };

  const closeVendorModal = () => setVendorModal(null);

  const updateModalField = (field, value) => setVendorModal((current) => {
    if (!current) return current;
    const draft = { ...current.draft, [field]: value };
    if (field === 'name') draft.vendorId = '';
    return { ...current, draft };
  });

  const selectVendorMasterForModal = (vm) => setVendorModal((current) => {
    if (!current) return current;
    const row = current.draft;
    const enquiryQuantities = { ...(row.enquiryQuantities || {}) };
    (selectedPR?.items || []).forEach((item, itemIndex) => {
      const line = Number(item.sourceLineNumber || itemIndex + 1);
      const covered = Boolean(selectedPR?.indentNumber) && enquiries.some((enquiry) =>
        enquiryCoversVendorLine(
          enquiry,
          selectedPR.indentNumber,
          vm.seq,
          vm.name || vm.vendorName,
          line,
          editingEnquiry?.enquiryNumber
        )
      );
      if (covered) enquiryQuantities[line] = '';
      else if (enquiryQuantities[line] == null) {
        enquiryQuantities[line] = String(Number(item.requiredQty) || Number(item.purchaseQty) || '');
      }
    });
    return {
      ...current,
      draft: {
        ...row,
        vendorId: vm.seq,
        name: vm.name || vm.vendorName || row.name,
        contact: row.contact || vm.contactPerson || '',
        email: row.email || vm.email || '',
        phone: row.phone || vm.phone || '',
        enquiryQuantities
      }
    };
  });

  const updateModalQuantity = (line, value) => setVendorModal((current) => (
    current
      ? {
          ...current,
          draft: {
            ...current.draft,
            enquiryQuantities: {
              ...(current.draft.enquiryQuantities || {}),
              [line]: value
            }
          }
        }
      : current
  ));

  const normalizeVendorDraftQuantities = (draft) => {
    const items = selectedPR?.items || [];
    const enquiryQuantities = {};
    items.forEach((item, itemIndex) => {
      const line = Number(item.sourceLineNumber || itemIndex + 1);
      const rawQuantity = draft.enquiryQuantities?.[line];
      if (rawQuantity === undefined || rawQuantity === null) {
        const covered = Boolean(selectedPR?.indentNumber) && enquiries.some((enquiry) =>
          enquiryCoversVendorLine(
            enquiry,
            selectedPR.indentNumber,
            draft.vendorId,
            draft.name,
            line,
            editingEnquiry?.enquiryNumber
          )
        );
        enquiryQuantities[line] = covered
          ? ''
          : String(Number(item.requiredQty) || Number(item.purchaseQty) || '');
      } else {
        enquiryQuantities[line] = String(rawQuantity);
      }
    });
    return { ...draft, enquiryQuantities };
  };

  const saveVendorModal = () => {
    if (!vendorModal) return;
    const current = vendorModal;
    const draft = current.draft;
    const name = String(draft.name || '').trim();
    if (!name) {
      alert('Vendor Name is required.');
      return;
    }
    const normalized = normalizeVendorDraftQuantities({
      ...draft,
      name,
      contact: String(draft.contact || '').trim(),
      email: String(draft.email || '').trim(),
      phone: String(draft.phone || '').trim(),
      termsOverride: draft.termsOverride || '',
      remarks: draft.remarks || ''
    });
    if (selectedPR?.indentNumber) {
      const items = selectedPR.items || [];
      for (let index = 0; index < items.length; index += 1) {
        const line = Number(items[index].sourceLineNumber || index + 1);
        const rawQuantity = normalized.enquiryQuantities?.[line];
        if (rawQuantity === '' || rawQuantity == null) continue;
        const quantity = Number(rawQuantity);
        if (!Number.isFinite(quantity) || quantity <= 0) {
          alert(`Enter a positive Enquiry Quantity for ${normalized.name} (${items[index].materialName || `Line ${line}`}).`);
          return;
        }
      }
    }
    const identity = String(normalized.vendorId || normalized.name).trim().toLowerCase();
    const duplicate = vendors.some((row) =>
      row.clientId !== normalized.clientId &&
      String(row.vendorId || row.name).trim().toLowerCase() === identity
    );
    if (duplicate) {
      alert('A vendor is listed more than once. Keep one vendor entry for each supplier.');
      return;
    }
    if (current.mode === 'edit') {
      setVendors((rows) => rows.map((row) => (
        row.clientId === normalized.clientId ? normalized : row
      )));
    } else {
      setVendors((rows) => [...rows, normalized]);
    }
    setVendorModal(null);
  };

  const removeVendor = (clientId) => {
    setVendors((current) => current.filter((row) => row.clientId !== clientId));
    setSelectedVendorIds((current) => current.filter((id) => id !== clientId));
  };

  const toggleVendorSelection = (clientId, checked) => {
    setSelectedVendorIds((current) => (
      checked
        ? (current.includes(clientId) ? current : [...current, clientId])
        : current.filter((id) => id !== clientId)
    ));
  };

  const allVendorsSelected = vendors.length > 0 && vendors.every((row) => selectedVendorIds.includes(row.clientId));

  const toggleSelectAllVendors = (checked) => {
    setSelectedVendorIds(checked ? vendors.map((row) => row.clientId) : []);
  };

  const removeSelectedVendors = () => {
    if (!selectedVendorIds.length) return;
    const selected = new Set(selectedVendorIds);
    setVendors((current) => current.filter((row) => !selected.has(row.clientId)));
    setSelectedVendorIds([]);
  };

  useEffect(() => {
    const node = selectAllVendorsRef.current;
    if (node) node.indeterminate = selectedVendorIds.length > 0 && !allVendorsSelected;
  }, [selectedVendorIds, allVendorsSelected]);

  const downloadVendorTemplate = async () => {
    try {
      const workbook = buildVendorEnquiryInviteTemplateWorkbook(selectedPR?.items || []);
      const buffer = await workbook.xlsx.writeBuffer();
      const url = URL.createObjectURL(new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      }));
      const link = document.createElement('a');
      link.href = url;
      link.download = selectedPR?.indentNumber
        ? `Vendor-Enquiry-${selectedPR.indentNumber}-Template.xlsx`
        : 'Vendor-Enquiry-Vendors-Template.xlsx';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      alert(`Vendor template could not be downloaded: ${error.message || 'Unknown error'}`);
    }
  };

  const handleImportVendorsFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false, formula: false });
      const parsed = parseVendorEnquiryInviteWorkbook(workbook, selectedPR?.items || []);
      if (parsed.fileError) {
        alert(parsed.fileError);
        return;
      }
      const validRows = parsed.rows.filter((row) => row.errors.length === 0);
      const rejectedCount = parsed.rows.length - validRows.length;
      const seen = new Set();
      vendors.forEach((row) => {
        const nameKey = String(row.name || '').trim().toLowerCase();
        const idKey = String(row.vendorId || '').trim().toLowerCase();
        if (nameKey) seen.add(nameKey);
        if (idKey) seen.add(idKey);
      });
      const toAdd = [];
      let duplicateCount = 0;
      validRows.forEach((row) => {
        const nameKey = String(row.data.name || '').trim().toLowerCase();
        if (seen.has(nameKey)) {
          duplicateCount += 1;
          return;
        }
        seen.add(nameKey);
        const normalized = normalizeVendorDraftQuantities(row.data);
        toAdd.push({ ...normalized, clientId: row.data.clientId || crypto.randomUUID() });
      });
      if (toAdd.length) setVendors((current) => [...current, ...toAdd]);
      const skipped = rejectedCount + duplicateCount;
      alert(toAdd.length
        ? `${toAdd.length} vendor${toAdd.length === 1 ? '' : 's'} imported.${skipped ? ` ${skipped} row${skipped === 1 ? '' : 's'} skipped.` : ''}`
        : `No vendors were imported.${skipped ? ` ${skipped} row${skipped === 1 ? '' : 's'} skipped because of validation errors or duplicate names.` : ''}`);
    } catch (error) {
      alert(`Vendors could not be imported: ${error.message || 'Choose an Excel workbook.'}`);
    }
  };
  const handleCreate = async () => {
    if (!selectedPR) return;
    const validVendors = vendors.filter((v) => String(v.name || '').trim());
    if (validVendors.length === 0) return alert('Add at least one vendor.');
    if (selectedPR.indentNumber) {
      const vendorGroups = validVendors.map((vendor) => ({
        vendor: {
          vendorId: vendor.vendorId || vendor.vendorMasterId || vendor.seq || '',
          name: vendor.name.trim(),
          contact: vendor.contact.trim(),
          email: vendor.email.trim(),
          phone: vendor.phone.trim()
        },
        allocations: (selectedPR.items || []).flatMap((item, index) => {
          const sourceLineNumber = Number(item.sourceLineNumber || index + 1);
          const rawQuantity = vendor.enquiryQuantities?.[sourceLineNumber];
          if (rawQuantity === '') return [];
          return [{ sourceLineNumber, enquiryQty: rawQuantity == null ? Number(item.requiredQty) || Number(item.purchaseQty) : Number(rawQuantity) }];
        }),
        termsAndConditions: vendor.termsOverride.trim(),
        remarks: vendor.remarks.trim(),
        validUntil
      }));
      const vendorIdentities = vendorGroups.map((group) =>
        String(group.vendor.vendorId || group.vendor.name).trim().toLowerCase()
      );
      if (new Set(vendorIdentities).size !== vendorIdentities.length) {
        return alert('A vendor is listed more than once. Keep one vendor entry for each supplier.');
      }
      for (const group of vendorGroups) {
        if (!group.allocations.length) return alert(`Select at least one material for ${group.vendor.name}.`);
        if (group.allocations.some((line) => !Number.isFinite(Number(line.enquiryQty)) || Number(line.enquiryQty) <= 0)) {
          return alert(`Enter a positive Enquiry Quantity for every selected material for ${group.vendor.name}.`);
        }
      }
      if (editingEnquiry) {
        if (vendorGroups.length !== 1) return alert('Edit one vendor enquiry at a time.');
        const group = vendorGroups[0];
        const savedVendor = editingEnquiry.vendors?.[0] || {};
        const updatedVendor = { ...savedVendor, ...group.vendor };
        const items = selectedPR.items.map((source) => {
          const requiredQty = Number(source.requiredQty) || Number(source.purchaseQty) || 0;
          const enquiryQty = Number(group.allocations.find((line) => line.sourceLineNumber === Number(source.sourceLineNumber))?.enquiryQty);
          if (!enquiryQty) return null;
          return {
            ...source,
            allocatedQty: requiredQty,
            enquiryQty,
            purchaseQty: requiredQty,
            requiredQty: enquiryQty,
            shortageQty: enquiryQty
          };
        }).filter(Boolean);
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
          groups: vendorGroups,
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
    setVendorModal(null);
    setSelectedVendorIds([]);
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
              <h3>{selectedPR.indentNumber ? 'Purchase Indent Materials' : 'Materials Required'}</h3>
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
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="form-section vendor-enquiry-vendors-section">
            <div className="section-heading vendor-enquiry-vendors-heading">
              <h3>{editingEnquiry ? 'Vendor Details' : 'Vendors to Invite'}</h3>
              <div className="vendor-enquiry-vendors-actions">
                {!editingEnquiry && (
                  <button type="button" className="button-primary button-small" onClick={openAddVendorModal}>
                    Add Vendor
                  </button>
                )}
                <input
                  ref={importInputRef}
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  hidden
                  onChange={handleImportVendorsFile}
                />
              </div>
            </div>
            <div className="vendor-enquiry-vendors-toolbar">
              <div className="field-group vendor-enquiry-valid-until">
                <label>Quote Valid Until</label>
                <input type="date" className="action-select" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
              </div>
              <div className="vendor-enquiry-vendors-bulk">
                <span className="vq-secondary-text">
                  {vendors.length} vendor{vendors.length === 1 ? '' : 's'}
                  {selectedVendorIds.length ? ` · ${selectedVendorIds.length} selected` : ''}
                </span>
                <button
                  type="button"
                  className="button-secondary button-small danger"
                  onClick={removeSelectedVendors}
                  disabled={!selectedVendorIds.length}
                >
                  Remove Selected
                </button>
              </div>
            </div>

            <div className="history-table-wrapper vendor-enquiry-vendors-wrapper">
              <table className="history-table vendor-enquiry-vendors-table">
                <thead>
                  <tr>
                    <th className="vendor-enquiry-select-cell">
                      <input
                        ref={selectAllVendorsRef}
                        type="checkbox"
                        aria-label="Select all vendors"
                        checked={allVendorsSelected}
                        disabled={vendors.length === 0}
                        onChange={(event) => toggleSelectAllVendors(event.target.checked)}
                      />
                    </th>
                    <th>Sl.No</th>
                    <th>Vendor Name</th>
                    <th>Contact Person</th>
                    <th>Email</th>
                    <th>Phone</th>
                    <th>Enquiry Quantity</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {vendors.map((v, idx) => {
                    const quantitySummary = (selectedPR.items || []).map((item, itemIndex) => {
                      const sourceLineNumber = Number(item.sourceLineNumber || itemIndex + 1);
                      const rawQuantity = v.enquiryQuantities?.[sourceLineNumber];
                      const fallbackQuantity = editingEnquiry
                        ? ''
                        : String(Number(item.requiredQty) || Number(item.purchaseQty) || '');
                      const quantity = rawQuantity ?? fallbackQuantity;
                      if (quantity === '' || quantity == null) return null;
                      const numericQuantity = Number(quantity);
                      if (!Number.isFinite(numericQuantity) || numericQuantity <= 0) return null;
                      return `${numericQuantity} ${item.unit || 'Nos'}`;
                    }).filter(Boolean);
                    return (
                      <tr key={v.clientId}>
                        <td className="vendor-enquiry-select-cell">
                          <input
                            type="checkbox"
                            aria-label={`Select ${v.name || `vendor ${idx + 1}`}`}
                            checked={selectedVendorIds.includes(v.clientId)}
                            onChange={(event) => toggleVendorSelection(v.clientId, event.target.checked)}
                          />
                        </td>
                        <td>{idx + 1}</td>
                        <td><strong>{v.name}</strong></td>
                        <td>{v.contact || '-'}</td>
                        <td>{v.email || '-'}</td>
                        <td>{v.phone || '-'}</td>
                        <td>
                          {quantitySummary.length
                            ? <span title={quantitySummary.join(', ')}>{quantitySummary.join(', ')}</span>
                            : <span className="vq-secondary-text">Not selected</span>}
                        </td>
                        <td>
                          <div className="vendor-enquiry-row-actions">
                            <button
                              type="button"
                              className="button-small"
                              onClick={() => openEditVendorModal(v.clientId)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="button-small danger"
                              onClick={() => removeVendor(v.clientId)}
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {vendors.length === 0 && (
              <div className="vendor-enquiry-vendors-empty">
                No vendors added yet. Use Add Vendor or Import Vendors to invite suppliers.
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
          {vendorModal && (
            <VendorFormModal
              mode={vendorModal.mode}
              v={vendorModal.draft}
              items={selectedPR.items || []}
              indentNumber={selectedPR.indentNumber || ''}
              enquiries={enquiries}
              editingEnquiryNumber={editingEnquiry?.enquiryNumber || ''}
              onFieldChange={updateModalField}
              onVendorSelect={selectVendorMasterForModal}
              onQuantityChange={updateModalQuantity}
              onSave={saveVendorModal}
              onCancel={closeVendorModal}
            />
          )}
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
              onClick={() => navigate(
                String(i.purchaseType || '').toUpperCase() === 'PROJECT_PO'
                  ? '/store/project/purchase-indents'
                  : '/purchase-indents',
                { state: { openIndent: i.indentNumber } }
              )}
            >
              {i.indentNumber} · {i.projectId || i.soNumber || '-'} · open
            </button>
          ))}
        </div>
      </div>
    )}

    {/* Indents Ready for Enquiry */}
    {openIndents.length > 0 && (
      <div className="content-block">
        <div className="block-header">
          <div>
            <h2>Purchase Indent Vendor/Material Coverage</h2>
            <p className="section-description">Add enquiries for uncovered vendor/material pairs. Existing coverage is shown here, and duplicate pairs are blocked in the form and on the server.</p>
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
                <th style={{ minWidth: '220px' }}>Enquiry coverage</th>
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
                  <td>{(() => {
                    const covered = enquiries.filter((enquiry) => String(enquiry.indentNumber || '').toLowerCase() === String(ind.indentNumber).toLowerCase());
                    return covered.length
                      ? <span>{covered.map((enquiry) => {
                          const vendor = enquiry.vendorName || enquiry.vendors?.[0]?.name || enquiry.vendors?.[0]?.vendorName || 'Vendor';
                          const lines = (enquiry.items || []).map((item) => item.materialName || item.materialCode || `Line ${item.sourceLineNumber}`).join(', ');
                          return `${vendor}: ${lines || 'materials'}`;
                        }).join(' · ')}</span>
                      : <span className="vq-secondary-text">No vendors/materials enquired yet</span>;
                  })()}</td>
                  <td><StatusBadge status={ind.status} /></td>
                  <td>
                    <button
                      type="button"
                      className="button-small"
                      style={{ background: '#2563eb', color: '#ffffff', borderColor: '#1d4ed8' }}
                      onClick={() => handleSelectIndent(ind)}
                    >
                      {enquiries.some((enquiry) => String(enquiry.indentNumber || '').toLowerCase() === String(ind.indentNumber).toLowerCase())
                        ? 'Add Vendor / Material Enquiry'
                        : 'Create Enquiry'}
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
          <p className="section-description">Each vendor enquiry stores its own requested quantities while retaining the original Purchase Indent quantities.</p>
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
                <th style={{ minWidth: '110px' }}>Selected Materials</th>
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

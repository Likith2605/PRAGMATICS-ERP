import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { NEUTRAL_LOGO_DATA_URI as defaultLogoUrl } from '../utils/companyBranding.js';
import { useCompanyBranding } from '../utils/companyBranding.js';
import { hasPermission, isAdmin } from '../utils/permissions.js';
import {
  QUOTATION_STATUS,
  QUOTATION_ACCEPTED_STATUSES,
  QUOTATION_PO_CREATED_STATUSES,
  dateOnly
} from '../utils/storeService.js';
import {
  canCreatePOFromQuotation,
  quotationAlreadyConverted,
  getPOForQuotation,
  getSalesOrderByRef
} from '../utils/workflowService.js';
import {
  createProcurementRecord,
  createVendorEnquiryFollowup,
  deleteProcurementRecord,
  getVendorQuotationRevisionHistory,
  listProcurementRecords,
  reserveProcurementNumber,
  requestVendorQuotationRevision,
  searchVendorEnquiryVendors,
  sendVendorEnquiryEmail,
  submitVendorQuotationRevision,
  updateProcurementRecord
} from '../services/procurementIntakeApi.js';
import { listProcurementDocuments } from '../services/procurementDocumentApi.js';
import { listMasters } from '../services/masterApi.js';
import { approveVendorQuotation, rejectVendorQuotation } from '../services/vendorQuotationApproval.js';
import VendorMasterAutocomplete from '../components/VendorMasterAutocomplete.jsx';
import RecordSearchBar from '../components/RecordSearchBar.jsx';
import { filterMaterialRecords } from '../utils/historySearch.js';
import { enrichCustomerDetails } from '../utils/customerMaster.js';
import './vendor-quotation.css';
import {
  getQuotationFormVendorChoices,
  hasPendingEnquiryVendor,
  hasQuotationForEnquiryVendor,
  vendorEntryName
} from '../utils/vendorQuotationVendor.js';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const STATUS_COLORS = {
  Received: { bg: '#eff6ff', color: '#1d4ed8' },
  Accepted: { bg: '#f0fdf4', color: '#166534' },
  Approved: { bg: '#f0fdf4', color: '#166534' },
  'PO Created': { bg: '#ecfdf5', color: '#065f46' },
  Ordered: { bg: '#ecfdf5', color: '#065f46' },
  Rejected: { bg: '#fef2f2', color: '#991b1b' },
  Cancelled: { bg: '#f1f5f9', color: '#475569' }
};

/** Accepted → PO may be created. PO Created → PO already exists. */
const isAcceptedQuotation = (q) => QUOTATION_ACCEPTED_STATUSES.includes(String(q?.status));
const isConvertedQuotation = (q) => QUOTATION_PO_CREATED_STATUSES.includes(String(q?.status)) || quotationAlreadyConverted(q);
const poNumberOf = (q) => q?.poNumber || q?.purchaseOrderNumber || getPOForQuotation(q?.quotationNumber)?.reference || '';
const rupees = (n) => `₹ ${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const revisionActivityLabel = (event) => {
  if (event.type === 'REJECTED' && event.revisionNumber === 0) return 'Original quotation rejected';
  return ({
    REQUESTED: 'Revision request marked as sent',
    SUBMITTED: 'Revised quotation recorded',
    REJECTED: 'Revision rejected',
    APPROVED: 'Revision approved'
  })[event.type] || event.type.replaceAll('_', ' ');
};
const revisionActivityStatus = (event) => ({
  REQUESTED: 'Revision Requested',
  SUBMITTED: 'Pending Admin Approval',
  REJECTED: 'Rejected',
  APPROVED: 'Approved'
})[event.type] || event.type;
const StatusBadge = ({ status }) => {
  const c = STATUS_COLORS[status] || STATUS_COLORS.Received;
  return (
    <span className="status-badge" style={{ background: c.bg, color: c.color }}>
      {status}
    </span>
  );
};

const VendorQuotationPage = () => {
  const { logoUrl, companyName: brandName, company: brandCompany } = useCompanyBranding(defaultLogoUrl);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const canCreate = hasPermission('purchase_request.create') || hasPermission('purchase_request.approve');
  const canRequestRevision = !isAdmin() && (hasPermission('vendor_quotation.revision.request') || hasPermission('vendor_quotation.revision'));
  const canSubmitRevision = !isAdmin() && (hasPermission('vendor_quotation.revision.submit') || hasPermission('vendor_quotation.revision'));
  const canCreateFollowup = isAdmin() || hasPermission('vendor_enquiry.followup.create') || hasPermission('vendor_quotation.revision');
  /* Quotations are recorded by Purchase but approved only by the Admin. */
  const canApprove = isAdmin();

  const [enquiries, setEnquiries] = useState([]);
  const [quotations, setQuotations] = useState([]);
  const [quotationSearch, setQuotationSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [selectedEnquiry, setSelectedEnquiry] = useState(null);
  const [editingQuotation, setEditingQuotation] = useState(null);
  const [revisingQuotation, setRevisingQuotation] = useState(false);
  const [vqItems, setVqItems] = useState([]);
  const [vendorName, setVendorName] = useState('');
  const [vendorId, setVendorId] = useState('');
  const [vendorContact, setVendorContact] = useState('');
  const [vendorEmail, setVendorEmail] = useState('');
  const [enquiryVendorChoices, setEnquiryVendorChoices] = useState([]);
  const [selectedVendorKey, setSelectedVendorKey] = useState('');
  const [deliveryDays, setDeliveryDays] = useState('');
  const [paymentTerms, setPaymentTerms] = useState('');
  const [validity, setValidity] = useState('');
  const [quotationDate, setQuotationDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [otherTerms, setOtherTerms] = useState('');
  const [vqRemarks, setVqRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [successMessage, setSuccessMessage] = useState(() => String(location.state?.flashMessage || ''));
  const savingRef = useRef(false);
  const consumedLocationStateRef = useRef(null);
  const [compareList, setCompareList] = useState([]);
  const [viewDetail, setViewDetail] = useState(null);
  const [revisionHistoryByQuotation, setRevisionHistoryByQuotation] = useState({});
  const [revisionHistoryErrors, setRevisionHistoryErrors] = useState({});
  const [revisionRequestBusy, setRevisionRequestBusy] = useState(false);
  const [revisionFiles, setRevisionFiles] = useState([]);
  const [vendorMasterError, setVendorMasterError] = useState('');
  const [followupQuotation, setFollowupQuotation] = useState(null);
  const [followupVendor, setFollowupVendor] = useState(null);
  const [followupReason, setFollowupReason] = useState('');
  const [followupLines, setFollowupLines] = useState([]);
  const [followupBusy, setFollowupBusy] = useState(false);
  const [followupEmailDraft, setFollowupEmailDraft] = useState(null);
  const [followupEmailDocuments, setFollowupEmailDocuments] = useState([]);
  const [followupEmailDocumentsError, setFollowupEmailDocumentsError] = useState('');
  const [followupEmailBusy, setFollowupEmailBusy] = useState(false);

  useEffect(() => {
    let active = true;
    listMasters('vendors')
      .then(() => { if (active) setVendorMasterError(''); })
      .catch((error) => { if (active) setVendorMasterError(`Vendor Master could not be loaded from PostgreSQL: ${error.message}`); });
    Promise.all([listProcurementRecords('vendorEnquiry'), listProcurementRecords('vendorQuotation')])
      .then(([enquiryRows, quotationRows]) => { if (active) { setEnquiries(enquiryRows); setQuotations(quotationRows); } })
      .catch((error) => { if (active) alert(`Vendor procurement records could not be loaded from PostgreSQL: ${error.message}`); });
    return () => { active = false; };
  }, []);
  const filteredQuotations = useMemo(() => filterMaterialRecords(quotations, quotationSearch, ['quotationNumber','enquiryNumber','vendorName','indentNumber','prNumber','poNumber','quotationDate','createdAt','totalAmount','status']), [quotations, quotationSearch]);

  useEffect(() => {
    if (location.state?.flashMessage) setSuccessMessage(String(location.state.flashMessage));
  }, [location.state]);

  useEffect(() => {
    const state = location.state;
    if (!state) {
      consumedLocationStateRef.current = null;
      return;
    }
    if (consumedLocationStateRef.current === state) return;
    if (state.fromVendorEnquiry && state.vendorEnquiry) {
      consumedLocationStateRef.current = state;
      handleSelectEnquiry(state.vendorEnquiry);
    } else if (state.enquiryNumber) {
      const enq = enquiries.find((e) => e.enquiryNumber === state.enquiryNumber);
      if (enq) {
        consumedLocationStateRef.current = state;
        handleSelectEnquiry(enq);
      }
    }
  }, [location.state, enquiries]);

  /* Notification deep link: clicking the Admin's "awaiting approval" notification
     opens /vendor-quotations?quotation=VQ-xxxx — open that quotation's detail card. */
  useEffect(() => {
    const wanted = searchParams.get('quotation');
    if (!wanted) return;
    if (quotations.some((q) => q.quotationNumber === wanted)) {
      setViewDetail(wanted);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, quotations, setSearchParams]);

  useEffect(() => {
    if (!viewDetail || revisionHistoryByQuotation[viewDetail]) return undefined;
    let active = true;
    getVendorQuotationRevisionHistory(viewDetail)
      .then((history) => {
        if (!active) return;
        setRevisionHistoryByQuotation((current) => ({ ...current, [viewDetail]: history }));
        setRevisionHistoryErrors((current) => ({ ...current, [viewDetail]: '' }));
      })
      .catch((error) => {
        if (active) setRevisionHistoryErrors((current) => ({ ...current, [viewDetail]: error.message }));
      });
    return () => { active = false; };
  }, [viewDetail, revisionHistoryByQuotation]);

  useEffect(() => {
    const pending = quotations.filter((quotation) =>
      quotation.status === 'Rejected' && !revisionHistoryByQuotation[quotation.quotationNumber]
    );
    if (!pending.length) return undefined;
    let active = true;
    Promise.allSettled(pending.map((quotation) =>
      getVendorQuotationRevisionHistory(quotation.quotationNumber)
        .then((history) => ({ quotationNumber: quotation.quotationNumber, history }))
    )).then((results) => {
      if (!active) return;
      const histories = {};
      const errors = {};
      results.forEach((result, index) => {
        const quotationNumber = pending[index].quotationNumber;
        if (result.status === 'fulfilled') {
          histories[result.value.quotationNumber] = result.value.history;
          errors[result.value.quotationNumber] = '';
        } else {
          errors[quotationNumber] = result.reason.message;
        }
      });
      setRevisionHistoryByQuotation((current) => ({ ...current, ...histories }));
      setRevisionHistoryErrors((current) => ({ ...current, ...errors }));
    });
    return () => { active = false; };
  }, [quotations, revisionHistoryByQuotation]);

  const loadRelatedProcurementDocuments = async (quotationNumber, enquiryNumber) => {
    const [quotationResult, enquiryResult] = await Promise.all([
      quotationNumber ? listProcurementDocuments({ quotationNumber }) : Promise.resolve([]),
      enquiryNumber ? listProcurementDocuments({ enquiryNumber }) : Promise.resolve([])
    ]);
    return [...new Map([...quotationResult, ...enquiryResult].map((document) => [document.id, document])).values()];
  };

  const handleSelectEnquiry = (enq) => {
    setSaveError('');
    setSuccessMessage('');
    setEditingQuotation(null);
    setRevisingQuotation(false);
    setSelectedEnquiry(enq);
    // A stale preview link or legacy route can still open a completed enquiry.
    // Keep its vendor details visible instead of rendering blank fields.
    const choices = getQuotationFormVendorChoices(enq, quotations);
    const selectedId = enq.selectedVendorId || enq.selectedVendor?.vendorId || enq.selectedVendor?.vendorMasterId || enq.selectedVendor?.seq || '';
    const selectedName = vendorEntryName(enq.selectedVendor);
    const enquiryVendor = choices.find((v) => selectedId && String(v.vendorId) === String(selectedId))
      || choices.find((v) => selectedName && v.name.toLowerCase() === selectedName.toLowerCase())
      || choices[0]
      || { key: '', vendorId: '', name: '', contact: '', email: '' };
    setEnquiryVendorChoices(choices);
    setSelectedVendorKey(enquiryVendor.key);
    setVqItems((enq.items || []).map((it) => ({
      lineId: it.lineId || '',
      sourceRequirementLineId: it.sourceRequirementLineId || '',
      sourceRequirementStableLineId: it.sourceRequirementStableLineId || '',
      sourceRequirementNumber: it.sourceRequirementNumber || '',
      sourceIndentNumber: it.sourceIndentNumber || '',
      indentLineNumber: it.indentLineNumber || '',
      sourceLineNumber: it.sourceLineNumber,
      allocatedQty: Number(it.enquiryQty) || Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
      materialId: it.materialId,
      materialCode: it.materialCode || '',
      materialName: it.materialName,
      description: it.description || '',
      specification: it.specification || it.specifications || '',
      hsnCode: it.hsnCode || it.hsn_code || '',
      unit: it.unit,
      requiredQty: Number(it.enquiryQty) || Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
      quotedQty: Number(it.enquiryQty) || Number(it.allocatedQty) || Number(it.shortageQty) || Number(it.requiredQty) || 0,
      unitPrice: '',
      discount: 0,
      taxPct: 0,
      taxAmount: 0,
      totalPrice: 0,
      deliveryDays: '',
      deliveryDate: '',
      remarks: ''
    })));
    setVendorId(enquiryVendor.vendorId || '');
    setVendorName(enquiryVendor.name || '');
    setVendorContact(enquiryVendor.contact || '');
    setVendorEmail(enquiryVendor.email || '');
    setDeliveryDays('');
    setPaymentTerms('');
    setValidity('');
    setVqRemarks('');
    setCreating(true);
  };

  const handleEnquiryVendorChange = (key) => {
    const choice = enquiryVendorChoices.find((vendor) => vendor.key === key);
    if (!choice) return;
    setSelectedVendorKey(key);
    setVendorId(choice.vendorId || '');
    setVendorName(choice.name || '');
    setVendorContact(choice.contact || '');
    setVendorEmail(choice.email || '');
  };

  const handleVendorMasterPick = (vendor) => {
    setVendorId(vendor.seq || '');
    setVendorName(vendor.name || '');
    setVendorContact(vendor.contactPerson || vendor.contact || '');
    setVendorEmail(vendor.email || '');
  };

  const handleEditQuotation = (quotation, asRevision = false) => {
    const enquiry = enquiries.find((entry) => entry.enquiryNumber === quotation.enquiryNumber);
    if (!enquiry) {
      alert(`Vendor Enquiry ${quotation.enquiryNumber} could not be found.`);
      return;
    }
    setSaveError('');
    setSuccessMessage('');
    setEditingQuotation(quotation);
    setRevisingQuotation(asRevision);
    setRevisionFiles([]);
    setSelectedEnquiry(enquiry);
    setEnquiryVendorChoices([]);
    setSelectedVendorKey('');
    setVendorId(quotation.vendorId || '');
    setVendorName(quotation.vendorName || '');
    setVendorContact(quotation.vendorContact || '');
    setVendorEmail(quotation.vendorEmail || '');
    setVqItems((quotation.items || []).map((item) => {
      const qty = Number(item.quotedQty) || 0;
      const price = Number(item.unitPrice) || 0;
      const discount = Number(item.discount) || 0;
      const discountAmount = Number(item.discountAmount) || ((qty * price * discount) / 100);
      const totalPrice = Number(item.totalPrice) || (qty * price - discountAmount);
      const taxPct = Number(item.taxPct) || 0;
      return {
        ...item,
        unitPrice: String(item.unitPrice ?? ''),
        quotedQty: String(item.quotedQty ?? item.requiredQty ?? ''),
        discount,
        discountAmount,
        taxPct,
        taxAmount: Number(item.taxAmount) || (totalPrice * taxPct) / 100,
        totalPrice,
        deliveryDays: String(item.deliveryDays || quotation.deliveryDays || ''),
        deliveryDate: item.deliveryDate || quotation.deliveryDate || ''
      };
    }));
    setDeliveryDays(String(quotation.deliveryDays || ''));
    setPaymentTerms(quotation.paymentTerms || '');
    setValidity(quotation.validity || '');
    setQuotationDate(quotation.quotationDate || new Date().toISOString().slice(0, 10));
    setOtherTerms(quotation.otherTerms || '');
    setVqRemarks(quotation.remarks || '');
    setCreating(true);
  };

  const handleBackToList = () => {
    setCreating(false);
    setEditingQuotation(null);
    setRevisingQuotation(false);
    setRevisionFiles([]);
    setSelectedEnquiry(null);
    setViewDetail(null);
    setSaveError('');
  };

  const updateVQItem = (idx, field, val) => {
    setVqItems((prev) => prev.map((it, i) => {
      if (i !== idx) return it;
      const updated = { ...it, [field]: val };
      if (['unitPrice', 'quotedQty', 'discount', 'taxPct'].includes(field)) {
        const gross = (Number(updated.quotedQty) || 0) * (Number(updated.unitPrice) || 0);
        updated.discountAmount = (gross * (Number(updated.discount) || 0)) / 100;
        updated.totalPrice = gross - updated.discountAmount;
        updated.taxAmount = (updated.totalPrice * (Number(updated.taxPct) || 0)) / 100;
      }
      return updated;
    }));
  };

  const totalAmount = vqItems.reduce((sum, it) => sum + (Number(it.totalPrice) || 0), 0);
  const totalTax = vqItems.reduce((sum, it) => sum + (Number(it.taxAmount) || 0), 0);
  const grandTotal = totalAmount + totalTax;

  const refreshQuotationListAfterSave = async (savedRecord) => {
    try {
      setQuotations(await listProcurementRecords('vendorQuotation'));
      return '';
    } catch (refreshError) {
      if (savedRecord?.quotationNumber) {
        setQuotations((current) => [
          savedRecord,
          ...current.filter((row) => row.quotationNumber !== savedRecord.quotationNumber)
        ]);
      }
      return `The quotation was saved, but the quotation list could not be refreshed from PostgreSQL: ${refreshError.message}`;
    }
  };

  const navigateToListAfterSave = (message) => {
    setSuccessMessage(message);
    alert(message);
    handleBackToList();
    navigate('/vendor-quotations', { replace: true, state: { flashMessage: message } });
  };

  const handleCreateVQ = async () => {
    if (savingRef.current || busy) return;
    setSaveError('');
    setSuccessMessage('');
    const failValidation = (message) => {
      setSaveError(message);
      alert(message);
    };
    if (!selectedEnquiry) return failValidation('Select a vendor enquiry before saving the quotation.');
    if (revisingQuotation && !canSubmitRevision) return failValidation('Your selected department role cannot submit a Vendor Quotation revision.');
    if (revisingQuotation && !revisionFiles.some((file) => file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'))) {
      return failValidation('Select the revised Vendor Quotation PDF before submitting.');
    }
    if (!vendorName.trim()) return failValidation('Enter vendor name.');
    if (!editingQuotation && hasQuotationForEnquiryVendor(selectedEnquiry, { vendorId, name: vendorName }, quotations)) {
      return failValidation(`A vendor quotation from ${vendorName.trim()} is already recorded for this enquiry.`);
    }
    const validItems = vqItems.filter((it) => Number(it.unitPrice) > 0);
    if (validItems.length === 0) return failValidation('Enter unit price for at least one material.');
    const missingQtyItem = validItems.find((it) => !((Number(it.quotedQty) || Number(it.requiredQty)) > 0));
    if (missingQtyItem) {
      return failValidation(`Enter a quoted quantity greater than zero for ${missingQtyItem.materialName || `material ${vqItems.indexOf(missingQtyItem) + 1}`}.`);
    }
    try {
      savingRef.current = true;
      setBusy(true);
      const lines = validItems.map((it) => {
        const quotedQty = Number(it.quotedQty) || Number(it.requiredQty) || 0;
        const unitPrice = Number(it.unitPrice) || 0;
        const taxPct = Number(it.taxPct ?? it.tax) || 0;
        const discount = Number(it.discount) || 0;
        const lineTotal = Number(it.totalPrice) || quotedQty * unitPrice;
        return {
          ...it,
          quotedQty,
          unitPrice,
          taxPct,
          taxAmount: Number(it.taxAmount) || lineTotal * taxPct / 100,
          discount,
          discountAmount: Number(it.discountAmount) || 0,
          totalPrice: lineTotal,
          deliveryDays: Number(it.deliveryDays) || Number(deliveryDays) || 0,
          deliveryDate: it.deliveryDate || validItems[0]?.deliveryDate || '',
          paymentTerms: it.paymentTerms || paymentTerms.trim()
        };
      });
      const subtotal = lines.reduce((sum, item) => sum + item.quotedQty * item.unitPrice, 0);
      const discountAmount = lines.reduce((sum, item) => sum + (Number(item.discountAmount) || 0), 0);
      const taxAmount = lines.reduce((sum, item) => sum + item.taxAmount, 0);
      if (revisingQuotation) {
        const revised = {
          ...editingQuotation,
          vendorId,
          vendorName: vendorName.trim(),
          vendorContact: vendorContact.trim(),
          vendorEmail: vendorEmail.trim(),
          items: lines,
          subtotal,
          totalAmount,
          discountAmount,
          taxAmount,
          totalWithTax: totalAmount + taxAmount,
          deliveryDays: Number(deliveryDays) || 0,
          deliveryDate: lines[0]?.deliveryDate || '',
          paymentTerms: paymentTerms.trim(),
          validity: validity.trim(),
          quotationDate,
          otherTerms: otherTerms.trim(),
          remarks: vqRemarks.trim(),
          status: QUOTATION_STATUS.RECEIVED
        };
        const pdf = revisionFiles.find((file) => file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'));
        const submission = await submitVendorQuotationRevision(
          editingQuotation.quotationNumber,
          revised,
          editingQuotation.version,
          `vendor-quotation-revision:${crypto.randomUUID()}`,
          pdf
        );
        setRevisionFiles([]);
        const refreshWarning = await refreshQuotationListAfterSave(submission?.record);
        const savedNumber = submission?.record?.quotationNumber || editingQuotation.quotationNumber;
        const revisionNumber = String(submission?.revisionNumber ?? (Number(editingQuotation.activeRevisionNumber || 0) + 1)).padStart(2, '0');
        const message = `Revision ${revisionNumber} of Vendor Quotation ${savedNumber} was submitted for Admin approval.${refreshWarning ? ` ${refreshWarning}` : ''}`;
        navigateToListAfterSave(message);
        return;
      }
      if (editingQuotation) {
        const subtotal = validItems.reduce((sum, item) => sum + (Number(item.quotedQty) || 0) * (Number(item.unitPrice) || 0), 0);
        const discountAmount = validItems.reduce((sum, item) => sum + (Number(item.discountAmount) || 0), 0);
        const taxAmount = validItems.reduce((sum, item) => sum + (Number(item.taxAmount) || 0), 0);
        const update = {
          vendorId,
          vendorName: vendorName.trim(),
          vendorContact: vendorContact.trim(),
          vendorEmail: vendorEmail.trim(),
          items: validItems,
          subtotal,
          totalAmount,
          discountAmount,
          taxAmount,
          totalWithTax: totalAmount + taxAmount,
          deliveryDays: Number(deliveryDays) || 0,
          deliveryDate: validItems[0]?.deliveryDate || '',
          paymentTerms: paymentTerms.trim(),
          validity: validity.trim(),
          quotationDate,
          otherTerms: otherTerms.trim(),
          remarks: vqRemarks.trim()
        };
        const updatedResult = await updateProcurementRecord('vendorQuotation', editingQuotation.quotationNumber, update, editingQuotation.version);
        const updated = updatedResult.record;
        const savedNumber = updated?.quotationNumber || editingQuotation.quotationNumber;
        const refreshWarning = await refreshQuotationListAfterSave(updated);
        const message = `Vendor Quotation ${savedNumber} updated successfully.${refreshWarning ? ` ${refreshWarning}` : ''}`;
        navigateToListAfterSave(message);
        return updated;
      }
      const quotationNumber = await reserveProcurementNumber('vendorQuotation');
      const record = {
        quotationNumber, enquiryNumber: selectedEnquiry.enquiryNumber, indentNumber: selectedEnquiry.indentNumber || '',
        soNumber: selectedEnquiry.soNumber || '', projectId: selectedEnquiry.projectId || '', customer: selectedEnquiry.customer || '',
        purchaseType: selectedEnquiry.purchaseType || '',
        productionRequirementNumber: selectedEnquiry.productionRequirementNumber || '',
        requiredDate: selectedEnquiry.requiredDate || '', vendorId: vendorId || '', vendorName: vendorName.trim(),
        vendorContact: vendorContact.trim(), vendorEmail: vendorEmail.trim(), items: lines, subtotal,
        totalAmount, discountAmount, taxPct: lines[0]?.taxPct || 0, discountPct: lines[0]?.discount || 0,
        taxAmount, totalWithTax: totalAmount + taxAmount, deliveryDays: Number(deliveryDays) || 0,
        deliveryDate: validItems[0]?.deliveryDate || '', quotationDate: quotationDate || new Date().toISOString().slice(0, 10),
        paymentTerms: paymentTerms.trim(), validity: validity.trim(), otherTerms: otherTerms.trim(), remarks: vqRemarks.trim(),
        status: QUOTATION_STATUS.RECEIVED, poNumber: '', acceptedBy: '', acceptedDate: '', acceptedTime: '', createdAt: new Date().toISOString()
      };
      const createdResult = await createProcurementRecord('vendorQuotation', record, `vendor-quotation:${crypto.randomUUID()}`);
      const savedNumber = createdResult?.record?.quotationNumber || quotationNumber;
      let postSaveWarning = '';
      try {
        const enqVendors = (selectedEnquiry.vendors || []).map((v) => {
          const name = vendorEntryName(v);
          const id = typeof v === 'object' && v
            ? (v.vendorId || v.vendorMasterId || v.vendorSeq || v.seq || '')
            : '';
          const isMatch = (vendorId && String(id) === String(vendorId))
            || name.toLowerCase() === vendorName.trim().toLowerCase();
          return isMatch
            ? { ...(typeof v === 'object' && v ? v : { name }), status: 'Quotation Received' }
            : v;
        });
        const allReceived = enqVendors.every((v) => v.status === 'Quotation Received');
        const refreshedEnquiries = await listProcurementRecords('vendorEnquiry');
        const currentEnquiry = refreshedEnquiries.find((entry) => entry.enquiryNumber === selectedEnquiry.enquiryNumber);
        if (currentEnquiry) await updateProcurementRecord('vendorEnquiry', selectedEnquiry.enquiryNumber, {
          vendors: enqVendors,
          status: allReceived ? 'Quotations Received' : selectedEnquiry.status
        }, currentEnquiry.version);
        setEnquiries(await listProcurementRecords('vendorEnquiry'));
      } catch (enquiryError) {
        postSaveWarning = `The Vendor Enquiry status could not be updated: ${enquiryError.message}`;
      }
      const refreshWarning = await refreshQuotationListAfterSave(createdResult?.record);
      const message = `Vendor Quotation ${savedNumber} saved successfully.${postSaveWarning ? ` ${postSaveWarning}` : ''}${refreshWarning ? ` ${refreshWarning}` : ''}`;
      navigateToListAfterSave(message);
    } catch (err) {
      const message = err?.message || 'Vendor quotation could not be saved.';
      setSaveError(message);
      alert(message);
    } finally {
      savingRef.current = false;
      setBusy(false);
    }
  };

  /** Accept Quotation — Admin-only approval; validation + Accepted By/Date/Time happen in the service. */
  const handleAccept = async (quotationNumber) => {
    if (!canApprove) {
      alert('Only the Admin can approve a vendor quotation. Your approval request has been notified to the Admin.');
      return;
    }
    if (!window.confirm(`Approve vendor quotation ${quotationNumber}? This will reject other quotations for the same enquiry.`)) return;
    try {
      const selected = quotations.find((q) => q.quotationNumber === quotationNumber);
      await approveVendorQuotation(selected);
      const vq = quotations.find((q) => q.quotationNumber === quotationNumber);
      if (!vq) return;
      setQuotations(await listProcurementRecords('vendorQuotation'));
    } catch (err) {
      alert(err.message);
    }
  };

  /** Create Purchase Order — hands the accepted quotation to the existing PO screen. */
  const handleCreatePO = (quotationNumber) => {
    const gate = canCreatePOFromQuotation(quotationNumber);
    if (!gate.allowed) {
      alert(gate.reason);
      return;
    }
    navigate('/purchase-order', { state: { fromQuotation: quotationNumber } });
  };

  /** View Purchase Order — the quotation already produced a PO. */
  const handleViewPO = (quotationNumber) => {
    const poNumber = poNumberOf(quotations.find((q) => q.quotationNumber === quotationNumber));
    if (!poNumber) return;
    navigate('/purchase-order', { state: { openPO: poNumber } });
  };

  /**
   * Customer Purchase Order — opens the existing Customer PO screen prefilled
   * from this quotation: Project ID, quotation reference, commercial terms,
   * the customer (from the enquiry/indent/SO chain) and every quoted item with
   * its quantity, price, discount and GST. The vendor (supplier) is deliberately
   * NOT written into the customer block — the quotation's own customer is used.
   */
  const handleCustomerPO = (vq) => {
    /* the Customer PO screen is guarded by sales.customer_order — say so plainly
       instead of silently bouncing to the home page. */
    if (!hasPermission('sales.customer_order')) {
      alert('You do not have permission to open the Customer Purchase Order. Ask your administrator for the Sales Customer Order permission.');
      return;
    }
    /* the party on a Customer PO is the END CUSTOMER (from the enquiry/indent/SO
       chain), never the vendor who quoted. Fall back to the Sales Order. */
    const soNumber = vq.soNumber || '';
    const so = soNumber ? getSalesOrderByRef(soNumber) : null;
    const customerName = vq.customer || so?.payload?.customerDetails?.companyName || '';

    const items = (vq.items || []).map((it) => ({
      itemCode: it.materialCode || '',
      itemName: it.materialName || '',
      description: it.description || '',
      drawingNo: '',
      hsnSac: it.hsnSac || '',
      quantity: it.quotedQty || it.requiredQty || 0,
      unit: it.unit || 'Nos',
      unitPrice: it.unitPrice || 0,
      gst: String(it.taxPct ?? 18)
    }));

    /* calculateTotals() treats discount as an absolute amount — mirror the same
       derivation the quotation → PO conversion uses when the stored total is absent */
    const gross = items.reduce((sum, it) => sum + Number(it.quantity) * Number(it.unitPrice), 0);
    const discount = Number(vq.discountAmount) || (gross * Number(vq.discountPct || 0)) / 100;

    navigate('/customer-purchase-order', {
      state: {
        fromQuotation: true,
        quotation: {
          quotationDetails: {
            quotationNumber: vq.quotationNumber || '',
            projectId: vq.projectId || '',
            placeOfSupply: '',
            discount: Number(discount.toFixed(2)),
            notes: vq.remarks || '',
            termsAndConditions: vq.otherTerms || vq.remarks || ''
          },
          customerDetails: customerName ? enrichCustomerDetails(customerName) : undefined,
          items
        }
      }
    });
  };

  const handleReject = async (quotationNumber) => {
    /* Rejecting decides the quotation's fate just like approving, so it is part
       of the same Admin-only approval step. */
    if (!canApprove) {
      alert('Only the Admin can approve or reject a vendor quotation.');
      return;
    }
    if (!window.confirm(`Reject vendor quotation ${quotationNumber}?`)) return;
    const rejectionReason = window.prompt(`Enter a reason for rejecting ${quotationNumber}:`);
    if (!rejectionReason?.trim()) return;
    try {
      const selected = quotations.find((q) => q.quotationNumber === quotationNumber);
      await rejectVendorQuotation(selected, rejectionReason);
      setQuotations(await listProcurementRecords('vendorQuotation'));
    } catch (err) {
      alert(err.message);
    }
  };

  const handleMarkRevisionSent = async (quotation) => {
    if (revisionRequestBusy || !canRequestRevision || quotation.status !== 'Rejected') return;
    if (!window.confirm('Have you contacted the vendor and sent the quotation revision request?')) return;
    const purchaseRemarks = window.prompt('Purchase remarks (optional):', '');
    if (purchaseRemarks === null) return;
    setRevisionRequestBusy(true);
    try {
      const result = await requestVendorQuotationRevision(quotation.quotationNumber, { purchaseRemarks });
      if (result?.status !== 'Revision Requested') throw new Error('The server did not confirm the revision request status.');
      const [historyResult, quotationsResult] = await Promise.allSettled([
        getVendorQuotationRevisionHistory(quotation.quotationNumber),
        listProcurementRecords('vendorQuotation')
      ]);
      const refreshWarnings = [];
      if (historyResult.status === 'fulfilled') {
        setRevisionHistoryByQuotation((current) => ({ ...current, [quotation.quotationNumber]: historyResult.value }));
        setRevisionHistoryErrors((current) => ({ ...current, [quotation.quotationNumber]: '' }));
      } else {
        refreshWarnings.push(`Revision history could not be refreshed: ${historyResult.reason.message}`);
      }
      if (quotationsResult.status === 'fulfilled') setQuotations(quotationsResult.value);
      else refreshWarnings.push(`Quotation list could not be refreshed: ${quotationsResult.reason.message}`);
      window.alert([`Revision request marked as sent for ${quotation.quotationNumber}.`, ...refreshWarnings].join('\n\n'));
    } catch (error) {
      alert(error.message);
    } finally {
      setRevisionRequestBusy(false);
    }
  };

  const handleBeginFollowup = (quotation) => {
    if (!canCreateFollowup || quotation.status !== 'Rejected') return;
    const lines = (quotation.items || []).map((item, index) => ({
      sourceLineNumber: Number(item.sourceLineNumber || item.indentLineNumber || index + 1),
      quantity: Number(item.quotedQty || item.requiredQty || 0),
      selected: false,
      item
    }));
    setFollowupQuotation(quotation);
    setFollowupVendor(null);
    setFollowupReason('');
    setFollowupLines(lines);
  };

  const handleCreateFollowup = async () => {
    const selected = followupLines.filter((line) => line.selected && Number(line.quantity) > 0);
    if (!followupQuotation || !followupVendor || !followupReason.trim() || !selected.length) {
      alert('Select another Vendor Master vendor, at least one material quantity, and the reason for changing vendors.');
      return;
    }
    try {
      setFollowupBusy(true);
      const result = await createVendorEnquiryFollowup(
        followupQuotation.enquiryNumber,
        followupQuotation.quotationNumber,
        followupReason.trim(),
        String(followupVendor.id || followupVendor.vendorCode || followupVendor.seq || ''),
        selected.map(({ sourceLineNumber, quantity }) => ({ sourceLineNumber, quantity: Number(quantity) })),
        `vendor-enquiry-followup:${crypto.randomUUID()}`
      );
      const record = result.record;
      const followupEmailDraft = {
        record,
        subject: `Vendor Enquiry ${record.enquiryNumber} – ${record.vendorName}`,
        body: `Dear ${record.vendorName},\n\nPlease find Vendor Enquiry ${record.enquiryNumber} for the selected materials attached/referenced below.\n\nThis is a follow-up to ${followupQuotation.quotationNumber} and Purchase Indent ${record.indentNumber || followupQuotation.indentNumber || '—'}.\n\nReason for this follow-up: ${followupReason.trim()}\n\nPlease submit your quotation with pricing, taxes, delivery details and payment terms.\n\nRegards,\nPurchase Department`,
        documentIds: [],
        idempotencyKey: `followup-email:${crypto.randomUUID()}`
      };
      setFollowupEmailDraft(followupEmailDraft);
      setFollowupEmailDocuments([]);
      setFollowupEmailDocumentsError('');
      setEnquiries(await listProcurementRecords('vendorEnquiry'));
      setFollowupQuotation(null);
      setFollowupVendor(null);
      setFollowupLines([]);
      setFollowupReason('');
      try {
        setFollowupEmailDocuments(await loadRelatedProcurementDocuments(followupQuotation.quotationNumber, followupQuotation.enquiryNumber));
      } catch (documentError) {
        setFollowupEmailDocumentsError(`Related procurement documents could not be loaded: ${documentError.message}`);
      }
    } catch (error) {
      alert(error.message);
    } finally {
      setFollowupBusy(false);
    }
  };

  const handleSendFollowupEmail = async () => {
    if (!followupEmailDraft || followupEmailBusy || !followupEmailDraft.body.trim()) return;
    setFollowupEmailBusy(true);
    try {
      const result = await sendVendorEnquiryEmail(followupEmailDraft.record.enquiryNumber, {
        subject: followupEmailDraft.subject,
        body: followupEmailDraft.body,
        documentIds: followupEmailDraft.documentIds,
        idempotencyKey: followupEmailDraft.idempotencyKey
      });
      if (result?.email?.status !== 'SENT') throw new Error('The server did not confirm vendor email delivery.');
      alert(`Vendor Enquiry email sent to ${followupEmailDraft.record.vendorName}.`);
      setFollowupEmailDraft(null);
    } catch (error) {
      if (error.status === 502) {
        setFollowupEmailDraft((draft) => draft ? { ...draft, idempotencyKey: `followup-email:${crypto.randomUUID()}` } : draft);
      }
      alert(error.message);
    } finally {
      setFollowupEmailBusy(false);
    }
  };

  const handleDelete = async (quotationNumber) => {
    if (!isAdmin() || !window.confirm(`Delete draft vendor quotation ${quotationNumber}? Submitted quotations use the controlled workflow.`)) return;
    try {
      const reason = window.prompt(`Reason for deleting draft quotation ${quotationNumber}?`);
      if (!reason?.trim()) return;
      const selected = quotations.find((q) => q.quotationNumber === quotationNumber);
      await deleteProcurementRecord('vendorQuotation', quotationNumber, selected.version, reason);
      setQuotations(await listProcurementRecords('vendorQuotation'));
    } catch (err) {
      alert(err.message);
    }
  };

  const toggleCompare = (vq) => {
    setCompareList((prev) => {
      const exists = prev.find((q) => q.quotationNumber === vq.quotationNumber);
      if (exists) return prev.filter((q) => q.quotationNumber !== vq.quotationNumber);
      return [...prev, vq];
    });
  };

  const handleViewPreview = (vq) => {
    navigate(`/vendor-quotations/preview/${encodeURIComponent(vq.quotationNumber)}`);
  };

  const handleActionChange = (vq, action) => {
    if (!action) return;
    if (action === 'viewPreview') {
      handleViewPreview(vq);
    } else if (action === 'edit' && canCreate && vq.status === QUOTATION_STATUS.DRAFT && !isConvertedQuotation(vq)) {
      handleEditQuotation(vq);
    } else if (action === 'createPO') {
      handleCreatePO(vq.quotationNumber);
    } else if (action === 'accept') {
      handleAccept(vq.quotationNumber);
    } else if (action === 'reject') {
      handleReject(vq.quotationNumber);
    } else if (action === 'customerPO') {
      handleCustomerPO(vq);
    } else if (action === 'viewHistory') {
      setViewDetail(vq.quotationNumber);
    } else if (action === 'markRevisionSent' && canRequestRevision) {
      handleMarkRevisionSent(vq);
    } else if (action === 'recordRevision' && canSubmitRevision) {
      handleEditQuotation(vq, true);
    } else if (action === 'followup' && canCreateFollowup) {
      handleBeginFollowup(vq);
    } else if (action === 'delete' && canCreate) {
      handleDelete(vq.quotationNumber);
    }
  };

  const currentQuotations = quotations;
  const sentEnquiries = enquiries.filter((e) =>
    ['Sent', 'Quotations Received'].includes(e.status) && hasPendingEnquiryVendor(e, currentQuotations)
  );

  if (creating && selectedEnquiry) {
    return (
      <div className="page-section vendor-quotation-page">
        <div className="page-header">
          <div>
            <h1>{revisingQuotation ? 'Submit Vendor Quotation Revision' : editingQuotation ? 'Edit Vendor Quotation' : 'Receive Vendor Quotation'}</h1>
            <p className="page-description">
              {editingQuotation ? `${revisingQuotation ? 'Revision for ' : 'Quotation: '}${editingQuotation.quotationNumber}` : `Enquiry: ${selectedEnquiry.enquiryNumber}`}
            </p>
          </div>
          <div className="header-actions">
            <img className="page-header-logo" src={logoUrl} alt={`${brandName} logo`} />
            <button className="button-secondary" onClick={handleBackToList}>
              Back to Quotations
            </button>
          </div>
        </div>

        {vendorMasterError && <div role="alert" className="form-error">{vendorMasterError}</div>}
        <div className="content-block">
          <div className="form-section">
            <div className="section-heading">
              <h3>Enquiry Reference</h3>
            </div>
            <div className="section-grid">
              {revisingQuotation && (
                <>
                  <div className="field-group">
                    <label>Original Vendor Quotation Number</label>
                    <input type="text" className="action-select" value={editingQuotation.quotationNumber} readOnly />
                  </div>
                  <div className="field-group">
                    <label>Revision Number</label>
                    <input type="text" className="action-select" value={String(Number(editingQuotation.activeRevisionNumber || 0) + 1).padStart(2, '0')} readOnly />
                  </div>
                </>
              )}
              <div className="field-group">
                <label>Enquiry No</label>
                <input type="text" className="action-select" value={selectedEnquiry.enquiryNumber} readOnly />
              </div>
              <div className="field-group">
                <label>PR Reference</label>
                <input type="text" className="action-select" value={selectedEnquiry.prNumber} readOnly />
              </div>
              <div className="field-group">
                <label>Project</label>
                <input type="text" className="action-select" value={selectedEnquiry.projectId || '-'} readOnly />
              </div>
            </div>
          </div>

          <div className="form-section" style={{ marginTop: '20px' }}>
            <div className="section-heading">
              <h3>Vendor Details</h3>
            </div>
            <div className="section-grid">
              {enquiryVendorChoices.length > 1 && (
                <div className="field-group">
                  <label>Vendor from Enquiry</label>
                  <select
                    className="action-select"
                    value={selectedVendorKey}
                    onChange={(e) => handleEnquiryVendorChange(e.target.value)}
                  >
                    {enquiryVendorChoices.map((vendor) => (
                      <option key={vendor.key} value={vendor.key}>{vendor.name}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="field-group">
                <label>Vendor Name *</label>
                {revisingQuotation ? (
                  <input type="text" className="action-select" value={editingQuotation.vendorName} readOnly />
                ) : (
                  <VendorMasterAutocomplete
                    className="action-select"
                    value={vendorName}
                    onChange={(value) => {
                      setVendorName(value);
                      if (value !== vendorName) setVendorId('');
                    }}
                    onSelect={handleVendorMasterPick}
                    placeholder="Vendor name"
                  />
                )}
              </div>
              <div className="field-group">
                <label>Contact Person</label>
                <input type="text" className="action-select" value={vendorContact} onChange={(e) => setVendorContact(e.target.value)} />
              </div>
              <div className="field-group">
                <label>Email</label>
                <input type="email" className="action-select" value={vendorEmail} onChange={(e) => setVendorEmail(e.target.value)} />
              </div>
            </div>
          </div>

          <div className="form-section" style={{ marginTop: '20px' }}>
            <div className="section-heading">
              <h3>Quoted Prices</h3>
            </div>
            <div className="history-table-wrapper vq-table-wrapper">
              <table className="history-table vq-items-table">
                <thead>
                  <tr>
                    <th>SL.No</th>
                    <th>Material</th>
                    <th>Description</th>
                    <th>Unit</th>
                    <th>Required</th>
                    <th>Quoted Qty</th>
                    <th>Unit Price (₹)</th>
                    <th>Disc %</th>
                    <th>Tax %</th>
                    <th>Tax Amt (₹)</th>
                    <th>Subtotal (₹)</th>
                    <th>Total (₹)</th>
                    <th>Delivery Days</th>
                    <th>Delivery Date</th>
                  </tr>
                </thead>
                <tbody>
                  {vqItems.map((it, idx) => (
                    <tr key={idx}>
                      <td>{idx + 1}</td>
                      <td><strong>{it.materialName || it.materialId}</strong></td>
                      <td><input type="text" className="action-select" value={it.description} onChange={(e) => updateVQItem(idx, 'description', e.target.value)} style={{ width: '130px', padding: '4px 6px' }} /></td>
                      <td>{it.unit}</td>
                      <td>{it.requiredQty}</td>
                      <td><input type="number" className="action-select" value={it.quotedQty} onChange={(e) => updateVQItem(idx, 'quotedQty', e.target.value)} style={{ width: '70px', padding: '4px 6px' }} /></td>
                      <td><input type="number" className="action-select" value={it.unitPrice} onChange={(e) => updateVQItem(idx, 'unitPrice', e.target.value)} style={{ width: '100px', padding: '4px 6px' }} /></td>
                      <td><input type="number" className="action-select" value={it.discount} onChange={(e) => updateVQItem(idx, 'discount', e.target.value)} style={{ width: '60px', padding: '4px 6px' }} /></td>
                      <td><input type="number" className="action-select" value={it.taxPct} onChange={(e) => updateVQItem(idx, 'taxPct', e.target.value)} style={{ width: '60px', padding: '4px 6px' }} /></td>
                      <td style={{ fontWeight: 600 }}>₹{Number(it.taxAmount || 0).toFixed(2)}</td>
                      <td>₹{((Number(it.quotedQty) || 0) * (Number(it.unitPrice) || 0) - (Number(it.discountAmount) || 0)).toFixed(2)}</td>
                      <td style={{ fontWeight: 600 }}>₹{Number(it.totalPrice || 0).toFixed(2)}</td>
                      <td><input type="number" className="action-select" value={it.deliveryDays} onChange={(e) => updateVQItem(idx, 'deliveryDays', e.target.value)} style={{ width: '70px', padding: '4px 6px' }} /></td>
                      <td><input type="date" className="action-select" value={it.deliveryDate} onChange={(e) => updateVQItem(idx, 'deliveryDate', e.target.value)} style={{ width: '140px', padding: '4px 6px' }} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="form-section" style={{ marginTop: '20px' }}>
            <div className="section-heading">
              <h3>Terms</h3>
            </div>
            <div className="section-grid">
              <div className="field-group">
                <label>Overall Delivery (days)</label>
                <input type="number" className="action-select" value={deliveryDays} onChange={(e) => setDeliveryDays(e.target.value)} />
              </div>
              <div className="field-group">
                <label>Payment Terms</label>
                <input type="text" className="action-select" value={paymentTerms} onChange={(e) => setPaymentTerms(e.target.value)} placeholder="e.g. 30 days" />
              </div>
              <div className="field-group">
                <label>Validity</label>
                <input type="text" className="action-select" value={validity} onChange={(e) => setValidity(e.target.value)} placeholder="e.g. 30 days" />
              </div>
              <div className="field-group">
                <label>Quotation Date</label>
                <input type="date" className="action-select" value={quotationDate} onChange={(e) => setQuotationDate(e.target.value)} />
              </div>
              <div className="field-group">
                <label>Other Quotation Terms</label>
                <input type="text" className="action-select" value={otherTerms} onChange={(e) => setOtherTerms(e.target.value)} placeholder="e.g. material to be new stock, packing extra" />
              </div>
            </div>
            <div className="tax-summary" style={{ marginTop: '16px' }}>
              <div className="tax-summary-row">
                <span>Subtotal</span>
                <span>₹{totalAmount.toFixed(2)}</span>
              </div>
              <div className="tax-summary-row">
                <span>Tax / GST</span>
                <span>₹{totalTax.toFixed(2)}</span>
              </div>
              <div className="tax-summary-row total">
                <span>Total Amount</span>
                <span style={{ fontWeight: 700, fontSize: '16px' }}>₹{grandTotal.toFixed(2)}</span>
              </div>
            </div>
          </div>

          {revisingQuotation && (
            <div className="form-section" style={{ marginTop: '20px' }}>
              <div className="section-heading">
                <h3>Revised Quotation Documents</h3>
              </div>
              <div className="field-group">
                <label htmlFor="vq-revision-files">Revised quotation PDF *</label>
                <input
                  id="vq-revision-files"
                  className="action-select"
                  type="file"
                  accept="application/pdf,.pdf"
                  onChange={(event) => setRevisionFiles(Array.from(event.target.files || []).slice(0, 1))}
                />
                <small>The revised quotation PDF is stored against revision {String(Number(editingQuotation.activeRevisionNumber || 0) + 1).padStart(2, '0')}.</small>
              </div>
            </div>
          )}

          <div className="form-section" style={{ marginTop: '20px' }}>
            <div className="section-heading">
              <h3>Remarks</h3>
            </div>
            <div className="field-group full-width">
              <textarea className="action-select" rows={2} value={vqRemarks} onChange={(e) => setVqRemarks(e.target.value)} style={{ resize: 'vertical' }} />
            </div>
          </div>

          {saveError && (
            <div className="form-error vq-save-message" role="alert">{saveError}</div>
          )}

          <div className="form-actions" style={{ marginTop: '20px' }}>
            <button type="button" className="button-primary" onClick={handleCreateVQ} disabled={busy}>{(busy) && <ButtonLoader />}{(busy) && <ButtonLoader />}{busy ? 'Saving' : revisingQuotation ? 'Submit Revision for Admin Review' : editingQuotation ? 'Update Vendor Quotation' : 'Save Vendor Quotation'}</button>
            <button type="button" className="button-secondary" onClick={handleBackToList} disabled={busy}>Cancel</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page-section vendor-quotation-page">
      <div className="page-header">
        <div>
          <h1>Vendor Quotations</h1>
        </div>
        <div className="header-actions">
          <img className="page-header-logo" src={logoUrl} alt={`${brandName} logo`} />
          {sentEnquiries.length > 0 && (
            <button className="button-primary" onClick={() => handleSelectEnquiry(sentEnquiries[0])}>
              + Receive Vendor Quotation
            </button>
          )}
        </div>
      </div>
      {successMessage && (
        <div className="success-message vq-save-success" role="status">{successMessage}</div>
      )}
      {vendorMasterError && <div role="alert" className="form-error">{vendorMasterError}</div>}
      {/* Enquiries Ready for VQ */}
      {sentEnquiries.length > 0 && (
        <div className="content-block">
          <div className="block-header">
            <div>
              <h2>Enquiries Ready for Vendor Quotation</h2>
              <p className="section-description">Select an enquiry to receive a vendor quotation.</p>
            </div>
            <span className="count-badge">{sentEnquiries.length} Enquiries</span>
          </div>
          <div className="history-table-wrapper vq-table-wrapper">
            <table className="history-table vq-enquiry-table">
              <thead>
                <tr>
                  <th>Enquiry No</th>
                  <th>PR Ref</th>
                  <th>Project</th>
                  <th>Vendors</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {sentEnquiries.map((enq) => (
                  <tr key={enq.enquiryNumber}>
                    <td><strong>{enq.enquiryNumber}</strong></td>
                    <td>{enq.prNumber}</td>
                    <td>{enq.projectId || '-'}</td>
                    <td>{enq.vendors?.length || 0}</td>
                    <td><StatusBadge status={enq.status} /></td>
                    <td>
                      <button
                        type="button"
                        className="button-small"
                        style={{ background: '#2563eb', color: '#ffffff', borderColor: '#1d4ed8' }}
                        onClick={() => handleSelectEnquiry(enq)}
                      >
                        Receive VQ
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {followupQuotation && (
        <section className="content-block" aria-labelledby="vq-followup-title">
          <div className="block-header">
            <div>
              <h2 id="vq-followup-title">Create Follow-up Enquiry</h2>
              <p className="section-description">Rejected quotation {followupQuotation.quotationNumber}; select only the material lines to transfer to another vendor.</p>
            </div>
            <button type="button" className="button-secondary" onClick={() => setFollowupQuotation(null)}>Cancel</button>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label>Alternate Vendor from Vendor Master *</label>
              <VendorMasterAutocomplete
                className="action-select"
                searchRecords={searchVendorEnquiryVendors}
                value={followupVendor?.name || ''}
                onChange={(name) => {
                  if (!followupVendor || followupVendor.name !== name) setFollowupVendor(null);
                }}
                onSelect={setFollowupVendor}
                placeholder="Search another vendor..."
              />
            </div>
            <div className="field-group">
              <label>Reason for changing vendor *</label>
              <textarea className="action-select" rows={2} value={followupReason} onChange={(event) => setFollowupReason(event.target.value)} />
            </div>
          </div>
          <div className="history-table-wrapper vq-table-wrapper">
            <table className="history-table">
              <thead><tr><th>Select</th><th>Material</th><th>Required / Quoted Qty</th><th>Follow-up Qty</th></tr></thead>
              <tbody>
                {followupLines.map((line, index) => (
                  <tr key={`${line.sourceLineNumber}-${index}`}>
                    <td><input aria-label={`Select ${line.item.materialName || 'material'} line`} type="checkbox" checked={line.selected} onChange={(event) => setFollowupLines((rows) => rows.map((row, rowIndex) => rowIndex === index ? { ...row, selected: event.target.checked } : row))} /></td>
                    <td>{line.item.materialName || line.item.materialCode || line.item.materialId}</td>
                    <td>{line.item.quotedQty || line.item.requiredQty || line.item.allocatedQty || 0}</td>
                    <td><input className="action-select" type="number" min="0" max={line.item.quotedQty || line.item.requiredQty || line.item.allocatedQty} value={line.quantity} disabled={!line.selected} onChange={(event) => setFollowupLines((rows) => rows.map((row, rowIndex) => rowIndex === index ? { ...row, quantity: event.target.value } : row))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="form-actions">
            <button type="button" className="button-primary" onClick={handleCreateFollowup} disabled={followupBusy}>{(followupBusy) && <ButtonLoader />}{(followupBusy) && <ButtonLoader />}{followupBusy ? 'Creating' : 'Create Follow-up Enquiry'}</button>
          </div>
        </section>
      )}

      {followupEmailDraft && (
        <section className="content-block" aria-labelledby="vq-followup-email-title">
          <div className="block-header">
            <div>
              <h2 id="vq-followup-email-title">Email Follow-up Vendor Enquiry</h2>
              <p className="section-description">
                {followupEmailDraft.record.enquiryNumber} · {followupEmailDraft.record.vendorName} · Recipient is resolved from the current Vendor Master record.
              </p>
            </div>
            <button type="button" className="button-secondary" onClick={() => setFollowupEmailDraft(null)} disabled={followupEmailBusy}>Close</button>
          </div>
          <div className="section-grid">
            <div className="field-group">
              <label htmlFor="vq-followup-email-subject">Email subject *</label>
              <input id="vq-followup-email-subject" className="action-select" value={followupEmailDraft.subject} onChange={(event) => setFollowupEmailDraft((draft) => ({ ...draft, subject: event.target.value }))} />
            </div>
            <div className="field-group full-width">
              <label htmlFor="vq-followup-email-body">Enquiry email and remarks *</label>
              <textarea id="vq-followup-email-body" className="action-select" rows={8} value={followupEmailDraft.body} onChange={(event) => setFollowupEmailDraft((draft) => ({ ...draft, body: event.target.value }))} />
            </div>
          </div>
          <div className="field-group">
            <strong>Attach existing enquiry/quotation documents</strong>
            {followupEmailDocumentsError && <p className="form-error" role="alert">{followupEmailDocumentsError}</p>}
            {followupEmailDocuments.length ? followupEmailDocuments.map((document) => (
              <label key={document.id} className="vq-email-document-option">
                <input
                  type="checkbox"
                  checked={followupEmailDraft.documentIds.includes(document.id)}
                  onChange={(event) => setFollowupEmailDraft((draft) => ({
                    ...draft,
                    documentIds: event.target.checked
                      ? [...draft.documentIds, document.id]
                      : draft.documentIds.filter((id) => id !== document.id)
                  }))}
                />
                {document.fileName} · {document.category.replaceAll('_', ' ')}
              </label>
            )) : !followupEmailDocumentsError && <p>No existing procurement documents are available to attach.</p>}
          </div>
          <div className="form-actions">
            <button type="button" className="button-primary" onClick={handleSendFollowupEmail} disabled={followupEmailBusy || !followupEmailDraft.subject.trim() || !followupEmailDraft.body.trim()}>
              {(followupEmailBusy) && <ButtonLoader />}{followupEmailBusy ? 'Sending enquiry' : 'Send Vendor Enquiry Email'}
            </button>
          </div>
        </section>
      )}

      {/* Compare Section */}
      {compareList.length >= 2 && (
        <div className="content-block">
          <div className="block-header">
            <div>
              <h2>Compare Vendor Quotations</h2>
              <p className="section-description">Side-by-side comparison of selected quotations.</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <button type="button" className="button-secondary button-small" onClick={() => setCompareList([])}>Clear Comparison</button>
              <span className="count-badge">{compareList.length} Selected</span>
            </div>
          </div>
          <div className="history-table-wrapper vq-table-wrapper">
            <table className="history-table vq-comparison-table">
              <thead>
                <tr>
                  <th>Vendor</th>
                  <th>Quotation No</th>
                  {compareList[0]?.items?.map((it, idx) => <th key={idx}>{it.materialName}</th>)}
                  <th className="vq-total-cell">Total Amount</th>
                  <th className="vq-delivery-cell">Delivery</th>
                  <th>Payment</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {compareList.map((vq) => (
                  <tr key={vq.quotationNumber}>
                    <td><strong>{vq.vendorName}</strong></td>
                    <td>{vq.quotationNumber}</td>
                    {vq.items?.map((it, idx) => (
                      <td key={idx} className="vq-comparison-item-cell">₹{Number(it.unitPrice || 0).toFixed(2)} x {it.quotedQty}</td>
                    ))}
                    <td className="vq-total-cell">₹{Number(vq.totalAmount || 0).toFixed(2)}</td>
                    <td className="vq-delivery-cell">{Number(vq.deliveryDays) > 0 ? `${vq.deliveryDays} days` : '—'}</td>
                    <td>{vq.paymentTerms || '-'}</td>
                    <td>
                      {['Accepted', 'Approved'].includes(vq.status) ? (
                        <span style={{ color: '#16a34a', fontWeight: 600 }}>Approved</span>
                      ) : vq.status === 'Rejected' ? (
                        <span style={{ color: '#991b1b', fontWeight: 600 }}>Rejected</span>
                      ) : canApprove && vq.status === 'Received' ? (
                        <button type="button" className="button-small" style={{ background: '#16a34a', color: '#ffffff', borderColor: '#15803d' }} onClick={() => handleAccept(vq.quotationNumber)}>Approve</button>
                      ) : vq.status === 'Received' ? (
                        <span style={{ color: '#64748b', fontSize: '12px' }}>Awaiting Admin approval</span>
                      ) : <StatusBadge status={vq.status} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* All Vendor Quotations */}
      <div className="content-block">
        <div className="block-header">
          <div>
            <h2>Vendor Quotation History</h2>
            <p className="section-description">All received vendor quotations and their status.</p>
          </div>
          <span className="count-badge">
            {quotations.length} Quotation{quotations.length !== 1 ? 's' : ''}
          </span>
        </div>
        <RecordSearchBar value={quotationSearch} onChange={setQuotationSearch} placeholder="Search quotation, enquiry, vendor, PR, PO, amount, status..." label="Search vendor quotation history" />

        {quotations.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">+</div>
            <h3>No vendor quotations yet</h3>
            <p>Receive vendor quotations from an enquiry to compare and select.</p>
            {sentEnquiries.length > 0 && (
              <button className="button-primary" onClick={() => handleSelectEnquiry(sentEnquiries[0])}>
                + Receive Vendor Quotation
              </button>
            )}
          </div>
        ) : filteredQuotations.length === 0 ? (
          <div className="empty-state"><h3>No vendor quotations match your search</h3><p>Clear the search to see all quotations.</p></div>
        ) : (
          <div className="history-table-wrapper vq-table-wrapper">
            <table className="history-table vq-history-table">
              <thead>
                <tr>
                  <th>Quotation</th>
                  <th>Enquiry / Indent</th>
                  <th>Sales Order / Project</th>
                  <th>Vendor</th>
                  <th className="vq-count-cell">Items</th>
                  <th className="vq-total-cell">Total</th>
                  <th className="vq-delivery-cell">Delivery</th>
                  <th>Status</th>
                  <th>PO</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredQuotations.map((vq) => {
                  const poNumber = poNumberOf(vq);
                  const canCreatePO = canCreatePOFromQuotation(vq.quotationNumber).allowed;
                  const revisionHistory = revisionHistoryByQuotation[vq.quotationNumber];
                  const activeRevisionNumber = Number(revisionHistory?.activeRevisionNumber ?? vq.activeRevisionNumber ?? 0);
                  const activeRevisionEvents = (revisionHistory?.activity || []).filter((event) => event.revisionNumber === activeRevisionNumber);
                  const latestRevisionEvent = activeRevisionEvents[activeRevisionEvents.length - 1]?.type || '';
                  return (
                  <tr key={vq.quotationNumber}>
                    <td className="vq-quotation-cell">
                      <strong className="vq-id-value">{vq.quotationNumber}</strong>
                      <small className="vq-secondary-text">{dateOnly(vq.quotationDate || vq.createdAt) || '—'}</small>
                    </td>
                    <td className="vq-id-cell">
                      <span>{vq.enquiryNumber || '—'}</span>
                      <small className="vq-secondary-text">{vq.indentNumber || '—'}</small>
                    </td>
                    <td className="vq-id-cell">
                      <span>{vq.soNumber || '—'}</span>
                      <small className="vq-secondary-text">{vq.projectId || '—'}</small>
                    </td>
                    <td className="vq-vendor-cell" title={vq.vendorName}>
                      <span className="vq-vendor-name">{vq.vendorName}</span>
                    </td>
                    <td className="vq-count-cell">{vq.items?.length || 0}</td>
                    <td className="vq-total-cell">₹ {Number(vq.totalAmount || 0).toFixed(2)}</td>
                    <td className="vq-delivery-cell">{Number(vq.deliveryDays) > 0 ? `${vq.deliveryDays} days` : '—'}</td>
                    <td>
                      <StatusBadge status={vq.status} />
                      {vq.status === QUOTATION_STATUS.RECEIVED && !canApprove && (
                        <div className="vq-secondary-text vq-status-note">
                          Awaiting Admin approval
                        </div>
                      )}
                      {vq.acceptedBy && (
                        <div className="vq-secondary-text vq-status-note">
                          {vq.acceptedBy} · {dateOnly(vq.acceptedDate)} {vq.acceptedTime || ''}
                        </div>
                      )}
                    </td>
                    <td className="vq-id-value">{poNumber ? <strong>{poNumber}</strong> : '—'}</td>
                    <td className="vq-action-cell">
                      <div className="vq-action-stack">
                        {poNumber && (
                          <button
                            type="button"
                            className="button-secondary button-small"
                            onClick={() => handleViewPO(vq.quotationNumber)}
                          >
                            View Purchase Order
                          </button>
                        )}
                        <select
                          className="action-select"
                          defaultValue=""
                          onChange={(e) => {
                            handleActionChange(vq, e.target.value);
                            e.target.value = '';
                          }}
                        >
                          <option value="" disabled>Action</option>
                          {canCreatePO && <option value="createPO">Create Purchase Order</option>}
                          <option value="viewPreview">View / Print Preview</option>
                          <option value="viewHistory">View Quotation / Revision History</option>
                          <option value="customerPO">Customer Purchase Order</option>
                          {vq.status === 'Rejected' && canRequestRevision && latestRevisionEvent === 'REJECTED' && <option value="markRevisionSent">Mark Revision Request as Sent</option>}
                          {vq.status === 'Rejected' && canSubmitRevision && latestRevisionEvent === 'REQUESTED' && <option value="recordRevision">Record Revised Quotation</option>}
                          {vq.status === 'Rejected' && canCreateFollowup && <option value="followup">Choose Another Vendor</option>}
                          {canCreate && vq.status === QUOTATION_STATUS.DRAFT && !isConvertedQuotation(vq) && (
                            <option value="edit">Edit Draft Quotation</option>
                          )}
                          {vq.status === QUOTATION_STATUS.RECEIVED && canApprove && <option value="accept">Approve Quotation</option>}
                          {vq.status === QUOTATION_STATUS.RECEIVED && canApprove && <option value="reject" style={{ color: '#dc2626' }}>Reject Quotation</option>}
                          {vq.status === QUOTATION_STATUS.RECEIVED && !canApprove && (
                            <option value="awaiting" disabled>Awaiting Admin approval</option>
                          )}
                          {isAdmin() && vq.status === QUOTATION_STATUS.DRAFT && (
                            <option value="delete" style={{ color: '#dc2626' }}>Delete Quotation</option>
                          )}
                        </select>
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Detail Modal */}
      {viewDetail && (() => {
        const vq = quotations.find((q) => q.quotationNumber === viewDetail);
        if (!vq) return null;
        const revisionHistory = revisionHistoryByQuotation[vq.quotationNumber];
        const poNumber = poNumberOf(vq);
        const canCreatePO = canCreatePOFromQuotation(vq.quotationNumber).allowed;
        return (
          <div className="template-modal-backdrop no-print" onMouseDown={() => setViewDetail(null)}>
            <div className="template-modal" style={{ maxWidth: '820px' }} onMouseDown={(e) => e.stopPropagation()}>
              <div className="template-modal-header">
                <div>
                  <h3>Vendor Quotation ({vq.quotationNumber})</h3>
                  <p>{vq.vendorName}</p>
                </div>
                <button type="button" className="template-modal-close" onClick={() => setViewDetail(null)}>×</button>
              </div>

              <div style={{ padding: '16px 0', fontSize: '13px', lineHeight: '1.6' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: '10px', marginBottom: '14px', background: '#f8fafc', padding: '12px', borderRadius: '8px' }}>
                  <div><strong>Vendor:</strong> {vq.vendorName}</div>
                  <div><strong>Contact:</strong> {vq.vendorContact || '-'}</div>
                  <div><strong>Email:</strong> {vq.vendorEmail || '-'}</div>
                  <div><strong>Status:</strong> <StatusBadge status={vq.status} /></div>
                  <div><strong>Quotation Date:</strong> {dateOnly(vq.quotationDate || vq.createdAt) || '-'}</div>
                  <div><strong>Project ID:</strong> {vq.projectId || '-'}</div>
                  <div><strong>Purchase Indent:</strong> {vq.indentNumber || '-'}</div>
                  <div><strong>Vendor Enquiry:</strong> {vq.enquiryNumber || '-'}</div>
                  <div><strong>Sales Order:</strong> {vq.soNumber || '-'}</div>
                  <div><strong>Delivery:</strong> {vq.deliveryDays || '-'} days</div>
                  <div><strong>Payment:</strong> {vq.paymentTerms || '-'}</div>
                  <div><strong>Validity:</strong> {vq.validity || '-'}</div>
                  <div><strong>Subtotal:</strong> {rupees(vq.subtotal ?? vq.totalAmount)}</div>
                  <div><strong>Tax / GST:</strong> {rupees(vq.taxAmount)}</div>
                  <div><strong>Total:</strong> {rupees(vq.totalWithTax ?? vq.totalAmount)}</div>
                  <div><strong>Purchase Order:</strong> {poNumber || '-'}</div>
                  {vq.acceptedBy && (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <strong>Approved:</strong> ✓ {vq.acceptedBy} on {dateOnly(vq.acceptedDate)} at {vq.acceptedTime || '-'}
                    </div>
                  )}
                  {vq.rejectedBy && (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <strong>Rejected:</strong> {vq.rejectedBy} on {dateOnly(vq.rejectedDate || vq.rejectedAt)}
                      {vq.rejectionReason ? ` · ${vq.rejectionReason}` : ''}
                    </div>
                  )}
                </div>

                <strong style={{ fontSize: '14px', color: '#0f172a' }}>Quoted Materials:</strong>
                <div className="vq-table-wrapper vq-modal-table-wrapper" style={{ marginTop: '8px', border: '1px solid #e2e8f0', borderRadius: '6px' }}>
                  <table className="history-table vq-modal-items-table" style={{ margin: 0 }}>
                    <thead>
                      <tr>
                        <th>SL.No</th>
                        <th>Material</th>
                        <th>Description</th>
                        <th>Unit</th>
                        <th>Qty</th>
                        <th>Unit Price</th>
                        <th>Disc %</th>
                        <th>Tax %</th>
                        <th>Tax Amt</th>
                        <th>Total</th>
                        <th>Delivery</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(vq.items || []).map((it, idx) => (
                        <tr key={idx}>
                          <td>{idx + 1}</td>
                          <td><strong>{it.materialName || it.materialId}</strong></td>
                          <td>{it.description || '-'}</td>
                          <td>{it.unit}</td>
                          <td>{it.quotedQty || it.requiredQty}</td>
                          <td>₹{Number(it.unitPrice || 0).toFixed(2)}</td>
                          <td>{Number(it.discount || 0).toFixed(2)}</td>
                          <td>{Number(it.taxPct || 0).toFixed(2)}</td>
                          <td>₹{Number(it.taxAmount || 0).toFixed(2)}</td>
                          <td style={{ fontWeight: 600 }}>₹{Number(it.totalPrice || 0).toFixed(2)}</td>
                          <td>{it.deliveryDays || it.deliveryDate || '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div style={{ marginTop: '14px' }}>
                  <strong style={{ fontSize: '14px', color: '#0f172a' }}>Revision Activity History</strong>
                  {revisionHistoryErrors[vq.quotationNumber] && <p className="form-error" role="alert">{revisionHistoryErrors[vq.quotationNumber]}</p>}
                  {revisionHistory?.activity?.length ? revisionHistory.activity.map((event, index) => (
                    <p key={`${event.type}-${event.revisionNumber}-${event.at}-${index}`}>
                      {revisionActivityLabel(event)} · {event.revisionNumber === 0 ? 'Original' : `Revision ${String(event.revisionNumber).padStart(2, '0')}`}
                      {' · Status: '}{revisionActivityStatus(event)}
                      {' · '}{event.actorName || event.actorEmail || '—'}
                      {event.actorDepartment ? ` · ${event.actorDepartment}` : ''}
                      {event.actorRole ? ` (${event.actorRole})` : ''}
                      {event.at ? ` · ${new Date(event.at).toLocaleString()}` : ''}
                      {event.rejectionReason ? ` · Rejection reason: ${event.rejectionReason}` : ''}
                      {event.purchaseRemarks ? ` · Purchase remarks: ${event.purchaseRemarks}` : ''}
                      {!event.purchaseRemarks && event.reason ? ` · ${event.reason}` : ''}
                    </p>
                  )) : !revisionHistoryErrors[vq.quotationNumber] ? <p role="status" aria-label="Loading"><span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /></p> : null}
                </div>

                {(vq.otherTerms || vq.remarks) && (
                  <div style={{ marginTop: '14px', background: '#fefce8', border: '1px solid #fef08a', padding: '10px', borderRadius: '6px', wordBreak: 'break-word' }}>
                    {vq.otherTerms && <><strong>Other Terms:</strong> <div style={{ color: '#713f12', marginTop: '4px' }}>{vq.otherTerms}</div></>}
                    {vq.remarks && <><strong>Remarks:</strong> <div style={{ color: '#713f12', marginTop: '4px' }}>{vq.remarks}</div></>}
                  </div>
                )}
              </div>

              <div className="template-modal-actions">
                <button className="button-secondary" onClick={() => setViewDetail(null)}>Close</button>
                {vq.status === QUOTATION_STATUS.RECEIVED && canApprove && (
                  <button className="button-primary" onClick={() => { setViewDetail(null); handleAccept(vq.quotationNumber); }}>
                    Approve Quotation
                  </button>
                )}
                {vq.status === QUOTATION_STATUS.RECEIVED && canApprove && (
                  <button className="button-secondary" onClick={() => { setViewDetail(null); handleReject(vq.quotationNumber); }}>
                    Reject Quotation
                  </button>
                )}
                {vq.status === QUOTATION_STATUS.RECEIVED && !canApprove && (
                  <span style={{ alignSelf: 'center', color: '#64748b', fontSize: '13px' }}>
                    Awaiting Admin approval
                  </span>
                )}
                {canCreatePO && (
                  <button className="button-primary" onClick={() => { setViewDetail(null); handleCreatePO(vq.quotationNumber); }}>
                    Create Purchase Order
                  </button>
                )}
                {poNumber && (
                  <button className="button-primary" onClick={() => { setViewDetail(null); handleViewPO(vq.quotationNumber); }}>
                    View Purchase Order
                  </button>
                )}
                <button
                  className="button-secondary"
                  style={{ color: '#0369a1', borderColor: '#bae6fd', background: '#f0f9ff', fontWeight: '600' }}
                  onClick={() => {
                    const vqData = vq;
                    setViewDetail(null);
                    handleViewPreview(vqData);
                  }}
                >
                  View Preview
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};

export default VendorQuotationPage;

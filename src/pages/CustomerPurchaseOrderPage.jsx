import React, { useState, useEffect, useMemo, useRef } from 'react';
import AddableSelect from '../components/AddableSelect.jsx';
import { DEFAULT_UNITS } from '../utils/addableMasters.js';
import { useLocation, useNavigate } from 'react-router-dom';
import { NEUTRAL_LOGO_DATA_URI as defaultLogoUrl } from '../utils/companyBranding.js';
import { useCompanyBranding, getCompanyProfile } from '../utils/companyBranding.js';
import { calculateLineAmount, calculateGSTAmount, calculateTotals } from '../utils/calculations.js';
import { amountInWords as wordsFor, convertToINR, CURRENCIES, getCurrency, isForeignCurrency, money, moneyPlain } from '../utils/currency.js';
import { generateQuotationPDF } from '../services/pdfGenerator.js';
import WorkflowNavigator from '../components/WorkflowNavigator.jsx';
import ProjectIdAutocomplete from '../components/ProjectIdAutocomplete.jsx';
import { listQuotations } from '../services/quotationApi.js';
import ExcelImportDialog from '../components/ExcelImportDialog.jsx';
import CustomerPOItemImportDialog from '../components/CustomerPOItemImportDialog.jsx';
import { appendImportedCustomerPOItems } from '../utils/customerPOItemExcelImport.js';
import {
  importCustomerPurchaseOrders,
  getCustomerPurchaseOrders,
  getCustomerPurchaseOrder,
  createCustomerPurchaseOrder,
  updateCustomerPurchaseOrder,
  deleteCustomerPurchaseOrder,
  listCustomerPurchaseOrderAttachments,
  uploadCustomerPurchaseOrderAttachment,
  getCustomerPurchaseOrderAttachmentContent,
  removeCustomerPurchaseOrderAttachment
} from '../services/customerPurchaseOrderApi.js';
import { isAdmin } from '../utils/auth.js';
import { CUSTOMER_PO_EXCEL_COLUMNS, validateCustomerPOExcelRecord } from '../utils/customerPOExcelImport.js';
import { Download, Eye, Upload, X } from 'lucide-react';
import { getFinancialYearInfo } from '../utils/financialYear.js';
import { normalizeCustomerDetails } from '../utils/customerDetails.js';
import { formatCustomerPhone } from '../../shared/customerPhone.js';
import { getEnquiry } from '../services/enquiryApi.js';
import { getMaster } from '../services/masterApi.js';
import { listSalesOrders } from '../services/salesOrderApi.js';
import { calculateTierPricedItem } from '../utils/quotationPricing.js';
import {
  getEligibleQuotationsForProject,
  getCustomerPOQuotationCustomerDetails,
  hasCustomerPOCustomerData,
  isEligibleCustomerPOQuotation,
  isCustomerPOQuotationForProject,
  resolveCustomerPOQuotation
} from '../utils/customerPOQuotation.js';
import {
  resolveCustomerPOItemAmount,
  updateCustomerPOItemField,
  validateCustomerPOItemForSave
} from '../utils/customerPOItems.js';
import CountryCodePhoneInput from '../components/CountryCodePhoneInput.jsx';
import SearchableSelect from '../components/SearchableSelect.jsx';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const emptyItem = {
  itemCode: '',
  itemName: '',
  partNumber: '',
  hsnSac: '',
  dueDate: '',
  quantity: '',
  unit: 'Nos',
  unitPrice: '',
  gst: '18'
};
const CUSTOMER_PO_ATTACHMENT_ACCEPT = '.pdf,.jpg,.jpeg,.png,.doc,.docx,.xls,.xlsx';
const CUSTOMER_PO_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
const formatAttachmentSize = (size) => {
  const bytes = Number(size) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const CustomerPurchaseOrderPage = () => {
  const { logoUrl, companyName: brandName, company: brandCompany } = useCompanyBranding(defaultLogoUrl);
  const location = useLocation();
  const navigate = useNavigate();

  const [mode, setMode] = useState('list'); // 'list' | 'create' | 'view'
  const [history, setHistory] = useState([]);
  const [quotationList, setQuotationList] = useState([]);
  const [quotationLookupMessage, setQuotationLookupMessage] = useState(null);
  const [selectedProject, setSelectedProject] = useState(null);
  const [selectedPO, setSelectedPO] = useState(null);
  const [selectedPOVersion, setSelectedPOVersion] = useState(null);
  const [editingPOVersion, setEditingPOVersion] = useState(null);
  const [formError, setFormError] = useState('');
  const createToken = useRef(globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`);
  const quotationLookupSequence = useRef(0);
  const appliedQuotationRef = useRef('');
  const selectedProjectIdRef = useRef('');
  const [showExcelImport, setShowExcelImport] = useState(false);
  const [customerPoAttachments, setCustomerPoAttachments] = useState([]);
  const [pendingCustomerPoFiles, setPendingCustomerPoFiles] = useState([]);
  const [customerPoAttachmentError, setCustomerPoAttachmentError] = useState('');
  const [customerPoAttachmentBusy, setCustomerPoAttachmentBusy] = useState(false);
  const [customerPoAttachmentDragging, setCustomerPoAttachmentDragging] = useState(false);
  const [customerPoAttachmentPreview, setCustomerPoAttachmentPreview] = useState(null);
  const customerPoAttachmentInput = useRef(null);
  const customerPoAttachmentPreviewUrl = useRef('');

  useEffect(() => () => {
    if (customerPoAttachmentPreviewUrl.current) URL.revokeObjectURL(customerPoAttachmentPreviewUrl.current);
  }, []);

  // Filter & Pagination States
  const [sourceTab, setSourceTab] = useState('all'); // 'all' | 'live' | 'legacy'
  const [fyFilter, setFyFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [loadError, setLoadError] = useState('');
  const pageSize = 30;

  const customerPOImportColumns = CUSTOMER_PO_EXCEL_COLUMNS;
  const validateCustomerPORow = (record) => {
    return validateCustomerPOExcelRecord(record);
  };
  const importCustomerPOs = async (records) => {
    const payloadRecords = records.map((record) => ({
      ...record,
      amountInWords: wordsFor(record.items.reduce((sum, item) => sum + item.amount, 0), 'INR')
    }));
    const result = await importCustomerPurchaseOrders(payloadRecords);
    try {
      const savedRecords = await getCustomerPurchaseOrders();
      setHistory(savedRecords);
    } catch (error) {
      console.error('Customer PO import committed, but the dashboard refresh failed', error);
    }
    return { ...result, success: result.newHeaders ?? result.imported, skipped: result.skippedItems ?? 0, outcomes: result.outcomes };
  };
  // Form states
  const [poDetails, setPoDetails] = useState({
    customerPoNumber: '',
    customerPoDate: new Date().toISOString().slice(0, 10),
    deliveryDueDate: new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10),
    quotationRef: '',
    projectId: '',
    placeOfSupply: '',
    poStatus: 'Received', // 'Received' | 'Verified' | 'Accepted' | 'Converted to SO'
    discount: '',
    currency: 'INR',
    exchangeRate: '',
    rateDate: '',
    rateAtConversion: '',
    taxMode: 'intra',
    notes: '',
    termsAndConditions: ''
  });

  const [customerDetails, setCustomerDetails] = useState({
    customerName: '',
    companyName: '',
    address: '',
    contactNumber: '',
    countryCode: '',
    nationalNumber: '',
    countryIso: '',
    email: '',
    gstNumber: '',
    state: ''
  });

  const [companyDetails, setCompanyDetails] = useState(() => getCompanyProfile());

  const [items, setItems] = useState([{ ...emptyItem }]);
  const [showItemImport, setShowItemImport] = useState(false);

  const handleImportPOItems = (importedItems) => {
    if (!Array.isArray(importedItems) || !importedItems.length) return;
    setFormError('');
    setItems((current) => appendImportedCustomerPOItems(current, importedItems));
    setShowItemImport(false);
  };

  // Customer PO records are stored centrally in PostgreSQL.
  useEffect(() => {
    let active = true;
    const refreshCustomerPOs = () => getCustomerPurchaseOrders()
      .then((records) => { if (active) { setHistory(records); setLoadError(''); } })
      .catch((error) => { if (active) setLoadError(`Could not load current Customer POs from PostgreSQL: ${error.message}`); });
    refreshCustomerPOs();
    const refreshTimer = window.setInterval(refreshCustomerPOs, 15000);
    listQuotations().then((records) => { if (active) setQuotationList(records); })
      .catch((error) => { if (active) setLoadError(`Could not load quotations from PostgreSQL: ${error.message}`); });
    return () => { active = false; window.clearInterval(refreshTimer); };
  }, []);

  const [projectAutoLinkMsg, setProjectAutoLinkMsg] = useState('');

  // Customer PO records from live ERP history
  const allRecords = useMemo(() => {
    return history.map((h) => ({
      ...h,
      isLegacy: h.isLegacy || h.recordType === 'Historical',
      projectId: h.payload?.poDetails?.projectId || h.projectId || '-',
      fyLabel: h.fyLabel || getFinancialYearInfo(h.payload?.poDetails?.customerPoDate || h.date).fyLabel,
      fyCode: h.fyCode || getFinancialYearInfo(h.payload?.poDetails?.customerPoDate || h.date).fyCode
    }));
  }, [history]);

  // Filtered records based on active tab, FY, and search
  const filteredRecords = useMemo(() => {
    let list = allRecords;

    if (sourceTab === 'live') {
      list = list.filter((r) => !r.isLegacy);
    } else if (sourceTab === 'legacy') {
      list = list.filter((r) => r.isLegacy);
    }

    if (fyFilter !== 'all') {
      list = list.filter((r) => r.fyLabel?.includes(fyFilter) || r.fyCode === fyFilter);
    }

    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      list = list.filter((r) => {
        const matchPo = String(r.reference || '').toLowerCase().includes(q);
        const matchProj = String(r.projectId || '').toLowerCase().includes(q);
        const matchComp = String(r.company || '').toLowerCase().includes(q);
        const matchItems = r.payload?.items?.some((it) =>
          String(it.itemName || it.itemDescription || '').toLowerCase().includes(q) ||
          String(it.partNumber || it.drawingNo || it.drawingNumber || '').toLowerCase().includes(q)
        );
        return matchPo || matchProj || matchComp || matchItems;
      });
    }

    return list;
  }, [allRecords, sourceTab, fyFilter, searchQuery]);

  // Pagination
  const paginatedRecords = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return filteredRecords.slice(start, start + pageSize);
  }, [filteredRecords, currentPage]);

  const totalPages = Math.ceil(filteredRecords.length / pageSize) || 1;

  // Reset to page 1 on filter/search change
  useEffect(() => {
    setCurrentPage(1);
  }, [sourceTab, fyFilter, searchQuery]);

  const clearAppliedQuotationReference = () => {
    appliedQuotationRef.current = '';
    setPoDetails((prev) => ({
      ...prev,
      quotationRef: '',
      quotationDate: '',
      quotationRevision: '',
      quotationStatus: ''
    }));
  };

  const applyQuotationToPO = async (quotation, projectLink = selectedProject, requestId = quotationLookupSequence.current) => {
    const reference = quotation?.reference || quotation?.payload?.quotationDetails?.quotationNumber || '';

    if (!isEligibleCustomerPOQuotation(quotation)) {
      if (appliedQuotationRef.current) clearAppliedQuotationReference();
      else setPoDetails((prev) => ({ ...prev, quotationRef: '' }));
      setQuotationLookupMessage({
        type: 'error',
        text: `Quotation ${reference || ''} is already converted or invoiced and cannot supply a new Customer PO.`
      });
      return false;
    }
    if (!reference || !projectLink ||
      !isCustomerPOQuotationForProject(quotation, projectLink.projectId, projectLink.customer)) {
      if (appliedQuotationRef.current) clearAppliedQuotationReference();
      else setPoDetails((prev) => ({ ...prev, quotationRef: '' }));
      setQuotationLookupMessage({
        type: 'error',
        text: `Quotation ${reference || ''} does not match the selected Project ID and customer.`
      });
      return false;
    }

    try {
      if (requestId !== quotationLookupSequence.current ||
        selectedProjectIdRef.current.trim().toLowerCase() !== String(projectLink.projectId || '').trim().toLowerCase()) {
        return false;
      }

    setPoDetails((prev) => ({
      ...prev,
      quotationRef: reference,
      projectId: projectLink.projectId,
      projectName: projectLink.projectName,
      enquiryNumber: projectLink.enquiryNumber,
      existingSalesOrderRef: projectLink.salesOrderRefs.length === 1 ? projectLink.salesOrderRefs[0] : '',
      existingSalesOrderRefs: projectLink.salesOrderRefs
    }));
      setCustomerDetails(normalizeCustomerDetails(
        getCustomerPOQuotationCustomerDetails(quotation, projectLink.customer)
      ));
      appliedQuotationRef.current = reference;
      setFormError('');
      setQuotationLookupMessage({
        type: 'success',
        text: `Customer details populated from Sales Quotation ${reference}.`
      });
      return true;
    } catch (error) {
      if (requestId !== quotationLookupSequence.current) return false;
      setQuotationLookupMessage({ type: 'error', text: error.message || 'Quotation details could not be loaded.' });
      return false;
    }
  };

  const handleProjectLookup = async (pid, _directData, preferredReference = '') => {
    const projectId = String(pid || '').trim();
    const requestId = ++quotationLookupSequence.current;
    selectedProjectIdRef.current = projectId;
    setPoDetails((prev) => ({ ...prev, projectId }));
    setProjectAutoLinkMsg('');
    setQuotationLookupMessage(null);

    if (!projectId) return;

    setQuotationLookupMessage({ type: 'status', text: '' });
    try {
      const [project, quotations, salesOrders] = await Promise.all([
        getEnquiry(projectId),
        listQuotations(),
        listSalesOrders()
      ]);
      if (requestId !== quotationLookupSequence.current) return;
      setQuotationList(quotations);
      setLoadError('');
      const customerMaster = project.customerId ? await getMaster('customers', project.customerId) : null;
      if (requestId !== quotationLookupSequence.current) return;
      const customer = {
        ...(project || {}),
        ...(customerMaster || {}),
        customerId: project.customerId || customerMaster?.id || '',
        customerCode: customerMaster?.customerCode || project.customerCode || '',
        companyName: customerMaster?.companyName || project.companyName || '',
        customerName: customerMaster?.customerName || customerMaster?.contactPerson || project.customerName || '',
        billingAddress: customerMaster?.billingAddress || project.billingAddress || '',
        shippingAddress: customerMaster?.shippingAddress || project.shippingAddress || '',
        address: customerMaster?.shippingAddress || project.shippingAddress || customerMaster?.address || project.address || '',
        contactNumber: customerMaster?.phone || project.phone || '',
        email: customerMaster?.email || project.email || '',
        gstNumber: customerMaster?.gstin || project.gstin || '',
        countryCode: customerMaster?.countryCode || project.countryCode || '',
        nationalNumber: customerMaster?.nationalNumber || project.nationalNumber || '',
        countryIso: customerMaster?.countryIso || project.countryIso || '',
        state: customerMaster?.state || project.state || ''
      };
      const projectLink = {
        projectId,
        customer,
        projectName: project.projectName || project.items?.[0]?.itemName || '',
        targetDeliveryDate: project.targetDeliveryDate || project.deliveryDate || '',
        enquiryNumber: project.enquiryNumber || project.enquiryRef || '',
        salesOrderRefs: salesOrders.filter((order) =>
          String(order.payload?.soDetails?.projectId || order.projectId || '').trim().toLowerCase() === projectId.toLowerCase()
        ).map((order) => order.reference || order.payload?.soDetails?.soNumber || '').filter(Boolean)
      };
      setSelectedProject(projectLink);
      setCustomerDetails(normalizeCustomerDetails(customer));
      const projectSummary = [
        projectLink.projectName && `Project: ${projectLink.projectName}`,
        customer.companyName && `Customer: ${customer.companyName}`,
        customer.customerId && `Customer ID: ${customer.customerId}`,
        projectLink.enquiryNumber && `Enquiry: ${projectLink.enquiryNumber}`,
        projectLink.salesOrderRefs.length === 1 && `Sales Order: ${projectLink.salesOrderRefs[0]}`,
        projectLink.salesOrderRefs.length > 1 && `Sales Orders: ${projectLink.salesOrderRefs.join(', ')}`
      ].filter(Boolean).join(' · ');
      setProjectAutoLinkMsg(projectSummary);
      setPoDetails((prev) => ({
        ...prev,
        projectId,
        projectName: projectLink.projectName,
        enquiryNumber: projectLink.enquiryNumber,
        existingSalesOrderRef: projectLink.salesOrderRefs.length === 1 ? projectLink.salesOrderRefs[0] : '',
        existingSalesOrderRefs: projectLink.salesOrderRefs
      }));
      const existingReference = String(preferredReference || '').trim() ||
        (String(poDetails.projectId || '').trim().toLowerCase() === projectId.toLowerCase() ? poDetails.quotationRef : '');
      const resolution = resolveCustomerPOQuotation(quotations, projectId, existingReference, customer);

      if (resolution.status === 'selected') {
        await applyQuotationToPO(resolution.quotation, projectLink, requestId);
        return;
      }

      clearAppliedQuotationReference();

      if (resolution.status === 'ambiguous') {
        setQuotationLookupMessage({
          type: 'error',
          text: `Multiple eligible Sales Quotations are linked to Project ID ${projectId}. Select the correct quotation in Link to Quotation.`
        });
        return;
      }

      if (resolution.status === 'customer-mismatch') {
        setQuotationLookupMessage({
          type: 'error',
          text: `Sales Quotations for Project ID ${projectId} do not match its linked customer. No quotation was applied.`
        });
        return;
      }
      setQuotationLookupMessage({
        type: 'error',
        text: `No eligible Sales Quotation found for Project ID ${projectId}. Customer details were loaded, but no quotation pricing was populated.`
      });
    } catch (error) {
      if (requestId !== quotationLookupSequence.current) return;
      setSelectedProject(null);
      setCustomerDetails(normalizeCustomerDetails({}));
      clearAppliedQuotationReference();
      setQuotationLookupMessage({
        type: 'error',
        text: `Could not load Project, Customer or Quotation details from PostgreSQL: ${error.message}`
      });
    }
  };

  const handleProjectIdChange = (projectId) => {
    const nextProjectId = String(projectId || '').trim();
    if (String(poDetails.projectId || '').trim().toLowerCase() !== nextProjectId.toLowerCase()) {
      quotationLookupSequence.current += 1;
      selectedProjectIdRef.current = nextProjectId;
      setProjectAutoLinkMsg('');
      setQuotationLookupMessage(null);
      setSelectedProject(null);
      clearAppliedQuotationReference();
      setCustomerDetails(normalizeCustomerDetails({}));
      setPoDetails((prev) => ({
        ...prev,
        projectId: nextProjectId,
        projectName: '',
        enquiryNumber: '',
        existingSalesOrderRef: '',
        existingSalesOrderRefs: []
      }));
      return;
    }
    selectedProjectIdRef.current = nextProjectId;
    setPoDetails((prev) => ({ ...prev, projectId: nextProjectId }));
  };

  const handleSelectQuotation = (quotationRef) => {
    const normalizedReference = String(quotationRef || '').trim().toLowerCase();
    if (!normalizedReference) return;
    const match = quotationList.find((quotation) =>
      String(quotation.reference || quotation.payload?.quotationDetails?.quotationNumber).trim().toLowerCase() === normalizedReference
    );
    if (!match || !selectedProject ||
      !isCustomerPOQuotationForProject(match, selectedProject.projectId, selectedProject.customer)) {
      clearAppliedQuotationReference();
      setQuotationLookupMessage({
        type: 'error',
        text: 'Select a quotation linked to the current Project ID and customer.'
      });
      return;
    }
    if (appliedQuotationRef.current.trim().toLowerCase() !== normalizedReference &&
      hasCustomerPOCustomerData(customerDetails) &&
      !window.confirm(`Replace existing Customer Information with details from Sales Quotation ${match.reference || normalizedReference}?`)) {
      setPoDetails((prev) => ({ ...prev, quotationRef: appliedQuotationRef.current }));
      setQuotationLookupMessage({ type: 'status', text: 'Quotation selection cancelled. Existing Customer Information was kept.' });
      return;
    }
    applyQuotationToPO(match, selectedProject, ++quotationLookupSequence.current);
  };

  // Handle incoming data if navigated with state
  useEffect(() => {
    if (location.state?.fromQuotation && location.state?.quotation) {
      const q = location.state.quotation;
      setFormError('');
      setPoDetails({
        customerPoNumber: '',
        customerPoDate: new Date().toISOString().slice(0, 10),
        deliveryDueDate: new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10),
        quotationRef: '',
        projectId: '',
        placeOfSupply: '',
        poStatus: 'Received',
        discount: '',
        currency: 'INR',
        exchangeRate: '',
        rateDate: '',
        rateAtConversion: '',
        taxMode: 'intra',
        notes: '',
        termsAndConditions: ''
      });
      setItems([{ ...emptyItem }]);
      setQuotationLookupMessage(null);
      setMode('create');
      setSelectedProject(null);
      setCustomerDetails(normalizeCustomerDetails({}));
      appliedQuotationRef.current = '';
      selectedProjectIdRef.current = '';
      const projectId = q.payload?.quotationDetails?.projectId || q.quotationDetails?.projectId || '';
      const reference = q.reference || q.payload?.quotationDetails?.quotationNumber || q.quotationDetails?.quotationNumber || '';
      if (projectId) {
        selectedProjectIdRef.current = String(projectId);
        handleProjectLookup(projectId, null, reference);
      } else {
        setQuotationLookupMessage({
          type: 'error',
          text: `Quotation ${reference || ''} has no Project ID and cannot be linked to a Customer PO.`
        });
      }
    } else if (location.state?.viewPO) {
      handleViewPO(location.state.viewPO);
    }
  }, [location.state]);

  const computedItems = useMemo(() => {
    return items.map((item) => {
      const baseItem = item.quantityPricing && !item.unitPriceManual
        ? calculateTierPricedItem(item, {
            quantityTiers: item.quantityPricing.quantityTiers,
            pricing: { tierRule: item.quantityPricing.tierRule }
          })
        : {
            ...item,
            amount: calculateLineAmount(item.quantity, item.unitPrice),
            ...(item.quantityPricing && item.unitPriceManual
              ? { selectedTierLabel: '', pricingError: '' }
              : {})
          };
      const { amount, amountError } = resolveCustomerPOItemAmount(item, baseItem.amount);
      const gstPercent = Number(baseItem.gst) || 0;
      const gstAmount = calculateGSTAmount(amount, gstPercent);

      return {
        ...baseItem,
        unit: baseItem.unit || 'Nos',
        amount,
        amountError,
        gstAmount
      };
    });
  }, [items]);

  const currencyCode = poDetails.currency || 'INR';
  const taxMode = poDetails.taxMode || 'intra';

  const totals = useMemo(
    () => calculateTotals(computedItems, poDetails.discount, taxMode),
    [computedItems, poDetails.discount, taxMode]
  );
  const amountInWords = useMemo(() => wordsFor(totals.grandTotal, currencyCode), [totals.grandTotal, currencyCode]);
  const totalINR = convertToINR(totals.grandTotal, currencyCode, poDetails.exchangeRate);

  const viewCurrency = selectedPO?.poDetails?.currency || 'INR';
  const viewTaxMode = selectedPO?.poDetails?.taxMode || 'intra';
  const viewMoney = (value) => {
    const amount = Number(value || 0);
    if (isForeignCurrency(viewCurrency)) return `${viewCurrency} ${moneyPlain(amount, viewCurrency)}`;
    return amount.toFixed(2);
  };
  const viewWords = selectedPO?.amountInWords || wordsFor(selectedPO?.totals?.grandTotal || 0, viewCurrency);

  const handleFieldChange = (index, field, value) => {
    setFormError('');
    setItems((prev) => {
      const next = [...prev];
      next[index] = updateCustomerPOItemField(next[index], field, value);
      return next;
    });
  };

  const handleSavePO = async (e) => {
    e.preventDefault();
    const customerPoNumber = String(poDetails.customerPoNumber || '').trim();
    if (!customerPoNumber) {
      setFormError("Please enter the customer's PO number.");
      return;
    }
    setFormError('');
    if (!customerDetails.customerName.trim()) {
      alert('Please enter Customer Name.');
      return;
    }
    if (isForeignCurrency(currencyCode) && !(Number(poDetails.exchangeRate) > 0)) {
      alert(`Exchange rate (1 ${currencyCode} to INR) is required before saving a non-INR Customer PO.`);
      return;
    }
    const quotationReference = String(poDetails.quotationRef || '').trim();
    if (quotationReference) {
      if (appliedQuotationRef.current.trim().toLowerCase() !== quotationReference.toLowerCase()) {
        setFormError(`Select a valid quotation linked to Project ID ${poDetails.projectId || '(missing)'}.`);
        return;
      }
    }
    const invalidItemIndex = computedItems.findIndex((item) => validateCustomerPOItemForSave(item, taxMode));
    if (invalidItemIndex >= 0) {
      const invalidItem = computedItems[invalidItemIndex];
      const detail = validateCustomerPOItemForSave(invalidItem, taxMode);
      const lineNumber = invalidItem.quotationLineNumber || invalidItemIndex + 1;
      setFormError(`${quotationReference ? `Quotation ${quotationReference} line ${lineNumber}` : `Item ${lineNumber}`}: ${detail}`);
      return;
    }

    const savedPoDetails = { ...poDetails, customerPoNumber };
    const payload = {
      poDetails: savedPoDetails,
      customerDetails,
      companyDetails,
      items: computedItems,
      totals,
      amountInWords,
      amountINR: totalINR,
      currency: currencyCode
    };

    try {
      const record = {
        date: poDetails.customerPoDate,
        reference: customerPoNumber,
        company: customerDetails.companyName || customerDetails.customerName || '-',
        status: poDetails.poStatus || 'Received',
        payload
      };
      const entry = editingPOVersion
        ? await updateCustomerPurchaseOrder(customerPoNumber, record, editingPOVersion)
        : await createCustomerPurchaseOrder(record, createToken.current);
      setHistory((current) => [entry, ...current.filter((record) => record.reference !== entry.reference)]);
      setSelectedPO(entry.payload);
      setSelectedPOVersion(entry.version);
      setCustomerPoAttachments(entry.attachments || []);
      setEditingPOVersion(null);
      setMode('view');
      if (pendingCustomerPoFiles.length) await uploadPendingCustomerPoAttachments(customerPoNumber);
    } catch (err) {
      if (err.status === 409 && /^Customer PO .+ already exists\.$/i.test(err.message || '')) {
        setFormError(err.message);
        return;
      }
      console.error('Failed to save Customer PO', err);
      setFormError(err.message || 'Failed to save Customer PO to PostgreSQL.');
    }
  };

  const handleConvertToSalesOrder = (poPayload) => {
    if (poPayload?.isLegacy) {
      alert('Historical archive records are view-only and cannot be converted to Sales Orders.');
      return;
    }
    const now = new Date();
    const year = now.getFullYear().toString().slice(-2);
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const serial = Math.floor(100 + Math.random() * 900);
    const soNum = `SO-${year}${month}${day}-${serial}`;

    navigate('/sales-order', {
      state: {
        fromCustomerPO: true,
        soNumber: soNum,
        customerPO: poPayload
      }
    });
  };

  const handleSendToProduction = (poPayload) => {
    navigate('/production', {
      state: {
        fromCustomerPO: true,
        customerPO: poPayload
      }
    });
  };

  const handlePrintPDF = () => {
    const printStyle = document.createElement('style');
    printStyle.dataset.customerPoPrint = 'true';
    printStyle.textContent = '@page { size: A4 landscape; margin: 8mm; }';
    document.head.appendChild(printStyle);
    const cleanup = () => printStyle.remove();
    window.addEventListener('afterprint', cleanup, { once: true });
    window.print();
    window.setTimeout(cleanup, 1000);
  };

  const handleViewPO = async (po) => {
    try {
      const record = await getCustomerPurchaseOrder(po.reference);
      setSelectedPO(record.payload);
      setSelectedPOVersion(record.version);
      setCustomerPoAttachments(record.attachments || []);
      setPendingCustomerPoFiles([]);
      setCustomerPoAttachmentError('');
      setMode('view');
    } catch (error) {
      alert(error.message || 'Could not retrieve this Customer PO from PostgreSQL.');
    }
  };

  const activeAttachmentPoNumber = mode === 'view'
    ? selectedPO?.poDetails?.customerPoNumber
    : editingPOVersion
      ? poDetails.customerPoNumber
      : '';

  const handleCustomerPoAttachmentFiles = (fileList) => {
    const files = Array.from(fileList || []);
    const acceptedExtensions = new Set(CUSTOMER_PO_ATTACHMENT_ACCEPT.split(','));
    const accepted = [];
    const rejected = [];
    files.forEach((file) => {
      const extension = file.name.match(/\.[^.]+$/)?.[0]?.toLowerCase() || '';
      if (!acceptedExtensions.has(extension)) rejected.push(`${file.name}: unsupported file type`);
      else if (!file.size || file.size > CUSTOMER_PO_ATTACHMENT_MAX_BYTES) rejected.push(`${file.name}: file must be between 1 byte and 50 MB`);
      else accepted.push(file);
    });
    if (accepted.length) setPendingCustomerPoFiles((current) => [...current, ...accepted]);
    setCustomerPoAttachmentError(rejected.length ? rejected.join('; ') : '');
  };

  const uploadPendingCustomerPoAttachments = async (poNumber) => {
    if (!poNumber || !pendingCustomerPoFiles.length) return;
    setCustomerPoAttachmentBusy(true);
    setCustomerPoAttachmentError('');
    let uploadError = '';
    for (const file of [...pendingCustomerPoFiles]) {
      try {
        await uploadCustomerPurchaseOrderAttachment(poNumber, file);
        setPendingCustomerPoFiles((current) => current.filter((pending) => pending !== file));
      } catch (error) {
        uploadError = `${file.name}: ${error.message}`;
        break;
      }
    }
    try {
      setCustomerPoAttachments(await listCustomerPurchaseOrderAttachments(poNumber));
    } catch (error) {
      uploadError = uploadError
        ? `${uploadError}. Attachment list refresh failed: ${error.message}`
        : `Documents may have uploaded, but the attachment list could not be refreshed: ${error.message}`;
    } finally {
      setCustomerPoAttachmentBusy(false);
    }
    setCustomerPoAttachmentError(uploadError);
  };

  const downloadCustomerPoAttachment = async (attachment) => {
    const poNumber = activeAttachmentPoNumber;
    if (!poNumber) return;
    try {
      const blob = await getCustomerPurchaseOrderAttachmentContent(poNumber, attachment.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = attachment.fileName || 'customer-po-document';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (error) {
      setCustomerPoAttachmentError(error.message || 'The attachment could not be downloaded.');
    }
  };

  const previewCustomerPoAttachment = async (attachment) => {
    const poNumber = activeAttachmentPoNumber;
    if (!poNumber || !(attachment.mimeType === 'application/pdf' || attachment.mimeType?.startsWith('image/'))) return;
    try {
      const blob = await getCustomerPurchaseOrderAttachmentContent(poNumber, attachment.id);
      if (customerPoAttachmentPreviewUrl.current) URL.revokeObjectURL(customerPoAttachmentPreviewUrl.current);
      const url = URL.createObjectURL(blob);
      customerPoAttachmentPreviewUrl.current = url;
      setCustomerPoAttachmentPreview({ ...attachment, url });
    } catch (error) {
      setCustomerPoAttachmentError(error.message || 'The attachment could not be previewed.');
    }
  };

  const closeCustomerPoAttachmentPreview = () => {
    if (customerPoAttachmentPreviewUrl.current) {
      URL.revokeObjectURL(customerPoAttachmentPreviewUrl.current);
      customerPoAttachmentPreviewUrl.current = '';
    }
    setCustomerPoAttachmentPreview(null);
  };

  const removeCustomerPoAttachment = async (attachment) => {
    const poNumber = activeAttachmentPoNumber;
    if (!poNumber || !window.confirm(`Remove "${attachment.fileName}" from this Customer PO? The stored file will be retained for records.`)) return;
    setCustomerPoAttachmentError('');
    try {
      await removeCustomerPurchaseOrderAttachment(poNumber, attachment.id);
      setCustomerPoAttachments(await listCustomerPurchaseOrderAttachments(poNumber));
      if (customerPoAttachmentPreview?.id === attachment.id) closeCustomerPoAttachmentPreview();
    } catch (error) {
      setCustomerPoAttachmentError(error.message || 'The attachment could not be removed.');
    }
  };

  const renderCustomerPoDocuments = (canManage) => (
    <div className="form-section no-print">
      <div className="section-heading">
        <h3>Customer PO Documents</h3>
      </div>
      {canManage && (
        <>
          <input
            ref={customerPoAttachmentInput}
            type="file"
            accept={CUSTOMER_PO_ATTACHMENT_ACCEPT}
            multiple
            hidden
            onChange={(event) => {
              handleCustomerPoAttachmentFiles(event.target.files);
              event.target.value = '';
            }}
          />
          <div
            role="button"
            tabIndex={0}
            onClick={() => customerPoAttachmentInput.current?.click()}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                customerPoAttachmentInput.current?.click();
              }
            }}
            onDragOver={(event) => { event.preventDefault(); setCustomerPoAttachmentDragging(true); }}
            onDragLeave={() => setCustomerPoAttachmentDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setCustomerPoAttachmentDragging(false);
              handleCustomerPoAttachmentFiles(event.dataTransfer.files);
            }}
            style={{
              border: `1px dashed ${customerPoAttachmentDragging ? '#2563eb' : '#94a3b8'}`,
              borderRadius: '8px',
              padding: '18px',
              textAlign: 'center',
              color: '#475569',
              background: customerPoAttachmentDragging ? '#eff6ff' : '#f8fafc',
              cursor: 'pointer'
            }}
          >
            Drop documents here or choose files. PDF, JPG/JPEG, PNG, DOC/DOCX and XLS/XLSX; up to 50 MB per file.
          </div>
          <div style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' }}>
            <button type="button" className="button-secondary button-small" onClick={() => customerPoAttachmentInput.current?.click()}>
              <Upload size={15} /> Upload Document
            </button>
            {pendingCustomerPoFiles.length > 0 && activeAttachmentPoNumber && (
              <button
                type="button"
                className="button-primary button-small"
                disabled={customerPoAttachmentBusy}
                onClick={() => uploadPendingCustomerPoAttachments(activeAttachmentPoNumber)}
              >
                {(customerPoAttachmentBusy) && <ButtonLoader />}{customerPoAttachmentBusy ? 'Uploading' : `Upload ${pendingCustomerPoFiles.length} queued document(s)`}
              </button>
            )}
          </div>
          {pendingCustomerPoFiles.length > 0 && !activeAttachmentPoNumber && (
            <p className="muted-text">Documents will be stored against this PO when you save it.</p>
          )}
          {pendingCustomerPoFiles.map((file, index) => (
            <div key={`${file.name}-${file.lastModified}-${index}`} style={{ marginTop: '8px', color: '#475569' }}>
              Pending upload: {file.name} ({formatAttachmentSize(file.size)})
              <button
                type="button"
                className="button-secondary button-small"
                style={{ marginLeft: '8px' }}
                onClick={() => {
                  if (window.confirm(`Remove "${file.name}" from the pending upload list?`)) {
                    setPendingCustomerPoFiles((current) => current.filter((pending) => pending !== file));
                  }
                }}
              >
                Remove
              </button>
            </div>
          ))}
        </>
      )}
      {customerPoAttachmentError && <p role="alert" style={{ color: '#b91c1c' }}>{customerPoAttachmentError}</p>}
      {customerPoAttachments.length === 0 && pendingCustomerPoFiles.length === 0
        ? <p className="muted-text">No Customer PO documents attached.</p>
        : customerPoAttachments.map((attachment) => {
          const canPreview = attachment.mimeType === 'application/pdf' || attachment.mimeType?.startsWith('image/');
          return (
            <div
              key={attachment.id}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', padding: '10px 0', borderBottom: '1px solid #e2e8f0' }}
            >
              <div>
                <strong>{attachment.fileName}</strong>
                <div className="muted-text">
                  {attachment.mimeType} · {formatAttachmentSize(attachment.sizeBytes)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: '6px' }}>
                {canPreview && (
                  <button type="button" className="button-secondary button-small" onClick={() => previewCustomerPoAttachment(attachment)}>
                    <Eye size={14} /> Preview
                  </button>
                )}
                <button type="button" className="button-secondary button-small" onClick={() => downloadCustomerPoAttachment(attachment)}>
                  <Download size={14} /> Download
                </button>
                {canManage && (
                  <DeleteIconButton
                    label="Remove attachment"
                    title="Remove attachment"
                    onClick={() => removeCustomerPoAttachment(attachment)}
                  />
                )}
              </div>
            </div>
          );
        })}
    </div>
  );

  const handleDownloadPDF = async () => {
    if (!selectedPO) return;
    try {
      const isLegacy = selectedPO.isLegacy;
      const fyLabel = selectedPO.fyLabel || 'FY 2026-27';
      const pdfTitle = `Customer Purchase Order (${fyLabel})`;
      const pdfPayload = {
        ...selectedPO, 
        documentTitle: pdfTitle,
        forTitle: 'Customer Information:',
        detailsTitle: 'Purchase Order Details:',
        documentDetails: [
          { label: 'Customer PO No', value: selectedPO.poDetails?.customerPoNumber || '-' },
          { label: 'PO Date', value: selectedPO.poDetails?.customerPoDate || '-' },
          { label: 'Target Delivery', value: selectedPO.poDetails?.deliveryDueDate || '-' },
          { label: 'Quotation Ref', value: selectedPO.poDetails?.quotationRef || '-' },
          { label: 'Project ID', value: selectedPO.poDetails?.projectId || '-' },
          { label: 'PO Status', value: selectedPO.poDetails?.poStatus || '-' }
        ],
        quotationDetails: {
          templateSnapshot: { layout: { pageSize: 'A4', orientation: 'landscape' } },
          quotationNumber: `PO: ${selectedPO.poDetails?.customerPoNumber}`,
          quotationDate: selectedPO.poDetails?.customerPoDate,
          placeOfSupply: selectedPO.poDetails?.placeOfSupply,
          projectId: selectedPO.poDetails?.projectId,
          termsAndConditions: selectedPO.poDetails?.termsAndConditions,
          notes: selectedPO.poDetails?.notes
        }
      };
      await generateQuotationPDF(pdfPayload);
    } catch {
      alert('Error generating PDF.');
    }
  };

  return (
    <div className="page-section">
      <div className="page-header">
        <div>
          <h1>
            {mode === 'create'
              ? 'Record Customer Purchase Order'
              : mode === 'view'
              ? `Customer PO: ${selectedPO?.poDetails?.customerPoNumber || ''}`
              : 'Customer Purchase Orders'}
          </h1>
        </div>
        <div className="header-actions no-print">
          <img className="page-header-logo" src={logoUrl} alt={`${brandName} logo`} />
          {mode !== 'list' ? (
            <button className="button-secondary" onClick={() => setMode('list')}>
              Back to PO List
            </button>
          ) : (
            <>
              <button
                className="button-primary"
                onClick={() => {
                  setFormError('');
                  setSelectedPO(null);
                  setCustomerPoAttachments([]);
                  setPendingCustomerPoFiles([]);
                  setCustomerPoAttachmentError('');
                  setPoDetails({
                    customerPoNumber: '',
                    customerPoDate: new Date().toISOString().slice(0, 10),
                    deliveryDueDate: new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10),
                    quotationRef: '', projectId: '', placeOfSupply: '', poStatus: 'Received', discount: '', currency: 'INR', exchangeRate: '', rateDate: '', rateAtConversion: '', taxMode: 'intra', notes: '', termsAndConditions: ''
                  });
                  setEditingPOVersion(null);
                  appliedQuotationRef.current = '';
                  selectedProjectIdRef.current = '';
                  setSelectedProject(null);
                  setQuotationLookupMessage(null);
                  setProjectAutoLinkMsg('');
                  createToken.current = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
                  setItems([{ ...emptyItem }]);
                  setCustomerDetails(normalizeCustomerDetails({}));
                  setMode('create');
                }}
              >
                + Record Customer PO
              </button>
              <button type="button" className="button-secondary" onClick={() => setShowExcelImport(true)}><Upload size={16} /> Import Excel</button>
            </>
          )}
        </div>
      </div>

      {showExcelImport && <ExcelImportDialog title="Customer Purchase Orders" columns={customerPOImportColumns} example={[]} existingRecords={history} instructions={['Required columns: Sl No, PO No, PO Date, Customer Name, Description of Goods, Quantity, Delivered Quantity, Balance Quantity, Price, Amount and PO Balance Quantity Price. Description of Goods values may be blank.', 'A row with PO No, PO Date and Customer Name starts a PO; following rows with those fields blank are items for that PO.', 'Imported records are saved to PostgreSQL as Historical / Archived (Pre-ERP), with financial year derived from PO Date.']} validate={validateCustomerPORow} onImport={importCustomerPOs} onClose={() => setShowExcelImport(false)} />}

      {mode !== 'list' && !selectedPO?.isLegacy && (selectedPO?.poDetails?.projectId || poDetails?.projectId) && (
        <WorkflowNavigator
          projectId={selectedPO?.poDetails?.projectId || poDetails?.projectId}
          currentStage="customerPO"
        />
      )}

      <div className="content-block">
        {loadError && <div role="alert" className="error-message">{loadError}</div>}
        {mode === 'list' && (
          <>
            <div className="block-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
              <div>
                <h2>Customer PO Records</h2>
                <p style={{ margin: '4px 0 0', fontSize: '13px', color: '#64748b' }}>
                  Showing <strong>{filteredRecords.length}</strong> total purchase orders across all financial years
                </p>
              </div>

              {/* Source Tabs */}
              <div style={{ display: 'flex', background: '#f1f5f9', padding: '3px', borderRadius: '8px', gap: '4px' }}>
                <button
                  type="button"
                  onClick={() => setSourceTab('all')}
                  style={{
                    padding: '6px 14px',
                    borderRadius: '6px',
                    fontSize: '12.5px',
                    fontWeight: '600',
                    border: 'none',
                    cursor: 'pointer',
                    background: sourceTab === 'all' ? '#ffffff' : 'transparent',
                    color: sourceTab === 'all' ? '#0f172a' : '#64748b',
                    boxShadow: sourceTab === 'all' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none'
                  }}
                >
                  All ({allRecords.length})
                </button>
                <button
                  type="button"
                  onClick={() => setSourceTab('live')}
                  style={{
                    padding: '6px 14px',
                    borderRadius: '6px',
                    fontSize: '12.5px',
                    fontWeight: '600',
                    border: 'none',
                    cursor: 'pointer',
                    background: sourceTab === 'live' ? '#ffffff' : 'transparent',
                    color: sourceTab === 'live' ? '#166534' : '#64748b',
                    boxShadow: sourceTab === 'live' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none'
                  }}
                >
                  ⚡ Live ERP ({allRecords.filter((r) => !r.isLegacy).length})
                </button>
                <button
                  type="button"
                  onClick={() => setSourceTab('legacy')}
                  style={{
                    padding: '6px 14px',
                    borderRadius: '6px',
                    fontSize: '12.5px',
                    fontWeight: '600',
                    border: 'none',
                    cursor: 'pointer',
                    background: sourceTab === 'legacy' ? '#ffffff' : 'transparent',
                    color: sourceTab === 'legacy' ? '#92400e' : '#64748b',
                    boxShadow: sourceTab === 'legacy' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none'
                  }}
                >
                  📜 Historical Archives ({allRecords.filter((r) => r.isLegacy).length})
                </button>
              </div>
            </div>

            {/* Filter & Search Bar */}
            <div
              style={{
                display: 'flex',
                gap: '12px',
                alignItems: 'center',
                flexWrap: 'wrap',
                background: '#f8fafc',
                padding: '12px 16px',
                borderRadius: '10px',
                border: '1px solid #e2e8f0',
                margin: '14px 0 16px'
              }}
            >
              <div style={{ flex: '1', minWidth: '240px' }}>
                <input
                  type="text"
                  placeholder="🔍 Search by PO Number, Project ID, Customer, or Part Description..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  style={{
                    width: '100%',
                    height: '36px',
                    padding: '0 12px',
                    borderRadius: '6px',
                    border: '1px solid #cbd5e1',
                    fontSize: '13px',
                    background: '#ffffff',
                    color: '#0f172a',
                    boxSizing: 'border-box'
                  }}
                />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '13px', fontWeight: '600', color: '#475569' }}>Financial Year:</span>
                <select
                  value={fyFilter}
                  onChange={(e) => setFyFilter(e.target.value)}
                  style={{
                    height: '36px',
                    padding: '0 10px',
                    borderRadius: '6px',
                    border: '1px solid #cbd5e1',
                    fontSize: '13px',
                    background: '#ffffff',
                    color: '#0f172a',
                    cursor: 'pointer'
                  }}
                >
                  <option value="all">All Financial Years (2020 – 2027)</option>
                  <option value="2026-27">FY 2026-27 (Current Live ERP)</option>
                  <option value="2025-26">FY 2025-26 (SKF USA, etc.)</option>
                  <option value="2024-25">FY 2024-25 (NBC Jaipur, etc.)</option>
                  <option value="2023-24">FY 2023-24 (NEI Newai, etc.)</option>
                  <option value="2022-23">FY 2022-23 (NBC Jaipur, etc.)</option>
                  <option value="2021-22">FY 2021-22 (Hilger U.Kern, etc.)</option>
                  <option value="2020-21">FY 2020-21 (Bosch Ltd, etc.)</option>
                </select>
              </div>
            </div>

            <div className="history-table-wrapper">
              <table className="history-table" style={{ width: '100%', tableLayout: 'auto' }}>
                <thead>
                  <tr>
                    <th style={{ width: '115px', whiteSpace: 'nowrap' }}>PO Date</th>
                    <th style={{ width: '145px', whiteSpace: 'nowrap' }}>Project ID</th>
                    <th style={{ width: '160px', whiteSpace: 'nowrap' }}>Customer PO No.</th>
                    <th style={{ minWidth: '220px' }}>Customer / Company</th>
                    <th style={{ width: '135px', whiteSpace: 'nowrap', textAlign: 'right' }}>Total Value</th>
                    <th style={{ width: '160px', whiteSpace: 'nowrap', textAlign: 'center' }}>Data Source</th>
                    <th style={{ width: '110px', whiteSpace: 'nowrap', textAlign: 'center' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedRecords.length > 0 ? (
                    paginatedRecords.map((po, idx) => (
                      <tr key={idx}>
                        <td style={{ whiteSpace: 'nowrap', fontWeight: '500', color: '#334155' }}>
                          {po.date ? String(po.date).trim().replace(/[\/\s]/g, '-') : '-'}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span style={{ fontWeight: '700', color: po.isLegacy ? '#92400e' : '#2563eb' }}>
                            {po.projectId || '-'}
                          </span>
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <strong style={{ color: '#0f172a' }}>{po.reference}</strong>
                        </td>
                        <td style={{ lineHeight: '1.45', wordBreak: 'break-word', color: '#1e293b' }}>
                          {po.company}
                        </td>
                        <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                          <strong style={{ color: '#0f172a' }}>{po.total}</strong>
                        </td>
                        <td style={{ whiteSpace: 'nowrap', textAlign: 'center' }}>
                          {po.isLegacy ? (
                            <span
                              style={{
                                display: 'inline-block',
                                padding: '3px 10px',
                                borderRadius: '20px',
                                fontSize: '11px',
                                fontWeight: '700',
                                background: '#fef3c7',
                                color: '#92400e',
                                border: '1px solid #fde68a',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              📜 {po.fyLabel} (Pre-ERP)
                            </span>
                          ) : (
                            <span
                              style={{
                                display: 'inline-block',
                                padding: '3px 10px',
                                borderRadius: '20px',
                                fontSize: '11px',
                                fontWeight: '700',
                                background: '#dcfce7',
                                color: '#166534',
                                border: '1px solid #bbf7d0',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              ⚡ Live ERP Order
                            </span>
                          )}
                        </td>
                        <td style={{ whiteSpace: 'nowrap', textAlign: 'center' }}>
                          <button
                            className="button-small"
                            onClick={() => handleViewPO(po)}
                          >
                            View / Print
                          </button>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan="7" className="no-history-row" style={{ padding: '32px 16px', textAlign: 'center' }}>
                        No purchase orders match the selected filters or search query.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination Bar */}
            {totalPages > 1 && (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '12px 16px',
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '8px',
                  marginTop: '12px',
                  fontSize: '13px',
                  color: '#475569'
                }}
              >
                <div>
                  Page <strong>{currentPage}</strong> of <strong>{totalPages}</strong> ({filteredRecords.length} records)
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    className="button-small"
                    disabled={currentPage === 1}
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    style={{ opacity: currentPage === 1 ? 0.5 : 1, cursor: currentPage === 1 ? 'not-allowed' : 'pointer' }}
                  >
                    ◀ Previous
                  </button>
                  <button
                    type="button"
                    className="button-small"
                    disabled={currentPage === totalPages}
                    onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                    style={{ opacity: currentPage === totalPages ? 0.5 : 1, cursor: currentPage === totalPages ? 'not-allowed' : 'pointer' }}
                  >
                    Next ▶
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {mode === 'create' && (
          <form className="quotation-form" onSubmit={handleSavePO}>
            {formError && <div role="alert" className="error-message">{formError}</div>}
            <div className="form-section">
              <div className="section-heading">
                <h3>Customer Purchase Order Details</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Customer PO Number *</label>
                  <input
                    type="text"
                    required
                    placeholder="Enter customer's PO number"
                    value={poDetails.customerPoNumber}
                    onChange={(e) => {
                      setPoDetails({ ...poDetails, customerPoNumber: e.target.value });
                      setFormError('');
                    }}
                  />
                </div>
                <div className="field-group">
                  <label>Customer PO Date *</label>
                  <input
                    type="date"
                    required
                    value={poDetails.customerPoDate}
                    onChange={(e) => setPoDetails({ ...poDetails, customerPoDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Link to Quotation (Optional)</label>
                  <SearchableSelect
                    value={poDetails.quotationRef}
                    options={getEligibleQuotationsForProject(
                      quotationList,
                      poDetails.projectId,
                      selectedProject?.customer || {}
                    ).map((q) => ({
                      value: q.reference || q.payload?.quotationDetails?.quotationNumber || '',
                      label: q.reference || q.payload?.quotationDetails?.quotationNumber || '',
                      hint: `${q.payload?.customerDetails?.companyName || q.payload?.customerDetails?.customerName || q.company || 'Customer'} · Project ${q.payload?.quotationDetails?.projectId || q.projectId || '-'} · ${q.payload?.quotationDetails?.quotationDate || q.date || '-'} · ${q.balanceStatus || q.payload?.balanceStatus || 'Pending'}`
                    })).filter((option) => option.value)}
                    onChange={(val) => {
                      setPoDetails((prev) => ({ ...prev, quotationRef: val }));
                      const match = quotationList.find(
                        (q) => String(q.reference || q.payload?.quotationDetails?.quotationNumber).trim().toLowerCase() === val.trim().toLowerCase()
                      );
                      if (match) {
                        handleSelectQuotation(match.reference || match.payload?.quotationDetails?.quotationNumber);
                      } else if (val.trim()) {
                        setQuotationLookupMessage({
                          type: 'error',
                          text: `Quotation ${val.trim()} could not be found in the current Project's eligible quotations.`
                        });
                      }
                    }}
                    placeholder="Search or type quotation number"
                    label="Eligible Sales Quotations"
                    allowFreeText={true}
                  />
                </div>
                <div className="field-group">
                  <label>Delivery Due Date</label>
                  <input
                    type="date"
                    value={poDetails.deliveryDueDate}
                    onChange={(e) => setPoDetails({ ...poDetails, deliveryDueDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Project ID (Master Auto-link)</label>
                  <ProjectIdAutocomplete
                    value={poDetails.projectId}
                    onChange={handleProjectIdChange}
                    onSelectProject={(pid, fullData) => handleProjectLookup(pid, fullData)}
                    placeholder="Search or select Project ID (e.g. PE-2627-0001)..."
                    autoLinkMsg={projectAutoLinkMsg}
                  />
                  {quotationLookupMessage && (
                    <div
                      role={quotationLookupMessage.type === 'error' ? 'alert' : 'status'}
                      style={{
                        marginTop: '6px',
                        color: quotationLookupMessage.type === 'error' ? '#b91c1c' : quotationLookupMessage.type === 'success' ? '#15803d' : '#475569',
                        fontSize: '12px'
                      }}
                    >
                      {quotationLookupMessage.text}
                    </div>
                  )}
                </div>
                <div className="field-group">
                  <label>Status</label>
                  <select
                    value={poDetails.poStatus}
                    onChange={(e) => setPoDetails({ ...poDetails, poStatus: e.target.value })}
                  >
                    <option value="Received">Received</option>
                    <option value="Verified">Verified</option>
                    <option value="Accepted">Accepted</option>
                    <option value="Rejected">Rejected</option>
                  </select>
                </div>
                <div className="field-group">
                  <label>Currency</label>
                  <select
                    value={currencyCode}
                    onChange={(e) => setPoDetails({ ...poDetails, currency: e.target.value })}
                  >
                    {CURRENCIES.map((currency) => (
                      <option key={currency.code} value={currency.code}>
                        {currency.label}
                      </option>
                    ))}
                  </select>
                </div>
                {isForeignCurrency(currencyCode) && (
                  <div className="field-group">
                    <label>Exchange Rate (1 {currencyCode} to INR) *</label>
                    <input
                      type="number"
                      min="0"
                      step="0.0001"
                      value={poDetails.exchangeRate}
                      onChange={(e) => setPoDetails({ ...poDetails, exchangeRate: e.target.value })}
                      placeholder="e.g. 83.4500"
                    />
                  </div>
                )}
                <div className="field-group">
                  <label>Tax Treatment</label>
                  <select
                    value={taxMode}
                    onChange={(e) => setPoDetails({ ...poDetails, taxMode: e.target.value })}
                  >
                    <option value="intra">CGST + SGST (within state)</option>
                    <option value="inter">IGST (inter-state)</option>
                    <option value="export">Export / LUT - zero rated</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Customer Information</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Customer / Contact Person *</label>
                  <input
                    type="text"
                    required
                    value={customerDetails.customerName}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, customerName: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Company Name</label>
                  <input
                    type="text"
                    value={customerDetails.companyName}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, companyName: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Customer ID</label>
                  <input
                    type="text"
                    value={customerDetails.customerId || ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, customerId: e.target.value })}
                  />
                </div>
                <div className="field-group full-width">
                  <label>Billing Address</label>
                  <textarea
                    rows="3"
                    style={{
                      minHeight: '72px',
                      lineHeight: '1.45',
                      fontSize: '13.5px',
                      padding: '8px 12px',
                      resize: 'vertical',
                      width: '100%',
                      border: '1px solid #cbd5e1',
                      borderRadius: '6px',
                      fontFamily: 'inherit'
                    }}
                    value={customerDetails.billingAddress || ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, billingAddress: e.target.value })}
                    placeholder="Billing address from the linked customer record"
                  />
                </div>
                <div className="field-group full-width">
                  <label>Shipping / Delivery Address</label>
                  <textarea
                    rows="3"
                    style={{
                      minHeight: '72px',
                      lineHeight: '1.45',
                      fontSize: '13.5px',
                      padding: '8px 12px',
                      resize: 'vertical',
                      width: '100%',
                      border: '1px solid #cbd5e1',
                      borderRadius: '6px',
                      fontFamily: 'inherit'
                    }}
                    value={customerDetails.shippingAddress || customerDetails.address || ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, shippingAddress: e.target.value, address: e.target.value })}
                    placeholder="Complete company / plant delivery address"
                  />
                </div>
                <div className="field-group">
                  <label>Contact Number</label>
                  <CountryCodePhoneInput value={customerDetails} onChange={(phone) => setCustomerDetails((current) => ({ ...current, ...phone, contactNumber: formatCustomerPhone(phone) }))} idPrefix="customer-po-customer-phone" />
                </div>
                <div className="field-group">
                  <label>GST Number</label>
                  <input
                    type="text"
                    value={customerDetails.gstNumber}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, gstNumber: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Email</label>
                  <input
                    type="email"
                    value={customerDetails.email || ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, email: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Country</label>
                  <input
                    type="text"
                    value={customerDetails.country || ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, country: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>State</label>
                  <input
                    type="text"
                    value={customerDetails.state || ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, state: e.target.value })}
                  />
                </div>
              </div>
            </div>

            {renderCustomerPoDocuments(true)}

            <div className="form-section">
              <div className="section-heading">
                <h3>PO Items & Agreed Rates</h3>
                <button
                  type="button"
                  className="button-secondary button-small"
                  onClick={() => setShowItemImport(true)}
                >
                  <Upload size={16} /> Import Excel
                </button>
              </div>
              {showItemImport && (
                <CustomerPOItemImportDialog
                  onClose={() => setShowItemImport(false)}
                  onImport={handleImportPOItems}
                />
              )}
              <div className="item-table-wrapper">
                <table className="item-table">
                  <thead>
                    <tr>
                      <th style={{ width: '40px' }}>SL.No</th>
                      <th style={{ width: '130px' }}>Item / Part No.</th>
                      <th style={{ width: '230px' }}>Item Description</th>
                      <th style={{ width: '100px' }}>HSN/SAC</th>
                      <th style={{ width: '70px' }}>Qty</th>
                      <th style={{ width: '95px' }}>Unit</th>
                      <th style={{ width: '105px' }}>Price</th>
                      <th style={{ width: '70px' }}>GST%</th>
                      <th style={{ width: '140px' }}>Due Date</th>
                      <th style={{ width: '110px' }}>Amount</th>
                      <th className="action-column" style={{ width: '85px' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {computedItems.map((item, idx) => (
                      <tr key={idx} className="item-row">
                        <td style={{ textAlign: 'center', fontWeight: 'bold' }}>{idx + 1}</td>
                        <td>
                          <input
                            type="text"
                            value={item.partNumber || ''}
                            onChange={(e) => handleFieldChange(idx, 'partNumber', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            value={item.itemName || ''}
                            onChange={(e) => handleFieldChange(idx, 'itemName', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            value={item.hsnSac || ''}
                            onChange={(e) => handleFieldChange(idx, 'hsnSac', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            value={item.quantity || ''}
                            onChange={(e) => handleFieldChange(idx, 'quantity', e.target.value)}
                          />
                        </td>
                        <td>
                          <AddableSelect value={item.unit || 'Nos'} onChange={(event) => handleFieldChange(idx, 'unit', event.target.value)} options={DEFAULT_UNITS} masterType="unit" title="Add Unit of Measurement" addLabel="+ Add New Unit" />
                        </td>
                        <td>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={item.unitPrice ?? ''}
                            onChange={(e) => handleFieldChange(idx, 'unitPrice', e.target.value)}
                            aria-label={`Price for item ${idx + 1}`}
                          />
                          {item.quantityPricing && (
                            <small
                              role={item.pricingError && item.quantity ? 'alert' : 'status'}
                              style={{ display: 'block', color: item.pricingError && item.quantity ? '#b91c1c' : '#64748b' }}
                            >
                              {item.unitPriceManual
                                ? 'Manual price; changing quantity reapplies the quotation tier.'
                                : item.selectedTierLabel
                                  ? `Quotation tier: ${item.selectedTierLabel}`
                                  : item.quantity
                                    ? item.pricingError
                                    : 'Enter quantity to apply the saved quotation tier.'}
                            </small>
                          )}
                        </td>
                        <td>
                          <input
                            type="number"
                            min="0"
                            max="100"
                            step="0.01"
                            value={item.gst ?? ''}
                            onChange={(e) => handleFieldChange(idx, 'gst', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="date"
                            value={item.dueDate || ''}
                            onChange={(e) => handleFieldChange(idx, 'dueDate', e.target.value)}
                            aria-label={`Due Date for item ${idx + 1}`}
                            style={{ minWidth: '130px' }}
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={items[idx]?.amountManual ? (items[idx]?.amount ?? '') : Number(item.amount || 0).toFixed(2)}
                            onChange={(e) => handleFieldChange(idx, 'amount', e.target.value)}
                            aria-label={`Amount for item ${idx + 1}`}
                            aria-invalid={Boolean(item.amountError)}
                            style={{ minWidth: '100px' }}
                          />
                          <small style={{ display: 'block', color: item.amountError ? '#b91c1c' : '#64748b' }}>
                            {item.amountError
                              ? 'Enter a non-negative amount.'
                              : item.amountManual
                                ? 'Manual amount; Qty or Price changes recalculate it.'
                                : ''}
                          </small>
                        </td>
                        <td className="action-column">
                          <button
                            type="button"
                            className="button-secondary button-small button-delete"
                            onClick={() => setItems(items.filter((_, i) => i !== idx))}
                            disabled={items.length === 1}
                          >
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={11}>
                        <button
                          type="button"
                          className="button-secondary button-small"
                          onClick={() => setItems([...items, { ...emptyItem }])}
                        >
                          + Add Item
                        </button>
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              <div className="tax-summary">
                <div className="tax-summary-row">
                  <span>Subtotal ({currencyCode})</span>
                  <strong>{money(totals.subtotal, currencyCode)}</strong>
                </div>
                <div className="tax-summary-row">
                  <span>Discount</span>
                  <div>
                    {getCurrency(currencyCode).symbol}{' '}
                    <input
                      type="number"
                      value={poDetails.discount}
                      onChange={(e) => setPoDetails({ ...poDetails, discount: e.target.value })}
                      placeholder="0.00"
                      className="discount-input"
                    />
                  </div>
                </div>
                <div className="tax-summary-row">
                  <span>Taxable Amount</span>
                  <strong>{money(totals.taxableAmount, currencyCode)}</strong>
                </div>
                <div className="tax-summary-row">
                  <span>{taxMode === 'inter' ? 'IGST' : taxMode === 'export' ? 'GST (zero rated)' : 'Total GST'}</span>
                  <strong>{money(taxMode === 'inter' ? totals.igst : totals.totalGST, currencyCode)}</strong>
                </div>
                <div className="tax-summary-row total">
                  <span>Grand Total</span>
                  <strong>{money(totals.grandTotal, currencyCode)}</strong>
                </div>
                {isForeignCurrency(currencyCode) && (
                  <div className="tax-summary-row">
                    <span>≈ Value in INR</span>
                    <strong>{money(totalINR, 'INR')}</strong>
                  </div>
                )}
                <div className="amount-in-words">
                  <span>Total Amount in Words</span>
                  <p>{amountInWords}</p>
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Terms & Notes</h3>
              </div>
              <div className="field-group full-width">
                <label>Terms and Conditions</label>
                <textarea
                  rows="3"
                  value={poDetails.termsAndConditions}
                  onChange={(e) => setPoDetails({ ...poDetails, termsAndConditions: e.target.value })}
                />
              </div>
              <div className="field-group full-width" style={{ marginTop: '16px' }}>
                <label>Notes & PO Special Instructions</label>
                <textarea
                  rows="2"
                  value={poDetails.notes}
                  onChange={(e) => setPoDetails({ ...poDetails, notes: e.target.value })}
                />
              </div>
            </div>

            <div className="form-actions">
              <button type="button" className="button-secondary" onClick={() => setMode('list')}>
                Cancel
              </button>
              <button type="submit" className="button-primary" disabled={!poDetails.customerPoNumber}>
                {editingPOVersion ? 'Update Customer PO' : 'Save Customer PO'}
              </button>
            </div>
          </form>
        )}

        {mode === 'view' && selectedPO && (
          <div>
            <div className="no-print" style={{ display: 'flex', gap: '10px', marginBottom: '20px', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="button-secondary"
                onClick={() => setMode('list')}
                style={{ fontWeight: '600', display: 'flex', alignItems: 'center', gap: '6px' }}
              >
                ← Back to PO List
              </button>
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                <button className="button-primary" onClick={handlePrintPDF}>
                  Print PO Sheet
                </button>
                <button className="button-secondary" onClick={handleDownloadPDF}>
                  Download PDF
                </button>
                {!selectedPO.isLegacy && (
                  <>
                    <button
                      className="button-secondary"
                      onClick={() => {
                        setPoDetails(selectedPO.poDetails);
                        setCustomerDetails(normalizeCustomerDetails(selectedPO.customerDetails));
                        setCompanyDetails(selectedPO.companyDetails);
                        setItems(selectedPO.items.map((item) => ({
                          ...item,
                          partNumber: item.partNumber || item.drawingNo || item.drawingNumber || ''
                        })));
                        appliedQuotationRef.current = selectedPO.poDetails?.quotationRef || '';
                        setEditingPOVersion(selectedPOVersion);
                        setMode('create');
                      }}
                    >
                      Edit PO
                    </button>
                    {isAdmin() && <DeleteIconButton className="button-delete" onClick={async () => {
                      if (!window.confirm(`Move Customer PO ${selectedPO.poDetails?.customerPoNumber} to the Recycle Bin?`)) return;
                      try {
                        await deleteCustomerPurchaseOrder(selectedPO.poDetails.customerPoNumber, selectedPOVersion, 'Admin soft-deleted Customer PO');
                        setHistory((current) => current.filter((item) => item.reference !== selectedPO.poDetails.customerPoNumber));
                        setSelectedPO(null);
                        setMode('list');
                      } catch (error) { alert(`Customer PO was not deleted: ${error.message}`); }
                    }} />}
                    <button
                      className="button-primary"
                      style={{ background: '#2563eb' }}
                      onClick={() => handleConvertToSalesOrder(selectedPO)}
                    >
                      Convert to Sales Order
                    </button>
                  </>
                )}
              </div>
            </div>

            {renderCustomerPoDocuments(!selectedPO.isLegacy)}

            {/* Amber Historical Audit Banner */}
            {selectedPO.isLegacy && (
              <div
                className="no-print"
                style={{
                  background: '#fef3c7',
                  border: '2px solid #f59e0b',
                  borderRadius: '10px',
                  padding: '16px 20px',
                  marginBottom: '20px',
                  color: '#92400e',
                  boxShadow: '0 2px 6px rgba(245, 158, 11, 0.12)'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontSize: '24px' }}>📜</span>
                    <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 'bold', color: '#b45309' }}>
                      {selectedPO.fyLabel || 'FY Record'}
                    </h3>
                  </div>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <span
                      style={{
                        background: '#dbeafe',
                        color: '#1e40af',
                        padding: '6px 14px',
                        borderRadius: '20px',
                        fontWeight: '700',
                        fontSize: '12px',
                        border: '1px solid #bfdbfe'
                      }}
                    >
                      Project ID: {selectedPO.poDetails?.projectId || selectedPO.projectId}
                    </span>
                    <span
                      style={{
                        background: '#fef08a',
                        color: '#854d0e',
                        padding: '6px 14px',
                        borderRadius: '20px',
                        fontWeight: '700',
                        fontSize: '12px',
                        border: '1px solid #fde047'
                      }}
                    >
                      Status: Archived
                    </span>
                  </div>
                </div>
              </div>
            )}

            <div className="doc-page-container">
              <div className="quotation-doc-sheet printable customer-po-print-sheet">
                <h1 className="doc-main-title">
                  {selectedPO.isLegacy
                    ? `Customer Purchase Order (${selectedPO.fyLabel})`
                    : 'Customer Purchase Order'}
                </h1>

                {/* Company Header Box */}
                <div className="doc-company-box">
                    <div className="doc-company-left">
                      <div className="doc-company-name">{brandName}</div>
                      <div className="doc-company-details">
                        <div>{brandCompany.address}</div>
                        <div>GSTIN: {brandCompany.gstin}</div>
                        <div>Phone: {brandCompany.phone}</div>
                      </div>
                    </div>
                    <div className="doc-company-mid">
                      <div>Email: {brandCompany.email}</div>
                      <div>State: {brandCompany.state}</div>
                    </div>
                    <div className="doc-company-logo">
                      <img src={logoUrl} alt="Company Logo" />
                    </div>
                  </div>

                  {/* Split Box */}
                <div className="doc-split-box">
                  <div className="doc-half-box">
                    <div className="doc-box-header">Customer Information:</div>
                    <div className="doc-box-body">
                      {String(selectedPO.customerDetails?.customerName || '').trim() && (
                        <div className="doc-customer-contact">
                          Kind Attn: {selectedPO.customerDetails.customerName}
                        </div>
                      )}
                      <div className="doc-customer-name">
                        {selectedPO.customerDetails?.companyName || selectedPO.customerDetails?.customerName || '-'}
                      </div>
                      {selectedPO.customerDetails?.address && (
                        <div className="doc-customer-address">{selectedPO.customerDetails.address}</div>
                      )}
                      <div className="doc-customer-inline">
                        {formatCustomerPhone(selectedPO.customerDetails) && (
                          <div>Contact: {formatCustomerPhone(selectedPO.customerDetails)}</div>
                        )}
                        {selectedPO.customerDetails?.gstNumber && (
                          <div>GSTIN: {selectedPO.customerDetails.gstNumber}</div>
                        )}
                        {selectedPO.customerDetails?.state && (
                          <div>State: {selectedPO.customerDetails.state}</div>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="doc-half-box doc-half-right">
                    <div className="doc-box-header">Purchase Order Details:</div>
                    <div className="doc-box-body">
                      <div><strong>Customer PO No:</strong> {selectedPO.poDetails?.customerPoNumber || '-'}</div>
                      <div><strong>PO Date:</strong> {selectedPO.poDetails?.customerPoDate || '-'}</div>
                      {selectedPO.poDetails?.deliveryDueDate && (
                        <div><strong>Target Delivery:</strong> {selectedPO.poDetails.deliveryDueDate}</div>
                      )}
                      {selectedPO.poDetails?.quotationRef && (
                        <div><strong>Quotation Ref:</strong> {selectedPO.poDetails.quotationRef}</div>
                      )}
                      {selectedPO.poDetails?.projectId && (
                        <div><strong>Project ID:</strong> {selectedPO.poDetails.projectId}</div>
                      )}
                      <div><strong>PO Status:</strong> {selectedPO.poDetails?.poStatus || 'Received'}</div>
                      <div>
                        <strong>Currency:</strong> {viewCurrency}
                        {isForeignCurrency(viewCurrency) && selectedPO.poDetails?.exchangeRate
                          ? ` (1 ${viewCurrency} = ${selectedPO.poDetails.exchangeRate} INR)`
                          : ''}
                      </div>
                      <div>
                        <strong>Tax:</strong>{' '}
                        {selectedPO.isHistorical
                          ? 'Tax details not provided in source workbook'
                          : viewTaxMode === 'inter'
                          ? 'IGST (inter-state)'
                          : viewTaxMode === 'export'
                          ? 'Export / LUT - zero rated'
                          : 'CGST + SGST'}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Items Table */}
                <table className="doc-items-table">
                  <colgroup>
                    <col style={{ width: '4%' }} /><col style={{ width: '15%' }} /><col style={{ width: '30%' }} /><col style={{ width: '8%' }} /><col style={{ width: '6%' }} /><col style={{ width: '6%' }} /><col style={{ width: '10%' }} /><col style={{ width: '6%' }} /><col style={{ width: '8%' }} /><col style={{ width: '7%' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th className="th-slno">SL.No</th>
                      <th style={{ textAlign: 'left' }}>Item / Part No.</th>
                      <th style={{ textAlign: 'left' }}>Item Description</th>
                      <th className="th-hsnSac">HSN/SAC</th>
                      <th className="th-quantity text-right">Qty</th>
                      <th className="th-unit text-center">Unit</th>
                      <th className="th-unitPrice text-right">Price</th>
                      <th className="th-gst text-right">GST%</th>
                      <th className="text-center">Due Date</th>
                      <th className="th-amount text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedPO.items?.map((item, idx) => (
                      <tr key={idx}>
                        <td className="text-center">{item.serialNumber || idx + 1}</td>
                        <td className="text-left customer-po-part-number">{item.partNumber || item.drawingNo || item.drawingNumber || '-'}</td>
                        <td className="text-left customer-po-description">
                          <div className="doc-item-title">{item.itemName || '-'}</div>
                        </td>
                        <td className="text-center">{item.hsnSac || '-'}</td>
                        <td className="text-right">{item.quantity || 0}</td>
                        <td className="text-center">{item.unit || 'Nos'}</td>
                        <td className="text-right">{viewMoney(item.unitPrice)}</td>
                        <td className="text-right">{selectedPO.isHistorical ? '—' : item.gst ? `${item.gst}%` : '0%'}</td>
                        <td className="text-center">{item.dueDate || '-'}</td>
                        <td className="text-right">{viewMoney(item.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="doc-total-row">
                      <td colSpan={4} className="font-bold text-left">Total</td>
                      <td className="font-bold text-right">
                        {selectedPO.items?.reduce((acc, curr) => acc + (Number(curr.quantity) || 0), 0)}
                      </td>
                      <td></td>
                      <td></td>
                      <td className="font-bold text-right">
                        {selectedPO.isHistorical ? '—' : viewMoney(selectedPO.totals?.totalGST)}
                      </td>
                      <td></td>
                      <td className="font-bold text-right">
                        {viewMoney(selectedPO.totals?.subtotal)}
                      </td>
                    </tr>
                  </tfoot>
                </table>

                {/* Side-by-Side: Amount In Words (Left) & Summary Table (Right) */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'stretch', gap: '0px', marginTop: '14px', marginBottom: '14px' }}>
                    <div style={{ flex: '1', display: 'flex', flexDirection: 'column', gap: '14px', paddingRight: '14px' }}>
                      <div className="doc-full-box" style={{ margin: 0, border: '1px solid #000', minHeight: '60px', flex: 'auto', boxSizing: 'border-box' }}>
                        <div className="doc-box-title">Total Amount In Words:</div>
                        <div className="doc-box-text" style={{ fontWeight: '500', marginTop: '6px', wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}>
                          {viewWords}
                        </div>
                      </div>
                      <div className="doc-full-box" style={{ margin: 0, border: '1px solid #000', minHeight: '60px', flex: 'auto', boxSizing: 'border-box' }}>
                          <div className="doc-box-title">Notes</div>
                        <div className="doc-box-text" style={{ marginTop: '6px', wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}>
                          {selectedPO?.poDetails?.notes || '-'}
                        </div>
                      </div>
                    </div>

                  <table
                    style={{
                      width: '280px',
                      flexShrink: 0,
                      borderCollapse: 'collapse',
                      border: '1.5px solid #0f172a',
                      fontSize: '12px',
                      color: '#0f172a'
                    }}
                  >
                    <tbody>
                      <tr style={{ borderBottom: '1px solid #cbd5e1' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Subtotal</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedPO.totals?.subtotal)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Taxable</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedPO.totals?.taxableAmount || selectedPO.totals?.subtotal)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1', background: '#f8fafc' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Tax rate</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {selectedPO.isHistorical ? '—' : selectedPO.items?.find(i => Number(i.gst) > 0)?.gst ? `${selectedPO.items.find(i => Number(i.gst) > 0).gst}%` : (selectedPO.items?.[0]?.gst ? `${selectedPO.items[0].gst}%` : '0%')}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Tax Amount</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {selectedPO.isHistorical ? '—' : viewMoney(selectedPO.totals?.totalGST)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1.5px solid #0f172a', background: '#f8fafc' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Other</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedPO.totals?.otherCharges)}
                        </td>
                      </tr>
                      <tr style={{ background: '#e2e8f0', fontWeight: 'bold' }}>
                        <td style={{ padding: '6px 10px', borderRight: '1.5px solid #0f172a', fontSize: '12.5px', color: '#0f172a' }}>TOTAL</td>
                        <td style={{ padding: '6px 10px', textAlign: 'right', fontSize: '13px', color: '#0f172a' }}>
                          {viewMoney(selectedPO.totals?.grandTotal)}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                {/* Notes */}
                {selectedPO.poDetails?.notes && (
                  <div className="doc-full-box">
                    <div className="doc-box-title">Special Instructions:</div>
                    <div className="doc-box-text">{selectedPO.poDetails.notes}</div>
                  </div>
                )}

                {/* Terms and Signatory */}
                <div className="doc-bottom-split">
                  <div className="doc-terms-box">
                    <div className="doc-box-title">Terms & Conditions:</div>
                    <div className="doc-terms-list">
                      {selectedPO.poDetails?.termsAndConditions ? (
                        selectedPO.poDetails.termsAndConditions.split(/\r?\n/).map((t, idx) => (
                          <div key={idx} className="doc-term-item">{t}</div>
                        ))
                      ) : (
                        <div className="doc-term-item">Purchase order accepted as per agreed quotation terms.</div>
                      )}
                    </div>
                  </div>

                  <div className="doc-sign-box">
                    <div className="doc-sign-company">For {brandName}</div>
                    <div className="doc-sign-space"></div>
                    <div className="doc-sign-line"></div>
                  </div>
                </div>

                {/* Footer */}
                <div className="doc-sheet-footer">
                  <span>Customer Purchase Order Record - VYAVASTA ERP</span>
                  <span>Page 1 of 1</span>
                </div>
              </div>
            </div>
          </div>
        )}
        {customerPoAttachmentPreview && (
          <div
            className="no-print"
            role="dialog"
            aria-modal="true"
            aria-label={`Preview ${customerPoAttachmentPreview.fileName}`}
            onClick={closeCustomerPoAttachmentPreview}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 1000,
              background: 'rgba(15, 23, 42, 0.72)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '24px'
            }}
          >
            <div
              onClick={(event) => event.stopPropagation()}
              style={{ background: '#fff', width: 'min(1000px, 96vw)', height: 'min(800px, 90vh)', borderRadius: '10px', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '12px 16px', borderBottom: '1px solid #e2e8f0' }}>
                <strong>{customerPoAttachmentPreview.fileName}</strong>
                <button type="button" className="button-secondary button-small" onClick={closeCustomerPoAttachmentPreview} aria-label="Close preview">
                  <X size={16} />
                </button>
              </div>
              {customerPoAttachmentPreview.mimeType === 'application/pdf'
                ? <iframe title={customerPoAttachmentPreview.fileName} src={customerPoAttachmentPreview.url} style={{ border: 0, width: '100%', flex: 1 }} />
                : <div style={{ flex: 1, overflow: 'auto', display: 'grid', placeItems: 'center', padding: '12px' }}>
                  <img src={customerPoAttachmentPreview.url} alt={customerPoAttachmentPreview.fileName} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
                </div>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default CustomerPurchaseOrderPage;

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { FileText, Mail, MessageCircle, ReceiptText, Share2, Upload } from 'lucide-react';
import ExcelImportDialog from '../components/ExcelImportDialog.jsx';
import { loadVendorMaster } from '../utils/vendorMaster.js';
import AddableSelect from '../components/AddableSelect.jsx';
import { DEFAULT_UNITS } from '../utils/addableMasters.js';
import { useLocation, useNavigate } from 'react-router-dom';
import { NEUTRAL_LOGO_DATA_URI as defaultLogoUrl } from '../utils/companyBranding.js';
import { useCompanyBranding, getCompanyProfile } from '../utils/companyBranding.js';
import { calculateLineAmount, calculateGSTAmount, calculateTotals } from '../utils/calculations.js';
import { numberToWords } from '../utils/numberToWords.js';
import { generatePurchaseOrderPDF } from '../services/pdfGenerator.js';
import { saveWorkflowDocument, deleteWorkflowDocument, getWorkflowDocument } from '../utils/workflowFiles.js';
import { computePOTotals, poAmountInWords } from '../utils/poTemplate.js';
import { getNextSequentialNumber, saveDocSequence } from '../utils/sequenceGenerator.js';
import { pushNotification, appendAuditLog, dateOnly } from '../utils/storeService.js';
import {
  getIndent,
  getIndents,
  INDENT_STATUS,
  validatePOProcurementChain,
  buildPOFromQuotation,
  createPurchaseOrderFromQuotation,
  canCreatePOFromQuotation,
  DEFAULT_PO_TERMS
} from '../utils/workflowService.js';
import { hasPermission } from '../utils/permissions.js';
import ReportRegister from '../components/ReportRegister.jsx';
import RecordSearchBar from '../components/RecordSearchBar.jsx';
import { filterMaterialRecords } from '../utils/historySearch.js';
import VendorMasterAutocomplete from '../components/VendorMasterAutocomplete.jsx';
import TermsTemplateEditor from '../components/TermsTemplateEditor.jsx';
import { listPurchaseOrders, getPurchaseOrder, updatePurchaseOrderApi, listProcurementRecords, getSupplierInvoiceApi, importPurchaseOrdersApi } from '../services/procurementIntakeApi.js';
import { listPurchaseRequestsApi } from '../services/purchaseRequestApi.js';
import { listInventoryItems } from '../services/inventoryApi.js';
import { listProcurementDocuments, openProcurementDocument } from '../services/procurementDocumentApi.js';
import {
  findPurchaseOrderVendor,
  getPurchaseOrderShareMessage,
  isValidShareEmail,
  normalizeWhatsAppPhone
} from '../utils/purchaseOrderSharing.js';
import { saveBlob } from '../utils/ballooning/shareExport.js';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const parseINR = (v) => Number(String(v || '').replace(/[^0-9.-]/g, '')) || 0;

const generatePONumber = () => {
  return getNextSequentialNumber('PO', 'purchaseOrderSequence', 'supplierPOHistory', 'reference');
};

/** Never let a corrupt localStorage entry break the Purchase Order screen. */
const readStoredList = (key) => {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const normalizeReference = (value) => String(value || '').trim().toUpperCase();

const hasVendorEnquiryForIndent = (indent, enquiries) => {
  const indentRef = normalizeReference(indent?.indentNumber);
  if (!indentRef) return false;
  return enquiries.some((enquiry) => {
    const enquiryIndent = normalizeReference(enquiry?.indentNumber);
    const enquiryPR = normalizeReference(enquiry?.prNumber);
    return enquiryIndent === indentRef || (!enquiryIndent && enquiryPR === indentRef);
  });
};

const hasPurchaseOrderForIndent = (indent, purchaseOrders) => {
  const indentRef = normalizeReference(indent?.indentNumber);
  if (!indentRef) return false;
  return purchaseOrders.some((order) => [
    order?.indentRef,
    order?.indentNumber,
    order?.payload?.indentRef,
    order?.payload?.poDetails?.indentRef,
    order?.payload?.poDetails?.indentNumber,
    order?.poDetails?.indentRef,
    order?.poDetails?.indentNumber
  ].some((reference) => normalizeReference(reference) === indentRef));
};

/** Maps the PostgreSQL reconciliation block onto the display fields previously
 *  derived from localStorage. No local progress derivation is used for PG rows. */
const progressOf = (row) => {
  const p = row?.progress && typeof row.progress === 'object' && !Array.isArray(row.progress) ? row.progress : null;
  if (!p) return { ordered: 0, received: 0, pending: 0, lines: [], status: row?.status || '', fulfillmentStatus: row?.status || '' };
  return {
    ...p,
    lines: Array.isArray(p.lines) ? p.lines : [],
    originalArrived: p.originalReceived ?? p.originalArrived ?? 0,
    replacementArrived: p.replacementReceived ?? p.replacementArrived ?? 0,
    totalAccepted: p.totalAccepted ?? p.accepted ?? 0,
    finalAccepted: p.creditedAccepted ?? p.finalAccepted ?? p.totalAccepted ?? p.accepted ?? 0,
    physicalReceiptBalance: p.physicalReceiptBalance ?? p.pending ?? 0,
    acceptedQuantityShortage: p.acceptedQuantityShortage ?? p.pendingAccepted ?? 0,
    fulfillmentStatus: p.fulfillmentStatus || p.status || row?.status || ''
  };
};

const emptyItem = {
  itemCode: '',
  itemName: '',
  drawingNo: '',
  hsnSac: '',
  quantity: '',
  unit: 'Nos',
  unitPrice: '',
  gst: '18'
};

/** Saved PO terms templates (storage key used by the template picker). */
const PO_TERMS_TEMPLATES_KEY = 'poTermsTemplates';

const PO_TERMS_TEMPLATES = [
  { id: 'po-standard', number: 1, name: 'Standard Purchase Terms', content: DEFAULT_PO_TERMS },
  {
    id: 'po-fabrication',
    number: 2,
    name: 'Fabrication / Machining PO',
    content:
      '1. Work shall be carried out as per the approved drawings and specifications shared with the order.\n' +
      '2. Material test certificate and inspection report must accompany the delivery.\n' +
      '3. No material substitution or dimensional deviation is permitted without written approval.\n' +
      '4. Delivery must be made to the factory gate during working hours.\n' +
      '5. Payment will be released within agreed terms following quality inspection.'
  },
  {
    id: 'po-critical',
    number: 3,
    name: 'Critical / Safety Parts',
    content:
      '1. Materials must strictly conform to the specifications, drawings and revisions stated in the order.\n' +
      '2. 100% inspection with a dimensional / CMM report is mandatory for every batch.\n' +
      '3. Test certificates and traceability documents must accompany the delivery.\n' +
      '4. Rejection at incoming inspection is at vendor cost, including replacement and re-inspection.\n' +
      '5. Payment will be released within agreed terms following quality inspection.'
  }
];

/** The vendor quotation a PO was raised from — used for the read-only quoted-terms block. */
const findSourceQuotation = (quotations, ref) => {
  if (!ref) return null;
  return (Array.isArray(quotations) ? quotations : []).find((q) => String(q.quotationNumber) === String(ref)) || null;
};

const PurchaseOrderPage = () => {
  const { logoUrl, companyName: brandName, company: brandCompany } = useCompanyBranding(defaultLogoUrl);
  const location = useLocation();
  const navigate = useNavigate();

  const [mode, setMode] = useState('list'); // 'list' | 'create' | 'view'
  const [history, setHistory] = useState([]);
  const [vendorMasterList, setVendorMasterList] = useState([]);
  const [vendorMasterError, setVendorMasterError] = useState('');
  const [purchaseRequests, setPurchaseRequests] = useState([]);
  const [purchaseRequestLoadError, setPurchaseRequestLoadError] = useState('');
  const [poLoadError, setPoLoadError] = useState('');
  const [inventoryList, setInventoryList] = useState([]);
  const [inventoryLoading, setInventoryLoading] = useState(true);
  const [inventoryLoadError, setInventoryLoadError] = useState('');
  const [selectedPO, setSelectedPO] = useState(null);
  const purchaseOrderPreviewRef = useRef(null);
  const [reportTab, setReportTab] = useState('orders'); // 'orders' | 'open'
  const [poSearch, setPoSearch] = useState('');
  const [showExcelImport, setShowExcelImport] = useState(false);
  const [shareMenuOpen, setShareMenuOpen] = useState(false);
  const [shareDialog, setShareDialog] = useState(null);
  const [shareContact, setShareContact] = useState('');
  const [shareError, setShareError] = useState('');
  const [shareStatus, setShareStatus] = useState('');
  const [shareBusy, setShareBusy] = useState(false);
  const [storePdfBusy, setStorePdfBusy] = useState(false);
  const [showStoreSelectionModal, setShowStoreSelectionModal] = useState(false);
  const [selectedStoreDestination, setSelectedStoreDestination] = useState('');
  const poImportColumns = ['PO Number','PO Date','Vendor Name','Vendor Code','Project ID','Item Code','Item Description','Quantity','Unit','Rate','GST','Tax Amount','Total Amount','Delivery Date','Payment Terms','Remarks'];
  const validatePOImportRow = (row) => {
    const errors = [];
    if (!String(row['PO Number'] || '').trim()) errors.push('PO Number is required');
    if (!String(row['PO Date'] || '').trim()) errors.push('PO Date is required');
    if (!String(row['Vendor Name'] || row['Vendor Code'] || '').trim()) errors.push('Vendor Name or Vendor Code is required');
    if (!String(row['Item Code'] || '').trim()) errors.push('Item Code is required');
    if (!Number.isFinite(Number(row.Quantity)) || Number(row.Quantity) <= 0) errors.push('Quantity must be greater than zero');
    if (!Number.isFinite(Number(row.Rate)) || Number(row.Rate) < 0) errors.push('Rate must be non-negative');
    const expectedTax = (Number(row.Quantity) || 0) * (Number(row.Rate) || 0) * (Number(row.GST) || 0) / 100;
    if (row['Tax Amount'] !== '' && row['Tax Amount'] != null && Math.abs(Number(row['Tax Amount']) - expectedTax) > 0.02) errors.push('Tax Amount does not match Quantity × Rate × GST');
    const expectedTotal = (Number(row.Quantity) || 0) * (Number(row.Rate) || 0) + expectedTax;
    if (row['Total Amount'] !== '' && row['Total Amount'] != null && Math.abs(Number(row['Total Amount']) - expectedTotal) > 0.02) errors.push('Total Amount does not match line value plus tax');
    const po = String(row['PO Number'] || '').trim().toLowerCase();
    if (po && history.some((entry) => String(entry.reference || '').trim().toLowerCase() === po)) errors.push('Duplicate PO Number');
    const itemCode = String(row['Item Code'] || '').trim().toLowerCase();
    if (itemCode && inventoryLoading) errors.push('Inventory Master has not finished loading yet.');
    else if (itemCode && inventoryLoadError) errors.push(`Inventory Master could not be loaded from PostgreSQL: ${inventoryLoadError}`);
    else if (itemCode && !inventoryList.some((item) => String(item.itemCode).trim().toLowerCase() === itemCode)) errors.push('Invalid Item Code');
    const vendorList = vendorMasterList;
    if (vendorMasterError) errors.push('Vendor Master could not be loaded from PostgreSQL');
    if (row['Vendor Code'] && !vendorList.some((vendor) => String(vendor.code || vendor.vendorCode || vendor.id || '').toLowerCase() === String(row['Vendor Code']).trim().toLowerCase())) errors.push('Vendor Code not found');
    if (!row['Vendor Code'] && row['Vendor Name'] && !vendorList.some((vendor) => String(vendor.name || vendor.companyName || '').trim().toLowerCase() === String(row['Vendor Name']).trim().toLowerCase())) errors.push('Vendor Name not found');
    return errors;
  };
  const importPurchaseOrders = async (rows) => {
    const groups = new Map();
    rows.forEach((row) => { const key = String(row['PO Number']).trim(); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(row); });
    const historyRows = [...groups.entries()].map(([number, lines]) => {
      const first = lines[0];
      const vendor = vendorMasterList.find((entry) => (first['Vendor Code'] && String(entry.code || entry.vendorCode || entry.id).toLowerCase() === String(first['Vendor Code']).trim().toLowerCase()) || (first['Vendor Name'] && String(entry.name || entry.companyName).trim().toLowerCase() === String(first['Vendor Name']).trim().toLowerCase()));
      const items = lines.map((line) => {
        const quantity = Number(line.Quantity);
        const unitPrice = Number(line.Rate);
        const gst = Number(line.GST) || 0;
        const amount = quantity * unitPrice;
        const inventoryItem = inventoryList.find((item) => String(item.itemCode).toLowerCase() === String(line['Item Code']).trim().toLowerCase());
        return {
          itemCode: inventoryItem?.itemCode || String(line['Item Code']).trim(),
          itemName: String(line['Item Description'] || '').trim() || inventoryItem?.itemName || '',
          quantity,
          unit: String(line.Unit || inventoryItem?.unit || 'Nos').trim(),
          unitPrice,
          gst: String(gst),
          amount,
          gstAmount: amount * gst / 100
        };
      });
      const importedTotals = calculateTotals(items);
      const total = importedTotals.grandTotal;
      const poDetails = { poNumber: number, poDate: String(first['PO Date']), deliveryDueDate: String(first['Delivery Date'] || ''), projectRef: String(first['Project ID'] || ''), paymentTerms: String(first['Payment Terms'] || ''), notes: String(first.Remarks || ''), poStatus: 'Draft', discount: '' };
      const vendorDetails = { vendorName: vendor?.name || vendor?.companyName || String(first['Vendor Name']), companyName: vendor?.name || vendor?.companyName || String(first['Vendor Name']), address: vendor?.address || '', contactNumber: vendor?.phone || '', email: vendor?.email || '', gstNumber: vendor?.gstin || '' };
      const payload = { poDetails, vendorDetails, companyDetails, items, totals: importedTotals, amountInWords: numberToWords(total) };
      return { date: poDetails.poDate, reference: number, vendor: vendorDetails.companyName, projectRef: poDetails.projectRef || '-', dueDate: poDetails.deliveryDueDate || '-', total: `₹ ${total.toFixed(2)}`, status: 'Draft', payload };
    });
    /* Rows are written to PostgreSQL through the import API; the browser list
     * is only refreshed from the server afterwards, never used as the target. */
    const result = await importPurchaseOrdersApi(historyRows);
    const refreshed = await listPurchaseOrders();
    setHistory(refreshed);
    appendAuditLog({ action: 'PURCHASE ORDERS IMPORTED', reference: historyRows.map((row) => row.reference).join(', '), details: `${result.imported?.length || 0} imported as Draft` });
    const notImported = (result.conflicts?.length || 0) + (result.skipped?.length || 0);
    if (result.conflicts?.length) {
      console.warn('Purchase Order import conflicts preserved:', result.conflicts);
    }
    return { success: result.imported?.length || 0, skipped: notImported };
  };

  // Form states
  const [poDetails, setPoDetails] = useState({
    poNumber: generatePONumber(),
    poDate: new Date().toISOString().slice(0, 10),
    deliveryDueDate: new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10),
    projectRef: '',
    storeDestination: 'REGULAR_STORE',
    salesOrderRef: '',
    prRef: '',
    indentRef: '',
    enquiryRef: '',
    quotationRef: '',
    quotationDate: '',
    /* PO-to-Supplier format: Your Ref No./Date, Ship To, charges */
    yourRefNo: '',
    yourRefDate: '',
    shipToName: '',
    shipToAddress: '',
    shipToMobile: '',
    packingCharges: '',
    freight: '',
    paymentTerms: '30 Days from Invoice',
    poStatus: 'Submitted', // Draft | Submitted | Approved | Partially Received | Fully Received | Closed | Cancelled (legacy: Issued | In Transit | Received)
    discount: '',
    notes: '',
    termsAndConditions: DEFAULT_PO_TERMS
  });

  const [vendorDetails, setVendorDetails] = useState({
    vendorName: '',
    companyName: '',
    address: '',
    contactNumber: '',
    email: '',
    gstNumber: '',
    state: ''
  });

  const [companyDetails, setCompanyDetails] = useState(() => getCompanyProfile());

  const [items, setItems] = useState([{ ...emptyItem }]);

  // Purchase Orders are loaded from PostgreSQL. The local list is only a cache.
  // null = not answered yet (compatibility cache shown); [] = server confirmed empty.
  const [serverEnquiries, setServerEnquiries] = useState(null);
  const [serverQuotations, setServerQuotations] = useState(null);
  const [quotationSourceDocuments, setQuotationSourceDocuments] = useState([]);
  useEffect(() => {
    let active = true;
    loadVendorMaster()
      .then((records) => { if (active) { setVendorMasterList(records); setVendorMasterError(''); } })
      .catch((error) => { if (active) { setVendorMasterList([]); setVendorMasterError(`Vendor Master could not be loaded from PostgreSQL: ${error.message}`); } });
    Promise.all([
      listPurchaseOrders(),
      listProcurementRecords('purchaseIndent'),
      listProcurementRecords('vendorEnquiry'),
      listProcurementRecords('vendorQuotation')
    ]).then(([serverOrders, , enquiries, quotations]) => {
      if (!active) return;
      /* PostgreSQL computes ordered/received/accepted/rejected/invoiced on the
       * row itself; no browser-local projection is used as an authority. */
      const poList = serverOrders.map((po) => ({ ...po, status: po.progress?.status || po.status }));
      setPoLoadError('');
      setHistory(poList);
      setServerEnquiries(Array.isArray(enquiries) ? enquiries : []);
      setServerQuotations(Array.isArray(quotations) ? quotations : []);
    }).catch((error) => {
      if (!active) return;
      setHistory([]);
      setPoLoadError(`Purchase Orders could not be loaded from PostgreSQL: ${error.message}`);
    });

    const loadInventory = () => {
      setInventoryLoading(true);
      listInventoryItems()
        .then((rows) => {
          if (!active) return;
          setInventoryList(rows.map((row) => ({
            ...(row.payload || {}),
            id: row.item_code,
            itemCode: row.item_code,
            itemName: row.material_name,
            hsnSac: row.hsn_code,
            unit: row.unit,
            unitCost: Number(row.unit_price) || 0
          })));
          setInventoryLoadError('');
        })
        .catch((error) => {
          if (active) {
            setInventoryList([]);
            setInventoryLoadError(error.message || 'Inventory could not be loaded.');
          }
        })
        .finally(() => { if (active) setInventoryLoading(false); });
    };
    loadInventory();
    window.addEventListener('inventory-authority-updated', loadInventory);
    return () => {
      active = false;
      window.removeEventListener('inventory-authority-updated', loadInventory);
    };
  }, []);

  useEffect(() => {
    let active = true;
    listPurchaseRequestsApi()
      .then((records) => { if (active) { setPurchaseRequests(records); setPurchaseRequestLoadError(''); } })
      .catch((error) => { if (active) setPurchaseRequestLoadError(`Purchase Requests could not be loaded from PostgreSQL: ${error.message}`); });
    return () => { active = false; };
  }, []);

  /** Reloads the Purchase Order list from PostgreSQL. The browser list written
   *  by listPurchaseOrders is only a cache, so every save/version flow reads
   *  its authority from the server instead of trusting a local copy. */
  const reloadPurchaseOrderHistory = async () => {
    const serverOrders = await listPurchaseOrders();
    setHistory(serverOrders);
    setPoLoadError('');
    return serverOrders;
  };

  const handleViewVendorBill = async (invoiceNumber) => {
    try {
      const match = await getSupplierInvoiceApi(invoiceNumber);
      navigate('/supplier-invoice', { state: { viewInvoice: match.payload } });
    } catch (error) {
      window.alert(`Supplier Invoice ${invoiceNumber} could not be loaded from PostgreSQL: ${error.message}`);
    }
  };

  useEffect(() => {
    if (location.state?.viewPO) {
      setSelectedPO(location.state.viewPO);
      setMode('view');
    }
  }, [location.state]);

  /**
   * Accepted Vendor Quotation → Purchase Order.
   * Every commercial value (vendor, items, quantities, unit price, discount, tax,
   * totals, delivery & payment terms) and the whole document chain are fetched
   * from the quotation, so the Purchase user never re-enters anything. Only the
   * PO-specific fields stay editable.
   */
  const loadQuotationAsPO = async (quotationNumber) => {
    const gate = canCreatePOFromQuotation(quotationNumber);
    if (!gate.allowed) {
      alert(gate.reason);
      return;
    }
    let draft;
    try {
      draft = buildPOFromQuotation(quotationNumber);
    } catch (err) {
      alert(err.message);
      return;
    }
    let sourceDocuments = [];
    try {
      sourceDocuments = await listProcurementDocuments({ quotationNumber });
    } catch (error) {
      alert(`Quotation attachments could not be loaded: ${error.message}`);
      return;
    }
    setQuotationSourceDocuments(sourceDocuments);
    setPoDetails((prev) => ({ ...prev, ...draft.poDetails, poNumber: draft.poNumber }));
    setVendorDetails((prev) => ({ ...prev, ...draft.vendorDetails }));
    setItems(draft.items.map((it) => ({ ...emptyItem, ...it, gst: String(it.gst ?? '') })));
    setMode('create');
    setSelectedPO(null);
  };

  /** Open an existing Purchase Order (e.g. "View Purchase Order" from a quotation). */
  const loadPOForView = async (poNumber) => {
    let po;
    try { po = await getPurchaseOrder(poNumber); }
    catch (error) { setPoLoadError(`Purchase Order ${poNumber} could not be retrieved from PostgreSQL: ${error.message}`); return; }
    if (!po) return;
    setHistory((prev) =>
      prev.some((h) => String(h.reference) === String(poNumber))
        ? prev.map((h) => (String(h.reference) === String(poNumber) ? { ...h, ...po } : h))
        : [po, ...prev]
    );
    setSelectedPO(po.payload);
    setMode('view');
  };

  useEffect(() => {
    if (location.state?.fromSalesOrder && location.state?.salesOrder) {
      navigate('/vendor-enquiry', { replace: true });
      return;
    }
    const quotationNumber = location.state?.fromQuotation;
    if (quotationNumber) {
      loadQuotationAsPO(quotationNumber);
      return;
    }
    const openPO = location.state?.openPO;
    if (openPO) {
      loadPOForView(openPO);
      return;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state]);

  const handleSelectItemFromInventory = (index, itemCode) => {
    const found = inventoryList.find((i) => i.itemCode === itemCode);
    if (found) {
      setItems((prev) => {
        const next = [...prev];
        next[index] = {
          ...next[index],
          itemCode: found.itemCode,
          itemName: found.itemName,
          hsnSac: found.hsnSac || '',
          unit: found.unit || 'Nos',
          unitPrice: found.unitCost || found.unitPrice || ''
        };
        return next;
      });
    }
  };

  const computedItems = useMemo(() => {
    return items.map((item) => {
      const quantity = Number(item.quantity) || 0;
      const unitPrice = Number(item.unitPrice) || 0;
      const gstPercent = Number(item.gst) || 0;
      const amount = calculateLineAmount(quantity, unitPrice);
      const gstAmount = calculateGSTAmount(amount, gstPercent);

      return {
        ...item,
        unit: item.unit || 'Nos',
        amount,
        gstAmount
      };
    });
  }, [items]);

  const totals = useMemo(() => calculateTotals(computedItems, poDetails.discount), [computedItems, poDetails.discount]);
  const amountInWords = useMemo(() => numberToWords(totals.grandTotal), [totals.grandTotal]);
  /* PO template totals: shared totals + packing charges + freight (PO level) */
  const poTotals = useMemo(() => computePOTotals(totals, poDetails), [totals, poDetails]);
  const poWords = useMemo(() => poAmountInWords(poTotals.grandTotal), [poTotals.grandTotal]);

  const handleFieldChange = (index, field, value) => {
    setItems((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      return next;
    });
  };

  /**
   * Send the Purchase Order PDF to the Store Department that raised the Purchase
   * Indent: the file is written to the workflow document store, its metadata is
   * attached to the saved PO record (so Store can open it from the receipt
   * screen) and Store is notified with a deep link to /material-receipts?po=...
   *
   * A PO always carries exactly one current document: on a re-save the payload
   * still holds the superseded attachment, so its file is removed here.
   * Returns the payload with the attachment stamped on it.
   */
  const sendPODocumentToStore = async (poNumber, payload) => {
    setStorePdfBusy(true);
    try {
      const current = await getPurchaseOrder(poNumber);
      if (!current || !current.version) throw new Error(`Purchase Order ${poNumber} has no confirmed PostgreSQL version.`);
      const documentPayload = current.payload || payload;
      const previousDocs = documentPayload.poDocuments || [];

      setHistory((prev) => prev.some((row) => String(row.reference) === String(poNumber))
        ? prev.map((row) => String(row.reference) === String(poNumber) ? { ...row, ...current } : row)
        : [current, ...prev]);
      setSelectedPO(documentPayload);
      setMode('view');
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const previewElement = purchaseOrderPreviewRef.current;
      if (!previewElement || previewElement.dataset.poNumber !== String(poNumber)) {
        throw new Error(`The Purchase Order preview for ${poNumber} is not ready.`);
      }

      const blob = await generatePurchaseOrderPDF(documentPayload, { blob: true, element: previewElement });
      if (!(blob instanceof Blob) || blob.size === 0) throw new Error('Purchase Order PDF could not be generated.');
      const meta = await saveWorkflowDocument(
        new File([blob], `PurchaseOrder-${poNumber}.pdf`, { type: 'application/pdf' })
      );
      meta.kind = 'Purchase Order';
      const stamped = { ...documentPayload, poDocuments: [meta] };
      const confirmed = await updatePurchaseOrderApi(poNumber, { ...current, payload: stamped }, Number(current.version));
      const persistedRecord = confirmed.record || { ...current, payload: stamped };
      previousDocs.forEach((old) => {
        if (old?.id && old.id !== meta.id) deleteWorkflowDocument(old.id);
      });
      setHistory((prev) => prev.some((row) => String(row.reference) === String(poNumber))
        ? prev.map((row) => String(row.reference) === String(poNumber) ? { ...row, ...persistedRecord } : row)
        : [persistedRecord, ...prev]);
      const persistedPayload = persistedRecord.payload || stamped;
      const indentRef = persistedPayload.poDetails?.indentRef || '';
      pushNotification({
        title: 'Purchase Order PDF sent to Store',
        message: `The Purchase Order document for ${poNumber}${indentRef ? ` raised from Purchase Indent ${indentRef}` : ''} is attached for ${persistedPayload.vendorDetails?.companyName || persistedPayload.vendorDetails?.vendorName || 'the vendor'} — open it from the Tax Invoice / Material Receipt screen.`,
        type: 'info',
        reference: poNumber,
        targetDept: 'Store Department',
        link: `/material-receipts?po=${encodeURIComponent(poNumber)}`,
        docId: meta.id,
        docName: meta.name
      });
      return persistedPayload;
    } catch (err) {
      console.error('Failed to send the Purchase Order PDF to Store', err);
      throw new Error(`The current Purchase Order PDF was not confirmed in PostgreSQL: ${err.message}`);
    } finally {
      setStorePdfBusy(false);
    }
  };


  const confirmSendPO = async () => {
    setStorePdfBusy(true);
    try {
      const poNumber = selectedPO?.poDetails?.poNumber;
      const destination = selectedStoreDestination;
      if (!poNumber) throw new Error('No Purchase Order number.');
      
      // Generate/retrieve the PDF
      const current = await getPurchaseOrder(poNumber);
      if (!current || !current.version) throw new Error('Purchase Order not found in PostgreSQL.');
      const documentPayload = current.payload || selectedPO?.poDetails;
      
      // Save the document to Store workflow
      const meta = await saveWorkflowDocument(
        new File([], `PurchaseOrder-${poNumber}.pdf`, { type: 'application/pdf' })
      );
      meta.kind = 'Purchase Order';
      const stamped = { ...documentPayload, poDocuments: [...(documentPayload.poDocuments || []), meta] };
      
      // Update the PO in PostgreSQL
      const confirmed = await updatePurchaseOrderApi(poNumber, { ...current, payload: stamped }, Number(current.version));
      const persistedRecord = confirmed.record || { ...current, payload: stamped };
      
      // Add to history
      setHistory((prev) => prev.some((row) => String(row.reference) === String(poNumber))
        ? prev.map((row) => String(row.reference) === String(poNumber) ? { ...row, ...persistedRecord } : row)
        : [persistedRecord, ...prev]);
      
      // Push notification with destination info
      const destinationNames = { REGULAR_STORE: 'Regular Store', PROJECT_STORE: 'Project Store' };
      pushNotification({
        title: 'Purchase Order Copy sent to Store',
        message: `The Purchase Order copy for ${poNumber} (${destinationNames[destination] || destination}) has been sent to the Store module. The PO remains unchanged; stock will only be updated through the Material Receipt workflow.`,
        type: 'info',
        reference: poNumber,
        targetDept: 'Store Department',
        link: `/material-receipts?po=${encodeURIComponent(poNumber)}`,
        docId: meta.id,
        docName: meta.name
      });
      
      // Reset modal
      setShowStoreSelectionModal(false);
      setSelectedStoreDestination('');
      setStorePdfBusy(false);
      
      // Reload data
      void reloadPurchaseOrderHistory().catch(() => {});
    } catch (err) {
      console.error('Failed to send PO copy to Store', err);
      alert(err.message || 'Failed to send Purchase Order copy to Store.');
      setStorePdfBusy(false);
    }
  };

  const handleSavePO = async (e) => {
    e.preventDefault();
    const editingExistingPO = selectedPO?.poDetails?.poNumber === poDetails.poNumber;
    const storeDestination = String(poDetails.storeDestination || 'REGULAR_STORE').toUpperCase();
    if (!['REGULAR_STORE', 'PROJECT_STORE', 'CONSUMABLES_STORE'].includes(storeDestination)) {
      alert('Select a valid Store Destination.');
      return;
    }
    if (storeDestination !== 'CONSUMABLES_STORE' && !String(poDetails.projectRef || '').trim()) {
      alert('Project ID is required for Regular Store and Project Store Purchase Orders.');
      return;
    }
    if (!vendorDetails.vendorName.trim() && !vendorDetails.companyName.trim()) {
      alert('Please enter Vendor / Supplier Name.');
      return;
    }

    if (!editingExistingPO) {
      if (!poDetails.quotationRef) {
        alert('Create a Vendor Enquiry, record the Vendor Quotation, and get Admin approval before creating a Purchase Order.');
        return;
      }
      const gate = canCreatePOFromQuotation(poDetails.quotationRef);
      if (!gate.allowed) {
        alert(gate.reason);
        return;
      }
    }

    /* --- procurement chain validation (indent / enquiry / quotation must exist) --- */
    try {
      validatePOProcurementChain({
        indentNumber: poDetails.indentRef || '',
        enquiryNumber: poDetails.enquiryRef || '',
        quotationNumber: poDetails.quotationRef || '',
        items: computedItems
      });
    } catch (err) {
      alert(err.message);
      return;
    }

    const savedPoDetails = storeDestination === 'CONSUMABLES_STORE'
      ? { ...poDetails, projectRef: '', projectId: '', salesOrderRef: '', soNumber: '' }
      : poDetails;
    const payload = {
      poDetails: savedPoDetails,
      vendorDetails,
      companyDetails,
      items: computedItems,
      totals,
      amountInWords,
      sourceQuotationDocuments: selectedPO?.sourceQuotationDocuments || quotationSourceDocuments
    };

    try {
      /* ------------------------------------------------------------------
       * A Purchase Order raised from an ACCEPTED Vendor Quotation is created by
       * the workflow service — that is the single authoritative quotation → PO
       * path (validation, price copy, PO number, quotation linkage, Store
       * notification). Existing PO edits retain the direct update path below.
       * ------------------------------------------------------------------ */
      if (poDetails.quotationRef && !editingExistingPO) {
        const created = await createPurchaseOrderFromQuotation(poDetails.quotationRef, {
          poNumber: poDetails.poNumber,
          poDate: poDetails.poDate,
          projectRef: savedPoDetails.projectRef,
          storeDestination: poDetails.storeDestination,
          deliveryDueDate: poDetails.deliveryDueDate,
          poStatus: poDetails.poStatus,
          deliveryAddress: poDetails.deliveryAddress,
          billingAddress: poDetails.billingAddress,
          transportTerms: poDetails.transportTerms,
          notes: poDetails.notes,
          internalNotes: poDetails.internalNotes,
          termsAndConditions: poDetails.termsAndConditions,
          yourRefNo: poDetails.yourRefNo,
          yourRefDate: poDetails.yourRefDate,
          prRef: poDetails.prRef || '',
          shipToName: poDetails.shipToName,
          shipToAddress: poDetails.shipToAddress,
          shipToMobile: poDetails.shipToMobile,
          packingCharges: poDetails.packingCharges,
          freight: poDetails.freight,
          sourceQuotationDocuments: quotationSourceDocuments
        });
        await reloadPurchaseOrderHistory().catch(() => {});
        setSelectedPO(created.payload);
        setMode('view');
        let stamped;
        try {
          stamped = await sendPODocumentToStore(created.reference, created.payload);
        } catch (error) {
          alert(error.message);
          return;
        }
        await reloadPurchaseOrderHistory().catch(() => {});
        setSelectedPO(stamped);
        setMode('view');
        return;
      }

      /* Version authority is the PostgreSQL row fetched now — never the
       * browser cache, which may hold a stale version after another screen,
       * a reconciliation, or a refresh changed the record. */
      const authoritative = await getPurchaseOrder(poDetails.poNumber).catch(() => null);
      if (!authoritative || !authoritative.version) {
        throw new Error('Purchase Orders must be loaded from PostgreSQL before they can be edited.');
      }
      /* Keep the current document on the entry until the new PDF is written, so
         the superseded file can be purged once the fresh one is stored. */
      const previousDocs = authoritative.payload?.poDocuments || [];
      const entry = {
        date: poDetails.poDate,
        reference: poDetails.poNumber,
        vendor: vendorDetails.companyName || vendorDetails.vendorName || '-',
        projectRef: poDetails.projectRef || '-',
        soRef: poDetails.salesOrderRef || '',
        indentRef: poDetails.indentRef || '',
        dueDate: poDetails.deliveryDueDate || '-',
        total: `₹ ${poTotals.grandTotal.toFixed(2)}`,
        status: poDetails.poStatus || 'Submitted',
        payload: previousDocs.length ? { ...payload, poDocuments: previousDocs } : payload
      };

      const confirmedEntry = (await updatePurchaseOrderApi(entry.reference, entry, Number(authoritative.version))).record;
      saveDocSequence('purchaseOrderSequence', poDetails.poNumber);
      const stamped = await sendPODocumentToStore(entry.reference, confirmedEntry.payload);
      await reloadPurchaseOrderHistory().catch(() => {});
      setSelectedPO(stamped);
      setMode('view');

      appendAuditLog({ action: 'PO CREATED', reference: poDetails.poNumber, details: `Vendor: ${vendorDetails.companyName || vendorDetails.vendorName} | Amount: ₹${poTotals.grandTotal.toFixed(2)}` });
      pushNotification({ title: 'New Purchase Order — delivery to be recorded by Store', message: `PO ${poDetails.poNumber} created for ${vendorDetails.companyName || vendorDetails.vendorName}. Amount: ₹${poTotals.grandTotal.toFixed(2)}. Record the vendor delivery on the Tax Invoice / Material Receipt screen — it is shared with Quality and Purchase.`, type: 'info', reference: poDetails.poNumber, targetDept: 'Store Department', link: `/material-receipts?po=${encodeURIComponent(poDetails.poNumber)}` });
      pushNotification({ title: 'PO Raised for Material Shortage', message: `PO ${poDetails.poNumber} issued for ${vendorDetails.companyName || vendorDetails.vendorName}. Short materials will be procured.`, type: 'info', reference: poDetails.poNumber, targetDept: 'Production Department', link: '/production' });

      // Sales Order → Purchase Indent → Vendor Enquiry → Quotation → Purchase Order traceability
    } catch (err) {
      console.error('Failed to save Purchase Order', err);
      alert(err.message || 'Failed to save Purchase Order.');
    }
  };

  /**
   * Direct Purchase Order → Inventory is disabled (NO QUALITY APPROVAL = NO INVENTORY
   * UPDATE). The button now opens the Tax Invoice / Material Receipt screen, which is
   * the only entry point for a vendor delivery.
   */
  const handleInwardStock = (poPayload) => {
    const poNumber = poPayload?.poDetails?.poNumber;
    if (!poNumber) return;
    const progress = progressOf(history.find((row) => String(row.reference) === String(poNumber)));
    if (progress.pending === 0 && progress.ordered > 0) {
      alert(
        `PO ${poNumber} is already fully received (Pending 0) and closed.\nRejected quantity must be re-ordered on a new replacement PO.`
      );
      return;
    }
    navigate('/material-receipts', { state: { newReceiptFor: poNumber } });
  };

  const handleConvertToVendorBill = (po) => {
    navigate('/supplier-invoice', {
      state: {
        fromPO: true,
        po: po
      }
    });
  };

  const handlePrintPDF = async () => {
    if (!selectedPO) return;
    try {
      await generatePurchaseOrderPDF(selectedPO, { print: true, element: purchaseOrderPreviewRef.current });
    } catch (error) {
      alert(error.message || 'Unable to open the Purchase Order PDF for printing.');
    }
  };

  const handleDownloadPDF = async () => {
    if (!selectedPO) return;
    try {
      await generatePurchaseOrderPDF(selectedPO, { element: purchaseOrderPreviewRef.current });
    } catch (error) {
      alert(error.message || 'Error generating PDF.');
    }
  };

  const handleRefreshAndOpenStorePDF = async () => {
    if (!selectedPO || storePdfBusy) return;
    const poNumber = selectedPO.poDetails?.poNumber;
    if (!poNumber) return;
    const pdfWindow = window.open('about:blank', '_blank');
    try {
      const updatedPO = await sendPODocumentToStore(poNumber, selectedPO);
      setSelectedPO(updatedPO);
      const pdfDocument = updatedPO.poDocuments?.[0];
      if (!pdfDocument) throw new Error(`The updated Purchase Order PDF for ${poNumber} has no document reference.`);
      const blob = await getWorkflowDocument(pdfDocument.id);
      if (!blob) throw new Error(`The updated Purchase Order PDF for ${poNumber} could not be retrieved from PostgreSQL.`);
      const url = URL.createObjectURL(blob);
      if (pdfWindow) {
        pdfWindow.location.href = url;
      } else {
        saveBlob(blob, pdfDocument.name || `PurchaseOrder-${poNumber}.pdf`);
        alert('The updated PDF was sent to Store and downloaded because the browser blocked the new tab.');
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (error) {
      if (pdfWindow && !pdfWindow.closed) pdfWindow.close();
      alert(error.message || `The Purchase Order PDF for ${poNumber} could not be refreshed.`);
    }
  };

  const openShareDialog = (channel) => {
    if (!selectedPO || !hasPermission('purchase.order')) return;
    const masterVendor = findPurchaseOrderVendor(selectedPO.vendorDetails, vendorMasterList);
    const contact = channel === 'email'
      ? masterVendor?.email || selectedPO.vendorDetails?.email || ''
      : masterVendor?.phone || selectedPO.vendorDetails?.contactNumber || '';
    setShareContact(contact);
    setShareError('');
    setShareStatus('');
    setShareMenuOpen(false);
    setShareDialog(channel);
  };

  const handleShareSubmit = async (event) => {
    event.preventDefault();
    if (!selectedPO || !shareDialog || shareBusy) return;
    if (!hasPermission('purchase.order')) {
      setShareError('You are not authorised to share Purchase Orders.');
      return;
    }

    const channel = shareDialog;
    const phone = channel === 'whatsapp' ? normalizeWhatsAppPhone(shareContact) : '';
    const email = String(shareContact || '').trim();
    if (channel === 'whatsapp' && !phone) {
      setShareError('Enter a valid mobile number with country code (or a 10-digit Indian mobile number).');
      return;
    }
    if (channel === 'email' && !isValidShareEmail(email)) {
      setShareError('Enter a valid recipient email address.');
      return;
    }

    const recipientName = selectedPO.vendorDetails?.companyName || selectedPO.vendorDetails?.vendorName || 'Vendor';
    const poNumber = selectedPO.poDetails?.poNumber || 'N/A';
    const fileName = `PurchaseOrder-${String(poNumber).replace(/[\\/:*?"<>|]+/g, '-')}.pdf`;
    const message = getPurchaseOrderShareMessage(recipientName, poNumber, channel);
    const fallbackTab = window.open('about:blank', '_blank');
    setShareError('');
    setShareStatus('');
    setShareBusy(true);

    try {
      const pdfBlob = await generatePurchaseOrderPDF(selectedPO, { blob: true, element: purchaseOrderPreviewRef.current });
      if (!(pdfBlob instanceof Blob) || pdfBlob.size === 0) {
        throw new Error('The Purchase Order PDF could not be generated.');
      }

      if (channel === 'email') {
        saveBlob(pdfBlob, fileName);
        const subject = `Purchase Order ${poNumber} - Pragmatic Engineers`;
        const mailto = `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`;
        if (fallbackTab) {
          fallbackTab.location.href = mailto;
        } else {
          window.location.href = mailto;
        }
        setShareStatus('The PDF was downloaded and your default email app is opening. Attach the downloaded PDF manually; mailto cannot attach files automatically.');
        return;
      }

      const shareFile = typeof File === 'function'
        ? new File([pdfBlob], fileName, { type: 'application/pdf' })
        : null;
      let supportsFileSharing = false;
      if (shareFile && navigator.share && navigator.canShare) {
        try {
          supportsFileSharing = navigator.canShare({ files: [shareFile] });
        } catch {
          supportsFileSharing = false;
        }
      }
      const title = `Purchase Order ${poNumber}`;
      if (supportsFileSharing) {
        try {
          await navigator.share({ files: [shareFile], title, text: message });
          fallbackTab?.close();
          setShareStatus('The device share sheet was opened. Choose WhatsApp and confirm sending the message and PDF there.');
          return;
        } catch (error) {
          if (error?.name === 'AbortError') {
            fallbackTab?.close();
            setShareStatus('Sharing was cancelled. No message was sent.');
            return;
          }
        }
      }

      saveBlob(pdfBlob, fileName);
      const whatsappUrl = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
      if (fallbackTab) {
        fallbackTab.opener = null;
        fallbackTab.location.href = whatsappUrl;
      } else {
        window.open(whatsappUrl, '_blank', 'noopener');
      }
      setShareStatus('The PDF was downloaded and WhatsApp opened with the message. Attach the downloaded PDF manually before sending.');
    } catch (error) {
      fallbackTab?.close();
      setShareError(error.message || 'Unable to prepare the Purchase Order for sharing.');
    } finally {
      setShareBusy(false);
    }
  };

  return (
    <div className="page-section">
      <div className="page-header">
        <div>
          <h1>
            {mode === 'create'
              ? 'Create Purchase Order'
              : mode === 'view'
              ? `Purchase Order: ${selectedPO?.poDetails?.poNumber || ''}`
              : 'Purchase Orders'}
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
              <button className="button-secondary" onClick={() => navigate('/vendor-quotations')}>Vendor Quotations</button>
              <button type="button" className="button-secondary" onClick={() => setShowExcelImport(true)}><Upload size={16}/> Import Excel</button>
            </>
          )}
        </div>
      </div>

      {poLoadError && <div role="alert" className="content-block" style={{ color: '#b91c1c' }}>{poLoadError}</div>}
      {vendorMasterError && <div role="alert" className="content-block" style={{ color: '#b91c1c' }}>{vendorMasterError}</div>}

      {showExcelImport && <ExcelImportDialog title="Purchase Orders" columns={poImportColumns} example={['PO-IMPORT-001','2026-01-15','Example Steel Suppliers','VEND-001','PRJ-001','PRAG-101','MS Plate 10mm',10,'Kg',85,18,153,1003,'2026-02-15','30 Days','Sample import']} instructions={['Required: PO Number, PO Date, Vendor Name or Vendor Code, Item Code, Quantity, Rate.', 'One item per row. Repeat the same PO Number to group multiple items into one Purchase Order.', 'Vendor and Item Code must match existing masters. Tax Amount and Total Amount are checked per line when supplied.', 'Imported Purchase Orders are created as Draft; normal quotation approval, approval and receiving workflows remain required.']} validate={validatePOImportRow} onImport={importPurchaseOrders} onClose={() => setShowExcelImport(false)}/>}

      {mode === 'list' && hasPermission('indent.convert') && (() => {
        const convertible = [INDENT_STATUS.SUBMITTED, INDENT_STATUS.AWAITING_PRODUCTION, INDENT_STATUS.UNDER_REVIEW];
        const vendorEnquiries = (serverEnquiries || readStoredList('vendorEnquiries'));
        /* Purchase Orders come from the PostgreSQL-backed list loaded above. */
        const purchaseOrders = history;
        const pendingIndents = getIndents().filter(
          (i) => i.sourceType !== 'storeDirect' && convertible.includes(i.status)
            && !hasVendorEnquiryForIndent(i, vendorEnquiries)
            && !hasPurchaseOrderForIndent(i, purchaseOrders)
        );
        if (pendingIndents.length === 0) return null;
        return (
          <div className="content-block" style={{ marginBottom: '16px' }}>
            <div className="block-header">
              <h2>Purchase Indents awaiting Vendor Enquiry ({pendingIndents.length})</h2>
            </div>
            <p style={{ margin: '0 0 12px', color: '#64748b', fontSize: '13px' }}>
              Create a Vendor Enquiry from an Admin-approved indent. A Purchase Order can be created only after the Vendor Quotation is approved by Admin.
            </p>
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr>
                    <th>Indent No</th>
                    <th>Date</th>
                    <th>Sales Order</th>
                    <th>Customer</th>
                    <th>Materials</th>
                    <th>Required Date</th>
                    <th>Status</th>
                    <th>Next Step</th>
                  </tr>
                </thead>
                <tbody>
                  {pendingIndents.map((i) => (
                    <tr key={i.indentNumber}>
                      <td><strong>{i.indentNumber}</strong></td>
                      <td>{i.indentDate}</td>
                      <td>{i.soNumber}</td>
                      <td>{i.customer || '—'}</td>
                      <td>{i.items?.length || 0}</td>
                      <td>{i.requiredDate || '—'}</td>
                      <td>
                        <span
                          className={`status-badge st-${String(i.status || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`}
                        >
                          {i.status}
                        </span>
                      </td>
                      <td>
                        {(() => {
                          const hasEnquiry = hasVendorEnquiryForIndent(i, vendorEnquiries);
                          const canCreateEnquiry = i.sourceType !== 'storeDirect' && i.status === INDENT_STATUS.SUBMITTED && Boolean(i.adminApprovedAt);
                          return (
                            <button
                              className="button-small button-primary"
                              disabled={!hasEnquiry && !canCreateEnquiry}
                              onClick={() => navigate('/vendor-enquiry', {
                                state: canCreateEnquiry ? { purchaseIndent: i.indentNumber } : undefined
                              })}
                            >
                              {hasEnquiry ? 'Open Vendor Enquiries' : canCreateEnquiry ? 'Create Vendor Enquiry' : 'Awaiting Admin approval'}
                            </button>
                          );
                        })()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}

      {mode === 'list' && (() => {
        const quotations = (serverQuotations || readStoredList('vendorQuotations'));
        const readyQuotes = quotations.filter((quotation) => ['Accepted', 'Approved', 'PO Created', 'Ordered'].includes(String(quotation.status)));
        if (!readyQuotes.length) return null;
        return (
          <div className="content-block">
            <div className="block-header">
              <div>
                <h2>Accepted Quotations / Ready for PO</h2>
                <p className="section-description">Only Admin-approved accepted quotations can create a PO. Each PO retains its quotation, enquiry and indent references.</p>
              </div>
              <span className="count-badge">{readyQuotes.length} Quotations</span>
            </div>
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead><tr><th>Quotation</th><th>Vendor</th><th>Enquiry</th><th>Indent</th><th>Project / SO</th><th>Date</th><th>Total</th><th>Approval</th><th>Action</th></tr></thead>
                <tbody>{readyQuotes.map((quotation) => {
                  const linkedPO = history.find((order) => String(order.payload?.poDetails?.quotationRef || order.quotationRef || '') === String(quotation.quotationNumber));
                  const canCreate = canCreatePOFromQuotation(quotation.quotationNumber).allowed;
                  const details = quotation.poDetails || {};
                  const sourceEnquiry = (serverEnquiries || readStoredList('vendorEnquiries')).find((enquiry) => String(enquiry.enquiryNumber) === String(quotation.enquiryNumber));
                  const total = quotation.totalWithTax ?? quotation.grandTotal ?? quotation.totals?.grandTotal ?? quotation.totalAmount ?? quotation.total ?? quotation.payload?.totalWithTax ?? quotation.payload?.totalAmount ?? 0;
                  return (
                    <tr key={quotation.quotationNumber}>
                      <td><strong>{quotation.quotationNumber}</strong></td>
                      <td>{quotation.vendorName || '-'}</td>
                      <td>{quotation.enquiryNumber || '-'}</td>
                      <td>{quotation.indentNumber || quotation.indentRef || sourceEnquiry?.indentNumber || '-'}</td>
                      <td>{[quotation.projectId || sourceEnquiry?.projectId || details.projectRef, quotation.soNumber || sourceEnquiry?.soNumber || details.salesOrderRef].filter(Boolean).join(' / ') || '-'}</td>
                      <td>{quotation.quotationDate || quotation.date || '-'}</td>
                      <td>{parseINR(total).toLocaleString('en-IN', { style: 'currency', currency: 'INR' })}</td>
                      <td>{quotation.status === 'PO Created' || quotation.status === 'Ordered' ? 'Approved · PO Created' : 'Admin Approved'}</td>
                      <td>{linkedPO
                        ? <button type="button" className="button-small" onClick={() => loadPOForView(linkedPO.reference)}>View PO {linkedPO.reference}</button>
                        : canCreate
                          ? <button type="button" className="button-small button-primary" onClick={() => loadQuotationAsPO(quotation.quotationNumber)}>Create PO</button>
                          : <span className="vq-secondary-text">Already converted</span>}
                      </td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </div>
          </div>
        );
      })()}

      <div className="content-block">
        {mode === 'list' && (
          <>
            <div className="tab-nav report-tabs">
              <button type="button" className={`tab-link ${reportTab === 'orders' ? 'active' : ''}`} onClick={() => setReportTab('orders')}>
                Purchase Orders
              </button>
              <button type="button" className={`tab-link ${reportTab === 'open' ? 'active' : ''}`} onClick={() => setReportTab('open')}>
                Open PO Report
              </button>
            </div>

            {reportTab === 'orders' && (
            <>
            <div className="block-header">
              <h2>Purchase Orders</h2>
            </div>
            <RecordSearchBar value={poSearch} onChange={setPoSearch} placeholder="Search PO, supplier, project, SO, date, status..." label="Search purchase orders" />
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr>
                    <th>PO Date</th>
                    <th>PO Number</th>
                    <th>Supplier / Vendor</th>
                    <th>Project / SO Ref</th>
                    <th>Due Date</th>
                    <th>Total Value</th>
                    <th>Status</th>
                    <th>PO Fulfillment Progress</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filterMaterialRecords(history, poSearch, ['reference','vendor','projectRef','soRef','date','dueDate','status']).length > 0 ? (
                    filterMaterialRecords(history, poSearch, ['reference','vendor','projectRef','soRef','date','dueDate','status']).map((po, idx) => {
                      const prog = progressOf(po);
                      const displayStatus = prog.fulfillmentStatus || po.status;
                      return (
                      <tr key={idx}>
                        <td>{po.date}</td>
                        <td><strong>{po.reference}</strong></td>
                        <td>{po.vendor}</td>
                        <td>{po.projectRef || '-'}</td>
                        <td>{po.dueDate || '-'}</td>
                        <td>{po.total}</td>
                        <td>
                          <div>
                            <span
                              style={{
                                padding: '4px 10px',
                                borderRadius: '20px',
                                fontSize: '12px',
                                fontWeight: '600',
                                background:
                                  displayStatus === 'Received' || displayStatus === 'Fully Received' || displayStatus === 'Closed'
                                    ? '#dcfce7'
                                    : displayStatus === 'In Transit' || displayStatus === 'Partially Received' || displayStatus === 'Submitted'
                                    ? '#fef3c7'
                                    : displayStatus === 'Cancelled'
                                    ? '#fee2e2'
                                    : '#e0e7ff',
                                color:
                                  displayStatus === 'Received' || displayStatus === 'Fully Received' || displayStatus === 'Closed'
                                    ? '#166534'
                                    : displayStatus === 'Cancelled'
                                    ? '#b91c1c'
                                    : displayStatus === 'In Transit' || displayStatus === 'Partially Received' || displayStatus === 'Submitted'
                                    ? '#92400e'
                                    : '#3730a3'
                              }}
                            >
                              {displayStatus}
                            </span>
                            {prog.ordered > 0 && (
                              <div style={{ marginTop: '4px', fontSize: '11px', color: '#64748b' }}>
                                Fulfillment: {prog.fulfillmentStatus}
                              </div>
                            )}
                            {po.billedInvoiceRef && (
                              <div style={{ marginTop: '4px' }}>
                                <span
                                  style={{
                                    padding: '2px 8px',
                                    borderRadius: '12px',
                                    fontSize: '11px',
                                    fontWeight: '700',
                                    background: '#f3e8ff',
                                    color: '#6b21a8'
                                  }}
                                >
                                  <ReceiptText size={14} aria-hidden="true" /> Bill: {po.billedInvoiceRef}
                                </span>
                              </div>
                            )}
                          </div>
                        </td>
                        <td>
                          {(() => {
                            const prog = progressOf(po);
                            if (prog.ordered === 0) return <span style={{ color: '#94a3b8' }}>—</span>;
                            const cell = (label, value, color) => (
                              <div style={{ whiteSpace: 'nowrap' }}>
                                <span style={{ color: '#64748b', fontWeight: 600 }}>{label}:</span>{' '}
                                <span style={{ color, fontWeight: 700 }}>{value}</span>
                              </div>
                            );
                            return (
                              <div style={{ fontSize: '11.5px', lineHeight: 1.45 }}>
                                {cell('Ordered', prog.ordered, '#334155')}
                                {cell('Original Received', prog.originalArrived, '#166534')}
                                {cell('Original Accepted', prog.originalAccepted, '#166534')}
                                {cell('Rejected', prog.rejected, prog.rejected > 0 ? '#b91c1c' : '#166534')}
                                {cell('Replacement Received', prog.replacementArrived, '#1d4ed8')}
                                {cell('Replacement Accepted', prog.replacementAccepted, '#1d4ed8')}
                                {cell('Total Accepted', `${prog.totalAccepted} / ${prog.ordered}`, '#166534')}
                                {cell('Physical Receipt Balance', prog.physicalReceiptBalance, prog.physicalReceiptBalance > 0 ? '#b91c1c' : '#166534')}
                                {cell('Accepted Quantity Shortage', prog.acceptedQuantityShortage, prog.acceptedQuantityShortage > 0 ? '#b91c1c' : '#166534')}
                                {cell('QC Pending', prog.qcPending, prog.qcPending > 0 ? '#b45309' : '#166534')}
                                {cell('Unresolved Rejected', prog.openRejected, prog.openRejected > 0 ? '#b91c1c' : '#166534')}
                              </div>
                            );
                          })()}
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: '6px' }}>
                            <button
                              className="button-small"
                              onClick={() => {
                                setSelectedPO(po.payload);
                                setMode('view');
                              }}
                            >
                              View
                            </button>
                            {prog.pending > 0 && !['Cancelled'].includes(displayStatus) && (
                              <button
                                className="button-small"
                                onClick={() => handleInwardStock(po.payload)}
                                style={{ color: '#16a34a', borderColor: '#bbf7d0' }}
                                title="Record vendor delivery against this PO (Tax Invoice / Material Receipt)"
                              >
                                Receive
                              </button>
                            )}
                            {po.billedInvoiceRef ? (
                              <button
                                className="button-small"
                                style={{ color: '#7c3aed', borderColor: '#ddd6fe' }}
                                onClick={() => handleViewVendorBill(po.billedInvoiceRef)}
                                title="View Linked Vendor Bill"
                              >
                                View Bill
                              </button>
                            ) : (
                              <button
                                className="button-small"
                                style={{ color: '#86198f', borderColor: '#f5d0fe' }}
                                onClick={() => handleConvertToVendorBill(po.payload)}
                                title="Record Vendor Bill for this PO"
                              >
                                Record Bill
                              </button>
                            )}
                            <button
                              className="button-small"
                              onClick={() => {
                                const p = po.payload;
                                setPoDetails(p.poDetails);
                                setVendorDetails(p.vendorDetails);
                                setCompanyDetails(p.companyDetails);
                                setItems(p.items);
                                setMode('create');
                              }}
                            >
                              Edit
                            </button>
                          </div>
                        </td>
                      </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan="9" className="no-history-row">
                        {history.length ? 'No purchase orders match your search.' : 'No Purchase Orders yet. Create one from an Admin-approved Vendor Quotation.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            </>
            )}

            {reportTab === 'open' && (
              <ReportRegister
                title="Open PO Report"
                subTitle="Purchase orders not yet fully received / cancelled"
                filename={`Open-PO-${new Date().toISOString().slice(0, 10)}`}
                dateField="date"
                columns={[
                  { key: 'date', label: 'PO Date' },
                  { key: 'reference', label: 'PO No' },
                  { key: 'vendor', label: 'Supplier / Vendor' },
                  { key: 'projectRef', label: 'Project / SO Ref', render: (r) => r.projectRef || '-' },
                  { key: 'dueDate', label: 'Due Date', render: (r) => r.dueDate || '-' },
                  { key: 'amount', label: 'PO Value (₹)', align: 'right', render: (r) => parseINR(r.total).toLocaleString('en-IN', { maximumFractionDigits: 2 }) },
                  { key: 'orderedQuantity', label: 'Ordered Quantity' },
                  { key: 'originalReceived', label: 'Original Received' },
                  { key: 'originalAccepted', label: 'Original Accepted' },
                  { key: 'rejected', label: 'Rejected' },
                  { key: 'replacementReceived', label: 'Replacement Received' },
                  { key: 'replacementAccepted', label: 'Replacement Accepted' },
                  { key: 'totalAccepted', label: 'Total Accepted' },
                  { key: 'physicalReceiptBalance', label: 'Physical Receipt Balance' },
                  { key: 'acceptedQuantityShortage', label: 'Accepted Quantity Shortage' },
                  { key: 'qcPending', label: 'QC Pending' },
                  { key: 'status', label: 'Status' }
                ]}
                rows={history.map((r) => {
                  const progress = progressOf(r);
                  return { ...r, status: progress.fulfillmentStatus || r.status,
                    orderedQuantity: progress.ordered, originalReceived: progress.originalArrived,
                    originalAccepted: progress.originalAccepted, rejected: progress.rejected,
                    replacementReceived: progress.replacementArrived, replacementAccepted: progress.replacementAccepted,
                    totalAccepted: progress.totalAccepted, physicalReceiptBalance: progress.physicalReceiptBalance,
                    acceptedQuantityShortage: progress.acceptedQuantityShortage, qcPending: progress.qcPending };
                }).filter((r) => !['Received', 'Fully Received', 'Closed', 'Cancelled'].includes(r.status))}
                totals={[
                  { colKey: 'amount', render: (rs) => rs.reduce((a, r) => a + parseINR(r.total), 0) }
                ]}
              />
            )}
          </>
        )}

        {mode === 'create' && (
          <form className="quotation-form" onSubmit={handleSavePO}>
            {poDetails.quotationRef && (
              <div
                className="tax-summary"
                style={{ marginBottom: '16px', background: '#f0fdf4', border: '1px solid #bbf7d0', padding: '12px', borderRadius: '8px' }}
              >
                <div style={{ fontSize: '13px', color: '#166534', fontWeight: 600, marginBottom: '6px' }}>
                  Generated from accepted Vendor Quotation {poDetails.quotationRef}
                  {poDetails.quotationDate ? ` dated ${poDetails.quotationDate}` : ''}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '6px', fontSize: '12px', color: '#334155' }}>
                  <div><strong>Vendor:</strong> {vendorDetails.companyName || vendorDetails.vendorName || '-'}</div>
                  <div><strong>Purchase Indent:</strong> {poDetails.indentRef || '-'}</div>
                  <div><strong>Vendor Enquiry:</strong> {poDetails.enquiryRef || '-'}</div>
                  <div><strong>Vendor Quotation:</strong> {poDetails.quotationRef || '-'}</div>
                  <div><strong>Approval:</strong> Admin Approved</div>
                  <div><strong>Sales Order:</strong> {poDetails.salesOrderRef || '-'}</div>
                  <div><strong>Project ID:</strong> {poDetails.projectRef || '-'}</div>
                </div>
              </div>
            )}
            <div className="form-section">
              <div className="section-heading">
                <h3>PO Meta Details</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>PO Number</label>
                  <input
                    type="text"
                    value={poDetails.poNumber}
                    onChange={(e) => setPoDetails({ ...poDetails, poNumber: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Store Destination *</label>
                  <select
                    required
                    value={poDetails.storeDestination || 'REGULAR_STORE'}
                    onChange={(e) => setPoDetails({ ...poDetails, storeDestination: e.target.value })}
                  >
                    <option value="REGULAR_STORE">Regular Store</option>
                    <option value="PROJECT_STORE">Project Store</option>
                    <option value="CONSUMABLES_STORE">Consumables Store</option>
                  </select>
                </div>
                <div className="field-group">
                  <label>PO Date</label>
                  <input
                    type="date"
                    value={poDetails.poDate}
                    onChange={(e) => setPoDetails({ ...poDetails, poDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Your Ref No. (Vendor Quotation / Reference)</label>
                  <input
                    type="text"
                    value={poDetails.yourRefNo || ''}
                    onChange={(e) => setPoDetails({ ...poDetails, yourRefNo: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Your Ref Date</label>
                  <input
                    type="date"
                    value={poDetails.yourRefDate || ''}
                    onChange={(e) => setPoDetails({ ...poDetails, yourRefDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Expected Delivery Date</label>
                  <input
                    type="date"
                    value={poDetails.deliveryDueDate}
                    onChange={(e) => setPoDetails({ ...poDetails, deliveryDueDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Project ID {poDetails.storeDestination === 'CONSUMABLES_STORE' ? '(not used)' : '*'}</label>
                  <input
                    type="text"
                    placeholder="e.g. PRAG-PRJ-01"
                    required={poDetails.storeDestination !== 'CONSUMABLES_STORE'}
                    disabled={poDetails.storeDestination === 'CONSUMABLES_STORE'}
                    value={poDetails.projectRef}
                    onChange={(e) => setPoDetails({ ...poDetails, projectRef: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Link to Purchase Request (Optional)</label>
                  <select
                    value={poDetails.prRef || ''}
                    onChange={(e) => setPoDetails({ ...poDetails, prRef: e.target.value })}
                  >
                    <option value="">-- None --</option>
                    {purchaseRequests.filter((pr) => pr.status === 'Approved').map((pr) => (
                      <option key={pr.prNumber} value={pr.prNumber}>{pr.prNumber} - {pr.partName || pr.projectId || 'N/A'} ({pr.items?.length || 0} items)</option>
                    ))}
                  </select>
                  {purchaseRequestLoadError && <small className="status-badge st-out">{purchaseRequestLoadError}</small>}
                </div>
                <div className="field-group">
                  <label>Link to Purchase Indent (Optional)</label>
                  <select
                    value={poDetails.indentRef || ''}
                    onChange={(e) => {
                      const indentNo = e.target.value;
                      if (!indentNo) {
                        setPoDetails({ ...poDetails, indentRef: '' });
                        return;
                      }
                      const ind = getIndent(indentNo);
                      if (!ind) return;
                      setPoDetails((prev) => ({
                        ...prev,
                        indentRef: indentNo,
                        salesOrderRef: ind.soNumber || prev.salesOrderRef,
                        projectRef: ind.projectId || prev.projectRef,
                        storeDestination: ind.purchaseType === 'PROJECT_PO' ? 'PROJECT_STORE' : ind.purchaseType === 'CONSUMABLES' ? 'CONSUMABLES_STORE' : 'REGULAR_STORE',
                        deliveryDueDate: ind.requiredDate || prev.deliveryDueDate,
                        notes: `Converted from Purchase Indent ${indentNo} (Sales Order ${ind.soNumber}).`
                      }));
                      setItems(
                        (ind.items || []).map((it) => ({
                          itemCode: it.materialCode || '',
                          itemName: it.materialName || '',
                          drawingNo: it.drawingNo || '',
                          hsnSac: '',
                          quantity: it.purchaseQty || 1,
                          unit: it.unit || 'Nos',
                          unitPrice: '',
                          gst: '18'
                        }))
                      );
                    }}
                  >
                    <option value="">-- None --</option>
                    {(() => {
                      try {
                        const list = JSON.parse(localStorage.getItem('purchaseIndents') || '[]');
                        return list
                          .filter((i) => i.sourceType !== 'storeDirect' && i.status !== 'Cancelled' && i.status !== 'Converted to PO')
                          .map((i) => (
                            <option key={i.indentNumber} value={i.indentNumber}>
                              {i.indentNumber} - {i.soNumber} ({i.items?.length || 0} materials)
                            </option>
                          ));
                      } catch { return []; }
                    })()}
                  </select>
                </div>
                <div className="field-group">
                  <label>Link to Vendor Enquiry (Optional)</label>
                  <select
                    value={poDetails.enquiryRef || ''}
                    onChange={(e) => {
                      const enqNo = e.target.value;
                      const enq = ((serverEnquiries || readStoredList('vendorEnquiries'))).find(
                        (x) => String(x.enquiryNumber) === String(enqNo)
                      );
                      setPoDetails((prev) => ({
                        ...prev,
                        enquiryRef: enqNo,
                        quotationRef: '',
                        indentRef: enq?.indentNumber || prev.indentRef,
                        salesOrderRef: enq?.soNumber || prev.salesOrderRef,
                        projectRef: enq?.projectId || prev.projectRef,
                        paymentTerms: enq?.paymentTerms || prev.paymentTerms
                      }));
                    }}
                  >
                    <option value="">-- None --</option>
                    {((serverEnquiries || readStoredList('vendorEnquiries')))
                      .filter((e) => {
                        const sourceIndent = e.indentNumber ? getIndent(e.indentNumber) : null;
                        return sourceIndent?.sourceType !== 'storeDirect' && (!sourceIndent || sourceIndent.status !== 'Converted to PO');
                      })
                      .map((e) => (
                        <option key={e.enquiryNumber} value={e.enquiryNumber}>
                          {e.enquiryNumber} - {e.indentNumber || e.prNumber || 'Ad-hoc'} ({e.items?.length || 0} materials)
                        </option>
                      ))}
                  </select>
                </div>
                <div className="field-group">
                  <label>Vendor Quotation (Optional)</label>
                  <select
                    value={poDetails.quotationRef || ''}
                    onChange={(e) => {
                      const vqNo = e.target.value;
                      if (!vqNo) {
                        setPoDetails((prev) => ({ ...prev, quotationRef: '' }));
                        return;
                      }
                      /* Same authoritative loader used by the "Create Purchase Order"
                         action on the Vendor Quotation screen — vendor, items, prices,
                         totals and the whole chain come from the quotation. */
                      loadQuotationAsPO(vqNo);
                    }}
                  >
                    <option value="">-- None --</option>
                    {((serverQuotations || readStoredList('vendorQuotations')))
                      .filter((q) => canCreatePOFromQuotation(q.quotationNumber).allowed)
                      .map((q) => (
                        <option key={q.quotationNumber} value={q.quotationNumber}>
                          {q.quotationNumber} - {q.vendorName} ({q.enquiryNumber})
                        </option>
                      ))}
                  </select>
                  <small className="field-hint">
                    Only accepted quotations that have not yet generated a Purchase Order.
                  </small>
                </div>
                <div className="field-group">
                  <label>Payment Terms</label>
                  <input
                    type="text"
                    value={poDetails.paymentTerms}
                    onChange={(e) => setPoDetails({ ...poDetails, paymentTerms: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Order Status</label>
                  <select
                    value={poDetails.poStatus}
                    onChange={(e) => setPoDetails({ ...poDetails, poStatus: e.target.value })}
                  >
                    <option value="Draft">Draft</option>
                    <option value="Submitted">Submitted</option>
                    <option value="Approved">Approved</option>
                    <option value="Awaiting Delivery">Awaiting Delivery</option>
                    <option value="Partially Received">Partially Received</option>
                    <option value="Fully Received">Fully Received</option>
                    <option value="Issued">Issued (legacy)</option>
                    <option value="In Transit">In Transit (legacy)</option>
                    <option value="Received">Received (legacy)</option>
                    <option value="Cancelled">Cancelled</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Vendor / Supplier Information</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Vendor / Company Name *</label>
                  <VendorMasterAutocomplete
                    required
                    placeholder="Search or type vendor name..."
                    value={vendorDetails.companyName}
                    onChange={(val) => setVendorDetails((prev) => ({ ...prev, companyName: val }))}
                    onSelect={(v) => setVendorDetails((prev) => ({ ...prev, companyName: v.name, address: v.address || prev.address }))}
                  />
                </div>
                <div className="field-group">
                  <label>Contact Person</label>
                  <input
                    type="text"
                    value={vendorDetails.vendorName}
                    onChange={(e) => setVendorDetails({ ...vendorDetails, vendorName: e.target.value })}
                  />
                </div>
                <div className="field-group full-width">
                  <label>Vendor Address</label>
                  <input
                    type="text"
                    value={vendorDetails.address}
                    onChange={(e) => setVendorDetails({ ...vendorDetails, address: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Contact Number</label>
                  <input
                    type="text"
                    value={vendorDetails.contactNumber}
                    onChange={(e) => setVendorDetails({ ...vendorDetails, contactNumber: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>GST Number</label>
                  <input
                    type="text"
                    value={vendorDetails.gstNumber}
                    onChange={(e) => setVendorDetails({ ...vendorDetails, gstNumber: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Ship To (Delivery Location)</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Ship To Contact Person</label>
                  <input
                    type="text"
                    placeholder="e.g. Mr. Varadaraj (Stores)"
                    value={poDetails.shipToName || ''}
                    onChange={(e) => setPoDetails({ ...poDetails, shipToName: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Ship To Mobile</label>
                  <input
                    type="text"
                    placeholder="e.g. +91 9880519466"
                    value={poDetails.shipToMobile || ''}
                    onChange={(e) => setPoDetails({ ...poDetails, shipToMobile: e.target.value })}
                  />
                </div>
                <div className="field-group full-width">
                  <label>Ship To Address</label>
                  <textarea
                    rows="2"
                    placeholder="Delivery address (company / site / city - pincode)"
                    value={poDetails.shipToAddress || ''}
                    onChange={(e) => setPoDetails({ ...poDetails, shipToAddress: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Materials & Items to Purchase</h3>
              </div>
              <div className="item-table-wrapper">
                <table className="item-table">
                  <thead>
                    <tr>
                      <th style={{ width: '40px' }}>SL.No</th>
                      <th style={{ width: '260px' }}>Description</th>
                      <th style={{ width: '140px' }}>Drawing / Spec</th>
                      <th style={{ width: '110px' }}>HSN/SAC</th>
                      <th style={{ width: '90px' }}>Qty</th>
                      <th style={{ width: '110px' }}>Unit</th>
                      <th style={{ width: '125px' }}>Unit Rate</th>
                      <th style={{ width: '85px' }}>Disc %</th>
                      <th style={{ width: '85px' }}>GST%</th>
                      <th style={{ width: '140px' }}>Amount</th>
                      <th className="action-column">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {computedItems.map((item, idx) => (
                      <tr key={idx} className="item-row">
                        <td style={{ textAlign: 'center', fontWeight: 'bold' }}>{idx + 1}</td>
                        <td>
                          <input
                            type="text"
                            placeholder="Item Name"
                            value={item.itemName || ''}
                            onChange={(e) => handleFieldChange(idx, 'itemName', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            placeholder="Spec/Drawing"
                            value={item.drawingNo || ''}
                            onChange={(e) => handleFieldChange(idx, 'drawingNo', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            placeholder="HSN"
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
                          <AddableSelect value={item.unit || 'Nos'} onChange={(event) => handleFieldChange(idx, 'unit', event.target.value)} options={DEFAULT_UNITS} masterType="unit" title="Add Unit of Measurement" addLabel="+ Add New Unit" addNewInOptions />
                        </td>
                        <td>
                          <input
                            type="number"
                            value={item.unitPrice || ''}
                            onChange={(e) => handleFieldChange(idx, 'unitPrice', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            placeholder="0"
                            value={item.discountPct ?? ''}
                            onChange={(e) => handleFieldChange(idx, 'discountPct', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            value={item.gst || ''}
                            onChange={(e) => handleFieldChange(idx, 'gst', e.target.value)}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            readOnly
                            value={item.amount ? item.amount.toFixed(2) : '0.00'}
                            style={{ background: '#e5e7eb', cursor: 'not-allowed' }}
                          />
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
                          + Add Material / Item
                        </button>
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              <div className="tax-summary">
                <div className="tax-summary-row">
                  <span>Subtotal</span>
                  <strong>₹ {totals.subtotal.toFixed(2)}</strong>
                </div>
                <div className="tax-summary-row">
                  <span>Discount</span>
                  <div>
                    ₹{' '}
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
                  <strong>₹ {totals.taxableAmount.toFixed(2)}</strong>
                </div>
                <div className="tax-summary-row">
                  <span>Total GST</span>
                  <strong>₹ {totals.totalGST.toFixed(2)}</strong>
                </div>
                <div className="tax-summary-row">
                  <span>Packing Charges</span>
                  <div>
                    ₹{' '}
                    <input
                      type="number"
                      value={poDetails.packingCharges ?? ''}
                      onChange={(e) => setPoDetails({ ...poDetails, packingCharges: e.target.value })}
                      placeholder="0.00"
                      className="discount-input"
                    />
                  </div>
                </div>
                <div className="tax-summary-row">
                  <span>Freight</span>
                  <div>
                    ₹{' '}
                    <input
                      type="number"
                      value={poDetails.freight ?? ''}
                      onChange={(e) => setPoDetails({ ...poDetails, freight: e.target.value })}
                      placeholder="0.00"
                      className="discount-input"
                    />
                  </div>
                </div>
                <div className="tax-summary-row total">
                  <span>Grand Total</span>
                  <strong>₹ {poTotals.grandTotal.toFixed(2)}</strong>
                </div>
                <div className="amount-in-words">
                  <span>Total Purchase Value In Amount</span>
                  <p>{poWords}</p>
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Terms & Delivery Instructions</h3>
              </div>

              {/* A. Legal terms printed on the PO — company standard, template-driven */}
              <TermsTemplateEditor
                label="PO Terms and Conditions"
                value={poDetails.termsAndConditions}
                onChange={(v) => setPoDetails({ ...poDetails, termsAndConditions: v })}
                storageKey={PO_TERMS_TEMPLATES_KEY}
                defaultTemplates={PO_TERMS_TEMPLATES}
                newTemplatePrefix="PO Terms"
                addModalTitle="Add Purchase Order Terms Template"
                addModalSubtitle="Create a reusable terms set for future purchase orders."
                hint="These clauses are printed on the Purchase Order sent to the vendor. Pick a saved template, edit as needed, or add your own with ＋ Add Template."
                rows={5}
              />

              {/* B. What the vendor actually offered — carried from the quotation, read-only */}
              {(() => {
                const src = findSourceQuotation((serverQuotations || readStoredList('vendorQuotations')), poDetails.quotationRef);
                if (!src) return null;
                const quotedTerms = poDetails.quotationTerms || src.otherTerms || '';
                return (
                  <div className="field-group full-width" style={{ marginTop: '16px' }}>
                    <label>Vendor Quoted Terms (from {src.quotationNumber}) — read only</label>
                    <div
                      style={{
                        border: '1px solid #e2e8f0',
                        borderRadius: '8px',
                        padding: '12px',
                        background: '#f8fafc',
                        fontSize: '13px',
                        lineHeight: '1.7'
                      }}
                    >
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px' }}>
                        <div><strong>Vendor:</strong> {src.vendorName || '-'}</div>
                        <div><strong>Quotation:</strong> {src.quotationNumber}</div>
                        <div><strong>Quotation Date:</strong> {dateOnly(src.quotationDate || src.createdAt) || '-'}</div>
                        <div><strong>Payment Terms:</strong> {src.paymentTerms || poDetails.paymentTerms || '-'}</div>
                        <div><strong>Validity:</strong> {src.validity || '-'}</div>
                        <div><strong>Delivery:</strong> {src.deliveryDays ? `${src.deliveryDays} days` : '-'}</div>
                      </div>
                      {quotedTerms && (
                        <div style={{ marginTop: '8px' }}>
                          <strong>Vendor quoted terms:</strong> {quotedTerms}
                        </div>
                      )}
                      {src.remarks && (
                        <div style={{ marginTop: '4px', color: '#475569' }}>
                          <strong>Vendor remarks:</strong> {src.remarks}
                        </div>
                      )}
                    </div>
                    <p className="muted-text" style={{ fontSize: '12px', marginTop: '6px' }}>
                      Carried over from the approved quotation so the vendor's offer cannot drift from the order.
                    </p>
                  </div>
                );
              })()}

              {/* C. Per-order operational instructions */}
              <div className="field-group full-width" style={{ marginTop: '16px' }}>
                <label>Special Instructions / Delivery Gate Notes</label>
                <textarea
                  rows="2"
                  value={poDetails.notes}
                  onChange={(e) => setPoDetails({ ...poDetails, notes: e.target.value })}
                  placeholder="e.g. deliver at Gate 2, 9 AM – 5 PM; mark crates with PO number and project ID"
                />
              </div>
              <div className="field-group full-width" style={{ marginTop: '16px' }}>
                <label>
                  Internal Notes{' '}
                  <span style={{ fontWeight: 400, color: '#64748b' }}>(not printed on the PO)</span>
                </label>
                <textarea
                  rows="2"
                  value={poDetails.internalNotes || ''}
                  onChange={(e) => setPoDetails({ ...poDetails, internalNotes: e.target.value })}
                  placeholder="Only for the Purchase team — follow-up calls, negotiation notes, expected dispatch"
                />
              </div>
            </div>

            <div className="form-actions">
              <button type="button" className="button-secondary" onClick={() => setMode('list')}>
                Cancel
              </button>
              <button type="submit" className="button-primary">
                Save Purchase Order
              </button>
            </div>
          </form>
        )}

        {mode === 'view' && selectedPO && (
          <div>
            <div className="no-print" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginBottom: '20px', justifyContent: 'flex-end' }}>
              {/* "Record Delivery (Tax Invoice / Receipt)" and "Enter Tax Invoice /
                  Material Receipt" both opened the same /material-receipts form for the
                  same PO — one action offered twice, and it is a Store action that a
                  Purchase user could never save. Removed: the Store raises the receipt
                  from Inventory / Material Receipts. */}
              <button className="button-primary" onClick={handleDownloadPDF}>
                Download PDF
              </button>
              <button className="button-secondary" onClick={handlePrintPDF}>
                Print PO
              </button>
              {hasPermission('purchase.order') && (
                <div style={{ position: 'relative' }}>
                  <button
                    type="button"
                    className="button-secondary"
                    aria-haspopup="menu"
                    aria-expanded={shareMenuOpen}
                    onClick={() => setShareMenuOpen((open) => !open)}
                  >
                    <Share2 size={14} aria-hidden="true" /> Share PO
                  </button>
                  {shareMenuOpen && (
                    <div
                      role="menu"
                      aria-label="Share Purchase Order"
                      style={{
                        position: 'absolute', top: '100%', right: 0, marginTop: '8px', zIndex: 100,
                        display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '190px',
                        padding: '10px', background: '#fff', border: '1px solid #e5e7eb',
                        borderRadius: '10px', boxShadow: '0 4px 16px rgba(0,0,0,0.12)'
                      }}
                    >
                      <button type="button" role="menuitem" className="button-secondary" onClick={() => openShareDialog('whatsapp')}>
                        <MessageCircle size={14} aria-hidden="true" /> Share via WhatsApp
                      </button>
                      <button type="button" role="menuitem" className="button-secondary" onClick={() => openShareDialog('email')}>
                        <Mail size={14} aria-hidden="true" /> Share via Email
                      </button>
                    </div>
                  )}
                </div>
              )}
              {(selectedPO.poDocuments || []).map((d) => (
                <button
                  key={d.id}
                  className="button-secondary"
                  disabled={storePdfBusy}
                  onClick={handleRefreshAndOpenStorePDF}
                  title="Regenerate from the current Purchase Order preview, send the updated PDF to Store, and open it"
                >
                  <FileText size={14} aria-hidden="true" /> {(storePdfBusy) && <ButtonLoader />}{(storePdfBusy) && <ButtonLoader />}{storePdfBusy ? 'Updating Store PDF' : 'PO PDF sent to Store'}
                </button>
              ))}
              {(selectedPO.sourceQuotationDocuments || []).map((document) => (
                <button
                  key={document.id}
                  type="button"
                  className="button-secondary"
                  onClick={() => openProcurementDocument(document.id)}
                  title="Open the original Vendor Quotation attachment"
                >
                  <FileText size={14} aria-hidden="true" /> Quotation: {document.fileName || document.name || 'Attachment'}
                </button>
              ))}
              <button
                className="button-secondary"
                onClick={() => {
                  setPoDetails(selectedPO.poDetails);
                  setVendorDetails(selectedPO.vendorDetails);
                  setCompanyDetails(selectedPO.companyDetails);
                  setItems(selectedPO.items);
                  setMode('create');
                }}
              >
                Edit PO
              </button>
              {history.find((h) => h.reference === selectedPO.poDetails?.poNumber)?.billedInvoiceRef ? (
                <button
                  className="button-secondary"
                  onClick={() =>
                    handleViewVendorBill(
                      history.find((h) => h.reference === selectedPO.poDetails?.poNumber)?.billedInvoiceRef
                    )
                  }
                  style={{ background: '#f5f3ff', color: '#6d28d9', borderColor: '#ddd6fe', fontWeight: '600' }}
                >
                  <ReceiptText size={14} aria-hidden="true" /> View Linked Bill ({history.find((h) => h.reference === selectedPO.poDetails?.poNumber)?.billedInvoiceRef})
                </button>
              ) : (
                <button
                  className="button-secondary"
                  onClick={() => handleConvertToVendorBill(selectedPO)}
                  style={{ background: '#fdf4ff', color: '#86198f', borderColor: '#f5d0fe', fontWeight: '600' }}
                >
                  <ReceiptText size={14} aria-hidden="true" /> Record Vendor Bill
                </button>
              )}
            </div>

            {selectedPO.sourceQuotation && (
              <div className="content-block no-print" style={{ marginBottom: '16px' }}>
                <strong>Vendor Quotation Approval Traceability</strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px', marginTop: '8px', color: '#475569', fontSize: '13px' }}>
                  <span>Quotation: {selectedPO.sourceQuotation.quotationNumber}</span>
                  <span>Revision: {String(selectedPO.sourceQuotation.revisionNumber ?? selectedPO.quotationRevisionNumber ?? 0).padStart(2, '0')}</span>
                  <span>Status: {selectedPO.sourceQuotation.approvalStatus || 'Admin Approved'}</span>
                  {selectedPO.sourceQuotation.acceptedBy && <span>Approved by: {selectedPO.sourceQuotation.acceptedBy}</span>}
                  {selectedPO.sourceQuotation.acceptedDate && <span>Approved on: {selectedPO.sourceQuotation.acceptedDate}</span>}
                </div>
              </div>
            )}

            <div className="doc-page-container">
              <div
                ref={purchaseOrderPreviewRef}
                className="quotation-doc-sheet printable"
                data-po-number={selectedPO.poDetails?.poNumber || ''}
              >
                <h1 className="doc-main-title">PURCHASE ORDER</h1>

                {/* Company Header Box */}
                <div className="doc-company-box">
                    <div className="doc-company-left">
                      <div className="doc-company-name">{selectedPO.companyDetails?.companyName || brandName}</div>
                      <div className="doc-company-details">
                        <div>{selectedPO.companyDetails?.address || brandCompany.address}</div>
                        <div>GSTIN: {selectedPO.companyDetails?.gstin || brandCompany.gstin}</div>
                        <div>Phone: {selectedPO.companyDetails?.phone || brandCompany.phone}</div>
                      </div>
                    </div>
                    <div className="doc-company-mid">
                      <div>Email: {selectedPO.companyDetails?.email || brandCompany.email}</div>
                      <div>State: {(selectedPO.companyDetails?.state || brandCompany.state || '').replace(/\s*\(.*\)\s*$/, '')}</div>
                    </div>
                    <div className="doc-company-logo">
                      <img src={logoUrl} alt="Company Logo" />
                    </div>
                  </div>

                  {/* Split Box */}
                <div className="doc-split-box">
                  <div className="doc-half-box">
                    <div className="doc-box-header">Vendor / Supplier:</div>
                    <div className="doc-box-body">
                      <div className="doc-customer-name">
                        {selectedPO.vendorDetails?.companyName || selectedPO.vendorDetails?.vendorName || '-'}
                      </div>
                      {selectedPO.vendorDetails?.address && (
                        <div className="doc-customer-address">{selectedPO.vendorDetails.address}</div>
                      )}
                      <div className="doc-customer-inline">
                        {selectedPO.vendorDetails?.contactNumber && (
                          <div>Contact: {selectedPO.vendorDetails.contactNumber}</div>
                        )}
                        {selectedPO.vendorDetails?.gstNumber && (
                          <div>GSTIN: {selectedPO.vendorDetails.gstNumber}</div>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="doc-half-box doc-half-right">
                    <div className="doc-box-header">Purchase Order Details:</div>
                    <div className="doc-box-body">
                      <div><strong>PO Number:</strong> {selectedPO.poDetails?.poNumber || '-'}</div>
                      <div><strong>PO Date:</strong> {selectedPO.poDetails?.poDate || '-'}</div>
                      <div><strong>Payment Terms:</strong> {selectedPO.poDetails?.paymentTerms || '30 Days from Invoice'}</div>
                    </div>
                  </div>
                </div>

                {/* Ship To (per PO-to-Supplier format) */}
                <div className="doc-full-box">
                  <div className="doc-box-title">Ship To:</div>
                  <div className="doc-box-text">
                    {selectedPO.poDetails?.shipToName && <div>{selectedPO.poDetails.shipToName}</div>}
                    <div>{selectedPO.companyDetails?.companyName || brandName}</div>
                    <div>{selectedPO.poDetails?.shipToAddress || selectedPO.poDetails?.deliveryAddress || '-'}</div>
                    {selectedPO.poDetails?.shipToMobile && <div>Mobile: {selectedPO.poDetails.shipToMobile}</div>}
                  </div>
                </div>

                {/* Intro */}
                <div style={{ margin: '10px 0', fontSize: '12.5px', textAlign: 'justify' }}>
                  We take pleasure in placing our order with you for the supply of the following items
                  against the subject PO in accordance with the terms and conditions mentioned.
                </div>

                {/* Items Table (PO-to-Supplier format) */}
                <table className="doc-items-table">
                  <thead>
                    <tr>
                      <th className="th-slno">SL.No</th>
                      <th style={{ textAlign: 'left' }}>Description of Materials</th>
                      <th className="th-hsnSac">HSN/SAC</th>
                      <th className="th-quantity text-right">QTY</th>
                      <th className="th-unit text-center">UOM</th>
                      <th className="th-unitPrice text-right">Rate</th>
                      <th className="th-gst text-right">Disc %</th>
                      <th className="th-unitPrice text-right">Unit Price</th>
                      <th className="th-amount text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedPO.items?.map((item, idx) => (
                      <tr key={idx}>
                        <td className="text-center">{idx + 1}</td>
                        <td className="text-left">
                          <div className="doc-item-title">{item.itemName || '-'}</div>
                          {(item.itemCode || item.drawingNo) && (
                            <div style={{ fontSize: '11px', color: '#475569' }}>
                              {[item.itemCode, item.drawingNo ? `(${item.drawingNo})` : ''].filter(Boolean).join(' ')}
                            </div>
                          )}
                        </td>
                        <td className="text-left">{item.hsnSac || '-'}</td>
                        <td className="text-right">{item.quantity || 0}</td>
                        <td className="text-center">{item.unit || 'Nos'}</td>
                        <td className="text-right">{Number(item.unitPrice || 0).toFixed(2)}</td>
                        <td className="text-right">{Number(item.discountPct || 0) > 0 ? item.discountPct : '-'}</td>
                        <td className="text-right">
                          {(Number(item.unitPrice || 0) * (1 - (Number(item.discountPct || 0) / 100))).toFixed(2)}
                        </td>
                        <td className="text-right">{Number(item.amount || 0).toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="doc-total-row">
                      <td colSpan={3} className="font-bold text-left">Total</td>
                      <td className="font-bold text-right">
                        {selectedPO.items?.reduce((acc, curr) => acc + (Number(curr.quantity) || 0), 0)}
                      </td>
                      <td></td>
                      <td></td>
                      <td></td>
                      <td></td>
                      <td className="font-bold text-right">
                        {Number(selectedPO.totals?.subtotal || 0).toFixed(2)}
                      </td>
                    </tr>
                  </tfoot>
                </table>

                {/* Totals block (PO-to-Supplier format) */}
                {(() => {
                  const pt = computePOTotals(selectedPO.totals || {}, selectedPO.poDetails || {});
                  return (
                    <div className="doc-tax-summary-wrapper">
                      <div className="doc-tax-right">
                        <div className="doc-summary-line">
                          <span>Total Amount</span>
                          <span>₹ {pt.totalAmount.toFixed(2)}</span>
                        </div>
                        {pt.discount > 0 && (
                          <div className="doc-summary-line">
                            <span>Discount</span>
                            <span>- ₹ {pt.discount.toFixed(2)}</span>
                          </div>
                        )}
                        <div className="doc-summary-line">
                          <span>Packing Charges</span>
                          <span>₹ {pt.packingCharges.toFixed(2)}</span>
                        </div>
                        <div className="doc-summary-line">
                          <span>Sub Total</span>
                          <span>₹ {pt.subTotal.toFixed(2)}</span>
                        </div>
                        {pt.totalGST > 0 && (
                          <>
                            <div className="doc-summary-line">
                              <span>CGST @ {pt.gstRate}%</span>
                              <span>₹ {pt.cgst.toFixed(2)}</span>
                            </div>
                            <div className="doc-summary-line">
                              <span>SGST @ {pt.gstRate}%</span>
                              <span>₹ {pt.sgst.toFixed(2)}</span>
                            </div>
                          </>
                        )}
                        <div className="doc-summary-line">
                          <span>FREIGHT</span>
                          <span>₹ {pt.freight.toFixed(2)}</span>
                        </div>
                        <div className="doc-summary-line doc-summary-total">
                          <strong>GRAND TOTAL</strong>
                          <strong>₹ {pt.grandTotal.toFixed(2)}</strong>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {/* Amount in Words (PO-to-Supplier format) */}
                <div className="doc-full-box">
                  <div className="doc-box-title">Total Purchase Value In Amount:</div>
                  <div className="doc-box-text">
                    {poAmountInWords(computePOTotals(selectedPO.totals || {}, selectedPO.poDetails || {}).grandTotal)}
                  </div>
                </div>

                {/* Notes */}
                {selectedPO.poDetails?.notes && (
                  <div className="doc-full-box">
                    <div className="doc-box-title">Delivery Instructions:</div>
                    <div className="doc-box-text">{selectedPO.poDetails.notes}</div>
                  </div>
                )}

                {/* Vendor's own offer, carried from the quotation (not our legal terms) */}
                {(() => {
                  const pd = selectedPO.poDetails || {};
                  const src = findSourceQuotation((serverQuotations || readStoredList('vendorQuotations')), pd.quotationRef);
                  const quoted = pd.quotationTerms || src?.otherTerms || '';
                  const lines = [
                    pd.paymentTerms ? `Payment terms: ${pd.paymentTerms}` : '',
                    src?.validity ? `Quotation valid until: ${src.validity}` : '',
                    src?.deliveryDays ? `Delivery: ${src.deliveryDays} days` : '',
                    quoted ? `Terms quoted by vendor: ${quoted}` : ''
                  ].filter(Boolean);
                  if (!lines.length) return null;
                  return (
                    <div className="doc-full-box">
                      <div className="doc-box-title">
                        As Quoted by Vendor{src ? ` (${src.quotationNumber}${src.vendorName ? `, ${src.vendorName}` : ''})` : ''}:
                      </div>
                      <div className="doc-terms-list">
                        {lines.map((t, idx) => (
                          <div key={idx} className="doc-term-item">{t}</div>
                        ))}
                      </div>
                    </div>
                  );
                })()}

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
                        <div className="doc-term-item">Standard purchase terms and inspection criteria apply.</div>
                      )}
                    </div>
                  </div>

                  <div className="doc-sign-box">
                    <div className="doc-sign-company">For {selectedPO.companyDetails?.companyName || brandName}</div>
                    <div className="doc-sign-space"></div>
                    <div className="doc-sign-line"></div>
                  </div>
                </div>

                {/* Footer */}
                <div className="doc-sheet-footer">
                  <span>Page 1 of 1</span>
                </div>
              </div>
            </div>
          </div>
        )}
        {shareDialog && (
          <div className="template-modal-backdrop" onMouseDown={(event) => {
            if (event.target === event.currentTarget && !shareBusy) setShareDialog(null);
          }}>
            <form
              className="template-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="po-share-title"
              onSubmit={handleShareSubmit}
            >
              <div className="template-modal-header">
                <div>
                  <h3 id="po-share-title">{shareDialog === 'whatsapp' ? 'Share PO via WhatsApp' : 'Share PO via Email'}</h3>
                  <p>Verify the vendor contact before sharing PO {selectedPO?.poDetails?.poNumber || ''}.</p>
                </div>
                <button type="button" className="template-modal-close" aria-label="Close" disabled={shareBusy} onClick={() => setShareDialog(null)}>×</button>
              </div>
              <div className="form-field">
                <span>{shareDialog === 'whatsapp' ? 'Vendor mobile number' : 'Recipient email address'}</span>
                <input
                  autoFocus
                  type={shareDialog === 'whatsapp' ? 'tel' : 'email'}
                  autoComplete={shareDialog === 'whatsapp' ? 'tel' : 'email'}
                  value={shareContact}
                  onChange={(event) => setShareContact(event.target.value)}
                  placeholder={shareDialog === 'whatsapp' ? '+91 9876543210' : 'vendor@example.com'}
                  required
                />
              </div>
              {shareDialog === 'email' && (
                <p className="section-description" style={{ marginTop: '10px' }}>
                  The PDF will download separately. Attach it manually in your email app; it cannot be attached automatically.
                </p>
              )}
              {shareDialog === 'whatsapp' && (
                <p className="section-description" style={{ marginTop: '10px' }}>
                  File sharing attaches the PDF when supported. Choose the verified vendor chat in the share sheet; browsers cannot preselect a WhatsApp recipient. Otherwise, the PDF downloads and must be attached manually in WhatsApp.
                </p>
              )}
              {shareError && <div role="alert" className="form-error">{shareError}</div>}
              {shareStatus && <div role="status" className="section-description" style={{ marginTop: '12px' }}>{shareStatus}</div>}
              <div className="template-modal-actions">
                <button type="button" className="button-secondary" disabled={shareBusy} onClick={() => setShareDialog(null)}>Cancel</button>
                <button type="submit" className="button-primary" disabled={shareBusy}>
                  {(shareBusy) && <ButtonLoader />}{shareBusy ? 'Preparing PDF' : shareDialog === 'whatsapp' ? 'Continue to WhatsApp' : 'Open Email App'}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  );
};

export default PurchaseOrderPage;


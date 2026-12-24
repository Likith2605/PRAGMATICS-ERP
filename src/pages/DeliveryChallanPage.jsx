import React, { useState, useEffect, useMemo, useRef } from 'react';
import AddableSelect from '../components/AddableSelect.jsx';
import { DEFAULT_UNITS } from '../utils/addableMasters.js';
import { useLocation, useNavigate } from 'react-router-dom';
import { NEUTRAL_LOGO_DATA_URI as defaultLogoUrl } from '../utils/companyBranding.js';
import { useCompanyBranding, getCompanyProfile } from '../utils/companyBranding.js';
import { calculateLineAmount, calculateGSTAmount, calculateTotals } from '../utils/calculations.js';
import { amountInWords as wordsFor, convertToINR, CURRENCIES, getCurrency, isForeignCurrency, money, moneyPlain } from '../utils/currency.js';
import { generateQuotationPDF } from '../services/pdfGenerator.js';
import { getAllProjectsSummary, getFullProjectData } from '../utils/projectTracker.js';
import WorkflowNavigator from '../components/WorkflowNavigator.jsx';
import ProjectIdAutocomplete from '../components/ProjectIdAutocomplete.jsx';
import { hasPermission } from '../utils/permissions.js';
import { isAdmin } from '../utils/auth.js';
import { refreshProductionDispatchRequests } from '../utils/productionDispatchService.js';
import { listDeliveryChallans, getDispatchRequestSource, getInvoiceItems, createDeliveryChallan, updateDeliveryChallan, confirmDeliveryChallanDispatch, deleteDeliveryChallan } from '../services/deliveryChallanApi.js';
import { listCustomerInvoices } from '../services/customerInvoiceApi.js';
import { pullRecordsFromServer } from '../services/recordsSync.js';
import { getProductionDispatchRequests } from '../utils/productionDispatchService.js';
import {
  getDeliveryChallanSalesOrderFormData,
  getDeliveryChallanSalesOrderReference,
  getEligibleDeliveryChallanSalesOrders
} from '../utils/deliveryChallanSalesOrders.js';
import { deliveryQuantityRow, findInvoiceByNumber, invoiceChallanDetails, invoiceCustomerForChallan, invoiceLineToChallanItem, normalizeDeliveryQuantity, validateDispatchQuantity } from '../utils/deliveryChallanInvoice.js';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const generateDCNumber = () => {
  const now = new Date();
  const year = now.getFullYear().toString().slice(-2);
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const serial = Math.floor(100 + Math.random() * 900);
  return `DC-${year}${month}${day}-${serial}`;
};

const emptyItem = {
  itemCode: '',
  itemName: '',
  itemPartNo: '',
  itemDescription: '',
  drawingNo: '',
  hsnSac: '',
  quantity: '',
  unit: 'Nos',
  unitPrice: '',
  gst: '18',
  invoiceQuantity: 0,
  prevDeliveredQty: 0
};

const createEmptyDCDetails = () => ({
  dcNumber: generateDCNumber(), dcDate: new Date().toISOString().slice(0, 10), dispatchDate: new Date().toISOString().slice(0, 10),
  salesOrderRef: '', customerPoNumber: '', customerPoRef: '', customerPoDate: '', projectId: '', purposeOfDispatch: 'Direct Sale / Supply',
  modeOfTransport: 'Road / By Hand', transporterName: '', vehicleNumber: '', lrNumber: '', ewayBillNumber: '', deliveryLocation: '',
  challanStatus: 'Dispatched', currency: 'INR', exchangeRate: '', rateDate: '', taxMode: 'intra', discount: '', notes: '',
  termsAndConditions: '', invoiceRef: '', invoiceNumberManual: '', dispatchRequestId: '', jobCardNumber: '', eligibleProductionQty: ''
});
const normalizeDCDetails = (value = {}) => {
  const source = value && typeof value === 'object' ? value : {};
  const normalized = { ...createEmptyDCDetails(), ...source };
  // Older saved records used eWayBillNumber; the form uses ewayBillNumber.
  normalized.ewayBillNumber = source.ewayBillNumber ?? source.eWayBillNumber ?? '';
  for (const key of ['dcNumber', 'dcDate', 'dispatchDate', 'salesOrderRef', 'customerPoNumber', 'customerPoRef', 'customerPoDate', 'projectId', 'purposeOfDispatch', 'modeOfTransport', 'transporterName', 'vehicleNumber', 'lrNumber', 'ewayBillNumber', 'deliveryLocation', 'challanStatus', 'currency', 'rateDate', 'taxMode', 'discount', 'notes', 'termsAndConditions', 'invoiceRef', 'invoiceNumberManual', 'dispatchRequestId', 'jobCardNumber']) {
    normalized[key] = normalized[key] == null ? '' : String(normalized[key]);
  }
  normalized.exchangeRate = normalized.exchangeRate ?? '';
  normalized.eligibleProductionQty = normalized.eligibleProductionQty ?? '';
  return normalized;
};
const normalizeCustomerDetails = (value = {}) => {
  const source = value && typeof value === 'object' ? value : {};
  const normalized = { customerName: '', companyName: '', address: '', billingAddress: '', city: '', state: '', pinCode: '', contactNumber: '', email: '', gstNumber: '', ...source };
  for (const key of ['customerName', 'companyName', 'address', 'billingAddress', 'city', 'state', 'pinCode', 'contactNumber', 'email', 'gstNumber']) normalized[key] = normalized[key] == null ? '' : String(normalized[key]);
  return normalized;
};
const normalizeChallanItem = (value = {}) => {
  const source = value && typeof value === 'object' ? value : {};
  const item = { ...emptyItem, ...source };
  for (const key of ['itemCode', 'itemName', 'itemPartNo', 'itemDescription', 'drawingNo', 'lotNumber', 'hsnSac', 'unit']) item[key] = item[key] == null ? (key === 'unit' ? 'Nos' : '') : String(item[key]);
  for (const key of ['quantity', 'unitPrice', 'gst', 'invoiceQuantity', 'prevDeliveredQty']) item[key] = item[key] ?? (key === 'invoiceQuantity' || key === 'prevDeliveredQty' ? 0 : '');
  return item;
};

const DeliveryChallanPage = () => {
  const { logoUrl, companyName: brandName, company: brandCompany } = useCompanyBranding(defaultLogoUrl);
  const location = useLocation();
  const navigate = useNavigate();

  const [mode, setMode] = useState('list'); // 'list' | 'create' | 'view'
  const [history, setHistory] = useState([]);
  const [salesOrderList, setSalesOrderList] = useState([]);
  const [selectedDC, setSelectedDC] = useState(null);
  const [editingChallan, setEditingChallan] = useState(null);
  const [dispatchRequests, setDispatchRequests] = useState(() => {
    const requests = getProductionDispatchRequests();
    return Array.isArray(requests) ? requests : [];
  });
  const [selectedDispatchRequest, setSelectedDispatchRequest] = useState(null);
  const [dispatchRequestRepeat, setDispatchRequestRepeat] = useState(false);
  const [dispatchError, setDispatchError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [salesOrderError, setSalesOrderError] = useState('');
  const [salesOrdersLoading, setSalesOrdersLoading] = useState(true);
  const canCreateFromDispatchRequest = hasPermission('delivery.create');

  // Store type selection
  // This is a JavaScript JSX module; TypeScript generic syntax here is parsed
  // as comparison/bitwise operators and evaluates to a number instead of state.
  const [storeType, setStoreType] = useState('regular'); // 'regular' | 'project'
  const [storeTypeError, setStoreTypeError] = useState('');
  const [savingDC, setSavingDC] = useState(false);
  const savingDCRef = useRef(false);
  const createTokenRef = useRef({ token: '', fingerprint: '' });
  const [saveErrors, setSaveErrors] = useState({});
  const [saveError, setSaveError] = useState('');

  // Form states
  const [dcDetails, setDcDetails] = useState(createEmptyDCDetails);

  const [customerDetails, setCustomerDetails] = useState(normalizeCustomerDetails);

  const [companyDetails, setCompanyDetails] = useState(() => getCompanyProfile());

  const [customerInvoices, setCustomerInvoices] = useState([]);
  const [invoicesLoading, setInvoicesLoading] = useState(true);
  const [invoiceError, setInvoiceError] = useState('');
  const [invoiceValidation, setInvoiceValidation] = useState('');
  const invoiceLoadRef = useRef(0);

  const applyInvoiceNumber = async (value) => {
    const invoiceNumber = String(value || '').trim();
    const token = ++invoiceLoadRef.current;
    setInvoiceValidation('');
    if (!invoiceNumber) {
      setDcDetails((prev) => ({ ...prev, invoiceRef: '', invoiceNumberManual: '', deliveryLocation: '' }));
      setCustomerDetails((prev) => ({ ...prev, customerName: '', companyName: '', address: '', billingAddress: '', city: '', state: '', pinCode: '', contactNumber: '', email: '', gstNumber: '' }));
      setItems([{ ...emptyItem }]);
      return;
    }
    const invoice = findInvoiceByNumber(customerInvoices, invoiceNumber);
    setDcDetails((prev) => ({ ...prev, invoiceNumberManual: invoiceNumber, invoiceRef: invoice?.reference || '' }));
    if (!invoice) {
      setCustomerDetails((prev) => ({ ...prev, customerName: '', companyName: '', address: '', billingAddress: '', city: '', state: '', pinCode: '', contactNumber: '', email: '', gstNumber: '' }));
      setItems([{ ...emptyItem }]);
      return;
    }
    const detail = invoiceCustomerForChallan(invoice);
    const wasDispatchRequest = Boolean(dcDetails.dispatchRequestId);
    setDcDetails((prev) => normalizeDCDetails({
      ...invoiceChallanDetails(prev, invoice),
      invoiceRef: invoice.reference,
      invoiceNumberManual: invoiceNumber,
      deliveryLocation: detail.deliveryLocation
    }));
    if (wasDispatchRequest) {
      traceDeliverySave('invoice selected; left dispatch-request-only mode', {
        requestId: dcDetails.dispatchRequestId,
        invoiceNumber,
        note: 'The Production Dispatch Request remains pending; this form now validates invoice rows.'
      });
      setInvoiceValidation('Invoice selected: this challan now validates invoice rows. The Production Dispatch Request remains pending.');
      setSelectedDispatchRequest(null);
    }
    setCustomerDetails(normalizeCustomerDetails(detail.customerDetails));
    try {
      const fetched = await getInvoiceItems(invoiceNumber);
      if (token !== invoiceLoadRef.current) return;
      const sourceLines = Array.isArray(fetched) && fetched.length ? fetched : detail.invoiceItems;
      if (!sourceLines.length) {
        setItems([{ ...emptyItem }]);
        setInvoiceValidation('This invoice has no saved line items.');
        return;
      }
      const dispatchedStates = new Set(['dispatched', 'in transit', 'delivered']);
      const previousRows = history
        .filter((challan) => {
          const payload = challan?.payload || challan || {};
          const status = String(challan?.status || payload.status || payload.dcDetails?.challanStatus || '').trim().toLowerCase();
          const ref = String(payload.invoiceRef || payload.dcDetails?.invoiceRef || '');
          const number = String(payload.invoiceNumberManual || payload.invoiceDetails?.invoiceNumber || payload.dcDetails?.invoiceNumberManual || '');
          return dispatchedStates.has(status) && (ref === invoice.reference || number.toLowerCase() === invoiceNumber.toLowerCase()) &&
            challan.reference !== editingChallan?.reference &&
            Boolean(challan.reference);
        });
      const seenPreviousChallans = new Set();
      const previous = previousRows
        .filter((challan) => {
          if (seenPreviousChallans.has(challan.reference)) return false;
          seenPreviousChallans.add(challan.reference);
          return true;
        })
        .flatMap((challan) => (Array.isArray(challan?.payload?.items) ? challan.payload.items : Array.isArray(challan?.items) ? challan.items : []));
      setItems(sourceLines.map((line, index) => {
        const lineId = Number(line?.lineNumber ?? line?.line_number ?? line?.id ?? line?.lineId ?? line?.line_id ?? index + 1);
        const delivered = previous.filter((item, previousIndex) => {
          const previousCandidates = [item?.lineNumber, item?.line_number, item?.invoiceLineId, item?.invoice_line_id, item?.lineId, item?.line_id, previousIndex + 1];
          const previousId = previousCandidates.map(Number).find((candidate) => Number.isSafeInteger(candidate) && candidate > 0);
          return previousId === lineId;
        }).reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
        return normalizeChallanItem(invoiceLineToChallanItem(line, delivered));
      }));
      if (!detail.hasShippingAddress) setInvoiceValidation('The selected invoice has no Ship To address. Enter the delivery destination before saving.');
    } catch (error) {
      if (token !== invoiceLoadRef.current) return;
      console.error('Failed to load selected Customer Invoice details', { invoiceNumber, error });
      setItems([{ ...emptyItem }]);
      setInvoiceValidation(`Could not load invoice items: ${error.message}`);
    }
  };

  const [items, setItems] = useState(() => [normalizeChallanItem()]);
  useEffect(() => {
    const entered = String(dcDetails.invoiceNumberManual || '').trim();
    if (!invoicesLoading && entered && !dcDetails.invoiceRef && findInvoiceByNumber(customerInvoices, entered)) {
      applyInvoiceNumber(entered);
    }
  }, [invoicesLoading, customerInvoices]);
  const eligibleSalesOrders = useMemo(
    () => getEligibleDeliveryChallanSalesOrders(salesOrderList, dcDetails.projectId),
    [salesOrderList, dcDetails.projectId]
  );
  const salesOrderPlaceholder = salesOrdersLoading
    ? '-- Select Existing Sales Order --'
    : salesOrderError
      ? 'Sales Orders unavailable'
      : eligibleSalesOrders.length
        ? '-- Select Existing Sales Order --'
        : dcDetails.projectId
          ? `No eligible Sales Orders for ${dcDetails.projectId}`
          : 'No eligible Sales Orders available';

  // Delivery Challans and source Sales Orders load independently from PostgreSQL.
  useEffect(() => {
    let active = true;
    listDeliveryChallans()
      .then((dcs) => { if (active) { setHistory(Array.isArray(dcs) ? dcs : []); setHistoryError(''); } })
      .catch((error) => { if (active) setHistoryError(`Could not load Delivery Challans from PostgreSQL: ${error.message}`); });
    listCustomerInvoices()
      .then((invoices) => { if (active) { setCustomerInvoices(Array.isArray(invoices) ? invoices : []); setInvoiceError(''); } })
      .catch((error) => { if (active) { setCustomerInvoices([]); setInvoiceError(`Could not load Customer Invoices from PostgreSQL: ${error.message}`); } })
      .finally(() => { if (active) setInvoicesLoading(false); });
    import('../services/salesOrderApi.js')
      .then((service) => service.listSalesOrders())
      .then((orders) => { if (active) { setSalesOrderList(Array.isArray(orders) ? orders : []); setSalesOrderError(''); } })
      .catch((error) => { if (active) setSalesOrderError(`Could not load Sales Orders from PostgreSQL: ${error.message}`); })
      .finally(() => { if (active) setSalesOrdersLoading(false); });
    refreshProductionDispatchRequests()
      .then((requests) => { if (active) setDispatchRequests(Array.isArray(requests) ? requests : []); })
      .catch((error) => { if (active) setDispatchError(`Could not refresh Production dispatch requests: ${error.message}`); });
    const refreshLocalRequests = (event) => {
      if (!event?.detail?.key || event.detail.key === 'productionDispatchRequests') {
        const requests = getProductionDispatchRequests();
        setDispatchRequests(Array.isArray(requests) ? requests : []);
      }
    };
    window.addEventListener('erp-state-change', refreshLocalRequests);
    window.addEventListener('erp-records-synced', refreshLocalRequests);
    return () => {
      active = false;
      window.removeEventListener('erp-state-change', refreshLocalRequests);
      window.removeEventListener('erp-records-synced', refreshLocalRequests);
    };
  }, []);

  const [projectSummaryList, setProjectSummaryList] = useState([]);
  const [projectAutoLinkMsg, setProjectAutoLinkMsg] = useState('');

  useEffect(() => {
    const projects = getAllProjectsSummary();
    setProjectSummaryList(Array.isArray(projects) ? projects : []);
  }, []);

  const updateProjectId = (projectId) => {
    setDcDetails((prev) => {
      const selectedOrderStillMatches = getEligibleDeliveryChallanSalesOrders(salesOrderList, projectId)
        .some((order) => getDeliveryChallanSalesOrderReference(order) === String(prev.salesOrderRef || '').trim());
      return {
        ...prev,
        projectId,
        salesOrderRef: selectedOrderStillMatches ? prev.salesOrderRef : ''
      };
    });
  };

  const handleProjectLookup = (pid, directData) => {
    updateProjectId(pid);
    if (!pid || !pid.trim()) {
      setProjectAutoLinkMsg('');
      return;
    }

    const data = directData || getFullProjectData(pid);
    if (data && (data.customerDetails?.customerName || data.customerDetails?.companyName || (data.items && data.items.length > 0))) {
      if (data.customerDetails) {
        setCustomerDetails((prev) => ({
          ...prev,
          customerName: data.customerDetails.customerName || prev.customerName,
          companyName: data.customerDetails.companyName || prev.companyName,
          address: data.customerDetails.address || prev.address,
          contactNumber: data.customerDetails.contactNumber || prev.contactNumber,
          email: data.customerDetails.email || prev.email,
          gstNumber: data.customerDetails.gstNumber || prev.gstNumber
        }));
      }

      if (Array.isArray(data.items) && data.items.length > 0) {
        const isBlank = items.length === 1 && !items[0].itemName.trim();
        if (isBlank) {
          setItems(data.items.map(normalizeChallanItem));
        }
      }

      setProjectAutoLinkMsg(`✓ Linked to Project: ${pid} (${data.customerDetails?.companyName || data.customerDetails?.customerName || 'Matched'})`);
    } else {
      setProjectAutoLinkMsg('');
    }
  };

  // Handle incoming conversion if navigated with state
  useEffect(() => {
    if (location.state?.fromSalesOrder && location.state?.salesOrder) {
      const so = location.state.salesOrder;
      setDcDetails(normalizeDCDetails({
        dcNumber: generateDCNumber(),
        dcDate: new Date().toISOString().slice(0, 10),
        dispatchDate: new Date().toISOString().slice(0, 10),
        salesOrderRef: so.soDetails?.soNumber || '',
        customerPoRef: so.soDetails?.quotationRef || '',
        projectId: so.soDetails?.projectId || '',
        purposeOfDispatch: 'Supply for Sale',
        transporterName: '',
        vehicleNumber: '',
        lrNumber: '',
        ewayBillNumber: '',
        deliveryLocation: so.customerDetails?.address || '',
          challanStatus: 'Dispatched',
          discount: so.soDetails?.discount || '',
          currency: so.soDetails?.currency || 'INR',
          exchangeRate: so.soDetails?.exchangeRate ?? '',
          rateDate: so.soDetails?.rateDate || '',
          taxMode: so.soDetails?.taxMode || 'intra',
          notes: so.soDetails?.notes || '',
        termsAndConditions:
          '1. Goods received in good order and condition as per specifications.\n' +
          '2. Discrepancies if any must be notified within 24 hours of receipt.\n' +
          '3. This is an official dispatch delivery document.'
      }));

      if (so.customerDetails) setCustomerDetails(normalizeCustomerDetails(so.customerDetails));
      if (so.companyDetails) setCompanyDetails(so.companyDetails);
      if (Array.isArray(so.items) && so.items.length > 0) setItems(so.items.map(normalizeChallanItem));

      setMode('create');
    } else if (location.state?.viewChallan) {
      setSelectedDC(location.state.viewChallan);
      setMode('view');
    }
  }, [location.state]);

  const handleSelectSalesOrder = (soRef) => {
    if (!soRef) {
      setDcDetails((prev) => ({ ...prev, salesOrderRef: '' }));
      return;
    }
    const match = eligibleSalesOrders.find((order) => getDeliveryChallanSalesOrderReference(order) === soRef);
    if (!match) return;
    const selected = getDeliveryChallanSalesOrderFormData(match);
    setDcDetails((prev) => normalizeDCDetails({ ...prev, ...selected.dcDetails }));
    if (selected.customerDetails) setCustomerDetails(normalizeCustomerDetails(selected.customerDetails));
    if (selected.companyDetails) setCompanyDetails(selected.companyDetails);
    if (selected.items.length > 0) setItems(selected.items.map(normalizeChallanItem));
  };

  const beginDispatchRequestChallan = async (request, repeat = false) => {
    try {
    setDispatchError('');
    const source = await getDispatchRequestSource(request.id);
    const linkedPayload = source.salesOrder?.payload || {};
    const soItem = (linkedPayload.items || []).find((item) => Number(item.lineNumber || item.line_number) === Number(source.salesOrderLineNumber)) || {};
    const nextDC = {
      ...dcDetails,
      dcNumber: generateDCNumber(),
      dcDate: new Date().toISOString().slice(0, 10),
      dispatchDate: new Date().toISOString().slice(0, 10),
      salesOrderRef: request.salesOrderNo,
      customerPoRef: linkedPayload.soDetails?.quotationRef || '',
      projectId: request.projectId,
      jobCardNumber: request.jobCardNumber,
      dispatchRequestId: request.id,
      eligibleProductionQty: Number(request.eligibleQuantity),
      purposeOfDispatch: 'Supply for Sale',
      challanStatus: 'Challan Created',
      deliveryLocation: '',
      termsAndConditions: dcDetails.termsAndConditions || '1. Goods received in good order and condition as per specifications.\n2. Discrepancies if any must be notified within 24 hours of receipt.'
    };
    setDispatchRequestRepeat(repeat);
    setDcDetails(normalizeDCDetails(nextDC));
    setCustomerDetails(normalizeCustomerDetails({
      ...customerDetails,
      ...(linkedPayload.customerDetails || {}),
      customerName: request.customerName,
      companyName: linkedPayload.customerDetails?.companyName || request.customerName,
      address: ''
    }));
    if (linkedPayload.companyDetails) setCompanyDetails(linkedPayload.companyDetails);
    setItems([normalizeChallanItem({
      itemCode: request.jobCardNumber,
      itemPartNo: soItem.itemPartNo || soItem.itemCode || request.partCode || '',
      itemName: request.partName,
      itemDescription: soItem.itemDescription || soItem.description || request.partName,
      drawingNo: request.drawingNumber,
      hsnSac: soItem.hsnSac || '',
      quantity: '',
      unit: soItem.unit || 'Nos',
      unitPrice: soItem.unitPrice || soItem.rate || 0,
      gst: soItem.gst || '18'
    })]);
    setSelectedDispatchRequest(request);
    setDispatchError('');
    setMode('create');
    const relatedInvoices = customerInvoices.filter((invoice) => {
      const payload = invoice.payload || invoice;
      const invoiceDetails = payload.invoiceDetails || {};
      return String(invoiceDetails.salesOrderRef || invoiceDetails.salesOrderNo || '').trim().toLowerCase() === String(request.salesOrderNo || '').trim().toLowerCase();
    });
    if (relatedInvoices.length === 1) {
      const payload = relatedInvoices[0].payload || relatedInvoices[0];
      const invoiceNumber = payload.invoiceDetails?.invoiceNumber || relatedInvoices[0].invoiceNumber || relatedInvoices[0].reference || '';
      if (invoiceNumber) await applyInvoiceNumber(invoiceNumber);
    }
    } catch (error) {
      setDispatchError(`Could not load the selected Production Dispatch Request: ${error.message}`);
    }
  };

  const computedItems = useMemo(() => {
    return items.map((item) => {
      const normalizedQuantities = deliveryQuantityRow(item);
      const quantity = normalizedQuantities.dispatchQty;
      const unitPrice = Number(item.unitPrice) || 0;
      const gstPercent = Number(item.gst) || 0;
      const amount = calculateLineAmount(quantity, unitPrice);
      const gstAmount = calculateGSTAmount(amount, gstPercent);

      return {
        ...item,
        invoiceQuantity: normalizedQuantities.invoiceQty,
        prevDeliveredQty: normalizedQuantities.previouslyDeliveredQty,
        quantity,
        unit: item.unit || 'Nos',
        amount,
        gstAmount,
        remainingQty: normalizedQuantities.remainingQty,
        dispatchQty: quantity
      };
    });
  }, [items]);

  const currencyCode = dcDetails.currency || 'INR';
  const taxMode = dcDetails.taxMode || 'intra';
  const totals = useMemo(
    () => calculateTotals(computedItems, dcDetails.discount, taxMode),
    [computedItems, dcDetails.discount, taxMode]
  );
  const amountInWords = useMemo(() => wordsFor(totals.grandTotal, currencyCode), [totals.grandTotal, currencyCode]);
  const totalINR = convertToINR(totals.grandTotal, currencyCode, dcDetails.exchangeRate);

  const viewCurrency = selectedDC?.dcDetails?.currency || 'INR';
  const viewTaxMode = selectedDC?.dcDetails?.taxMode || 'intra';
  const viewTaxLabel = viewTaxMode === 'inter' ? 'IGST' : viewTaxMode === 'export' ? 'Export (zero rated)' : 'CGST + SGST';
  const viewMoney = (value) => {
    const amount = Number(value || 0);
    if (isForeignCurrency(viewCurrency)) return `${viewCurrency} ${moneyPlain(amount, viewCurrency)}`;
    return amount.toFixed(2);
  };
  const pendingDispatchCount = dispatchRequests.filter((request) => request.status === 'Pending').length;

  const handleFieldChange = (index, field, value) => {
    setItems((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      return next;
    });
  };

  const traceDeliverySave = (step, details = {}) => {
    if (import.meta.env.DEV) console.info(`[Delivery Challan] ${step}`, details);
  };

  const handleSaveDC = async (event) => {
    traceDeliverySave('handleSaveDC invoked', { formValid: event.currentTarget?.checkValidity?.() ?? 'not available' });
    event.preventDefault();
    if (savingDCRef.current) {
      traceDeliverySave('duplicate submit ignored');
      return;
    }
    savingDCRef.current = true;
    setSavingDC(true);
    setSaveError('');

    try {
      const fieldErrors = {};
      if (!String(dcDetails.dcNumber || '').trim()) fieldErrors.dcNumber = 'Enter a Delivery Challan number.';
      if (!String(dcDetails.dcDate || '').trim()) fieldErrors.dcDate = 'Select a Delivery Challan date.';
      if (!storeType) fieldErrors.storeType = 'Select a Store Type.';
      if (![customerDetails.customerName, customerDetails.companyName].some((value) => String(value || '').trim())) fieldErrors.customer = 'Enter a customer or company name.';
      const invoiceNumber = String(dcDetails.invoiceNumberManual || '').trim();
      if (dcDetails.invoiceRef && !invoiceNumber) fieldErrors.invoice = 'Select a valid Customer Invoice.';
      if (!computedItems.length) fieldErrors.items = 'Add at least one item with a dispatch quantity.';
      const quantityDiagnostics = computedItems.map((item) => {
        const values = deliveryQuantityRow(item);
        const result = validateDispatchQuantity(values.dispatchQty, values.remainingQty, Boolean(dcDetails.invoiceRef));
        return {
          item: item.itemDescription || item.itemName || item.itemPartNo || item.itemCode || '(unnamed item)',
          invoiceQuantity: item.invoiceQuantity,
          previouslyDeliveredQuantity: item.prevDeliveredQty,
          remainingQuantity: item.remainingQty,
          dispatchQuantity: item.quantity,
          normalized: values,
          valid: result.valid,
          validationReason: result.reason
        };
      });
      traceDeliverySave('quantity validation snapshot', { invoiceNumber, rows: quantityDiagnostics });
      const invalidQuantity = computedItems.find((item) => {
        const values = deliveryQuantityRow(item);
        return validateDispatchQuantity(values.dispatchQty, values.remainingQty, Boolean(dcDetails.invoiceRef)).reason === 'positive';
      });
      if (invalidQuantity) fieldErrors.items = `Dispatch quantity for ${invalidQuantity.itemDescription || invalidQuantity.itemName || invalidQuantity.itemPartNo || 'an item'} must be greater than zero (received ${String(invalidQuantity.quantity)}).`;
      const overDispatch = dcDetails.invoiceRef && computedItems.find((item) => {
        const values = deliveryQuantityRow(item);
        return validateDispatchQuantity(values.dispatchQty, values.remainingQty, true).reason === 'remaining';
      });
      if (overDispatch) {
        const values = deliveryQuantityRow(overDispatch);
        fieldErrors.items = `Dispatch quantity for ${overDispatch.itemDescription || overDispatch.itemName || overDispatch.itemPartNo || 'an invoice line'} is ${values.dispatchQty}; remaining invoice quantity is ${values.remainingQty}.`;
      }
      traceDeliverySave('client validation completed', { valid: Object.keys(fieldErrors).length === 0, fields: Object.keys(fieldErrors), quantityRows: quantityDiagnostics });
      if (Object.keys(fieldErrors).length) {
        setSaveErrors(fieldErrors);
        setStoreTypeError(fieldErrors.storeType || '');
        return;
      }
      setSaveErrors({});
      setStoreTypeError('');

      const dispatchRequestId = dcDetails.dispatchRequestId || '';
      if (dispatchRequestId) {
        const currentRequest = dispatchRequests.find((request) => request.id === dispatchRequestId);
        let requestError = '';
        if (!currentRequest) requestError = 'The selected Production Dispatch Request is no longer available. Refresh the page and try again.';
        else if (currentRequest.status === 'Challan Created' || currentRequest.currentChallanNumber) requestError = `This request already has active Delivery Challan ${currentRequest.currentChallanNumber || currentRequest.challanNumber || ''}. Open it instead of creating a duplicate.`;
        else if (!['Pending', 'Partially Dispatched', 'Dispatched'].includes(currentRequest.status) || ((currentRequest.challanNumber || currentRequest.linkedChallanNumber) && !dispatchRequestRepeat)) requestError = `This request already has Delivery Challan ${currentRequest.linkedChallanNumber || currentRequest.challanNumber || ''}. Open it, or choose Create Another Delivery Challan from the request details.`;
        else if (history.some((challan) => challan.reference === dcDetails.dcNumber)) requestError = 'This Delivery Challan number is already in use.';
        if (requestError) {
          traceDeliverySave('dispatch request validation blocked save', { message: requestError });
          setSaveError(requestError);
          return;
        }
      }

      const payload = {
        dcDetails,
        customerDetails,
        companyDetails,
        items: computedItems,
        ...(dispatchRequestId ? {
          dispatchRequestId,
          jobCardNumber: dcDetails.jobCardNumber,
          ...(dispatchRequestRepeat ? { dispatchRequestRepeat: true } : {})
        } : {}),
        totals,
        amountInWords,
        currency: currencyCode,
        amountINR: totalINR,
        invoiceRef: dcDetails.invoiceRef,
        invoiceNumberManual: dcDetails.invoiceNumberManual,
        storeType
      };
      const fingerprint = JSON.stringify(payload);
      traceDeliverySave('request payload prepared', {
        fields: Object.keys(payload),
        dcNumber: dcDetails.dcNumber,
        invoiceSelected: Boolean(invoiceNumber),
        storeType,
        itemCount: computedItems.length,
        quantities: computedItems.map((item) => Number(item.quantity) || 0),
        hasCustomer: Boolean(customerDetails.customerName || customerDetails.companyName),
        hasShipTo: Boolean(customerDetails.address || dcDetails.deliveryLocation)
      });

      if (!editingChallan && (!createTokenRef.current.token || createTokenRef.current.fingerprint !== fingerprint)) {
        createTokenRef.current = {
          token: globalThis.crypto?.randomUUID?.() || `dc-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          fingerprint
        };
      }
      traceDeliverySave('API request starting', { method: editingChallan ? 'PUT' : 'POST', endpoint: editingChallan ? `/api/delivery-challans/${editingChallan.reference}` : '/api/delivery-challans' });
      const saved = editingChallan
        ? await updateDeliveryChallan(editingChallan.reference, payload, editingChallan.version)
        : await createDeliveryChallan(payload, createTokenRef.current.token);
      const savedRecord = saved?.record;
      if (!savedRecord?.reference || !savedRecord?.payload) throw new Error('The API reported success but did not return the saved Delivery Challan record. Your form data is still here; retry or refresh the register before submitting again.');
      traceDeliverySave('API response accepted', { status: saved.duplicate ? 200 : 201, reference: savedRecord.reference, duplicate: Boolean(saved.duplicate) });

      createTokenRef.current = { token: '', fingerprint: '' };
      setEditingChallan(null);
      setDispatchRequestRepeat(false);
      setHistory((previous) => [savedRecord, ...previous.filter((entry) => entry.reference !== savedRecord.reference)]);
      setSelectedDC(savedRecord.payload);
      setMode('view');
      setDispatchError('');
      setSaveError('');
      setSaveErrors({});
      traceDeliverySave('saved challan view opened', { reference: savedRecord.reference });

      traceDeliverySave('register refresh started');
      listDeliveryChallans()
        .then((records) => {
          setHistory(records);
          traceDeliverySave('register refresh completed', { count: records.length });
        })
        .catch((refreshError) => {
          console.error('[Delivery Challan] Saved, but register refresh failed', refreshError);
          setHistoryError(`Delivery Challan ${savedRecord.reference} was saved, but the register could not refresh: ${refreshError.message}`);
        });
      pullRecordsFromServer().catch((syncError) => console.error('[Delivery Challan] Saved, but background sync failed', syncError));
      if (dispatchRequestId) {
        refreshProductionDispatchRequests()
          .then(setDispatchRequests)
          .catch((refreshError) => setDispatchError(`Delivery Challan ${savedRecord.reference} was saved, but dispatch requests could not refresh: ${refreshError.message}`));
      }
    } catch (error) {
      traceDeliverySave('save failed', { message: error?.message || String(error), status: error?.status });
      console.error('[Delivery Challan] Save flow failed', error);
      setSaveError(error.message || 'Failed to save Delivery Challan.');
    } finally {
      savingDCRef.current = false;
      setSavingDC(false);
      traceDeliverySave('submit handler finished');
    }
  };

  const handleConfirmDispatch = async(dc) => {
    const dcNumber = dc?.dcDetails?.dcNumber;
    const requestId = dc?.dispatchRequestId || dc?.dcDetails?.dispatchRequestId;
    if (!requestId || dc?.dcDetails?.challanStatus !== 'Challan Created') return;
    const dispatchedPayload = { ...dc, dcDetails: { ...dc.dcDetails, challanStatus: 'Dispatched' } };
    try {
      const currentEntry = history.find((entry) => entry.reference === dcNumber);
      if (!currentEntry) throw new Error('Delivery Challan is no longer available in the server list. Refresh and retry.');
      const updated = await confirmDeliveryChallanDispatch(dcNumber, currentEntry.version);
      const nextHistory = history.map((entry) => entry.reference === dcNumber ? updated.record : entry);
      setHistory(nextHistory);
      pullRecordsFromServer().catch(() => {});
      setSelectedDC(dispatchedPayload);
      setDispatchRequests(await refreshProductionDispatchRequests());
      alert('Dispatch confirmed successfully.');
    } catch (error) {
      console.error('Failed to confirm production dispatch', error);
      alert(error.message || 'Could not confirm dispatch.');
    }
  };

  const handleConvertToInvoice = (dc) => {
    navigate('/customer-invoice', {
      state: {
        fromDeliveryChallan: true,
        deliveryChallan: dc
      }
    });
  };

  const handlePrintPDF = () => {
    window.print();
  };

  const handleDownloadPDF = async () => {
    if (!selectedDC) return;
    try {
      const pdfPayload = {
        ...selectedDC,
        documentTitle: 'Delivery Challan',
        forTitle: 'Consignee / Deliver To:',
        detailsTitle: 'Dispatch Details:',
        documentDetails: [
          { label: 'Challan No', value: selectedDC.dcDetails?.dcNumber || '-' },
          { label: 'DC Date', value: selectedDC.dcDetails?.dcDate || '-' },
          { label: 'SO Ref', value: selectedDC.dcDetails?.salesOrderRef || '-' },
          { label: 'Vehicle No', value: selectedDC.dcDetails?.vehicleNumber || '-' },
          { label: 'Transporter', value: selectedDC.dcDetails?.transporterName || '-' },
          { label: 'E-Way Bill', value: selectedDC.dcDetails?.ewayBillNumber || '-' },
          { label: 'Purpose', value: selectedDC.dcDetails?.purposeOfDispatch || 'Supply for Sale' }
        ],
        quotationDetails: {
          quotationNumber: selectedDC.dcDetails?.dcNumber,
          quotationDate: selectedDC.dcDetails?.dcDate,
          placeOfSupply: selectedDC.customerDetails?.state || '',
          projectId: selectedDC.dcDetails?.projectId,
          termsAndConditions: selectedDC.dcDetails?.termsAndConditions,
          notes: selectedDC.dcDetails?.notes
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
              ? 'Create Delivery Challan'
              : mode === 'view'
              ? `Delivery Challan: ${selectedDC?.dcDetails?.dcNumber || ''}`
              : 'Delivery Challans'}
          </h1>
        </div>
        <div className="header-actions no-print">
          <img className="page-header-logo" src={logoUrl} alt={`${brandName} logo`} />
          {mode !== 'list' ? (
            <button className="button-secondary" onClick={() => setMode('list')}>
              Back to Challans
            </button>
          ) : (
            <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="button-primary"
              onClick={() => {
                setDcDetails(normalizeDCDetails({
                  dcNumber: generateDCNumber(),
                  dcDate: new Date().toISOString().slice(0, 10),
                  dispatchDate: new Date().toISOString().slice(0, 10),
                  salesOrderRef: '',
                  customerPoRef: '',
                  projectId: '',
                  purposeOfDispatch: 'Supply for Sale',
                  transporterName: '',
                  vehicleNumber: '',
                  lrNumber: '',
                  ewayBillNumber: '',
                  deliveryLocation: '',
                  challanStatus: 'Dispatched',
                  discount: '',
                  currency: 'INR',
                  exchangeRate: '',
                  rateDate: '',
                  taxMode: 'intra',
                  notes: '',
                  termsAndConditions:
                    '1. Goods received in good order and condition as per specifications.\n' +
                    '2. Discrepancies if any must be notified within 24 hours of receipt.\n' +
                    '3. This is an official dispatch delivery document.'
                }));
                setItems([{ ...emptyItem }]);
                setEditingChallan(null);
                setMode('create');
              }}
            >
              + Create Delivery Challan
            </button></div>
          )}
        </div>
      </div>

      {(mode !== 'list' || selectedDC?.dcDetails?.projectId || dcDetails?.projectId) && (
        <WorkflowNavigator
          projectId={selectedDC?.dcDetails?.projectId || dcDetails?.projectId}
          currentStage="deliveryChallan"
          sourceDocument={selectedDC || null}
        />
      )}

      <div className="content-block">
        {mode === 'list' && (
          <>
            <div className="form-section" style={{ marginBottom: '22px', border: pendingDispatchCount ? '2px solid #f59e0b' : undefined }}>
              <div className="block-header">
                <h2>Production Dispatch Requests <span className="badge" style={{ marginLeft: 8, background: pendingDispatchCount ? '#fef3c7' : '#e2e8f0', color: pendingDispatchCount ? '#92400e' : '#475569' }}>{pendingDispatchCount} pending</span></h2>
              </div>
      {dispatchError && <div role="alert" className="alert alert-error">{dispatchError}</div>}
              <div className="history-table-wrapper">
                <table className="history-table">
                  <thead><tr>
                    <th>Job Card No</th><th>Project ID</th><th>Sales Order No</th><th>Customer Name</th>
                    <th>Part / Component</th><th>Drawing Number</th><th>Production Quantity</th><th>QC Status</th>
                    <th>Dispatch Requested By</th><th>Dispatch Request Date</th><th>Status</th><th>Action</th>
                  </tr></thead>
                  <tbody>
                    {dispatchRequests.length ? dispatchRequests.map((request) => (
                      <tr key={request.id} style={request.status === 'Pending' ? { background: '#fffbeb', fontWeight: 600 } : undefined}>
                        {(() => {
                          const linkedNumber = request.linkedChallanNumber || request.currentChallanNumber || request.challanNumber;
                          const linkedRecord = history.find((entry) => entry.reference === linkedNumber);
                          return <>
                        <td>{request.jobCardNumber}</td><td>{request.projectId}</td><td>{request.salesOrderNo}</td><td>{request.customerName}</td>
                        <td>{request.partName}</td><td>{request.drawingNumber || '-'}</td><td>{request.productionQuantity}</td><td>{request.qcStatus}</td>
                        <td>{request.dispatchRequestedBy}</td><td>{new Date(request.requestedAt).toLocaleString()}</td>
                        <td>{request.status}{linkedNumber && <div style={{ fontSize: 12, marginTop: 4 }}>DC: {linkedNumber}</div>}</td>
                        <td>{linkedNumber && linkedRecord
                          ? <button type="button" className="button-small" onClick={() => { setSelectedDC(linkedRecord.payload); setMode('view'); }}>View Delivery Challan</button>
                          : <button type="button" className="button-small" onClick={() => setSelectedDispatchRequest(request)}>View Details</button>}</td>
                          </>;
                        })()}
                      </tr>
                    )) : <tr><td colSpan="12" className="no-history-row">No Production dispatch requests have been received.</td></tr>}
                  </tbody>
                </table>
              </div>
              {selectedDispatchRequest && (
                <div style={{ marginTop: 16, padding: 16, background: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: 8 }}>
                  <div className="section-heading"><h3>Dispatch Request Details — {selectedDispatchRequest.jobCardNumber}</h3></div>
                  <p>Project: {selectedDispatchRequest.projectId} · Sales Order: {selectedDispatchRequest.salesOrderNo} · Customer: {selectedDispatchRequest.customerName}</p>
                  <p>Part: {selectedDispatchRequest.partName} · Drawing: {selectedDispatchRequest.drawingNumber || '-'} · Production quantity: {selectedDispatchRequest.productionQuantity} (reference only) · QC: {selectedDispatchRequest.qcStatus}</p>
                  <p>Requested by {selectedDispatchRequest.dispatchRequestedBy} on {new Date(selectedDispatchRequest.requestedAt).toLocaleString()} · Status: {selectedDispatchRequest.status}</p>
                  {(selectedDispatchRequest.linkedChallanNumber || selectedDispatchRequest.currentChallanNumber || selectedDispatchRequest.challanNumber) && (
                    <p>Delivery Challan: {selectedDispatchRequest.linkedChallanNumber || selectedDispatchRequest.currentChallanNumber || selectedDispatchRequest.challanNumber}</p>
                  )}
                  {canCreateFromDispatchRequest && selectedDispatchRequest.status === 'Pending' && !selectedDispatchRequest.challanNumber && !selectedDispatchRequest.currentChallanNumber && (
                    <button type="button" className="button-primary" onClick={() => beginDispatchRequestChallan(selectedDispatchRequest)}>Create Delivery Challan</button>
                  )}
                  {canCreateFromDispatchRequest && selectedDispatchRequest.status === 'Dispatched' && Boolean(selectedDispatchRequest.linkedChallanNumbers?.length || selectedDispatchRequest.challanNumber) && (
                    <button type="button" className="button-primary" onClick={() => beginDispatchRequestChallan(selectedDispatchRequest, true)}>Create Another Delivery Challan</button>
                  )}
                  {(selectedDispatchRequest.linkedChallanNumber || selectedDispatchRequest.currentChallanNumber || selectedDispatchRequest.challanNumber) && (() => {
                    const number = selectedDispatchRequest.linkedChallanNumber || selectedDispatchRequest.currentChallanNumber || selectedDispatchRequest.challanNumber;
                    const record = history.find((entry) => entry.reference === number);
                    return record ? <button type="button" className="button-secondary" onClick={() => { setSelectedDC(record.payload); setMode('view'); }}>View Delivery Challan</button> : null;
                  })()}
                </div>
              )}
            </div>
            <div className="block-header">
              <h2>Delivery Challan Records</h2>
            </div>
            {historyError && <div role="alert" className="alert alert-error">{historyError}</div>}
            <div className="history-table-wrapper">
              <table className="history-table">
                <thead>
                  <tr>
                    <th>DC Date</th>
                    <th>Challan No.</th>
                    <th>Sales Order Ref</th>
                    <th>Customer / Consignee</th>
                    <th>Transporter / Vehicle</th>
                    <th>Quantity</th>
                    <th>Status</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {history.length > 0 ? (
                    history.map((dc, idx) => (
                      <tr key={idx}>
                        <td>{dc.date}</td>
                        <td><strong>{dc.reference}</strong></td>
                        <td>{dc.salesOrderRef || '-'}</td>
                        <td>{dc.company}</td>
                        <td>{dc.vehicle || '-'}</td>
                        <td>{dc.totalQty || '-'}</td>
                        <td>
                          <span
                            style={{
                              padding: '4px 10px',
                              borderRadius: '20px',
                              fontSize: '12px',
                              fontWeight: '600',
                              background:
                                dc.status === 'Delivered'
                                  ? '#dcfce7'
                                  : dc.status === 'In Transit'
                                  ? '#fef3c7'
                                  : '#e0e7ff',
                              color:
                                dc.status === 'Delivered'
                                  ? '#166534'
                                  : dc.status === 'In Transit'
                                  ? '#92400e'
                                  : '#3730a3'
                            }}
                          >
                            {dc.status}
                          </span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: '6px' }}>
                            <button
                              className="button-small"
                              onClick={() => {
                                setSelectedDC(dc.payload);
                                setMode('view');
                              }}
                            >
                              View / Print
                            </button>
                            {!dc.payload?.dispatchRequestId && <button
                              className="button-small"
                              onClick={() => {
                                const p = dc.payload;
                                setDcDetails(normalizeDCDetails(p.dcDetails));
                                setCustomerDetails(normalizeCustomerDetails(p.customerDetails));
                                setCompanyDetails(p.companyDetails);
                                setItems(Array.isArray(p.items) && p.items.length ? p.items.map(normalizeChallanItem) : [normalizeChallanItem()]);
                                setEditingChallan(dc);
                                setMode('create');
                              }}
                            >
                              Edit
                            </button>}
                            {isAdmin() && <DeleteIconButton type="button" className="button-small" style={{ color: '#b91c1c' }} onClick={async () => {
                              if (!window.confirm(`Move Delivery Challan ${dc.reference} to the Recycle Bin?`)) return;
                              try {
                                await deleteDeliveryChallan(dc.reference, dc.version, 'Admin deletion');
                                setHistory(await listDeliveryChallans());
                                setDispatchRequests(await refreshProductionDispatchRequests());
                              }
                              catch (error) { setHistoryError(`Delete was not confirmed: ${error.message}`); }
                            }} />}
                            <button
                              className="button-small"
                              style={{ color: '#86198f', borderColor: '#f5d0fe' }}
                              onClick={() => handleConvertToInvoice(dc.payload)}
                            >
                              Invoice
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan="8" className="no-history-row">
                        No Delivery Challans generated yet. Click "+ Create Delivery Challan".
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}

        {mode === 'create' && (
          <form noValidate className="quotation-form" onSubmit={async (event) => {
            traceDeliverySave('form submit event', { defaultPrevented: event.defaultPrevented, nativeValid: event.currentTarget.checkValidity() });
            await handleSaveDC(event);
          }}>
            {(saveError || Object.keys(saveErrors).length > 0) && (
              <div role="alert" className="alert alert-error" style={{ marginBottom: 14 }}>
                {saveError && <div>{saveError}</div>}
                {Object.entries(saveErrors).map(([field, message]) => <div key={field}><strong>{({ dcNumber: 'Challan number', dcDate: 'Challan date', storeType: 'Store type', customer: 'Customer', invoice: 'Invoice', items: 'Items' })[field]}:</strong> {message}</div>)}
              </div>
            )}
            <div className="form-section">
              <div className="section-heading">
                <h3>Delivery Challan Details</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Challan Number</label>
                  <input
                    type="text"
                    value={dcDetails.dcNumber ?? ''}
                    aria-invalid={Boolean(saveErrors.dcNumber)}
                    onChange={(e) => setDcDetails({ ...dcDetails, dcNumber: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Challan Date</label>
                  <input
                    type="date"
                    value={dcDetails.dcDate ?? ''}
                    aria-invalid={Boolean(saveErrors.dcDate)}
                    onChange={(e) => setDcDetails({ ...dcDetails, dcDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Store Type</label>
                  <select
                    value={storeType}
                    aria-invalid={Boolean(saveErrors.storeType)}
                    onChange={(e) => setStoreType(e.target.value)}
                  >
                    <option value="regular">Regular Store</option>
                    <option value="project">Project PO Store</option>
                    <option value="consumables">Consumables Store</option>
                  </select>
                  {storeTypeError && <div role="alert" className="alert alert-error">{storeTypeError}</div>}
                </div>
                <div className="field-group">
                  <label>Link to Sales Order (Optional)</label>
                  <select
                    value={dcDetails.salesOrderRef ?? ''}
                    onChange={(e) => handleSelectSalesOrder(e.target.value)}
                    disabled={Boolean(dcDetails.dispatchRequestId)}
                  >
                    <option value="">{salesOrderPlaceholder}</option>
                    {eligibleSalesOrders.map((so) => {
                      const reference = getDeliveryChallanSalesOrderReference(so);
                      return (
                        <option key={reference} value={reference}>
                          {reference} - {so.company} ({so.total})
                        </option>
                      );
                    })}
                  </select>
                  {salesOrderError && <div role="alert" className="alert alert-error">{salesOrderError}</div>}
                  {!salesOrderError && !salesOrdersLoading && eligibleSalesOrders.length === 0 && (
                    <div role="status" className="muted-text">{salesOrderPlaceholder}</div>
                  )}
                </div>
                <div className="field-group">
                  <label>Project ID (Master Auto-link)</label>
                  <ProjectIdAutocomplete
                    value={dcDetails.projectId || ''}
                    onChange={updateProjectId}
                    onSelectProject={(pid, fullData) => handleProjectLookup(pid, fullData)}
                    placeholder="Search or select Project ID (e.g. PE-2627-0001)..."
                    autoLinkMsg={projectAutoLinkMsg}
                    disabled={Boolean(dcDetails.dispatchRequestId)}
                  />
                </div>
                <div className="field-group">
                  <label>Invoice Number</label>
                  <input
                    type="text"
                    list="delivery-challan-customer-invoices"
                    value={dcDetails.invoiceNumberManual || (dcDetails.invoiceRef ? (customerInvoices.find((invoice) => invoice.reference === dcDetails.invoiceRef)?.payload?.invoiceDetails?.invoiceNumber || dcDetails.invoiceRef) : '')}
                    onChange={(event) => { setDcDetails((prev) => ({ ...prev, invoiceNumberManual: event.target.value })); applyInvoiceNumber(event.target.value); }}
                    onBlur={() => {
                      const value = String(dcDetails.invoiceNumberManual || '').trim();
                      if (!invoicesLoading && value && !findInvoiceByNumber(customerInvoices, value)) setInvoiceValidation(`Invoice ${value} is not available in saved Customer Invoices. The number was retained for manual use.`);
                    }}
                    placeholder="Search or enter invoice number"
                    aria-label="Invoice Number"
                    style={{ width: '100%' }}
                  />
                  <datalist id="delivery-challan-customer-invoices">
                    {customerInvoices.map((invoice) => {
                      const number = invoice.payload?.invoiceDetails?.invoiceNumber || invoice.invoiceNumber || invoice.reference;
                      return <option key={invoice.reference} value={number}>{invoice.company || invoice.payload?.customerDetails?.companyName || invoice.payload?.customerDetails?.customerName || ''}</option>;
                    })}
                  </datalist>
                  {invoicesLoading && <div role="status" className="muted-text" style={{ marginTop: 8 }}><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></div>}
                  {invoiceError && <div role="alert" className="alert alert-error" style={{ marginTop: 8 }}>{invoiceError}</div>}
                  {invoiceValidation && <div role="status" className="alert alert-warning" style={{ marginTop: 8 }}>{invoiceValidation}</div>}
                </div>                <div className="field-group">
                  <label>Dispatch Date</label>
                  <input
                    type="date"
                    value={dcDetails.dispatchDate ?? ''}
                    onChange={(e) => setDcDetails({ ...dcDetails, dispatchDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Purpose of Dispatch</label>
                  <select
                    value={dcDetails.purposeOfDispatch ?? ''}
                    onChange={(e) => setDcDetails({ ...dcDetails, purposeOfDispatch: e.target.value })}
                  >
                    <option value="Supply for Sale">Supply for Sale</option>
                    <option value="Job Work / Machining">Job Work / Machining</option>
                    <option value="Trial / Demo">Trial / Demo</option>
                    <option value="Returnable">Returnable</option>
                  </select>
                </div>
                <div className="field-group">
                  <label>Challan Status</label>
                  <select
                    value={dcDetails.challanStatus ?? ''}
                    onChange={(e) => setDcDetails({ ...dcDetails, challanStatus: e.target.value })}
                    disabled={Boolean(dcDetails.dispatchRequestId)}
                  >
                    {dcDetails.dispatchRequestId && <option value="Challan Created">Challan Created</option>}
                    <option value="Dispatched">Dispatched</option>
                    <option value="In Transit">In Transit</option>
                    <option value="Delivered">Delivered</option>
                    <option value="Returned">Returned</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Transportation & Vehicle Details</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Transporter Name</label>
                  <input
                    type="text"
                    placeholder="e.g. VRL Logistics / Self / Local Delivery"
                    value={dcDetails.transporterName ?? ''}
                    onChange={(e) => setDcDetails({ ...dcDetails, transporterName: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Vehicle Number</label>
                  <input
                    type="text"
                    placeholder="e.g. KA-04-AB-1234"
                    value={dcDetails.vehicleNumber ?? ''}
                    onChange={(e) => setDcDetails({ ...dcDetails, vehicleNumber: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>LR / Consignment No.</label>
                  <input
                    type="text"
                    placeholder="e.g. LR-89102"
                    value={dcDetails.lrNumber ?? ''}
                    onChange={(e) => setDcDetails({ ...dcDetails, lrNumber: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>E-Way Bill Number</label>
                  <input
                    type="text"
                    placeholder="e.g. 541098234120"
                    value={dcDetails.ewayBillNumber ?? ''}
                    onChange={(e) => setDcDetails({ ...dcDetails, ewayBillNumber: e.target.value })}
                  />
                </div>
                <div className="field-group full-width">
                  <label>Delivery / Destination Location</label>
                  <input
                    type="text"
                    placeholder="Customer Factory or Site Address"
                    value={dcDetails.deliveryLocation ?? ''}
                    onChange={(e) => setDcDetails({ ...dcDetails, deliveryLocation: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Customer / Consignee Information</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Customer Name *</label>
                  <input
                    type="text"
                    value={customerDetails.customerName ?? ''}
                    aria-invalid={Boolean(saveErrors.customer)}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, customerName: e.target.value })}
                    disabled={Boolean(dcDetails.dispatchRequestId)}
                  />
                </div>
                <div className="field-group">
                  <label>Company Name</label>
                  <input
                    type="text"
                    value={customerDetails.companyName ?? ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, companyName: e.target.value })}
                    disabled={Boolean(dcDetails.dispatchRequestId)}
                  />
                </div>
                <div className="field-group full-width">
                  <label>Shipping Address (Ship To)</label>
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
                    value={customerDetails.address ?? ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, address: e.target.value })}
                    placeholder="Invoice Ship To / delivery destination"
                  />
                </div>
                <div className="field-group full-width">
                  <label>Billing Address</label>
                  <textarea rows="2" value={customerDetails.billingAddress || ''} onChange={(e) => setCustomerDetails({ ...customerDetails, billingAddress: e.target.value })} placeholder="Invoice Bill To address" />
                </div>
                <div className="field-group">
                  <label>Shipping City</label>
                  <input value={customerDetails.city || ''} onChange={(e) => setCustomerDetails({ ...customerDetails, city: e.target.value })} />
                </div>
                <div className="field-group">
                  <label>Shipping State</label>
                  <input value={customerDetails.state || ''} onChange={(e) => setCustomerDetails({ ...customerDetails, state: e.target.value })} />
                </div>
                <div className="field-group">
                  <label>Shipping PIN Code</label>
                  <input value={customerDetails.pinCode || ''} onChange={(e) => setCustomerDetails({ ...customerDetails, pinCode: e.target.value })} />
                </div>
                <div className="field-group">
                  <label>Email</label>
                  <input type="email" value={customerDetails.email || ''} onChange={(e) => setCustomerDetails({ ...customerDetails, email: e.target.value })} />
                </div>
                <div className="field-group">
                  <label>Contact Number</label>
                  <input
                    type="text"
                    value={customerDetails.contactNumber ?? ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, contactNumber: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>GST Number</label>
                  <input
                    type="text"
                    value={customerDetails.gstNumber ?? ''}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, gstNumber: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Dispatched Items</h3>
              </div>
              <div className="item-table-wrapper delivery-challan-items-wrapper">
                <table className="item-table delivery-challan-items-table">
                  <colgroup>
                    <col style={{ width: '55px' }} />
                    <col style={{ width: '140px' }} />
                    <col style={{ width: '180px' }} />
                    <col style={{ width: '120px' }} />
                    <col style={{ width: '100px' }} />
                    <col style={{ width: '100px' }} />
                    <col style={{ width: '100px' }} />
                    <col style={{ width: '90px' }} />
                    <col style={{ width: '150px' }} />
                    <col style={{ width: '110px' }} />
                    <col style={{ width: '120px' }} />
                    <col style={{ width: '120px' }} />
                    <col style={{ width: '90px' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>SL.No</th>
                      <th>Item / Part No.</th>
                      <th>Item Description</th>
                      <th>Drawing No.</th>
                      <th>Lot No.</th>
                      <th>HSN/SAC</th>
                      <th>Invoice Qty</th>
                      <th>Unit</th>
                      <th>Previously Delivered Qty</th>
                      <th>Remaining Qty</th>
                      <th>Dispatch Qty</th>
                      <th>Amount</th>
                      <th className="action-column">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {computedItems.map((item, idx) => {
                      const rowQuantities = deliveryQuantityRow(item);
                      const invoiceQty = rowQuantities.invoiceQty;
                      const prevDelivered = rowQuantities.previouslyDeliveredQty;
                      const remaining = invoiceQty - prevDelivered;
                      const dispatchQty = rowQuantities.dispatchQty;
                      const gstPercent = Number(item.gst) || 0;
                      const unitPrice = Number(item.unitPrice) || 0;
                      const amount = calculateLineAmount(dispatchQty, unitPrice);
                      const gstAmount = calculateGSTAmount(amount, gstPercent);

                      return (
                        <tr key={idx} className="item-row">
                          <td style={{ textAlign: 'center', fontWeight: 'bold' }}>{idx + 1}</td>
                          <td>
                            <input
                              type="text"
                              value={item.itemPartNo || item.itemNo || ''}
                              onChange={(e) => handleFieldChange(idx, 'itemPartNo', e.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              value={item.itemDescription || item.itemName || ''}
                              onChange={(e) => handleFieldChange(idx, 'itemDescription', e.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              value={item.drawingNo || ''}
                              onChange={(e) => handleFieldChange(idx, 'drawingNo', e.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              value={item.lotNumber || ''}
                              onChange={(e) => handleFieldChange(idx, 'lotNumber', e.target.value)}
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
                              value={invoiceQty || ''}
                              readOnly
                            />
                          </td>
                          <td>
                            <AddableSelect value={item.unit || 'Nos'} onChange={(event) => handleFieldChange(idx, 'unit', event.target.value)} options={DEFAULT_UNITS} masterType="unit" title="Add Unit of Measurement" addLabel="+ Add New Unit" />
                          </td>
                          <td>
                            <input
                              type="number"
                              value={prevDelivered || ''}
                              readOnly
                            />
                          </td>
                          <td style={{ color: '#6b7280' }}>
                            {remaining}
                          </td>
                          <td>
                            <input
                              type="number"
                              value={dispatchQty || ''}
                              onChange={(e) => handleFieldChange(idx, 'quantity', e.target.value)}
                              min="0"
                              max={remaining || undefined}
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              readOnly
                              value={amount ? amount.toFixed(2) : '0.00'}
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
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={13}>
                        <button
                          type="button"
                          className="button-secondary button-small"
                          onClick={() => setItems([...items, { ...emptyItem, invoiceQuantity: 0, prevDeliveredQty: 0 }])}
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
                      value={dcDetails.discount ?? ''}
                      onChange={(e) => setDcDetails({ ...dcDetails, discount: e.target.value })}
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
                <h3>Terms & Dispatch Notes</h3>
              </div>
              <div className="field-group full-width">
                <label>Delivery Terms & Conditions</label>
                <textarea
                  rows="3"
                  value={dcDetails.termsAndConditions ?? ''}
                  onChange={(e) => setDcDetails({ ...dcDetails, termsAndConditions: e.target.value })}
                />
              </div>
              <div className="field-group full-width" style={{ marginTop: '16px' }}>
                <label>Dispatch / Packaging Remarks</label>
                <textarea
                  rows="2"
                  value={dcDetails.notes ?? ''}
                  onChange={(e) => setDcDetails({ ...dcDetails, notes: e.target.value })}
                />
              </div>
            </div>

            <div className="form-actions">
              <button type="button" className="button-secondary" onClick={() => setMode('list')}>
                Cancel
              </button>
              <button
                type="submit"
                className="button-primary"
                disabled={savingDC}
                onClick={() => traceDeliverySave('save button click', { disabled: savingDC, type: 'submit' })}
              >
                {(savingDC) && <ButtonLoader />}{savingDC ? 'Saving Delivery Challan' : 'Save & Generate Delivery Challan'}
              </button>
            </div>
          </form>
        )}

        {mode === 'view' && selectedDC && (
          <div>
            <div className="no-print" style={{ display: 'flex', gap: '10px', marginBottom: '20px', justifyContent: 'flex-end' }}>
              {selectedDC.dispatchRequestId && selectedDC.dcDetails?.challanStatus === 'Challan Created' && (
                <button className="button-primary" onClick={() => handleConfirmDispatch(selectedDC)}>
                  Confirm Actual Dispatch
                </button>
              )}
              <button className="button-primary" onClick={handlePrintPDF}>
                Print Delivery Challan
              </button>
              <button className="button-secondary" onClick={handleDownloadPDF}>
                Download PDF
              </button>
              {!selectedDC.dispatchRequestId && <button
                className="button-secondary"
                onClick={() => {
                  setDcDetails(normalizeDCDetails(selectedDC.dcDetails));
                  setCustomerDetails(normalizeCustomerDetails(selectedDC.customerDetails));
                  setCompanyDetails(selectedDC.companyDetails);
                  setItems(Array.isArray(selectedDC.items) && selectedDC.items.length ? selectedDC.items.map(normalizeChallanItem) : [normalizeChallanItem()]);
                  setMode('create');
                }}
              >
                Edit Challan
              </button>}
            </div>

            <div className="doc-page-container">
              <div className="quotation-doc-sheet printable delivery-challan-print-sheet">
                <h1 className="doc-main-title">DELIVERY CHALLAN</h1>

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
                    <div className="doc-box-header">Consignee / Deliver To:</div>
                    <div className="doc-box-body">
                      <div className="doc-customer-name">
                        {selectedDC.customerDetails?.companyName || selectedDC.customerDetails?.customerName || '-'}
                      </div>
                      {selectedDC.customerDetails?.address && (
                        <div className="doc-customer-address">{selectedDC.customerDetails.address}</div>
                      )}
                      <div className="doc-customer-inline">
                        {selectedDC.customerDetails?.contactNumber && (
                          <div>Contact: {selectedDC.customerDetails.contactNumber}</div>
                        )}
                        {selectedDC.customerDetails?.gstNumber && (
                          <div>GSTIN: {selectedDC.customerDetails.gstNumber}</div>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="doc-half-box doc-half-right">
                    <div className="doc-box-header">Dispatch Details:</div>
                    <div className="doc-box-body">
                      <div><strong>Challan No:</strong> {selectedDC.dcDetails?.dcNumber || '-'}</div>
                      <div><strong>DC Date:</strong> {selectedDC.dcDetails?.dcDate || '-'}</div>
                      <div>
                        <strong>Currency:</strong> {viewCurrency}
                        {isForeignCurrency(viewCurrency) && selectedDC.dcDetails?.exchangeRate
                          ? ` @ ${selectedDC.dcDetails.exchangeRate}`
                          : ''}
                      </div>
                      {isForeignCurrency(viewCurrency) && (
                        <div>
                          <strong>Value in INR:</strong>{' '}
                          {moneyPlain(
                            convertToINR(
                              selectedDC.totals?.grandTotal || 0,
                              viewCurrency,
                              selectedDC.dcDetails?.exchangeRate
                            ),
                            'INR'
                          )}
                        </div>
                      )}
                      <div><strong>Tax:</strong> {viewTaxLabel}</div>
                      {selectedDC.dcDetails?.salesOrderRef && (
                        <div><strong>SO Ref:</strong> {selectedDC.dcDetails.salesOrderRef}</div>
                      )}
                      {selectedDC.dcDetails?.vehicleNumber && (
                        <div><strong>Vehicle No:</strong> {selectedDC.dcDetails.vehicleNumber}</div>
                      )}
                      {selectedDC.dcDetails?.transporterName && (
                        <div><strong>Transporter:</strong> {selectedDC.dcDetails.transporterName}</div>
                      )}
                      {selectedDC.dcDetails?.ewayBillNumber && (
                        <div><strong>E-Way Bill:</strong> {selectedDC.dcDetails.ewayBillNumber}</div>
                      )}
                      <div><strong>Purpose:</strong> {selectedDC.dcDetails?.purposeOfDispatch || 'Supply for Sale'}</div>
                    </div>
                  </div>
                </div>

                {/* Items Table */}
                <table className="doc-items-table">
                  <thead>
                    <tr>
                      <th className="th-slno">SL.No</th>
                      <th className="th-drawing" style={{ textAlign: 'left' }}>Drawing No.</th>
                      <th className="th-part-number">Item / Part No.</th>
                      <th className="th-description">Item Description</th>
                      <th className="th-hsnSac">HSN/SAC</th>
                      <th className="th-quantity text-right">Dispatch Qty</th>
                      <th className="th-unit text-center">Unit</th>
                      <th className="th-unitPrice text-right">Rate</th>
                      <th className="th-gst text-right">GST%</th>
                      <th className="th-amount text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedDC.items?.map((item, idx) => (
                      <tr key={idx}>
                        <td className="text-center">{idx + 1}</td>
                        <td className="text-left">{item.drawingNo || '-'}</td>
                        <td className="text-left doc-part-number">{item.itemPartNo || item.itemCode || item.partNumber || item.partNo || '-'}</td>
                        <td className="text-left">
                          <div className="doc-item-title">{item.itemName || '-'}</div>
                        </td>
                        <td className="text-left">{item.hsnSac || '-'}</td>
                        <td className="text-right font-bold">{item.quantity || 0}</td>
                        <td className="text-center">{item.unit || 'Nos'}</td>
                        <td className="text-right">{Number(item.unitPrice || 0).toFixed(2)}</td>
                        <td className="text-right">{item.gst ? `${item.gst}%` : '0%'}</td>
                        <td className="text-right">{viewMoney(item.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="doc-total-row">
                      <td colSpan={5} className="font-bold text-left">Total Dispatched</td>
                      <td className="font-bold text-right">
                        {selectedDC.items?.reduce((acc, curr) => acc + (Number(curr.quantity) || 0), 0)}
                      </td>
                      <td></td>
                      <td></td>
                      <td className="font-bold text-right">
                        {viewMoney(selectedDC.totals?.totalGST)}
                      </td>
                      <td className="font-bold text-right">
                        {viewMoney(selectedDC.totals?.subtotal)}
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
                          {selectedDC.amountInWords || wordsFor(selectedDC?.totals?.grandTotal || 0, viewCurrency)}
                        </div>
                      </div>
                      <div className="doc-full-box" style={{ margin: 0, border: '1px solid #000', minHeight: '60px', flex: 'auto', boxSizing: 'border-box' }}>
                          <div className="doc-box-title">Notes</div>
                        <div className="doc-box-text" style={{ marginTop: '6px', wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}>
                          {selectedDC?.dcDetails?.notes || '-'}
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
                          {viewMoney(selectedDC.totals?.subtotal)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Taxable</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedDC.totals?.taxableAmount || selectedDC.totals?.subtotal)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1', background: '#f8fafc' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Tax rate</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {selectedDC.items?.find(i => Number(i.gst) > 0)?.gst ? `${selectedDC.items.find(i => Number(i.gst) > 0).gst}%` : (selectedDC.items?.[0]?.gst ? `${selectedDC.items[0].gst}%` : '0%')}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Tax Amount</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedDC.totals?.totalGST)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1.5px solid #0f172a', background: '#f8fafc' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Other</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedDC.totals?.otherCharges)}
                        </td>
                      </tr>
                      <tr style={{ background: '#e2e8f0', fontWeight: 'bold' }}>
                        <td style={{ padding: '6px 10px', borderRight: '1.5px solid #0f172a', fontSize: '12.5px', color: '#0f172a' }}>TOTAL</td>
                        <td style={{ padding: '6px 10px', textAlign: 'right', fontSize: '13px', color: '#0f172a' }}>
                          {viewMoney(selectedDC.totals?.grandTotal)}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                {/* Notes */}
                {selectedDC.dcDetails?.notes && (
                  <div className="doc-full-box">
                    <div className="doc-box-title">Dispatch Remarks:</div>
                    <div className="doc-box-text">{selectedDC.dcDetails.notes}</div>
                  </div>
                )}

                {/* Terms and Two Signatures (Receiver & Authorized Signatory) */}
                <div className="doc-bottom-split">
                  <div className="doc-terms-box">
                    <div className="doc-box-title">Receiver's Acknowledgment:</div>
                    <div className="doc-terms-list" style={{ marginBottom: '14px' }}>
                      <div className="doc-term-item">Received the above goods in sound condition and exact quantity.</div>
                    </div>
                    <div style={{ marginTop: '24px', borderTop: '1px dashed #94a3b8', paddingTop: '6px', fontSize: '11px', color: '#475569', fontWeight: 'bold' }}>
                      Receiver's Signature & Stamp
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
                  <span>Page 1 of 1</span>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default DeliveryChallanPage;


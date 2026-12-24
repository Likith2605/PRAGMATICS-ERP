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
import { pushNotification, appendAuditLog } from '../utils/storeService.js';
import { getSalesOrderMaterialStatus } from '../utils/workflowService.js';
import WorkflowNavigator from '../components/WorkflowNavigator.jsx';
import ProjectIdAutocomplete from '../components/ProjectIdAutocomplete.jsx';
import ReportRegister from '../components/ReportRegister.jsx';
import RecordSearchBar from '../components/RecordSearchBar.jsx';
import { filterSalesOrderHistory } from '../utils/historySearch.js';
import { createSalesOrder, deleteSalesOrder, getSalesOrder, listSalesOrders, updateSalesOrder } from '../services/salesOrderApi.js';
import { listQuotations } from '../services/quotationApi.js';
import { getCustomerPurchaseOrders } from '../services/customerPurchaseOrderApi.js';
import { isAdmin } from '../utils/auth.js';
import { normalizeCustomerDetails } from '../utils/customerDetails.js';
import { formatCustomerPhone } from '../../shared/customerPhone.js';
import CountryCodePhoneInput from '../components/CountryCodePhoneInput.jsx';
import {
  findEligibleCustomerPurchaseOrders,
  resolveCustomerPOSelection
} from '../utils/salesOrderCustomerPOs.js';
import { TableSkeletonRows } from '../components/loading/TableSkeleton.jsx';

const parseINR = (v) => Number(String(v || '').replace(/[^0-9.-]/g, '')) || 0;

const soValueINR = (row) => {
  const stored = Number(row?.amountINR);
  if (Number.isFinite(stored) && stored > 0) return stored;
  const payloadCurrency = row?.payload?.soDetails?.currency || row?.currency || 'INR';
  if (payloadCurrency !== 'INR') return Number(row?.payload?.amountINR) || 0;
  return parseINR(row?.total);
};

const soValueCell = (row) => {
  const currency = row?.payload?.soDetails?.currency || row?.currency || 'INR';
  if (currency !== 'INR') return `${row?.total || ''}`;
  return soValueINR(row).toLocaleString('en-IN', { maximumFractionDigits: 2 });
};

const generateSONumber = () => {
  const now = new Date();
  const year = now.getFullYear().toString().slice(-2);
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const serial = Math.floor(100 + Math.random() * 900);
  return `SO-${year}${month}${day}-${serial}`;
};

const emptyItem = {
  itemCode: '',
  partNumber: '',
  itemName: '',
  hsnSac: '',
  quantity: '',
  unit: 'Nos',
  unitPrice: '',
  gst: '18'
};

const SalesOrderPage = () => {
  const { logoUrl, companyName: brandName, company: brandCompany } = useCompanyBranding(defaultLogoUrl);
  const location = useLocation();
  const navigate = useNavigate();

  const [mode, setMode] = useState('list'); // 'list' | 'create' | 'view'
  const [history, setHistory] = useState([]);
  const [historySearch, setHistorySearch] = useState('');
  const [quotationList, setQuotationList] = useState([]);
  const [projectCustomerPOs, setProjectCustomerPOs] = useState([]);
  const [customerPOLookupMessage, setCustomerPOLookupMessage] = useState('');
  const [customerPOLookupError, setCustomerPOLookupError] = useState(false);
  const [customerPOLookupLoading, setCustomerPOLookupLoading] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [selectedOrderVersion, setSelectedOrderVersion] = useState(null);
  const [editingOrderVersion, setEditingOrderVersion] = useState(null);
  const createToken = useRef(globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`);
  const projectLookupRequest = useRef(0);
  const [loadError, setLoadError] = useState('');
  const [historyLoading, setHistoryLoading] = useState(true);
  const [reportTab, setReportTab] = useState('orders'); // 'orders' | 'open'

  // Form states
  const [soDetails, setSoDetails] = useState({
    soNumber: generateSONumber(),
    soDate: new Date().toISOString().slice(0, 10),
    deliveryDate: new Date(Date.now() + 15 * 86400000).toISOString().slice(0, 10),
    quotationRef: '',
    customerPoNumber: '',
    customerPoDate: '',
    projectId: '',
    placeOfSupply: '',
    orderStatus: 'Confirmed',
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

  const refreshSalesOrders = async () => {
    setHistoryLoading(true);
    try { setHistory(await listSalesOrders()); setLoadError(''); }
    catch (error) { setLoadError(`Could not load Sales Orders from PostgreSQL: ${error.message}`); }
    finally { setHistoryLoading(false); }
  };

  const applyQuotationSource = (quotation, soNumber) => {
    const q = quotation?.quotationDetails || {};
    setSoDetails((previous) => ({
      ...previous,
      soNumber: soNumber || previous.soNumber,
      quotationRef: q.quotationNumber || '',
      customerPoNumber: '',
      customerPoDate: '',
      projectId: q.projectId || '',
      placeOfSupply: q.placeOfSupply || '',
      discount: q.discount || '',
      currency: q.currency || 'INR',
      exchangeRate: q.exchangeRate ?? '',
      rateDate: q.rateDate || '',
      rateAtConversion: q.rateAtConversion ?? q.exchangeRate ?? '',
      taxMode: q.taxMode || 'intra',
      notes: q.notes || '',
      termsAndConditions: q.termsAndConditions || quotation?.termsAndConditions || ''
    }));
    if (quotation?.customerDetails) setCustomerDetails(normalizeCustomerDetails(quotation.customerDetails));
    if (quotation?.companyDetails) setCompanyDetails(quotation.companyDetails);
    if (quotation?.items?.length) setItems(quotation.items);
    setMode('create');
  };

  const applyCustomerPOSource = (customerPO, soNumber, linkedQuotationReference) => {
    const po = customerPO?.poDetails || {};
    const quotationReference = (linkedQuotationReference === undefined
      ? [po.quotationRef, customerPO?.quotationRef]
      .map((reference) => String(reference || '').trim())
      .find((reference) => reference && reference !== '-') || ''
      : linkedQuotationReference);
    setSoDetails((previous) => ({
      ...previous,
      soNumber: soNumber || previous.soNumber,
      deliveryDate: po.deliveryDueDate || previous.deliveryDate,
      quotationRef: quotationReference || '',
      customerPoNumber: po.customerPoNumber || customerPO?.reference || '',
      customerPoDate: po.customerPoDate || customerPO?.date || '',
      projectId: po.projectId || customerPO?.projectId || '',
      placeOfSupply: po.placeOfSupply || '',
      discount: po.discount || '',
      currency: po.currency || 'INR',
      exchangeRate: po.exchangeRate ?? '',
      rateDate: po.rateDate || '',
      rateAtConversion: po.rateAtConversion ?? po.exchangeRate ?? '',
      taxMode: po.taxMode || 'intra',
      notes: `Customer PO No: ${po.customerPoNumber || ''}${po.customerPoDate ? ` dated ${po.customerPoDate}` : ''}.${po.notes ? ` ${po.notes}` : ''}`,
      termsAndConditions: po.termsAndConditions || ''
    }));
    if (customerPO?.customerDetails) setCustomerDetails(normalizeCustomerDetails(customerPO.customerDetails));
    if (customerPO?.companyDetails) setCompanyDetails(customerPO.companyDetails);
    if (customerPO?.items?.length) setItems(customerPO.items);
    setMode('create');
  };

  const handleQuotationSourceChange = (reference) => {
    setSoDetails((previous) => ({ ...previous, quotationRef: reference }));
    const match = quotationList.find((entry) => String(entry.reference).trim().toLowerCase() === reference.trim().toLowerCase());
    if (match?.payload) applyQuotationSource(match.payload);
  };

  const handleCustomerPOSourceChange = (reference) => {
    const match = projectCustomerPOs.find((entry) => String(entry.reference).trim().toLowerCase() === reference.trim().toLowerCase());
    setSoDetails((previous) => ({
      ...previous,
      customerPoNumber: match?.reference || reference,
      ...(match ? {} : { customerPoDate: '', quotationRef: '' })
    }));
    if (match?.payload) {
      const selection = resolveCustomerPOSelection({
        customerPO: match,
        projectId: soDetails.projectId,
        quotations: quotationList
      });
      if (selection) applyCustomerPOSource(selection.customerPO, soDetails.soNumber, selection.quotationRef);
    }
  };

  useEffect(() => {
    let active = true;
    const load = () => { if (active) refreshSalesOrders(); };
    load();
    window.addEventListener('focus', load);
    return () => {
      active = false;
      window.removeEventListener('focus', load);
    };
  }, []);

  const filteredHistory = useMemo(
    () => filterSalesOrderHistory(history, historySearch),
    [history, historySearch]
  );

  useEffect(() => {
    let active = true;
    listQuotations().then((quotes) => {
      if (!active) return;
      setQuotationList(quotes);
    }).catch((error) => { if (active) setLoadError(`Could not load source documents from PostgreSQL: ${error.message}`); });
    return () => { active = false; };
  }, []);

  const [projectSummaryList, setProjectSummaryList] = useState([]);
  const [projectAutoLinkMsg, setProjectAutoLinkMsg] = useState('');

  useEffect(() => {
    setProjectSummaryList(getAllProjectsSummary());
  }, []);

  const handleProjectIdChange = (pid) => {
    const nextProjectId = String(pid || '');
    if (nextProjectId.trim().toLowerCase() !== String(soDetails.projectId || '').trim().toLowerCase()) {
      projectLookupRequest.current += 1;
      setProjectCustomerPOs([]);
      setCustomerPOLookupMessage('');
      setCustomerPOLookupError(false);
      setCustomerPOLookupLoading(false);
      setProjectAutoLinkMsg('');
      setSoDetails((previous) => ({
        ...previous,
        projectId: nextProjectId,
        customerPoNumber: '',
        customerPoDate: '',
        quotationRef: ''
      }));
    } else {
      setSoDetails((previous) => ({ ...previous, projectId: nextProjectId }));
    }
  };

  const handleProjectLookup = async (pid, directData, selectedProject) => {
    handleProjectIdChange(pid);
    const lookupId = ++projectLookupRequest.current;
    if (!pid || !pid.trim()) {
      setProjectAutoLinkMsg('');
      setProjectCustomerPOs([]);
      setCustomerPOLookupMessage('');
      setCustomerPOLookupError(false);
      setCustomerPOLookupLoading(false);
      return;
    }

    const data = directData || getFullProjectData(pid);
    const isHistoricalProject = Boolean(data?.isLegacy);
    setCustomerPOLookupLoading(true);
    setCustomerPOLookupError(false);
    setCustomerPOLookupMessage('');

    if (!isHistoricalProject && data && (data.customerDetails?.customerName || data.customerDetails?.companyName || (data.items && data.items.length > 0))) {
      if (data.customerDetails) {
        const sourceCustomerDetails = normalizeCustomerDetails(data.customerDetails);
        setCustomerDetails((prev) => ({
          ...prev,
          customerName: sourceCustomerDetails.customerName || prev.customerName,
          companyName: sourceCustomerDetails.companyName || prev.companyName,
          address: sourceCustomerDetails.address || prev.address,
          contactNumber: sourceCustomerDetails.contactNumber || prev.contactNumber,
          countryCode: sourceCustomerDetails.countryCode || prev.countryCode,
          nationalNumber: sourceCustomerDetails.nationalNumber || prev.nationalNumber,
          countryIso: sourceCustomerDetails.countryIso || prev.countryIso,
          email: sourceCustomerDetails.email || prev.email,
          gstNumber: sourceCustomerDetails.gstNumber || prev.gstNumber,
          state: sourceCustomerDetails.state || prev.state
        }));
      }

      if (data.items && data.items.length > 0) {
        const isBlank = items.length === 1 && !items[0].itemName.trim();
        if (isBlank) {
          setItems(data.items);
        }
      }

      setProjectAutoLinkMsg(`✓ Linked to Project: ${pid} (${data.customerDetails?.companyName || data.customerDetails?.customerName || 'Matched'})`);
    } else {
      setProjectAutoLinkMsg('');
    }

    try {
      const [salesOrders, customerPurchaseOrders, quotations] = await Promise.all([
        listSalesOrders(),
        getCustomerPurchaseOrders(),
        listQuotations()
      ]);
      if (lookupId !== projectLookupRequest.current) return;

      const directoryCustomerDetails = {
        customerName: selectedProject?.customerName || data?.customerDetails?.customerName || '',
        companyName: selectedProject?.companyName || data?.customerDetails?.companyName || '',
        gstNumber: selectedProject?.gstin || data?.customerDetails?.gstNumber || data?.customerDetails?.gstin || '',
        customerCode: selectedProject?.customerCode || data?.customerDetails?.customerCode || ''
      };
      const hasDirectoryCustomer = directoryCustomerDetails.customerName || directoryCustomerDetails.companyName;
      const currentCustomerDetails = isHistoricalProject
        ? {}
        : hasDirectoryCustomer
          ? directoryCustomerDetails
          : { ...customerDetails, ...(data?.customerDetails || {}) };
      const matchingPOs = findEligibleCustomerPurchaseOrders({
        projectId: pid,
        currentCustomerDetails: normalizeCustomerDetails(currentCustomerDetails),
        salesOrders,
        customerPurchaseOrders
      });
      setQuotationList(quotations);
      setProjectCustomerPOs(matchingPOs);

      if (matchingPOs.length === 1) {
        const [customerPO] = matchingPOs;
        const selection = resolveCustomerPOSelection({
          customerPO,
          projectId: pid,
          quotations
        });
        if (selection) {
          applyCustomerPOSource(selection.customerPO, soDetails.soNumber, selection.quotationRef);
          setCustomerPOLookupMessage(`Customer PO ${selection.customerPoNumber} linked${selection.linkedQuotation ? ` with Quotation ${selection.linkedQuotation.reference}` : ''}.`);
        } else {
          setCustomerPOLookupMessage('The linked Customer PO record is missing its PO number.');
          setCustomerPOLookupError(true);
        }
      } else if (matchingPOs.length > 1) {
        setCustomerPOLookupMessage('Multiple matching Customer POs found. Select the applicable PO.');
      } else if (isHistoricalProject) {
        setProjectAutoLinkMsg('Historical archive record (Pre-ERP). Historical data is view-only and cannot be converted to a Sales Order.');
        setCustomerPOLookupMessage('Historical projects cannot be linked to an active Customer PO.');
        setCustomerPOLookupError(true);
      } else {
        setCustomerPOLookupMessage('No eligible Customer PO found for this Project ID and customer. You can continue without a Customer PO.');
      }
    } catch (error) {
      if (lookupId !== projectLookupRequest.current) return;
      setProjectCustomerPOs([]);
      setCustomerPOLookupMessage(`Customer PO lookup failed: ${error.message}`);
      setCustomerPOLookupError(true);
    } finally {
      if (lookupId === projectLookupRequest.current) setCustomerPOLookupLoading(false);
    }
  };

  // Handle incoming quotation conversion or edit
  useEffect(() => {
    if (location.state?.fromCustomerPO && location.state?.customerPO) {
      applyCustomerPOSource(location.state.customerPO, location.state.soNumber || generateSONumber());
    } else if (location.state?.fromQuotation && location.state?.quotation) {
      applyQuotationSource(location.state.quotation, location.state.soNumber || generateSONumber());
    } else if (location.state?.viewOrder) {
      getSalesOrder(location.state.viewOrder.soDetails?.soNumber || location.state.viewOrder.reference)
        .then((record) => { setSelectedOrder(record.payload); setSelectedOrderVersion(record.version); setMode('view'); })
        .catch((error) => setLoadError(`Could not load Sales Order from PostgreSQL: ${error.message}`));
    }
  }, [location.state]);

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

  const currencyCode = soDetails.currency || 'INR';
  const taxMode = soDetails.taxMode || 'intra';

  const totals = useMemo(
    () => calculateTotals(computedItems, soDetails.discount, taxMode),
    [computedItems, soDetails.discount, taxMode]
  );
  const amountInWords = useMemo(() => wordsFor(totals.grandTotal, currencyCode), [totals.grandTotal, currencyCode]);
  const totalINR = convertToINR(totals.grandTotal, currencyCode, soDetails.exchangeRate);

  const viewCurrency = selectedOrder?.soDetails?.currency || 'INR';
  const viewTaxMode = selectedOrder?.soDetails?.taxMode || 'intra';
  const viewMoney = (value) => {
    const amount = Number(value || 0);
    if (isForeignCurrency(viewCurrency)) return `${viewCurrency} ${moneyPlain(amount, viewCurrency)}`;
    return amount.toFixed(2);
  };
  const viewWords = selectedOrder?.amountInWords || wordsFor(selectedOrder?.totals?.grandTotal || 0, viewCurrency);

  const handleFieldChange = (index, field, value) => {
    setItems((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      return next;
    });
  };

  const handleSaveOrder = async (e) => {
    e.preventDefault();
    if (!customerDetails.customerName.trim()) {
      alert('Please provide Customer Name.');
      return;
    }

    if (isForeignCurrency(currencyCode) && !(Number(soDetails.exchangeRate) > 0)) {
      alert(`Exchange rate (1 ${currencyCode} to INR) is required before saving a non-INR Sales Order.`);
      return;
    }

    const payload = {
      soDetails,
      customerDetails,
      companyDetails,
      items: computedItems,
      totals,
      amountInWords,
      amountINR: totalINR,
      currency: currencyCode
    };

    try {
      const saved = editingOrderVersion
        ? await updateSalesOrder(soDetails.soNumber, payload, editingOrderVersion)
        : await createSalesOrder(payload, createToken.current);
      const entry = saved.record;
      const isNew = !editingOrderVersion;
      setHistory((current) => [entry, ...current.filter((row) => row.reference !== entry.reference)]);
      setSelectedOrder(entry.payload);
      setSelectedOrderVersion(entry.version);
      setEditingOrderVersion(null);
      setMode('view');
      setLoadError('');

      if (isNew) {
        // Linked Quotation / Customer PO status and audit updates are committed
        // by the Sales Order API in the same PostgreSQL transaction.
        listQuotations()
          .then((quotes) => setQuotationList(quotes))
          .catch((error) => setLoadError(`Sales Order saved, but source refresh failed: ${error.message}`));
        appendAuditLog({
          action: 'SALES ORDER CREATED',
          reference: soDetails.soNumber,
          details: `Customer: ${customerDetails.companyName || customerDetails.customerName || '-'} | Materials: ${computedItems.length}`
        });
        pushNotification({
          title: 'New Sales Order — item requirement list needed',
          message: `Sales Order ${soDetails.soNumber} (${customerDetails.companyName || customerDetails.customerName || '-'}) has been submitted. Production to create the Required Item List and submit it to Store for stock review.`,
          type: 'info',
          reference: soDetails.soNumber,
          targetDept: 'Production Department',
          link: '/production/item-requirements'
        });
      }
    } catch (err) {
      setLoadError(`Sales Order was not saved in PostgreSQL: ${err.message}`);
    }
  };

  const handlePrintPDF = () => {
    window.print();
  };

  const handleDownloadPDF = async () => {
    if (!selectedOrder) return;
    try {
      const pdfPayload = {
        ...selectedOrder,
        documentTitle: 'Sales Order',
        forTitle: 'Customer Information:',
        detailsTitle: 'Sales Order Details:',
        documentDetails: [
          { label: 'SO No', value: selectedOrder.soDetails?.soNumber || '-' },
          { label: 'Date', value: selectedOrder.soDetails?.soDate || '-' },
          { label: 'Target Delivery', value: selectedOrder.soDetails?.deliveryDate || '-' },
          { label: 'Quotation Ref', value: selectedOrder.soDetails?.quotationRef || '-' },
          { label: 'Customer PO No.', value: selectedOrder.soDetails?.customerPoNumber || '-' },
          { label: 'Customer PO Date', value: selectedOrder.soDetails?.customerPoDate || '-' },
          { label: 'Project ID', value: selectedOrder.soDetails?.projectId || '-' },
          { label: 'Status', value: selectedOrder.soDetails?.orderStatus || 'Confirmed' }
        ],
        quotationDetails: {
          quotationNumber: selectedOrder.soDetails?.soNumber,
          quotationDate: selectedOrder.soDetails?.soDate,
          placeOfSupply: selectedOrder.customerDetails?.state || '',
          projectId: selectedOrder.soDetails?.projectId,
          termsAndConditions: selectedOrder.soDetails?.termsAndConditions,
          notes: selectedOrder.soDetails?.notes
        }
      };
      await generateQuotationPDF(pdfPayload);
    } catch {
      alert('Error generating PDF.');
    }
  };

  const handleSendToProduction = (so) => {
    navigate('/production', {
      state: {
        fromSalesOrder: true,
        salesOrder: so
      }
    });
  };

  const handleGenerateInvoice = (so) => {
    navigate('/customer-invoice', {
      state: {
        fromSalesOrder: true,
        salesOrder: so
      }
    });
  };

  /* Same connection as "Generate Tax Invoice" — opens the Export Invoice
     (Invoice cum Packing List) pre-filled from this Sales Order. */
  const handleGenerateExportInvoice = (so) => {
    navigate('/export-invoice', {
      state: {
        fromSalesOrder: true,
        salesOrder: so
      }
    });
  };

  const handlePurchaseRawMaterial = (so) => {
    navigate('/purchase-order', {
      state: {
        fromSalesOrder: true,
        salesOrder: so
      }
    });
  };

  return (
    <div className="page-section">
      <div className="page-header">
        <div>
          <h1>
            {mode === 'create'
              ? 'Create Sales Order'
              : mode === 'view'
              ? `Sales Order: ${selectedOrder?.soDetails?.soNumber || ''}`
              : 'Sales Orders'}
          </h1>
          {mode === 'list' && null}
        </div>
        <div className="header-actions no-print">
          <img className="page-header-logo" src={logoUrl} alt={`${brandName} logo`} />
          {mode !== 'list' ? (
            <button className="button-secondary" onClick={() => setMode('list')}>
              Back to Sales Orders
            </button>
          ) : (
            <button
              className="button-primary"
              onClick={() => {
                setSoDetails({
                  soNumber: generateSONumber(),
                  soDate: new Date().toISOString().slice(0, 10),
                  deliveryDate: new Date(Date.now() + 15 * 86400000).toISOString().slice(0, 10),
                  quotationRef: '',
                  customerPoNumber: '',
                  customerPoDate: '',
                  projectId: '',
                  placeOfSupply: '',
                  orderStatus: 'Confirmed',
                  discount: '',
                  currency: 'INR',
                  exchangeRate: '',
                  rateDate: '',
                  rateAtConversion: '',
                  taxMode: 'intra',
                  notes: '',
                  termsAndConditions: ''
                });
                projectLookupRequest.current += 1;
                setProjectCustomerPOs([]);
                setCustomerPOLookupMessage('');
                setCustomerPOLookupError(false);
                setCustomerPOLookupLoading(false);
                setProjectAutoLinkMsg('');
                setItems([{ ...emptyItem }]);
                setEditingOrderVersion(null);
                createToken.current = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
                setMode('create');
              }}
            >
              + Create Sales Order
            </button>
          )}
        </div>
      </div>

      {(mode !== 'list' || selectedOrder?.soDetails?.projectId || soDetails?.projectId) && (
        <WorkflowNavigator
          projectId={selectedOrder?.soDetails?.projectId || soDetails?.projectId}
          currentStage="salesOrder"
        />
      )}

      <div className="content-block">
        {loadError && <div role="alert" className="error-message">{loadError}</div>}
        {mode === 'list' && (
          <>
            <div className="tab-nav report-tabs">
              <button type="button" className={`tab-link ${reportTab === 'orders' ? 'active' : ''}`} onClick={() => setReportTab('orders')}>
                Sales Orders
              </button>
              <button type="button" className={`tab-link ${reportTab === 'open' ? 'active' : ''}`} onClick={() => setReportTab('open')}>
                Open SO Report
              </button>
            </div>

            {reportTab === 'orders' && (
            <>
            <div className="block-header">
              <h2>Sales Order History</h2>
            </div>
            <RecordSearchBar
              value={historySearch}
              onChange={setHistorySearch}
              placeholder="Search SO Number, Customer, Quotation Reference..."
              label="Search Sales Order history"
            />
            <div className="history-table-wrapper">
              <table className="history-table sales-order-history-table">
                <colgroup>
                  <col className="sales-order-history-date" />
                  <col className="sales-order-history-number" />
                  <col className="sales-order-history-quotation" />
                  <col className="sales-order-history-customer" />
                  <col className="sales-order-history-total" />
                  <col className="sales-order-history-action" />
                </colgroup>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>SO Number</th>
                    <th>Quotation Ref</th>
                    <th>Customer / Company</th>
                    <th>Total Amount</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {historyLoading ? (
                    <TableSkeletonRows columns={6} rows={6} />
                  ) : history.length === 0 ? (
                    <tr>
                      <td colSpan="6" className="no-history-row">No Sales Orders yet. Convert a Quotation or click "+ Create Sales Order".</td>
                    </tr>
                  ) : filteredHistory.length === 0 ? (
                    <tr>
                      <td colSpan="6" className="no-history-row">No Sales Orders match your search. Try another term or clear the search.</td>
                    </tr>
                  ) : (
                    filteredHistory.map((so, idx) => (
                      <tr key={idx}>
                        <td>{so.date}</td>
                        <td><strong>{so.reference}</strong></td>
                        <td>{so.quotationRef || '-'}</td>
                        <td>{so.company}</td>
                        <td>{so.total}</td>
                        <td>
                          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                            <button
                              className="button-small"
                              onClick={() => {
                                setSelectedOrder(so.payload);
                                setSelectedOrderVersion(so.version);
                                setMode('view');
                              }}
                            >
                              View
                            </button>
                            <select
                              className="action-select"
                              defaultValue=""
                              onChange={(e) => {
                                const act = e.target.value;
                                if (act === 'edit') {
                                  const p = so.payload;
                                  setSoDetails(p.soDetails);
                                  setCustomerDetails(normalizeCustomerDetails(p.customerDetails));
                                  setCompanyDetails(p.companyDetails);
                                  setItems(p.items);
                                  setEditingOrderVersion(so.version);
                                  setMode('create');
                                } else if (act === 'production') {
                                  handleSendToProduction(so.payload);
                                } else if (act === 'invoice') {
                                  handleGenerateInvoice(so.payload);
                                } else if (act === 'export_invoice') {
                                  handleGenerateExportInvoice(so.payload);
                                } else if (act === 'po') {
                                  handlePurchaseRawMaterial(so.payload);
                                } else if (act === 'delete') {
                                  if (isAdmin() && window.confirm(`Move Sales Order ${so.reference} to the Recycle Bin?`)) {
                                    deleteSalesOrder(so.reference, so.version, 'Admin soft-deleted Sales Order')
                                      .then(() => setHistory((current) => current.filter((row) => row.reference !== so.reference)))
                                      .catch((error) => setLoadError(`Sales Order was not deleted: ${error.message}`));
                                  }
                                }
                                e.target.value = '';
                              }}
                            >
                              <option value="" disabled>Workflow Actions</option>
                              <option value="production">Send to Production</option>
                              <option value="invoice">Generate Tax Invoice</option>
                              <option value="export_invoice">🌐 Generate Export Invoice</option>
                              <option value="po">Buy Raw Materials (PO)</option>
                              <option value="edit">Edit Order</option>
                              {isAdmin() && <option value="delete">Delete Order</option>}
                            </select>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            </>
            )}

            {reportTab === 'open' && (
              <ReportRegister
                title="Open SO Report"
                subTitle="Sales orders not yet fully dispatched / closed"
                filename={`Open-SO-${new Date().toISOString().slice(0, 10)}`}
                dateField="date"
                columns={[
                  { key: 'date', label: 'SO Date' },
                  { key: 'reference', label: 'SO No' },
                  { key: 'quotationRef', label: 'Quotation Ref', render: (r) => r.quotationRef || '-' },
                  { key: 'company', label: 'Customer / Company' },
                  { key: 'amount', label: 'Order Value (INR)', align: 'right', render: soValueCell },
                  { key: 'status', label: 'Order Status' }
                ]}
                rows={history.filter((r) => !['Dispatched', 'Closed'].includes(r.status))}
                totals={[
                  { colKey: 'amount', render: (rs) => rs.reduce((a, r) => a + soValueINR(r), 0) }
                ]}
              />
            )}
          </>
        )}

        {mode === 'create' && (
          <form className="quotation-form" onSubmit={handleSaveOrder}>
            <div className="form-section">
              <div className="section-heading">
                <h3>Sales Order Meta Details</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Project ID (Master Auto-link)</label>
                  <ProjectIdAutocomplete
                    value={soDetails.projectId}
                    onChange={handleProjectIdChange}
                    onSelectProject={(pid, fullData, project) => handleProjectLookup(pid, fullData, project)}
                    placeholder="Search or select Project ID (e.g. PE-2627-0001)..."
                    autoLinkMsg={projectAutoLinkMsg}
                  />
                </div>
                <div className="field-group">
                  <label>Sales Order No.</label>
                  <input
                    type="text"
                    value={soDetails.soNumber}
                    onChange={(e) => setSoDetails({ ...soDetails, soNumber: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Customer PO No.</label>
                  <input
                    type="text"
                    value={soDetails.customerPoNumber}
                    placeholder="Select or enter Customer PO No."
                    list="sales-order-customer-po-options"
                    onChange={(e) => handleCustomerPOSourceChange(e.target.value)}
                  />
                  <datalist id="sales-order-customer-po-options">
                    {projectCustomerPOs.map((customerPO) => <option key={customerPO.reference} value={customerPO.reference}>{customerPO.company || ''}</option>)}
                  </datalist>
                  {customerPOLookupMessage && (
                    <div
                      role={customerPOLookupError ? 'alert' : 'status'}
                      aria-live="polite"
                      style={{
                        marginTop: '4px',
                        color: customerPOLookupError ? '#b91c1c' : '#475569',
                        fontSize: '12px'
                      }}
                    >
                      {customerPOLookupLoading ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : customerPOLookupMessage}
                    </div>
                  )}
                </div>
                <div className="field-group">
                  <label>Quotation Ref</label>
                  <input
                    type="text"
                    value={soDetails.quotationRef}
                    placeholder="e.g. QT-260829-101"
                    list="sales-order-quotation-options"
                    onChange={(e) => handleQuotationSourceChange(e.target.value)}
                  />
                  <datalist id="sales-order-quotation-options">
                    {quotationList.map((quotation) => <option key={quotation.reference} value={quotation.reference}>{quotation.company || ''}</option>)}
                  </datalist>
                </div>
                <div className="field-group">
                  <label>Customer PO Date</label>
                  <input
                    type="date"
                    value={soDetails.customerPoDate}
                    onChange={(e) => setSoDetails({ ...soDetails, customerPoDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Order Date</label>
                  <input
                    type="date"
                    value={soDetails.soDate}
                    onChange={(e) => setSoDetails({ ...soDetails, soDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Target Delivery Date</label>
                  <input
                    type="date"
                    value={soDetails.deliveryDate}
                    onChange={(e) => setSoDetails({ ...soDetails, deliveryDate: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label>Order Status</label>
                  <select
                    value={soDetails.orderStatus}
                    onChange={(e) => setSoDetails({ ...soDetails, orderStatus: e.target.value })}
                  >
                    <option value="Confirmed">Confirmed</option>
                    <option value="In Production">In Production</option>
                    <option value="Ready for Dispatch">Ready for Dispatch</option>
                    <option value="Dispatched">Dispatched</option>
                    <option value="Closed">Closed</option>
                  </select>
                </div>
                <div className="field-group">
                  <label>Currency</label>
                  <select
                    value={currencyCode}
                    onChange={(e) => setSoDetails({ ...soDetails, currency: e.target.value })}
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
                      value={soDetails.exchangeRate}
                      onChange={(e) => setSoDetails({ ...soDetails, exchangeRate: e.target.value })}
                      placeholder="e.g. 83.4500"
                    />
                  </div>
                )}
                <div className="field-group">
                  <label>Tax Treatment</label>
                  <select
                    value={taxMode}
                    onChange={(e) => setSoDetails({ ...soDetails, taxMode: e.target.value })}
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
                <h3>Customer Details</h3>
              </div>
              <div className="section-grid">
                <div className="field-group">
                  <label>Customer Name *</label>
                  <input
                    type="text"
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
                <div className="field-group full-width">
                  <label>Address</label>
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
                    value={customerDetails.address}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, address: e.target.value })}
                    placeholder="Complete company / plant delivery address"
                  />
                </div>
                <div className="field-group">
                  <label>Contact Number</label>
                  <CountryCodePhoneInput value={customerDetails} onChange={(phone) => setCustomerDetails((current) => ({ ...current, ...phone, contactNumber: formatCustomerPhone(phone) }))} idPrefix="sales-order-customer-phone" />
                </div>
                <div className="field-group">
                  <label>GST Number</label>
                  <input
                    type="text"
                    value={customerDetails.gstNumber}
                    onChange={(e) => setCustomerDetails({ ...customerDetails, gstNumber: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div className="form-section">
              <div className="section-heading">
                <h3>Ordered Items</h3>
              </div>
              <div className="item-table-wrapper">
                <table className="item-table">
                  <thead>
                    <tr>
                      <th style={{ width: '40px' }}>SL.No</th>
                      <th style={{ width: '140px' }}>Item / Part No.</th>
                      <th style={{ width: '260px' }}>Item Description</th>
                      <th style={{ width: '110px' }}>HSN/SAC</th>
                      <th style={{ width: '90px' }}>Qty</th>
                      <th style={{ width: '110px' }}>Unit</th>
                      <th style={{ width: '125px' }}>Price</th>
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
                            value={item.partNumber || item.drawingNo || ''}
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
                      <td colSpan={10}>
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
                      value={soDetails.discount}
                      onChange={(e) => setSoDetails({ ...soDetails, discount: e.target.value })}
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
                  value={soDetails.termsAndConditions}
                  onChange={(e) => setSoDetails({ ...soDetails, termsAndConditions: e.target.value })}
                />
              </div>
              <div className="field-group full-width" style={{ marginTop: '16px' }}>
                <label>Notes</label>
                <textarea
                  rows="2"
                  value={soDetails.notes}
                  onChange={(e) => setSoDetails({ ...soDetails, notes: e.target.value })}
                />
              </div>
            </div>

            <div className="form-actions">
              <button type="button" className="button-secondary" onClick={() => setMode('list')}>
                Cancel
              </button>
              <button type="submit" className="button-primary">
                Save Sales Order
              </button>
            </div>
          </form>
        )}

        {mode === 'view' && selectedOrder && (
          <div>
            <div className="no-print" style={{ display: 'flex', gap: '10px', marginBottom: '20px', justifyContent: 'flex-end' }}>
              <button className="button-primary" onClick={handlePrintPDF}>
                Print Order
              </button>
              <button className="button-secondary" onClick={handleDownloadPDF}>
                Download PDF
              </button>
              <button
                className="button-secondary"
                onClick={() => {
                  setSoDetails(selectedOrder.soDetails);
                  setCustomerDetails(normalizeCustomerDetails(selectedOrder.customerDetails));
                  setCompanyDetails(selectedOrder.companyDetails);
                  setItems(selectedOrder.items);
                  setEditingOrderVersion(selectedOrderVersion);
                  setMode('create');
                }}
              >
                Edit Order
              </button>
            </div>

            <div className="doc-page-container">
              <div className="quotation-doc-sheet printable">
                <h1 className="doc-main-title">Sales Order</h1>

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
                      {String(selectedOrder.customerDetails?.customerName || '').trim() && (
                        <div className="doc-customer-contact">
                          Kind Attn: {selectedOrder.customerDetails.customerName}
                        </div>
                      )}
                      <div className="doc-customer-name">
                        {selectedOrder.customerDetails?.companyName || selectedOrder.customerDetails?.customerName || '-'}
                      </div>
                      {selectedOrder.customerDetails?.address && (
                        <div className="doc-customer-address">{selectedOrder.customerDetails.address}</div>
                      )}
                      <div className="doc-customer-inline">
                        {formatCustomerPhone(selectedOrder.customerDetails) && (
                          <div>Contact: {formatCustomerPhone(selectedOrder.customerDetails)}</div>
                        )}
                        {selectedOrder.customerDetails?.gstNumber && (
                          <div>GSTIN: {selectedOrder.customerDetails.gstNumber}</div>
                        )}
                        {selectedOrder.customerDetails?.state && (
                          <div>State: {selectedOrder.customerDetails.state}</div>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="doc-half-box doc-half-right">
                    <div className="doc-box-header">Sales Order Details:</div>
                    <div className="doc-box-body">
                      <div><strong>SO No:</strong> {selectedOrder.soDetails?.soNumber || '-'}</div>
                      <div><strong>Date:</strong> {selectedOrder.soDetails?.soDate || '-'}</div>
                      {selectedOrder.soDetails?.deliveryDate && (
                        <div><strong>Target Delivery:</strong> {selectedOrder.soDetails.deliveryDate}</div>
                      )}
                      {selectedOrder.soDetails?.quotationRef && (
                        <div><strong>Quotation Ref:</strong> {selectedOrder.soDetails.quotationRef}</div>
                      )}
                      {selectedOrder.soDetails?.customerPoNumber && (
                        <div><strong>Customer PO No.:</strong> {selectedOrder.soDetails.customerPoNumber}</div>
                      )}
                      {selectedOrder.soDetails?.customerPoDate && (
                        <div><strong>Customer PO Date:</strong> {selectedOrder.soDetails.customerPoDate}</div>
                      )}
                      {selectedOrder.soDetails?.projectId && (
                        <div><strong>Project ID:</strong> {selectedOrder.soDetails.projectId}</div>
                      )}
                      <div><strong>Status:</strong> {selectedOrder.soDetails?.orderStatus || 'Confirmed'}</div>
                      <div>
                        <strong>Currency:</strong> {viewCurrency}
                        {isForeignCurrency(viewCurrency) && selectedOrder.soDetails?.exchangeRate
                          ? ` (1 ${viewCurrency} = ${selectedOrder.soDetails.exchangeRate} INR)`
                          : ''}
                      </div>
                      <div>
                        <strong>Tax:</strong>{' '}
                        {viewTaxMode === 'inter'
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
                  <thead>
                    <tr>
                      <th className="th-slno">SL.No</th>
                      <th style={{ textAlign: 'left', width: '130px' }}>Item / Part No.</th>
                      <th style={{ textAlign: 'left' }}>Item Description</th>
                      <th className="th-hsnSac">HSN/SAC</th>
                      <th className="th-quantity text-right">Qty</th>
                      <th className="th-unit text-center">Unit</th>
                      <th className="th-unitPrice text-right">Price</th>
                      <th className="th-gst text-right">GST%</th>
                      <th className="th-amount text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedOrder.items?.map((item, idx) => (
                      <tr key={idx}>
                        <td className="text-center">{idx + 1}</td>
                        <td className="text-left">{item.partNumber || item.drawingNo || '-'}</td>
                        <td className="text-left">
                          <div className="doc-item-title">{item.itemName || '-'}</div>
                        </td>
                        <td className="text-left">{item.hsnSac || '-'}</td>
                        <td className="text-right">{item.quantity || 0}</td>
                        <td className="text-center">{item.unit || 'Nos'}</td>
                        <td className="text-right">{viewMoney(item.unitPrice)}</td>
                        <td className="text-right">{item.gst ? `${item.gst}%` : '0%'}</td>
                        <td className="text-right">{viewMoney(item.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="doc-total-row">
                      <td colSpan={4} className="font-bold text-left">Total</td>
                      <td className="font-bold text-right">
                        {selectedOrder.items?.reduce((acc, curr) => acc + (Number(curr.quantity) || 0), 0)}
                      </td>
                      <td></td>
                      <td></td>
                      <td className="font-bold text-right">
                        {viewMoney(selectedOrder.totals?.totalGST)}
                      </td>
                      <td className="font-bold text-right">
                        {viewMoney(selectedOrder.totals?.subtotal)}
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
                          {selectedOrder?.soDetails?.notes || '-'}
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
                          {viewMoney(selectedOrder.totals?.subtotal)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Taxable</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedOrder.totals?.taxableAmount || selectedOrder.totals?.subtotal)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1', background: '#f8fafc' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Tax rate</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {selectedOrder.items?.find(i => Number(i.gst) > 0)?.gst ? `${selectedOrder.items.find(i => Number(i.gst) > 0).gst}%` : (selectedOrder.items?.[0]?.gst ? `${selectedOrder.items[0].gst}%` : '0%')}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1px solid #cbd5e1' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Tax Amount</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedOrder.totals?.totalGST)}
                        </td>
                      </tr>
                      <tr style={{ borderBottom: '1.5px solid #0f172a', background: '#f8fafc' }}>
                        <td style={{ padding: '5px 10px', fontWeight: '500', borderRight: '1px solid #cbd5e1' }}>Other</td>
                        <td style={{ padding: '5px 10px', textAlign: 'right' }}>
                          {viewMoney(selectedOrder.totals?.otherCharges)}
                        </td>
                      </tr>
                      <tr style={{ background: '#e2e8f0', fontWeight: 'bold' }}>
                        <td style={{ padding: '6px 10px', borderRight: '1.5px solid #0f172a', fontSize: '12.5px', color: '#0f172a' }}>TOTAL</td>
                        <td style={{ padding: '6px 10px', textAlign: 'right', fontSize: '13px', color: '#0f172a' }}>
                          {viewMoney(selectedOrder.totals?.grandTotal)}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                {/* Notes */}
                {selectedOrder.soDetails?.notes && (
                  <div className="doc-full-box">
                    <div className="doc-box-title">Notes:</div>
                    <div className="doc-box-text">{selectedOrder.soDetails.notes}</div>
                  </div>
                )}

                {/* Terms and Signatory */}
                <div className="doc-bottom-split">
                  <div className="doc-terms-box">
                    <div className="doc-box-title">Terms & Conditions:</div>
                    <div className="doc-terms-list">
                      {selectedOrder.soDetails?.termsAndConditions ? (
                        selectedOrder.soDetails.termsAndConditions.split(/\r?\n/).map((t, idx) => (
                          <div key={idx} className="doc-term-item">{t}</div>
                        ))
                      ) : (
                        <div className="doc-term-item">Standard delivery and order acceptance terms apply.</div>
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

export default SalesOrderPage;


import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { NEUTRAL_LOGO_DATA_URI as defaultLogoUrl } from '../utils/companyBranding.js';
import { useCompanyBranding } from '../utils/companyBranding.js';
import { generateExportInvoicePDF } from '../services/pdfGenerator.js';
import {
  getExportProfile,
  saveExportProfile,
  computeExportTotals,
  usdAmountInWords,
  buildExportInvoiceWorkbookRows,
  DEFAULT_DECLARATION
} from '../utils/exportInvoiceService.js';
import { downloadBackupWorkbook } from '../utils/backupWorkbook.js';
import { isAdmin } from '../utils/auth.js';
import { listExportInvoicesApi, getExportInvoiceApi, reserveExportInvoiceNumber, createExportInvoiceApi, updateExportInvoiceApi, cancelExportInvoiceApi } from '../services/exportInvoiceApi.js';
import { listSalesOrders } from '../services/salesOrderApi.js';
import { listCustomerInvoices } from '../services/customerInvoiceApi.js';
import { formatCustomerPhone } from '../../shared/customerPhone.js';
import { TableSkeletonRows } from '../components/loading/TableSkeleton.jsx';
import { CURRENCIES, getCurrency, isForeignCurrency } from '../utils/currency.js';
import {
  buildExportProjectOptions,
  findExportProjectOption,
  findCustomerInvoicesForProject,
  buildCustomerInvoiceChoices,
  buildExportFormFromCustomerInvoice,
  reapplyCustomerInvoiceConversion
} from '../utils/exportInvoiceCustomerInvoice.js';

const money = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(2) : '0.00');
const emptyItem = { packages: '', description: '', quantity: '', unit: '', rate: '' };

const blankForm = () => {
  const profile = getExportProfile();
  return {
    invoiceNumber: '',
    invoiceDate: new Date().toISOString().slice(0, 10),
    exporterRef: '',
    buyersOrderNo: '',
    buyersOrderDate: '',
    buyer: { name: '', address: '', contactPerson: '', contactNo: '' },
    shipToAddress: '',
    logistics: {
      preCarriage: '',
      placeOfReceipt: '',
      portOfLoading: '',
      finalDestination: '',
      vesselFlight: '',
      portOfDischarge: '',
      marksNumbers: '',
      containerNo: '',
      otherReferences: ''
    },
    countryOfOrigin: profile.countryOfOrigin,
    countryOfDestination: '',
    termsOfDelivery: profile.deliveryTerms,
    paymentTerms: profile.paymentTerms,
    netWeight: '',
    grossWeight: '',
    declaration: DEFAULT_DECLARATION,
    swiftCode: profile.swiftCode || '',
    currency: 'USD',
    exchangeRate: '',
    conversionDate: '',
    status: 'Draft',
    source: null,
    customerInvoiceSource: null,
    items: [{ ...emptyItem }]
  };
};

const payloadToForm = (payload) => ({
  invoiceNumber: payload.invoiceNumber || '',
  invoiceDate: payload.invoiceDate || '',
  exporterRef: payload.exporterRef || '',
  buyersOrderNo: payload.buyersOrderNo || '',
  buyersOrderDate: payload.buyersOrderDate || '',
  buyer: {
    name: payload.buyer?.name || '',
    address: payload.buyer?.address || '',
    contactPerson: payload.buyer?.contactPerson || '',
    contactNo: payload.buyer?.contactNo || ''
  },
  shipToAddress: payload.shipToAddress || '',
  logistics: {
    preCarriage: payload.logistics?.preCarriage || '',
    placeOfReceipt: payload.logistics?.placeOfReceipt || '',
    portOfLoading: payload.logistics?.portOfLoading || '',
    finalDestination: payload.logistics?.finalDestination || '',
    vesselFlight: payload.logistics?.vesselFlight || '',
    portOfDischarge: payload.logistics?.portOfDischarge || '',
    marksNumbers: payload.logistics?.marksNumbers || '',
    containerNo: payload.logistics?.containerNo || '',
    otherReferences: payload.logistics?.otherReferences || ''
  },
  countryOfOrigin: payload.countryOfOrigin || '',
  countryOfDestination: payload.countryOfDestination || '',
  termsOfDelivery: payload.termsOfDelivery || '',
  paymentTerms: payload.paymentTerms || '',
  netWeight: payload.netWeight || '',
  grossWeight: payload.grossWeight || '',
  declaration: payload.declaration || DEFAULT_DECLARATION,
  swiftCode: payload.bankDetails?.swiftCode || payload.swiftCode || '',
  currency: payload.currency || 'USD',
  exchangeRate: payload.exchangeRate ?? payload.invoiceDetails?.exchangeRate ?? '',
  conversionDate: payload.conversionDate || '',
  status: payload.status || 'Draft',
  source: payload.source || null,
  customerInvoiceSource: payload.customerInvoiceSource || null,
  items: (payload.items || []).map((it) => ({
    packages: it.packages || '',
    description: it.description || '',
    quantity: it.quantity ?? '',
    unit: it.unit || '',
    rate: it.rate ?? '',
    itemCode: it.itemCode || '',
    itemName: it.itemName || '',
    drawingNo: it.drawingNo || '',
    lotNumber: it.lotNumber || '',
    hsnSac: it.hsnSac || '',
    gstRate: it.gstRate ?? '',
    unitPriceINR: it.unitPriceINR ?? '',
    unitPriceConverted: it.unitPriceConverted ?? '',
    lineAmountINR: it.lineAmountINR ?? '',
    lineAmountConverted: it.lineAmountConverted ?? '',
    taxAmountINR: it.taxAmountINR ?? '',
    taxAmountConverted: it.taxAmountConverted ?? ''
  }))
});

const ExportInvoicePage = () => {
  const { logoUrl, companyName: brandName, company: brandCompany } = useCompanyBranding(defaultLogoUrl);
  const location = useLocation();
  const [mode, setMode] = useState('list'); // 'list' | 'create' | 'view'
  const [list, setList] = useState([]);
  const [selected, setSelected] = useState(null);
  const [editingRef, setEditingRef] = useState(null);
  const [profile, setProfile] = useState(() => getExportProfile());
  const [form, setForm] = useState(blankForm);
  const [versions, setVersions] = useState({});
  const [loadError, setLoadError] = useState('');
  const [listLoading, setListLoading] = useState(true);
  const [projectOptions, setProjectOptions] = useState([]);
  const [customerInvoices, setCustomerInvoices] = useState([]);
  const [projectId, setProjectId] = useState('');
  const [invoiceChoices, setInvoiceChoices] = useState([]);
  const [invoiceRef, setInvoiceRef] = useState('');
  const [sourceMessage, setSourceMessage] = useState('');
  const [sourceLoadError, setSourceLoadError] = useState('');
  const [conversionErrors, setConversionErrors] = useState([]);

  useEffect(() => {
    let active = true;
    listExportInvoicesApi().then((rows) => { if (active) { setList(rows); setVersions(Object.fromEntries(rows.map((row) => [row.reference, row.version]))); setLoadError(''); setListLoading(false); } })
      .catch((error) => { if (active) { setLoadError(`Could not load Export Invoices from PostgreSQL: ${error.message}`); setListLoading(false); } });
    return () => { active = false; };
  }, []);

  /* Project IDs and Customer Invoices stay PostgreSQL-backed; neither source
   * is copied into browser business storage. One failed lookup does not hide
   * the other, and does not block normal Export Invoice entry. */
  useEffect(() => {
    let active = true;
    Promise.allSettled([listSalesOrders(), listCustomerInvoices()]).then(([orders, invoices]) => {
      if (!active) return;
      setProjectOptions(orders.status === 'fulfilled' ? buildExportProjectOptions(orders.value) : []);
      setCustomerInvoices(invoices.status === 'fulfilled' ? invoices.value : []);
      const failures = [];
      if (orders.status === 'rejected') failures.push(`Sales Orders: ${orders.reason?.message || orders.reason}`);
      if (invoices.status === 'rejected') failures.push(`Customer Invoices: ${invoices.reason?.message || invoices.reason}`);
      if (failures.length) setSourceLoadError(`Could not load lookup data from PostgreSQL (${failures.join('; ')}).`);
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (mode !== 'create' || editingRef || form.invoiceNumber) return;
    let active = true;
    reserveExportInvoiceNumber(new Date().toISOString().slice(0, 10))
      .then((invoiceNumber) => { if (active) setForm((previous) => previous.invoiceNumber ? previous : { ...previous, invoiceNumber }); })
      .catch((error) => { if (active) setLoadError(`Could not reserve Export Invoice number from PostgreSQL: ${error.message}`); });
    return () => { active = false; };
  }, [mode, editingRef, location.state]);

  /* ------------------------------------------------------------------
   * Sales Order → Export Invoice (same connection pattern as Sales Order
   * → Customer Invoice). Buyer, buyer's order refs, items (description /
   * qty / unit) and the SO reference flow in; the USD rate stays blank for
   * the export person to enter. The export format/PDF itself is unchanged.
   * ------------------------------------------------------------------ */
  useEffect(() => {
    if (location.state?.fromSalesOrder && location.state?.salesOrder) {
      const so = location.state.salesOrder;
      const source = {
        soNumber: so.soDetails?.soNumber || '',
        quotationRef: so.soDetails?.quotationRef || '',
        projectId: so.soDetails?.projectId || ''
      };
      setProfile(getExportProfile());
      setForm({
        ...blankForm(),
        buyersOrderNo: so.soDetails?.customerPoNumber || '',
        buyersOrderDate: so.soDetails?.customerPoDate || '',
        buyer: {
          name: so.customerDetails?.companyName || so.customerDetails?.customerName || '',
          address: so.customerDetails?.address || '',
          contactPerson: '',
          contactNo: formatCustomerPhone(so.customerDetails || {})
        },
        shipToAddress: so.soDetails?.placeOfSupply || '',
        logistics: {
          ...blankForm().logistics,
          otherReferences: so.soDetails?.soNumber || ''
        },
        source,
        items: (so.items || [])
          .filter((it) => String(it?.itemName || it?.itemCode || '').trim())
          .map((it) => ({
            packages: '',
            description: it.itemName || it.itemCode || '',
            quantity: it.quantity ?? '',
            unit: it.unit || '',
            rate: ''
          }))
      });
      setEditingRef(null);
      setSelected(null);
      setProjectId(so.soDetails?.projectId || '');
      setInvoiceChoices([]);
      setInvoiceRef('');
      setConversionErrors([]);
      setSourceMessage(so.soDetails?.projectId
        ? 'Select a Customer Invoice for this Project ID to reuse its invoice number and converted amounts.'
        : '');
      setMode('create');
    }
  }, [location.state]);

  const totals = useMemo(() => computeExportTotals(form.items), [form.items]);
  const displayedTotal = form.customerInvoiceSource?.totals?.converted?.grandTotal ?? totals.amountUSD;
  const amountWords = useMemo(() => usdAmountInWords(displayedTotal), [displayedTotal]);

  const setField = (field, value) => setForm((prev) => ({ ...prev, [field]: value }));
  const setNested = (field, key, value) =>
    setForm((prev) => ({ ...prev, [field]: { ...prev[field], [key]: value } }));

  const handleFieldChange = (index, field, value) =>
    setForm((prev) => {
      const items = [...prev.items];
      items[index] = { ...items[index], [field]: value };
      return { ...prev, items };
    });

  /* ------------------------------------------------------------------
   * Customer Invoice integration. Every lookup comes from the PostgreSQL
   * APIs loaded above; conversion always restarts from the INR snapshot so
   * editing or refreshing never applies the rate a second time.
   * ------------------------------------------------------------------ */
  const applyCustomerInvoice = (result, record) => {
    setConversionErrors(result.errors);
    if (!result.form) { setSourceMessage(''); return; }
    const label = record?.reference || record?.invoiceId || result.form.invoiceNumber;
    let message = result.errors.length
      ? `Loaded Customer Invoice ${label}. Conversion was not applied because the rate is invalid.`
      : `Loaded Customer Invoice ${label}; the invoice number and non-monetary details were reused.`;
    if (result.missingFields?.length) {
      message += ` Missing source values: ${result.missingFields.join(', ')}. Enter them manually if needed.`;
    }
    setSourceMessage(message);
    setForm((prev) => ({
      ...result.form,
      exporterRef: result.form.exporterRef || prev.exporterRef,
      countryOfOrigin: prev.countryOfOrigin,
      countryOfDestination: prev.countryOfDestination,
      termsOfDelivery: prev.termsOfDelivery,
      paymentTerms: prev.paymentTerms,
      netWeight: prev.netWeight,
      grossWeight: prev.grossWeight,
      declaration: prev.declaration,
      swiftCode: prev.swiftCode,
      status: prev.status || 'Draft'
    }));
  };

  const convertInvoice = (record) => {
    const option = findExportProjectOption(projectOptions, projectId);
    applyCustomerInvoice(buildExportFormFromCustomerInvoice({
      customerInvoice: record,
      projectOption: option,
      currency: form.currency || 'USD',
      exchangeRate: form.exchangeRate,
      rateDate: form.conversionDate || new Date().toISOString().slice(0, 10),
      exportInvoices: list,
      baseForm: { ...blankForm(), ...form }
    }), record);
  };

  const handleProjectChange = (pid) => {
    setProjectId(pid);
    setInvoiceRef('');
    setConversionErrors([]);
    setSourceMessage('');
    if (!pid) { setInvoiceChoices([]); return; }
    const option = findExportProjectOption(projectOptions, pid);
    const matches = findCustomerInvoicesForProject({
      customerInvoices,
      projectId: pid,
      salesOrderNumbers: option?.soNumbers || []
    });
    const choices = buildCustomerInvoiceChoices(matches);
    setInvoiceChoices(choices);
    if (!matches.length) {
      setSourceMessage(`No Customer Invoice found for Project ID ${pid}.`);
      return;
    }
    if (matches.length > 1) {
      setSourceMessage(`${matches.length} Customer Invoices found for ${pid}. Select the required invoice.`);
      return;
    }
    setInvoiceRef(matches[0].reference);
    convertInvoice(matches[0]);
  };

  const handleInvoiceChange = (reference) => {
    setInvoiceRef(reference);
    setConversionErrors([]);
    const record = customerInvoices.find((entry) => entry.reference === reference);
    if (!record) { setSourceMessage('Customer Invoice not found in PostgreSQL.'); return; }
    convertInvoice(record);
  };

  const handleApplyConversion = () => {
    if (!form.customerInvoiceSource) {
      setConversionErrors(['Select a Project ID and Customer Invoice first.']);
      return;
    }
    const option = findExportProjectOption(projectOptions, projectId || form.source?.projectId);
    applyCustomerInvoice(reapplyCustomerInvoiceConversion({
      snapshot: form.customerInvoiceSource,
      projectOption: option,
      currency: form.currency || 'USD',
      exchangeRate: form.exchangeRate,
      rateDate: form.conversionDate,
      exportInvoices: list.filter((row) => row.reference !== editingRef),
      baseForm: { ...blankForm(), ...form }
    }), { reference: form.customerInvoiceSource.invoiceId });
  };

  const openCreate = () => {
    setProfile(getExportProfile());
    setForm(blankForm());
    setEditingRef(null);
    setSelected(null);
    setProjectId('');
    setInvoiceChoices([]);
    setInvoiceRef('');
    setSourceMessage('');
    setConversionErrors([]);
    setMode('create');
  };

  const openView = (reference) => {
    getExportInvoiceApi(reference).then((entry) => { setSelected(entry); setForm(payloadToForm(entry.payload)); setMode('view'); setLoadError(''); })
      .catch((error) => setLoadError(`Could not retrieve Export Invoice from PostgreSQL: ${error.message}`));
  };

  const openEdit = () => {
    if (!selected) return;
    setProfile(getExportProfile());
    setForm(payloadToForm(selected.payload));
    setEditingRef(selected.reference);
    setMode('create');
  };

  const handleSave = async (e) => {
    e.preventDefault();
    try {
      saveExportProfile(profile);
      const source = form.customerInvoiceSource;
      const converted = source?.totals?.converted || null;
      const currency = getCurrency(form.currency || 'USD').code;
      if (source) {
        const sourceCurrency = String(source.targetCurrency || currency).toUpperCase();
        const appliedRate = Number(source.exchangeRate);
        if (!converted || (isForeignCurrency(sourceCurrency) && !(appliedRate > 0))) {
          throw new Error('Enter a valid exchange rate and re-apply the Customer Invoice conversion before saving.');
        }
        if (sourceCurrency !== currency || (isForeignCurrency(currency) && Number(form.exchangeRate) !== appliedRate)) {
          throw new Error('Currency or exchange rate changed. Re-apply the Customer Invoice conversion before saving.');
        }
      }
      const derived = computeExportTotals(form.items);
      const grandTotal = converted?.grandTotal ?? derived.amountUSD;
      const data = {
        ...form,
        items: derived.rows,
        currency,
        swiftCode: profile.swiftCode,
        totals: {
          currency,
          exchangeRate: isForeignCurrency(currency) ? Number(form.exchangeRate) || null : 1,
          conversionDate: form.conversionDate || null,
          subtotal: converted?.subtotal ?? derived.amountUSD,
          discount: converted?.discount ?? 0,
          taxableAmount: converted?.taxableAmount ?? derived.amountUSD,
          cgst: converted?.cgst ?? 0,
          sgst: converted?.sgst ?? 0,
          igst: converted?.igst ?? 0,
          totalGST: converted?.totalGST ?? 0,
          otherCharges: converted?.otherCharges ?? 0,
          grandTotal,
          grandTotalConverted: converted?.grandTotal ?? null,
          amountUSD: grandTotal
        },
        amountInWords: usdAmountInWords(grandTotal)
      };
      const result = editingRef
        ? await updateExportInvoiceApi(editingRef, data, versions[editingRef])
        : await createExportInvoiceApi(data, globalThis.crypto?.randomUUID?.() || `export-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      const entry = result.record;
      const rows = await listExportInvoicesApi(); setList(rows); setVersions(Object.fromEntries(rows.map((row) => [row.reference, row.version])));
      setSelected(entry);
      setForm(payloadToForm(entry.payload));
      setEditingRef(null);
      setMode('view');
    } catch (err) {
      setLoadError(err.message); alert(err.message);
    }
  };

  const handleCancel = async (reference) => {
    if (!isAdmin() || !window.confirm(`Cancel Export Invoice ${reference}? Its record will be retained.`)) return;
    const reason = window.prompt(`Reason for cancelling Export Invoice ${reference}:`)?.trim();
    if (!reason) return;
    try {
      const result = await cancelExportInvoiceApi(reference, versions[reference], reason);
      setSelected(result.record); const rows = await listExportInvoicesApi(); setList(rows); setVersions(Object.fromEntries(rows.map((row) => [row.reference, row.version]))); setMode('view');
    } catch (error) { setLoadError(`Cancellation was not confirmed: ${error.message}`); alert(error.message); }
  };

  const handleDownloadExcel = () => {
    downloadBackupWorkbook('Export-Invoices.xlsx', 'Export Invoices', [{
      name: 'Export Invoices',
      columns: [
        { key: 'invoiceNumber', label: 'Invoice No.' },
        { key: 'invoiceDate', label: 'Invoice Date' },
        { key: 'buyer', label: 'Buyer' },
        { key: 'currency', label: 'Currency' },
        { key: 'exchangeRate', label: 'Exchange Rate (1 currency to INR)' },
        { key: 'conversionDate', label: 'Conversion Date' },
        { key: 'sourceCustomerInvoice', label: 'Source Customer Invoice' },
        { key: 'subtotal', label: 'Subtotal' },
        { key: 'discount', label: 'Discount' },
        { key: 'tax', label: 'Tax' },
        { key: 'otherCharges', label: 'Other Charges' },
        { key: 'grandTotal', label: 'Grand Total' }
      ],
      rows: buildExportInvoiceWorkbookRows(list),
      dateKeys: ['invoiceDate', 'conversionDate'],
      numberKeys: ['exchangeRate', 'subtotal', 'discount', 'tax', 'otherCharges', 'grandTotal']
    }]);
  };

  const handleDownloadPDF = async () => {
    if (!selected) return;
    try {
      await generateExportInvoicePDF(selected.payload);
    } catch {
      alert('Error generating PDF.');
    }
  };

  const handlePrintPDF = async () => {
    if (!selected) return;
    try {
      await generateExportInvoicePDF(selected.payload, { print: true });
    } catch {
      window.print();
    }
  };

  const ItemRows = (
    <tbody>
      {form.items.map((item, idx) => {
        const amount = (Number(item.quantity) || 0) * (Number(item.rate) || 0);
        return (
          <tr key={idx} className="item-row">
            <td style={{ textAlign: 'center', fontWeight: 'bold' }}>{idx + 1}</td>
            <td>
              <input
                type="text"
                placeholder="e.g. 20 CTNS"
                value={item.packages}
                onChange={(e) => handleFieldChange(idx, 'packages', e.target.value)}
              />
            </td>
            <td>
              <input
                type="text"
                placeholder="Description of Goods"
                value={item.description}
                onChange={(e) => handleFieldChange(idx, 'description', e.target.value)}
              />
            </td>
            <td>
              <input
                type="number"
                value={item.quantity}
                onChange={(e) => handleFieldChange(idx, 'quantity', e.target.value)}
              />
            </td>
            <td>
              <input
                type="text"
                placeholder="Kg / Nos"
                value={item.unit}
                onChange={(e) => handleFieldChange(idx, 'unit', e.target.value)}
              />
            </td>
            <td>
              <input
                type="number"
                value={item.rate}
                onChange={(e) => handleFieldChange(idx, 'rate', e.target.value)}
              />
            </td>
            <td>
              <input
                type="text"
                readOnly
                value={money(amount)}
                style={{ background: '#e5e7eb', cursor: 'not-allowed' }}
              />
            </td>
            <td className="action-column">
              <button
                type="button"
                className="button-secondary button-small button-delete"
                onClick={() => setForm((prev) => ({ ...prev, items: prev.items.filter((_, i) => i !== idx) }))}
                disabled={form.items.length === 1}
              >
                Remove
              </button>
            </td>
          </tr>
        );
      })}
    </tbody>
  );

  return (
    <div className="page-section">
      <div className="page-header">
        <div>
          <h1>
            {mode === 'create'
              ? editingRef
                ? `Edit Export Invoice: ${editingRef}`
                : 'Create Export Invoice'
              : mode === 'view'
              ? `Export Invoice: ${selected?.reference || ''}`
              : 'Export Invoices'}
          </h1>
        </div>
        <div className="header-actions no-print">
          <img className="page-header-logo" src={logoUrl} alt={`${brandName} logo`} />
          {mode !== 'list' ? (
            <button className="button-secondary" onClick={() => setMode('list')}>
              Back to List
            </button>
          ) : (
            <div style={{display:'flex',gap:8}}>
            <button className="button-secondary" onClick={handleDownloadExcel}>
              Download Excel
            </button>
            <button className="button-primary" onClick={openCreate}>
              + New Export Invoice
            </button></div>
          )}
        </div>
      </div>
      {loadError&&<div role="alert" className="alert alert-error">{loadError}</div>}

      {/* ---------------------------------- list ---------------------------------- */}
      {mode === 'list' && (
        <div className="form-section">
          <table className="item-table">
            <thead>
              <tr>
                <th>Invoice No.</th>
                <th>Date</th>
                <th>Buyer (Bill To)</th>
                <th className="text-right">Amount</th>
                <th>Status</th>
                <th className="action-column">Actions</th>
              </tr>
            </thead>
            <tbody>
              {listLoading ? (
                <TableSkeletonRows columns={6} rows={6} />
              ) : list.length === 0 && !loadError && (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: '18px', color: '#64748b' }}>
                    No export invoices yet. Click "New Export Invoice" to create one.
                  </td>
                </tr>
              )}
              {list.map((entry) => (
                <tr key={entry.reference}>
                  <td style={{ fontWeight: 600 }}>{entry.reference}</td>
                  <td>{entry.date || '-'}</td>
                  <td>{entry.buyer || entry.payload?.buyer?.name || '-'}</td>
                  <td className="text-right">{entry.payload?.currency || 'USD'} {money(entry.payload?.totals?.grandTotal ?? entry.payload?.totals?.amountUSD)}</td>
                  <td>{entry.status || 'Draft'}</td>
                  <td className="action-column">
                    <button
                      type="button"
                      className="button-secondary button-small"
                      onClick={() => openView(entry.reference)}
                    >
                      Open
                    </button>{' '}
                    {isAdmin() && entry.status !== 'Cancelled' && <button
                      type="button"
                      className="button-secondary button-small button-delete"
                      onClick={() => handleCancel(entry.reference)}
                    >
                      Cancel
                    </button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* --------------------------------- create --------------------------------- */}
      {mode === 'create' && (
        <form onSubmit={handleSave}>
          <div className="form-section">
            <div className="section-heading">
              <h3>Invoice Details</h3>
            </div>
            <div className="section-grid">
              <div className="field-group">
                <label>Invoice No.</label>
                <input
                  type="text"
                  value={form.invoiceNumber}
                  readOnly={Boolean(form.source?.customerInvoiceId)}
                  onChange={(e) => setField('invoiceNumber', e.target.value)}
                />
                {form.source?.customerInvoiceId && <small>Reused from Customer Invoice {form.source.customerInvoiceNumber}.</small>}
              </div>
              <div className="field-group">
                <label>Invoice Date</label>
                <input
                  type="date"
                  value={form.invoiceDate}
                  onChange={(e) => setField('invoiceDate', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Exporter Ref</label>
                <input
                  type="text"
                  value={form.exporterRef}
                  onChange={(e) => setField('exporterRef', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Buyer's Order No.</label>
                <input
                  type="text"
                  value={form.buyersOrderNo}
                  onChange={(e) => setField('buyersOrderNo', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Buyer's Order Date</label>
                <input
                  type="date"
                  value={form.buyersOrderDate}
                  onChange={(e) => setField('buyersOrderDate', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Status</label>
                <select value={form.status} onChange={(e) => setField('status', e.target.value)}>
                  <option value="Draft">Draft</option>
                  <option value="Issued">Issued</option>
                </select>
              </div>
              {form.source?.soNumber && (
                <div className="field-group">
                  <label>Source Sales Order</label>
                  <div>
                    {form.source.soNumber}
                    {form.source.quotationRef ? ` (Quotation: ${form.source.quotationRef})` : ''}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="form-section">
            <div className="section-heading">
              <h3>Customer Invoice Integration</h3>
            </div>
            <div className="section-grid">
              <div className="field-group">
                <label>Project ID</label>
                <select value={projectId} onChange={(event) => handleProjectChange(event.target.value)}>
                  <option value="">— Select Project ID —</option>
                  {projectOptions.map((option) => (
                    <option key={option.projectId} value={option.projectId}>
                      {option.projectId}{option.customerName ? ` — ${option.customerName}` : ''}
                    </option>
                  ))}
                </select>
                {!projectOptions.length && <small>No Sales Order Project IDs available.</small>}
              </div>
              {invoiceChoices.length > 1 && (
                <div className="field-group">
                  <label>Customer Invoice</label>
                  <select value={invoiceRef} onChange={(event) => handleInvoiceChange(event.target.value)}>
                    <option value="">— Select Customer Invoice —</option>
                    {invoiceChoices.map((choice) => (
                      <option key={choice.reference} value={choice.reference}>
                        {choice.reference} — {choice.date || '-'} — {choice.company || '-'}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className="field-group">
                <label>Currency</label>
                <select value={form.currency || 'USD'} onChange={(event) => setField('currency', event.target.value)}>
                  {CURRENCIES.map((currency) => (
                    <option key={currency.code} value={currency.code}>{currency.label}</option>
                  ))}
                </select>
              </div>
              {isForeignCurrency(form.currency || 'USD') && (
                <>
                  <div className="field-group">
                    <label>Exchange Rate (1 {form.currency || 'USD'} to INR) *</label>
                    <input
                      type="number"
                      min="0"
                      step="0.0001"
                      value={form.exchangeRate}
                      onChange={(event) => setField('exchangeRate', event.target.value)}
                      placeholder="e.g. 83.4500"
                    />
                  </div>
                  <div className="field-group">
                    <label>Conversion Date</label>
                    <input
                      type="date"
                      value={form.conversionDate}
                      onChange={(event) => setField('conversionDate', event.target.value)}
                    />
                  </div>
                </>
              )}
              <div className="field-group">
                <label>&nbsp;</label>
                <button
                  type="button"
                  className="button-secondary"
                  onClick={handleApplyConversion}
                  disabled={!form.customerInvoiceSource}
                >
                  Apply / Re-apply Conversion
                </button>
              </div>
            </div>
            {sourceLoadError && <p style={{ color: '#b91c1c' }}>{sourceLoadError}</p>}
            {sourceMessage && <p style={{ color: '#475569' }}>{sourceMessage}</p>}
            {conversionErrors.length > 0 && (
              <div role="alert" style={{ color: '#b91c1c', fontWeight: 600 }}>
                {conversionErrors.map((message) => <div key={message}>{message}</div>)}
              </div>
            )}
            {form.customerInvoiceSource && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', marginTop: '8px', fontSize: '13px' }}>
                <strong>Source Customer Invoice {form.customerInvoiceSource.invoiceNumber}</strong>
                <span>Currency: {form.customerInvoiceSource.targetCurrency}</span>
                <span>
                  Exchange rate: {isForeignCurrency(form.customerInvoiceSource.targetCurrency)
                    ? `1 ${form.customerInvoiceSource.targetCurrency} = ${form.customerInvoiceSource.exchangeRate} INR`
                    : '1 INR = 1 INR'}
                </span>
                <span>Conversion date: {form.customerInvoiceSource.conversionDate}</span>
                {form.customerInvoiceSource.gstNumber && <span>GSTIN: {form.customerInvoiceSource.gstNumber}</span>}
                {form.customerInvoiceSource.totals?.inr?.totalGST != null && (
                  <span>
                    Source tax: INR {money(form.customerInvoiceSource.totals.inr.totalGST)} →{' '}
                    {form.customerInvoiceSource.targetCurrency} {money(form.customerInvoiceSource.totals.converted?.totalGST)}
                  </span>
                )}
                <span style={{ fontWeight: 700 }}>
                  Converted grand total: {form.customerInvoiceSource.targetCurrency}{' '}
                  {money(form.customerInvoiceSource.totals?.converted?.grandTotal)}
                </span>
              </div>
            )}
          </div>

          <div className="form-section">
            <div className="section-heading">
              <h3>Export Profile (IEC / LUT / Bank SWIFT)</h3>
            </div>
            <div className="section-grid">
              <div className="field-group">
                <label>Contact Person</label>
                <input
                  type="text"
                  value={profile.contactPerson}
                  onChange={(e) => setProfile({ ...profile, contactPerson: e.target.value })}
                />
              </div>
              <div className="field-group">
                <label>Contact No.</label>
                <input
                  type="text"
                  value={profile.contactNo}
                  onChange={(e) => setProfile({ ...profile, contactNo: e.target.value })}
                />
              </div>
              <div className="field-group">
                <label>IEC NO.</label>
                <input
                  type="text"
                  value={profile.iecNumber}
                  onChange={(e) => setProfile({ ...profile, iecNumber: e.target.value })}
                />
              </div>
              <div className="field-group">
                <label>LUT NO.</label>
                <input
                  type="text"
                  value={profile.lutNumber}
                  onChange={(e) => setProfile({ ...profile, lutNumber: e.target.value })}
                />
              </div>
              <div className="field-group">
                <label>SWIFT Code</label>
                <input
                  type="text"
                  value={profile.swiftCode}
                  onChange={(e) => setProfile({ ...profile, swiftCode: e.target.value })}
                />
              </div>
              <div className="field-group full-width">
                <small className="field-hint">
                  Bank name, branch and account number are taken from Company Settings. Profile values are
                  saved with the invoice.
                </small>
              </div>
            </div>
          </div>

          <div className="form-section">
            <div className="section-heading">
              <h3>Buyer (Bill To) &amp; Ship To</h3>
            </div>
            <div className="section-grid">
              <div className="field-group">
                <label>Buyer Name *</label>
                <input
                  type="text"
                  value={form.buyer.name}
                  onChange={(e) => setNested('buyer', 'name', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Buyer Contact Person</label>
                <input
                  type="text"
                  value={form.buyer.contactPerson}
                  onChange={(e) => setNested('buyer', 'contactPerson', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Buyer Contact No.</label>
                <input
                  type="text"
                  value={form.buyer.contactNo}
                  onChange={(e) => setNested('buyer', 'contactNo', e.target.value)}
                />
              </div>
              <div className="field-group full-width">
                <label>Buyer Address</label>
                <textarea
                  rows="2"
                  value={form.buyer.address}
                  onChange={(e) => setNested('buyer', 'address', e.target.value)}
                />
              </div>
              <div className="field-group full-width">
                <label>Ship To (Consignee Address)</label>
                <textarea
                  rows="2"
                  value={form.shipToAddress}
                  onChange={(e) => setField('shipToAddress', e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="form-section">
            <div className="section-heading">
              <h3>Shipping &amp; Logistics</h3>
            </div>
            <div className="section-grid">
              <div className="field-group">
                <label>Pre-Carriage by</label>
                <input
                  type="text"
                  value={form.logistics.preCarriage}
                  onChange={(e) => setNested('logistics', 'preCarriage', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Place of Receipt</label>
                <input
                  type="text"
                  value={form.logistics.placeOfReceipt}
                  onChange={(e) => setNested('logistics', 'placeOfReceipt', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Port of Loading</label>
                <input
                  type="text"
                  value={form.logistics.portOfLoading}
                  onChange={(e) => setNested('logistics', 'portOfLoading', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Port of Discharge</label>
                <input
                  type="text"
                  value={form.logistics.portOfDischarge}
                  onChange={(e) => setNested('logistics', 'portOfDischarge', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Final Destination</label>
                <input
                  type="text"
                  value={form.logistics.finalDestination}
                  onChange={(e) => setNested('logistics', 'finalDestination', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Vessel / Flight No.</label>
                <input
                  type="text"
                  value={form.logistics.vesselFlight}
                  onChange={(e) => setNested('logistics', 'vesselFlight', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Marks &amp; Numbers</label>
                <input
                  type="text"
                  value={form.logistics.marksNumbers}
                  onChange={(e) => setNested('logistics', 'marksNumbers', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Container No.</label>
                <input
                  type="text"
                  value={form.logistics.containerNo}
                  onChange={(e) => setNested('logistics', 'containerNo', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Other Reference(s)</label>
                <input
                  type="text"
                  value={form.logistics.otherReferences}
                  onChange={(e) => setNested('logistics', 'otherReferences', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Country of Origin</label>
                <input
                  type="text"
                  value={form.countryOfOrigin}
                  onChange={(e) => setField('countryOfOrigin', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Country of Final Destination</label>
                <input
                  type="text"
                  value={form.countryOfDestination}
                  onChange={(e) => setField('countryOfDestination', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Terms of Delivery</label>
                <input
                  type="text"
                  value={form.termsOfDelivery}
                  onChange={(e) => setField('termsOfDelivery', e.target.value)}
                />
              </div>
              <div className="field-group">
                <label>Payment Terms</label>
                <input
                  type="text"
                  value={form.paymentTerms}
                  onChange={(e) => setField('paymentTerms', e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="form-section">
            <div className="section-heading">
              <h3>Items ({form.currency || 'USD'})</h3>
            </div>
            <div className="item-table-wrapper">
              <table className="item-table">
                <thead>
                  <tr>
                    <th style={{ width: '40px' }}>SL.No</th>
                    <th style={{ width: '150px' }}>No. &amp; Kind of Packages</th>
                    <th>Description of Goods</th>
                    <th style={{ width: '110px' }}>Quantity</th>
                    <th style={{ width: '100px' }}>Unit</th>
                    <th style={{ width: '120px' }}>Rate ({form.currency || 'USD'})</th>
                    <th style={{ width: '140px' }}>Amount ({form.currency || 'USD'})</th>
                    <th className="action-column">Action</th>
                  </tr>
                </thead>
                {ItemRows}
                <tfoot>
                  <tr>
                    <td colSpan={7}>
                      <button
                        type="button"
                        className="button-secondary button-small"
                        onClick={() => setForm((prev) => ({ ...prev, items: [...prev.items, { ...emptyItem }] }))}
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
                <span>Net Weight</span>
                <input
                  type="text"
                  value={form.netWeight}
                  onChange={(e) => setField('netWeight', e.target.value)}
                  className="discount-input"
                />
              </div>
              <div className="tax-summary-row">
                <span>Gross Weight</span>
                <input
                  type="text"
                  value={form.grossWeight}
                  onChange={(e) => setField('grossWeight', e.target.value)}
                  className="discount-input"
                />
              </div>
              <div className="tax-summary-row total">
                <span>Total Invoice Value</span>
                <strong>{form.currency || 'USD'} {money(form.customerInvoiceSource?.totals?.converted?.grandTotal ?? totals.amountUSD)}</strong>
              </div>
              <div className="amount-in-words">
                <span>Amount Chargeable in words</span>
                <p>{amountWords}</p>
              </div>
            </div>
          </div>

          <div className="form-section">
            <div className="section-heading">
              <h3>Declaration</h3>
            </div>
            <div className="field-group full-width">
              <textarea
                rows="3"
                value={form.declaration}
                onChange={(e) => setField('declaration', e.target.value)}
              />
            </div>
          </div>

          <div className="form-actions">
            <button type="button" className="button-secondary" onClick={() => setMode('list')}>
              Cancel
            </button>
            <button type="submit" className="button-primary">
              {editingRef ? 'Update Export Invoice' : 'Save Export Invoice'}
            </button>
          </div>
        </form>
      )}

      {/* ---------------------------------- view ---------------------------------- */}
      {mode === 'view' && selected && (
        <div>
          <div
            className="no-print"
            style={{ display: 'flex', gap: '10px', marginBottom: '20px', justifyContent: 'flex-end' }}
          >
            <button className="button-primary" onClick={handleDownloadPDF}>
              Download PDF
            </button>
            <button className="button-secondary" onClick={handlePrintPDF}>
              Print
            </button>
            <button className="button-secondary" onClick={openEdit}>
              Edit
            </button>
            {isAdmin() && selected.status !== 'Cancelled' && <button className="button-secondary" onClick={() => handleCancel(selected.reference)}>Cancel Invoice</button>}
          </div>

          <div className="form-section">
            <div className="section-heading">
              <h3>
                {selected.reference} — {selected.payload?.invoiceDate || ''}
              </h3>
            </div>
            <div className="section-grid">
              <div className="field-group">
                <label>Status</label>
                <div>{selected.payload?.status || 'Draft'}</div>
              </div>
              <div className="field-group">
                <label>Currency</label>
                <div>{selected.payload?.currency || 'USD'}</div>
              </div>
              <div className="field-group">
                <label>Exchange Rate &amp; Date</label>
                <div>
                  {isForeignCurrency(selected.payload?.currency || 'USD')
                    ? `1 ${selected.payload?.currency || 'USD'} = ${selected.payload?.exchangeRate ?? '-'} INR`
                    : '1 INR = 1 INR'}
                  {selected.payload?.conversionDate ? ` — ${selected.payload.conversionDate}` : ''}
                </div>
              </div>
              <div className="field-group">
                <label>Source Customer Invoice</label>
                <div>{selected.payload?.source?.customerInvoiceNumber || '-'}</div>
              </div>
              <div className="field-group">
                <label>Source Sales Order</label>
                <div>{selected.payload?.source?.soNumber || '-'}</div>
              </div>
              <div className="field-group">
                <label>Exporter Ref</label>
                <div>{selected.payload?.exporterRef || '-'}</div>
              </div>
              <div className="field-group">
                <label>Buyer's Order No.</label>
                <div>
                  {selected.payload?.buyersOrderNo || '-'}{' '}
                  {selected.payload?.buyersOrderDate ? `Dated: ${selected.payload.buyersOrderDate}` : ''}
                </div>
              </div>
              <div className="field-group">
                <label>Payment Terms</label>
                <div>{selected.payload?.paymentTerms || '-'}</div>
              </div>
              <div className="field-group full-width">
                <label>Buyer (Bill To)</label>
                <div>
                  <strong>{selected.payload?.buyer?.name || '-'}</strong>
                  <div>{selected.payload?.buyer?.address || ''}</div>
                  <div>
                    Contact: {selected.payload?.buyer?.contactPerson || '-'} |{' '}
                    {selected.payload?.buyer?.contactNo || '-'}
                  </div>
                </div>
              </div>
              <div className="field-group full-width">
                <label>Ship To</label>
                <div>{selected.payload?.shipToAddress || '-'}</div>
              </div>
              <div className="field-group">
                <label>Port of Loading</label>
                <div>{selected.payload?.logistics?.portOfLoading || '-'}</div>
              </div>
              <div className="field-group">
                <label>Port of Discharge</label>
                <div>{selected.payload?.logistics?.portOfDischarge || '-'}</div>
              </div>
              <div className="field-group">
                <label>Vessel / Flight</label>
                <div>{selected.payload?.logistics?.vesselFlight || '-'}</div>
              </div>
              <div className="field-group">
                <label>Country of Destination</label>
                <div>{selected.payload?.countryOfDestination || '-'}</div>
              </div>
            </div>
          </div>

          <div className="form-section">
            <div className="section-heading">
              <h3>Items</h3>
            </div>
            <table className="item-table">
              <thead>
                <tr>
                  <th>SL.No</th>
                  <th>Packages</th>
                  <th>Description of Goods</th>
                  <th className="text-right">Quantity</th>
                  <th className="text-right">Rate ({selected.payload?.currency || 'USD'})</th>
                  <th className="text-right">Amount ({selected.payload?.currency || 'USD'})</th>
                </tr>
              </thead>
              <tbody>
                {(selected.payload?.items || []).map((it, idx) => (
                  <tr key={idx}>
                    <td style={{ textAlign: 'center' }}>{idx + 1}</td>
                    <td>{it.packages || '-'}</td>
                    <td>{it.description || '-'}</td>
                    <td className="text-right">
                      {it.quantity}
                      {it.unit ? ` ${it.unit}` : ''}
                    </td>
                    <td className="text-right">{money(it.rate)}</td>
                    <td className="text-right">{money(it.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="tax-summary">
              <div className="tax-summary-row total">
                <span>Total Invoice Value</span>
                <strong>{selected.payload?.currency || 'USD'} {money(selected.payload?.totals?.grandTotal ?? selected.payload?.totals?.amountUSD)}</strong>
              </div>
              <div className="amount-in-words">
                <span>Amount Chargeable in words</span>
                <p>{selected.payload?.amountInWords || '-'}</p>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ExportInvoicePage;

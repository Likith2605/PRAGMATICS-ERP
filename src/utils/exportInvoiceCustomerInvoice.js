/*
 * Customer Invoice -> Export Invoice integration.
 *
 * All source data comes from the PostgreSQL-backed Sales Order and Customer
 * Invoice APIs. This module is deliberately pure: it never reads browser
 * business storage, never writes an invoice, and never derives a Project ID
 * or invoice number locally. Conversion always starts from the immutable INR
 * snapshot of the source invoice, so refreshing or editing a converted form
 * cannot apply the exchange rate twice.
 */
import { getCurrency, isForeignCurrency } from './currency.js';
import { buildSalesOrderProjectOptions, findSalesOrderProjectOption } from './salesOrderProjectOptions.js';
import { getInvoiceBillTo, getInvoiceShipTo } from './invoiceAddresses.js';
import { formatCustomerPhone } from '../../shared/customerPhone.js';

const text = (value) => String(value ?? '').trim();
const keyOf = (value) => text(value).toUpperCase();

const numberOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const roundMoney = (value) => Number(Number(value).toFixed(2));

const addressText = (address) => {
  const parts = [
    text(address?.name),
    text(address?.address),
    [text(address?.city), text(address?.state), text(address?.pinCode)].filter(Boolean).join(' '),
    formatCustomerPhone(address) ? `Ph: ${formatCustomerPhone(address)}` : '',
    text(address?.gstNumber) ? `GSTIN: ${text(address.gstNumber)}` : ''
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : '';
};

const today = () => new Date().toISOString().slice(0, 10);

/** One option per distinct Project ID, derived only from active Sales Orders. */
export const buildExportProjectOptions = (salesOrders) =>
  buildSalesOrderProjectOptions(salesOrders).map((option) => ({
    projectId: option.projectId,
    soNumbers: [...(option.soNumbers || [])],
    customerName: option.customerName || '',
    customerPO: option.customerPO || ''
  }));

export const findExportProjectOption = (options, projectId) =>
  findSalesOrderProjectOption(options, projectId);

const invoiceProjectId = (record) => text(
  record?.payload?.invoiceDetails?.projectId ||
  record?.payload?.invoiceDetails?.projectID ||
  record?.projectId
);

const invoiceSalesOrderRefs = (record) => [
  record?.payload?.invoiceDetails?.salesOrderRef,
  record?.payload?.invoiceDetails?.soNumber,
  record?.quotationRef
].map(text).filter(Boolean);

/**
 * Find active Customer Invoices linked to a Project ID. Invoices that omit the
 * Project ID are still matched through the Sales Orders of that Project ID.
 * The caller decides which invoice to use when more than one is returned.
 */
export const findCustomerInvoicesForProject = ({ customerInvoices = [], projectId = '', salesOrderNumbers = [] } = {}) => {
  const wantedProject = keyOf(projectId);
  const wantedOrders = new Set((salesOrderNumbers || []).map(keyOf).filter(Boolean));
  const records = (Array.isArray(customerInvoices) ? customerInvoices : []).filter((record) => {
    if (!record || record.deletedAt || record.deleted_at || record.isDeleted === true) return false;
    const recordProject = keyOf(invoiceProjectId(record));
    if (wantedProject && recordProject === wantedProject) return true;
    return invoiceSalesOrderRefs(record).some((ref) => wantedOrders.has(keyOf(ref)));
  });
  return records.sort((a, b) => {
    const byDate = text(b.date || b.payload?.invoiceDetails?.invoiceDate).localeCompare(
      text(a.date || a.payload?.invoiceDetails?.invoiceDate)
    );
    return byDate || text(b.reference).localeCompare(text(a.reference));
  });
};

/** Compact choices for the Customer Invoice selector (never auto-selects). */
export const buildCustomerInvoiceChoices = (records = []) =>
  (Array.isArray(records) ? records : []).map((record) => ({
    reference: text(record.reference || record.payload?.invoiceDetails?.invoiceNumber),
    date: text(record.date || record.payload?.invoiceDetails?.invoiceDate),
    company: text(record.company || record.payload?.customerDetails?.companyName || record.payload?.customerDetails?.customerName),
    currency: text(record.currency || record.payload?.currency || 'INR').toUpperCase(),
    total: numberOrNull(record.payload?.totals?.grandTotal)
  }));

/** Refuse to create a second Export Invoice for the same Customer Invoice. */
export const findDuplicateExportInvoice = (exportInvoices = [], customerInvoiceId = '') => {
  const wanted = keyOf(customerInvoiceId);
  if (!wanted) return null;
  return (Array.isArray(exportInvoices) ? exportInvoices : []).find((record) => {
    if (!record || record.deletedAt || record.deleted_at || text(record.status) === 'Cancelled') return false;
    const source = record.payload?.source || {};
    return keyOf(source.customerInvoiceId) === wanted || keyOf(source.customerInvoiceNumber) === wanted;
  }) || null;
};

/** Immutable INR snapshot: only values actually present in the source are kept. */
export const buildCustomerInvoiceSnapshot = (record) => {
  const payload = record?.payload || {};
  const details = payload.invoiceDetails || {};
  const totals = payload.totals || {};
  const billTo = getInvoiceBillTo(payload);
  const shipTo = getInvoiceShipTo(payload);
  const customer = payload.customerDetails || {};
  const invoiceNumber = text(details.invoiceNumber || record?.reference);

  const lines = (Array.isArray(payload.items) ? payload.items : [])
    .map((line) => {
      const description = text(line.itemName || line.description || line.itemDescription);
      const itemCode = text(line.itemCode || line.item_code || line.materialCode);
      const quantity = numberOrNull(line.quantity);
      const unitPriceINR = numberOrNull(line.unitPrice);
      const computedAmount = quantity !== null && unitPriceINR !== null ? roundMoney(quantity * unitPriceINR) : null;
      return {
        itemCode,
        itemName: description,
        description,
        drawingNo: text(line.drawingNo || line.drawingNumber),
        lotNumber: text(line.lotNumber || line.lotNo),
        hsnSac: text(line.hsnSac || line.hsn || line.sacCode),
        quantity,
        unit: text(line.unit),
        unitPriceINR,
        lineAmountINR: numberOrNull(line.amount) ?? numberOrNull(line.lineAmount) ?? computedAmount,
        gstRate: numberOrNull(line.gst ?? line.taxRate),
        taxAmountINR: numberOrNull(line.gstAmount ?? line.taxAmount)
      };
    })
    .filter((line) => line.description || line.itemCode);

  return {
    invoiceId: invoiceNumber,
    invoiceNumber,
    invoiceDate: text(record?.date || details.invoiceDate),
    version: numberOrNull(record?.version),
    sourceCurrency: text(record?.currency || details.currency || payload.currency || 'INR').toUpperCase(),
    customerName: text(customer.companyName || customer.customerName || billTo.name || record?.company),
    customerPoNumber: text(details.customerPoNumber || details.customerPO),
    customerPoDate: text(details.customerPoDate),
    salesOrderRef: text(details.salesOrderRef || details.soNumber),
    deliveryChallanRef: text(details.dcRef || details.deliveryChallanRef || details.dcNumber),
    quotationRef: text(details.quotationRef),
    projectId: invoiceProjectId(record),
    exporterRef: text(payload.exporterRef || details.exporterRef),
    placeOfSupply: text(details.placeOfSupply),
    gstNumber: text(customer.gstNumber || billTo.gstNumber),
    customerDetails: { ...customer },
    billTo: { ...billTo },
    shipTo: { ...shipTo },
    billToAddress: addressText(billTo),
    shipToAddress: addressText(shipTo),
    lines,
    totals: {
      subtotal: numberOrNull(totals.subtotal),
      discount: numberOrNull(details.discount ?? totals.discount),
      taxableAmount: numberOrNull(totals.taxableAmount),
      cgst: numberOrNull(totals.cgst),
      sgst: numberOrNull(totals.sgst),
      igst: numberOrNull(totals.igst),
      totalGST: numberOrNull(totals.totalGST),
      otherCharges: numberOrNull(totals.otherCharges),
      grandTotal: numberOrNull(totals.grandTotal ?? payload.amountINR)
    }
  };
};

/**
 * Convert one INR amount with one rate. Missing source values stay null so the
 * caller leaves the field blank instead of inventing a zero. A missing or
 * invalid rate is reported, never replaced with an assumed 1:1 value.
 */
export const convertFromINR = (amount, currency, exchangeRate, errors = [], label = 'amount') => {
  const parsed = numberOrNull(amount);
  if (parsed === null) return null;
  const code = getCurrency(currency).code;
  if (!isForeignCurrency(code)) return roundMoney(parsed);
  const rate = numberOrNull(exchangeRate);
  if (rate === null || rate <= 0) {
    errors.push(`Enter a valid exchange rate (1 ${code} to INR) to convert ${label}.`);
    return null;
  }
  return roundMoney(parsed / rate);
};

/**
 * Build an Export Invoice form from a Customer Invoice snapshot.
 *
 * Returns { form, errors, missingFields }. Monetary values are converted once,
 * from the snapshot, on every explicit call; editing the resulting form never
 * re-applies the rate. A non-INR source invoice is rejected rather than
 * converted with an unknown relationship to INR.
 */
export const reapplyCustomerInvoiceConversion = ({
  snapshot,
  projectOption = null,
  currency = 'USD',
  exchangeRate = '',
  rateDate = '',
  exportInvoices = [],
  baseForm = {}
} = {}) => {
  const errors = [];
  if (!snapshot?.invoiceNumber) {
    return { form: null, errors: ['The selected Customer Invoice has no usable invoice number.'], missingFields: [] };
  }
  if (text(snapshot.sourceCurrency || 'INR').toUpperCase() !== 'INR') {
    return {
      form: null,
      errors: [`The selected Customer Invoice is in ${snapshot.sourceCurrency}, not INR. INR conversion is not supported.`],
      missingFields: []
    };
  }
  const duplicate = findDuplicateExportInvoice(exportInvoices, snapshot.invoiceId);
  if (duplicate) {
    return {
      form: null,
      errors: [`Customer Invoice ${snapshot.invoiceId} is already linked to Export Invoice ${duplicate.reference}. Open that invoice instead of creating a duplicate.`],
      missingFields: []
    };
  }

  // A stored snapshot already contains converted fields; restore the original
  // INR values before any conversion so a refresh can never double-convert.
  snapshot = {
    ...snapshot,
    totals: snapshot.totals && snapshot.totals.inr ? snapshot.totals.inr : (snapshot.totals || {}),
    lines: (snapshot.lines || []).map((line) => ({
      ...line,
      unitPriceINR: line.unitPriceINR ?? line.unitPrice ?? null,
      lineAmountINR: line.lineAmountINR ?? line.amount ?? null,
      taxAmountINR: line.taxAmountINR ?? line.gstAmount ?? null
    }))
  };

  const code = getCurrency(currency).code;
  const conversionDate = /^\d{4}-\d{2}-\d{2}$/.test(text(rateDate)) ? text(rateDate) : today();
  const effectiveRate = isForeignCurrency(code) ? exchangeRate : 1;
  const convert = (value, label) => convertFromINR(value, code, effectiveRate, errors, label);

  const convertedTotals = Object.fromEntries(
    Object.entries(snapshot.totals).map(([field, value]) => [field, convert(value, field)])
  );
  const convertedLines = snapshot.lines.map((line) => ({
    ...line,
    unitPriceConverted: convert(line.unitPriceINR, `unit price (${line.itemCode || line.description})`),
    lineAmountConverted: convert(line.lineAmountINR, `line amount (${line.itemCode || line.description})`),
    taxAmountConverted: convert(line.taxAmountINR, `tax amount (${line.itemCode || line.description})`)
  }));

  const missingFields = [];
  const required = [
    ['customerPoNumber', 'Customer PO Number'],
    ['customerPoDate', 'Buyer Order Date'],
    ['salesOrderRef', 'Sales Order Number'],
    ['deliveryChallanRef', 'Delivery Challan Number'],
    ['billToAddress', 'Customer Address'],
    ['shipToAddress', 'Consignee Address']
  ];
  required.forEach(([field, label]) => { if (!snapshot[field]) missingFields.push(label); });

  const soNumber = text(projectOption?.soNumbers?.[0] || snapshot.salesOrderRef);
  const references = [soNumber, snapshot.deliveryChallanRef, snapshot.projectId].filter(Boolean);
  const source = {
    ...(baseForm.source || {}),
    soNumber,
    salesOrderId: soNumber,
    quotationRef: text(projectOption?.quotationRef || snapshot.quotationRef),
    projectId: snapshot.projectId || text(projectOption?.projectId),
    customerInvoiceId: snapshot.invoiceId,
    customerInvoiceNumber: snapshot.invoiceNumber,
    customerInvoiceVersion: snapshot.version
  };

  const form = {
    ...baseForm,
    invoiceNumber: snapshot.invoiceNumber,
    invoiceDate: snapshot.invoiceDate,
    exporterRef: snapshot.exporterRef || (baseForm.exporterRef || ''),
    buyersOrderNo: snapshot.customerPoNumber,
    buyersOrderDate: snapshot.customerPoDate,
    buyer: {
      ...(baseForm.buyer || {}),
      name: snapshot.customerName,
      address: snapshot.billToAddress,
      contactNo: formatCustomerPhone(snapshot.billTo),
      contactPerson: text(snapshot.billTo.name) === snapshot.customerName ? '' : text(snapshot.billTo.name)
    },
    shipToAddress: snapshot.shipToAddress,
    logistics: {
      ...(baseForm.logistics || {}),
      otherReferences: references.join(' | ')
    },
    currency: code,
    exchangeRate: isForeignCurrency(code) ? text(exchangeRate) : '',
    conversionDate,
    source,
    customerInvoiceSource: {
      ...snapshot,
      lines: convertedLines,
      totals: { inr: snapshot.totals, converted: convertedTotals },
      targetCurrency: code,
      exchangeRate: isForeignCurrency(code) ? numberOrNull(exchangeRate) : 1,
      conversionDate
    },
    items: convertedLines.map((line) => ({
      packages: '',
      description: line.description || line.itemCode,
      quantity: line.quantity ?? '',
      unit: line.unit || '',
      rate: line.unitPriceConverted ?? '',
      itemCode: line.itemCode,
      itemName: line.itemName,
      drawingNo: line.drawingNo,
      lotNumber: line.lotNumber,
      hsnSac: line.hsnSac,
      gstRate: line.gstRate,
      unitPriceINR: line.unitPriceINR,
      unitPriceConverted: line.unitPriceConverted,
      lineAmountINR: line.lineAmountINR,
      lineAmountConverted: line.lineAmountConverted,
      taxAmountINR: line.taxAmountINR,
      taxAmountConverted: line.taxAmountConverted
    })),
    status: 'Draft'
  };

  return { form, errors: [...new Set(errors)], missingFields };
};

/** First load: extract the immutable INR snapshot, then convert exactly once. */
export const buildExportFormFromCustomerInvoice = (args = {}) =>
  reapplyCustomerInvoiceConversion({ ...args, snapshot: buildCustomerInvoiceSnapshot(args.customerInvoice) });

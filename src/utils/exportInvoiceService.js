/**
 * Export Invoice (Invoice cum Packing List) — export sales document helpers.
 *
 * Records and numbering are owned by PostgreSQL via /api/export-invoices.
 * This module only provides document formatting, validation and the
 * user's export profile preference. Amounts are in the selected export
 * currency (USD by default for existing manual invoices) and the
 * amount-in-words is rendered plain ("Eight Hundred Fifty Only.") exactly
 * as per the attached export invoice specification.
 */
import { numberToWords } from './numberToWords.js';

const PROFILE_KEY = 'exportCompanyProfile';

const readLS = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
};

const writeLS = (key, value) => localStorage.setItem(key, JSON.stringify(value));

const r2 = (n) => (Number.isFinite(Number(n)) ? Number(Number(n).toFixed(2)) : 0);

/* ------------------------------- static text ------------------------------- */

export const DEFAULT_DECLARATION =
  'We declare that the particulars given above are true and correct and that the items are of Indian origin.';

export const CLAIM_DRAWBACK_LINE = 'We intend to claim rewards under Duty Drawback Scheme.';

export const CLAIM_MEIS_LINE = 'We intend to claim rewards under MEIS / RODTEP scheme.';

export const lutDeclarationText = (lutNumber) =>
  `We have not availed facility of bond under Rule 96A of CGST Rules, 2017 for export of goods / services ` +
  `and we undertake to pay un-utilised Input Tax Credit / accumulated ITC on such supplies before the date ` +
  `of furnishing of statement of outward supplies in FORM GSTR-1 for the month in which the said export ` +
  `supplies are made.${lutNumber ? ` (LUT No. ${lutNumber})` : ''}`;

/* --------------------------------- profile --------------------------------- */

export const DEFAULT_EXPORT_PROFILE = {
  contactPerson: '',
  contactNo: '',
  iecNumber: '',
  lutNumber: '',
  swiftCode: '',
  countryOfOrigin: 'INDIA',
  deliveryTerms: 'Ex-works',
  paymentTerms: 'OTHERS, 30 DAYS'
};

export const getExportProfile = () => ({ ...DEFAULT_EXPORT_PROFILE, ...readLS(PROFILE_KEY, {}) });

export const saveExportProfile = (profile) => {
  const merged = { ...getExportProfile(), ...profile };
  writeLS(PROFILE_KEY, merged);
  return merged;
};

/* --------------------------------- totals ---------------------------------- */

export const computeExportTotals = (items = []) => {
  const rows = (Array.isArray(items) ? items : [])
    .filter((it) => String(it?.description || '').trim())
    .map((it) => {
      const quantity = Number(it.quantity) || 0;
      const rate = Number(it.rate) || 0;
      return { ...it, quantity, rate, amount: r2(quantity * rate) };
    });
  const amountUSD = r2(rows.reduce((sum, row) => sum + row.amount, 0));
  return { rows, amountUSD };
};

/** "Eight Hundred Fifty Only." — plain words as per the export invoice format. */
export const usdAmountInWords = (value) => {
  const words = numberToWords(value);
  const clean = words.replace(/ Rupees and /, ' and ').replace(/ Rupees$/, '').trim();
  return `${clean || 'Zero'} Only.`;
};

/** Currency-aware rows for the Export Invoice Excel workbook. */
export const buildExportInvoiceWorkbookRows = (records = []) =>
  (Array.isArray(records) ? records : []).map((record) => {
    const payload = record?.payload || record || {};
    const totals = payload.totals || {};
    return {
      invoiceNumber: payload.invoiceNumber || record?.reference || '',
      invoiceDate: payload.invoiceDate || record?.date || '',
      buyer: payload.buyer?.name || record?.buyer || '',
      currency: String(payload.currency || totals.currency || 'USD').toUpperCase(),
      exchangeRate: payload.exchangeRate ?? totals.exchangeRate ?? '',
      conversionDate: payload.conversionDate || totals.conversionDate || '',
      sourceCustomerInvoice: payload.source?.customerInvoiceNumber || '',
      subtotal: totals.subtotal ?? '',
      discount: totals.discount ?? '',
      tax: totals.totalGST ?? '',
      otherCharges: totals.otherCharges ?? '',
      grandTotal: totals.grandTotal ?? totals.amountUSD ?? 0
    };
  });

/* ------------------------------- validation -------------------------------- */

export const validateExportInvoice = (data = {}) => {
  if (!String(data.invoiceNumber || '').trim()) throw new Error('Invoice Number is required.');
  if (!String(data.invoiceDate || '').trim()) throw new Error('Invoice Date is required.');
  if (!String(data.buyer?.name || data.buyerName || '').trim()) throw new Error('Buyer (Bill To) name is required.');
  const items = computeExportTotals(data.items || []).rows;
  if (items.length === 0) throw new Error('Add at least one item with a description.');
  return true;
};

/* Records and numbering are PostgreSQL-only; no browser copy is kept here. */

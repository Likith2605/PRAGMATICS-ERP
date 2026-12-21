import { convertToINR } from './currency.js';

// Shared invoice value helpers (extracted from CustomerInvoicePage.jsx so
// report pages reuse the SAME normalization the Sales Register uses).
// CustomerInvoicePage keeps its local (identical) copies for now; switching
// its import to this module is a safe, behaviour-neutral Phase 3 cleanup.

const parseINR = (v) => Number(String(v || '').replace(/[^0-9.-]/g, '')) || 0;

export const invCurrency = (row) => row?.payload?.invoiceDetails?.currency || row?.currency || 'INR';

export const invTotalINR = (row) => {
  const stored = Number(row?.amountINR);
  if (Number.isFinite(stored) && stored > 0) return stored;
  if (invCurrency(row) !== 'INR') return Number(row?.payload?.amountINR) || 0;
  return parseINR(row?.total);
};

export const invReceivedINR = (row) => {
  const invoiceDetails = row?.payload?.invoiceDetails;
  if (invoiceDetails && Object.hasOwn(row || {}, 'customerPoNumber')) {
    const advanceApplied = Number(row?.advanceAdjustedINR ?? row?.payload?.advanceAdjustedINR ?? invoiceDetails.advanceAdjustedINR);
    if (Number.isFinite(advanceApplied)) return Math.max(0, advanceApplied);
    return Math.max(0, convertToINR(Number(invoiceDetails.advanceAdjusted) || 0, invCurrency(row), invoiceDetails.exchangeRate));
  }
  const stored = Number(row?.receivedINR);
  if (Number.isFinite(stored) && stored > 0) return stored;
  if (invCurrency(row) !== 'INR') return Number(row?.payload?.receivedINR) || 0;
  return parseINR(row?.status === 'Paid' ? row?.total : 0);
};

export const invBalanceINR = (row) => {
  const stored = Number(row?.balanceINR);
  if (Number.isFinite(stored) && stored > 0) return stored;
  if (invCurrency(row) !== 'INR') return Number(row?.payload?.balanceINR) || 0;
  return parseINR(row?.status === 'Paid' ? 0 : row?.balanceDue);
};

const numericValue = (value) => {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const direct = Number(value);
  if (Number.isFinite(direct)) return direct;
  const cleaned = String(value).replace(/[^0-9.-]/g, '');
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
};

const firstNumericValue = (...values) => {
  for (const value of values) {
    const parsed = numericValue(value);
    if (parsed !== null) return parsed;
  }
  return null;
};

/** Outstanding customer-invoice balance, normalized to INR for dashboard totals. */
export const invReceivableINR = (row) => {
  const payload = row?.payload || {};
  const details = payload.invoiceDetails || {};
  const paymentStatuses = [row?.status, details.paymentStatus].map((status) => String(status || '').trim().toLowerCase());
  if (paymentStatuses.includes('paid')) return 0;

  const storedBalanceINR = firstNumericValue(row?.balanceINR, payload.balanceINR);
  if (storedBalanceINR !== null) {
    // Keep using the shared balance normalizer for the common positive-balance case.
    return storedBalanceINR > 0 ? Math.max(0, invBalanceINR(row)) : 0;
  }

  const currency = details.currency || payload.currency || row?.currency || 'INR';
  const exchangeRate = details.exchangeRate ?? payload.exchangeRate ?? row?.exchangeRate;
  const nativeBalance = firstNumericValue(details.balanceDue, row?.balanceDue);
  if (nativeBalance !== null) {
    if (currency === 'INR') return Math.max(0, nativeBalance);
    // If a saved INR balance exists in the payload, the helper above has already handled it.
    return Math.max(0, convertToINR(nativeBalance, currency, exchangeRate));
  }

  // Legacy Customer Invoices derive their balance from total and applied advances.
  const storedTotalINR = firstNumericValue(row?.amountINR, payload.amountINR);
  const nativeTotal = firstNumericValue(payload.totals?.grandTotal, row?.total) ?? 0;
  const totalINR = storedTotalINR !== null && storedTotalINR > 0
    ? storedTotalINR
    : convertToINR(nativeTotal, currency, exchangeRate);
  const nativeAdvance = firstNumericValue(details.advanceAdjusted, row?.advanceAdjusted) ?? 0;
  const advanceINR = firstNumericValue(row?.advanceAdjustedINR, payload.advanceAdjustedINR, details.advanceAdjustedINR) ??
    convertToINR(nativeAdvance, currency, exchangeRate);
  return Math.max(0, totalINR - advanceINR);
};

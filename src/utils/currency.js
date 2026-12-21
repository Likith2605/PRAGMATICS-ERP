import { numberToWords } from './numberToWords.js';

export const DEFAULT_CURRENCY = 'INR';

const currencyWords = {
  INR: ['Rupees', 'Paise'],
  USD: ['Dollars', 'Cents'],
  EUR: ['Euros', 'Cents'],
  GBP: ['Pounds', 'Pence'],
  AED: ['Dirhams', 'Fils'],
  JPY: ['Yen', 'Sen'],
  AUD: ['Dollars', 'Cents'],
  SGD: ['Dollars', 'Cents']
};
const preferredLocales = {
  INR: 'en-IN', USD: 'en-US', EUR: 'en-DE', GBP: 'en-GB',
  AED: 'en-AE', JPY: 'ja-JP', AUD: 'en-AU', SGD: 'en-SG'
};
const unsupportedCurrencyCodes = new Set(['XYZ']);
const supportedCurrencyCodes = new Set([
  ...(typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('currency') : []),
  ...Object.keys(currencyWords)
]);
for (const code of unsupportedCurrencyCodes) supportedCurrencyCodes.delete(code);
const currencyNames = typeof Intl.DisplayNames === 'function'
  ? new Intl.DisplayNames(['en'], { type: 'currency' })
  : null;

export const CURRENCIES = [...supportedCurrencyCodes].sort().map((code) => {
  const locale = preferredLocales[code] || 'en';
  const formatter = new Intl.NumberFormat(locale, { style: 'currency', currency: code });
  const symbol = formatter.formatToParts(0).find((part) => part.type === 'currency')?.value || code;
  const [word, subWord] = currencyWords[code] || [code, 'subunits'];
  return {
    code,
    symbol,
    label: `${code} — ${currencyNames?.of(code) || code}`,
    locale,
    word,
    subWord,
    fractionDigits: formatter.resolvedOptions().maximumFractionDigits
  };
});

export const getCurrency = (code) => {
  const normalized = String(code || DEFAULT_CURRENCY).trim().toUpperCase();
  return CURRENCIES.find((currency) => currency.code === normalized) ||
    CURRENCIES.find((currency) => currency.code === DEFAULT_CURRENCY) ||
    CURRENCIES[0];
};

export const isSupportedCurrencyCode = (code) =>
  CURRENCIES.some((currency) => currency.code === String(code || '').trim().toUpperCase());

export const isForeignCurrency = (code) =>
  String(code || DEFAULT_CURRENCY).trim().toUpperCase() !== DEFAULT_CURRENCY;

export const money = (value, code = DEFAULT_CURRENCY) => {
  const currency = getCurrency(code);
  const parsed = Number(value);
  const amount = Number.isFinite(parsed) ? parsed : 0;
  try {
    return new Intl.NumberFormat(currency.locale, {
      style: 'currency',
      currency: currency.code,
      minimumFractionDigits: currency.fractionDigits,
      maximumFractionDigits: currency.fractionDigits
    }).format(amount);
  } catch {
    return `${currency.symbol} ${amount.toFixed(2)}`;
  }
};

export const moneyPlain = (value, code = DEFAULT_CURRENCY) => {
  const currency = getCurrency(code);
  const parsed = Number(value);
  const amount = Number.isFinite(parsed) ? parsed : 0;
  try {
    return new Intl.NumberFormat(currency.locale, {
      minimumFractionDigits: currency.fractionDigits,
      maximumFractionDigits: currency.fractionDigits
    }).format(amount);
  } catch {
    return amount.toFixed(2);
  }
};

export const convertToINR = (amount, code = DEFAULT_CURRENCY, rate = 1) => {
  const parsed = Number(amount);
  const value = Number.isFinite(parsed) ? parsed : 0;
  if (!isForeignCurrency(code)) {
    return Number(value.toFixed(2));
  }
  const rateValue = Number(rate);
  if (!(rateValue > 0)) {
    return 0;
  }
  return Number((value * rateValue).toFixed(2));
};

export const amountInWords = (value, code = DEFAULT_CURRENCY) => {
  const currency = getCurrency(code);
  return numberToWords(value, currency.word, currency.subWord);
};

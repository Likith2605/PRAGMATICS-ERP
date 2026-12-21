import {
  getCountries,
  getCountryCallingCode,
  parsePhoneNumberFromString
} from 'libphonenumber-js/max';

const displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
const flagFor = (iso) => Array.from(String(iso || '').toUpperCase())
  .map((letter) => String.fromCodePoint(127397 + letter.charCodeAt(0)))
  .join('');

export const CUSTOMER_PHONE_COUNTRIES = getCountries()
  .map((iso) => ({
    iso,
    name: displayNames.of(iso) || iso,
    countryCode: `+${getCountryCallingCode(iso)}`,
    flag: flagFor(iso)
  }))
  .sort((left, right) => left.name.localeCompare(right.name));

export const getCustomerPhoneCountry = (iso) => CUSTOMER_PHONE_COUNTRIES.find((country) => country.iso === iso) || null;

export const parseCustomerPhone = (value, defaultCountry) => {
  const source = String(value ?? '').trim();
  if (!source) return null;
  try {
    const parsed = parsePhoneNumberFromString(source, defaultCountry || undefined);
    return parsed?.isValid() ? parsed : null;
  } catch {
    return null;
  }
};

export const normalizeCustomerPhone = (details = {}) => {
  let countryIso = String(details.countryIso || details.country_iso || '').toUpperCase();
  let countryCode = String(details.countryCode || details.country_code || '').trim();
  let nationalNumber = String(details.nationalNumber || details.national_number || '').trim();
  let phone = String(details.phone || details.contactNumber || '').trim();

  const selected = getCustomerPhoneCountry(countryIso);
  if (selected) countryCode = selected.countryCode;
  if (!nationalNumber && phone && phone.startsWith('+')) {
    const parsed = parseCustomerPhone(phone);
    if (parsed) {
      countryIso = parsed.country || countryIso;
      countryCode = `+${parsed.countryCallingCode}`;
      nationalNumber = parsed.nationalNumber;
      phone = parsed.number;
    }
  }

  if (countryIso && !nationalNumber && phone && !phone.startsWith('+')) {
    const parsed = parseCustomerPhone(phone, countryIso);
    if (parsed) {
      countryCode = `+${parsed.countryCallingCode}`;
      nationalNumber = parsed.nationalNumber;
      phone = parsed.number;
    }
  }

  if (countryIso && nationalNumber) {
    const parsed = parseCustomerPhone(nationalNumber, countryIso);
    if (parsed) {
      countryCode = `+${parsed.countryCallingCode}`;
      nationalNumber = parsed.nationalNumber;
      phone = parsed.number;
    }
  }

  return { countryIso, countryCode, nationalNumber, phone };
};

export const validateCustomerPhone = (details = {}) => {
  const normalized = normalizeCustomerPhone(details);
  if (!normalized.phone && !normalized.nationalNumber) return null;
  if (normalized.countryIso && normalized.nationalNumber) {
    return parseCustomerPhone(normalized.nationalNumber, normalized.countryIso)
      ? null
      : 'Enter a valid phone number for the selected country.';
  }
  if (normalized.nationalNumber && !normalized.countryIso) return 'Select a country code for this phone number.';
  if (normalized.phone.startsWith('+')) {
    return parseCustomerPhone(normalized.phone) ? null : 'Enter a valid international phone number.';
  }
  return null;
};

export const formatCustomerPhone = (details = {}) => {
  const normalized = normalizeCustomerPhone(details);
  if (normalized.countryCode && normalized.nationalNumber) {
    return `${normalized.countryCode} ${normalized.nationalNumber}`;
  }
  const parsed = parseCustomerPhone(normalized.phone);
  return parsed ? parsed.formatInternational() : normalized.phone;
};

export const customerPhonePayload = (details = {}) => {
  const normalized = normalizeCustomerPhone(details);
  const error = validateCustomerPhone(normalized);
  if (error) throw new Error(error);
  return normalized;
};


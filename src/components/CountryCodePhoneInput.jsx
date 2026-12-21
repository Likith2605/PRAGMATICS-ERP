import React, { useMemo, useState } from 'react';
import {
  CUSTOMER_PHONE_COUNTRIES,
  getCustomerPhoneCountry,
  normalizeCustomerPhone,
  parseCustomerPhone
} from '../../shared/customerPhone.js';

const digitsOnly = (value) => String(value ?? '').replace(/[^\d]/g, '');

const CountryCodePhoneInput = ({ value = {}, onChange, disabled = false, idPrefix = 'customer-phone' }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const normalized = normalizeCustomerPhone(value);
  const selected = getCustomerPhoneCountry(normalized.countryIso);
  const filtered = useMemo(() => {
    const search = query.trim().toLocaleLowerCase();
    if (!search) return CUSTOMER_PHONE_COUNTRIES;
    return CUSTOMER_PHONE_COUNTRIES.filter((country) =>
      `${country.name} ${country.iso} ${country.countryCode}`.toLocaleLowerCase().includes(search)
    );
  }, [query]);

  const update = (patch) => onChange?.(normalizeCustomerPhone({ ...normalized, ...patch }));
  const selectCountry = (country) => {
    const legacyDigits = !normalized.countryIso && !normalized.nationalNumber ? digitsOnly(normalized.phone) : '';
    update({ countryIso: country.iso, countryCode: country.countryCode, ...(legacyDigits ? { nationalNumber: legacyDigits, phone: '' } : {}) });
    setOpen(false);
    setQuery('');
  };
  const updateNumber = (raw) => {
    const text = String(raw || '').trim();
    if (text.startsWith('+')) {
      const parsed = parseCustomerPhone(text);
      if (parsed) {
        onChange?.({
          countryIso: parsed.country || normalized.countryIso,
          countryCode: `+${parsed.countryCallingCode}`,
          nationalNumber: parsed.nationalNumber,
          phone: parsed.number
        });
        return;
      }
    }

    const digits = digitsOnly(text);
    const selectedCodeDigits = normalized.countryCode.replace(/\D/g, '');
    if (selected && selectedCodeDigits && digits.startsWith(selectedCodeDigits) && digits.length > normalized.nationalNumber.length + 2) {
      const international = parseCustomerPhone(`+${digits}`);
      if (international && international.countryCallingCode === selectedCodeDigits) {
        onChange?.({
          countryIso: international.country || selected.iso,
          countryCode: `+${international.countryCallingCode}`,
          nationalNumber: international.nationalNumber,
          phone: international.number
        });
        return;
      }
    }
    update({ nationalNumber: digits, phone: selected ? '' : text });
  };

  return (
    <div className="country-code-phone-input" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.4fr) minmax(0, 1fr)', gap: 8, width: '100%', minWidth: 0 }}>
      <div style={{ position: 'relative', minWidth: 0 }}>
        <label htmlFor={`${idPrefix}-country`} style={{ display: 'block', marginBottom: 4, fontSize: 12, color: '#475569' }}>Country Code</label>
        <button
          id={`${idPrefix}-country`}
          type="button"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
          style={{ width: '100%', minHeight: 38, display: 'flex', alignItems: 'center', gap: 7, padding: '7px 9px', textAlign: 'left', border: '1px solid #cbd5e1', borderRadius: 6, background: disabled ? '#f1f5f9' : '#fff', color: '#0f172a', cursor: disabled ? 'not-allowed' : 'pointer' }}
        >
          <span aria-hidden="true">{selected?.flag || '🌐'}</span>
          <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selected ? `${selected.name} (${selected.countryCode})` : 'Select country'}</span>
          <span aria-hidden="true">▾</span>
        </button>
        {open && !disabled && (
          <div role="listbox" aria-label="Country and dialing code" style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 1200, marginTop: 4, background: '#fff', border: '1px solid #cbd5e1', borderRadius: 7, boxShadow: '0 8px 24px rgba(15,23,42,.16)', overflow: 'hidden' }}>
            <input
              type="search"
              autoFocus
              aria-label="Search country or dialing code"
              placeholder="Search country or code…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}
              style={{ width: '100%', boxSizing: 'border-box', padding: 9, border: 0, borderBottom: '1px solid #e2e8f0', outline: 'none' }}
            />
            <div style={{ maxHeight: 240, overflowY: 'auto' }}>
              {filtered.map((country) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={country.iso === normalized.countryIso}
                  key={country.iso}
                  onClick={() => selectCountry(country)}
                  style={{ width: '100%', border: 0, background: country.iso === normalized.countryIso ? '#eff6ff' : '#fff', padding: '7px 9px', display: 'flex', gap: 8, textAlign: 'left', cursor: 'pointer', color: '#0f172a' }}
                >
                  <span aria-hidden="true">{country.flag}</span><span style={{ flex: 1 }}>{country.name}</span><span>{country.countryCode}</span>
                </button>
              ))}
              {!filtered.length && <div style={{ padding: 10, color: '#64748b', fontSize: 13 }}>No country matches that search.</div>}
            </div>
          </div>
        )}
      </div>
      <div style={{ minWidth: 0 }}>
        <label htmlFor={`${idPrefix}-number`} style={{ display: 'block', marginBottom: 4, fontSize: 12, color: '#475569' }}>Mobile Number</label>
        <input
          id={`${idPrefix}-number`}
          type="tel"
          autoComplete="tel-national"
          disabled={disabled}
          value={normalized.nationalNumber || (!selected ? normalized.phone : '')}
          onChange={(event) => updateNumber(event.target.value)}
          placeholder={selected ? `Number for ${selected.name}` : 'Enter number'}
          style={{ boxSizing: 'border-box', width: '100%', minHeight: 38, padding: '7px 10px', border: '1px solid #cbd5e1', borderRadius: 6, background: disabled ? '#f1f5f9' : '#fff' }}
        />
      </div>
    </div>
  );
};

export default CountryCodePhoneInput;

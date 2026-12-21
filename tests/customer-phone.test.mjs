import assert from 'node:assert/strict';
import {
  CUSTOMER_PHONE_COUNTRIES,
  customerPhonePayload,
  formatCustomerPhone,
  normalizeCustomerPhone,
  validateCustomerPhone
} from '../shared/customerPhone.js';

assert.ok(CUSTOMER_PHONE_COUNTRIES.length >= 240, 'shared metadata includes the full supported country calling-code set');
assert.equal(CUSTOMER_PHONE_COUNTRIES.find((country) => country.iso === 'IN')?.countryCode, '+91');
assert.equal(CUSTOMER_PHONE_COUNTRIES.find((country) => country.iso === 'AE')?.countryCode, '+971');
assert.ok(CUSTOMER_PHONE_COUNTRIES.find((country) => country.iso === 'IN')?.flag);

const indian = customerPhonePayload({ countryIso: 'IN', countryCode: '+91', nationalNumber: '9000000001' });
assert.deepEqual(indian, { countryIso: 'IN', countryCode: '+91', nationalNumber: '9000000001', phone: '+919000000001' });
assert.equal(formatCustomerPhone(indian), '+91 9000000001');
assert.equal(validateCustomerPhone({ countryIso: 'AE', countryCode: '+971', nationalNumber: '501234567' }), null);
assert.match(validateCustomerPhone({ countryIso: 'IN', countryCode: '+91', nationalNumber: '123' }), /valid phone number/i);
assert.match(validateCustomerPhone({ countryIso: '', nationalNumber: '9000000001' }), /Select a country code/i);
assert.equal(formatCustomerPhone({ phone: '9000000001' }), '9000000001', 'legacy national numbers remain unchanged when country is unknown');
assert.equal(formatCustomerPhone({ phone: '+971501234567' }), '+971 501234567', 'explicit legacy international numbers are formatted, not assigned a different country');

console.log('PASS: shared country metadata, country-aware validation, E.164 persistence, formatting, and safe legacy handling.');

import assert from 'node:assert/strict';
import {
  buildDebitNoteEmailUrl,
  buildDebitNoteWhatsAppUrl,
  findDebitNoteVendorMaster
} from '../src/utils/debitNoteSharing.js';

const note = {
  debitNoteNumber: 'DN-000042',
  vendor: 'Apex Precision Components',
  poNumber: 'PO-000004',
  invoiceNumber: 'INV-231313122213',
  grandTotal: 1250.5
};
const vendor = {
  id: 'vendor-42',
  name: 'Apex Precision Components',
  phone: '+91 (98765) 43210',
  email: 'accounts@example.com'
};

const matchedById = findDebitNoteVendorMaster(
  [{ ...vendor, name: 'Different display name' }],
  { ...note, vendorId: 'vendor-42' }
);
assert.equal(matchedById?.id, 'vendor-42', 'Vendor Master lookup prefers the saved vendor ID');
assert.equal(findDebitNoteVendorMaster([vendor], note), vendor, 'Vendor Master lookup matches exact vendor name');
assert.equal(
  findDebitNoteVendorMaster([{ ...vendor, name: 'Apex Components' }], note),
  null,
  'Vendor Master lookup does not expose a similarly named vendor contact'
);

const whatsappUrl = new URL(buildDebitNoteWhatsAppUrl(note, vendor));
assert.equal(whatsappUrl.origin, 'https://wa.me');
assert.equal(whatsappUrl.pathname, '/919876543210', 'WhatsApp URL uses the normalized Vendor Master number');
assert.match(whatsappUrl.searchParams.get('text'), /Debit Note DN-000042/);
assert.match(whatsappUrl.searchParams.get('text'), /Purchase Order: PO-000004/);
assert.match(whatsappUrl.searchParams.get('text'), /Debit Amount: ₹1250\.50/);

const emailUrl = new URL(buildDebitNoteEmailUrl(note, vendor));
assert.equal(emailUrl.protocol, 'mailto:');
assert.equal(decodeURIComponent(emailUrl.pathname), 'accounts@example.com');
assert.equal(emailUrl.searchParams.get('subject'), 'Debit Note DN-000042 - Pragmatic Engineers');
assert.match(emailUrl.searchParams.get('body'), /Supplier Invoice: INV-231313122213/);
assert.match(emailUrl.searchParams.get('body'), /Kindly review the Debit Note\./);

assert.throws(
  () => buildDebitNoteWhatsAppUrl(note, { ...vendor, phone: '' }),
  /valid vendor mobile number is required/i,
  'WhatsApp sharing rejects a missing vendor mobile number'
);
assert.throws(
  () => buildDebitNoteEmailUrl(note, { ...vendor, email: 'invalid-address' }),
  /valid vendor email address is required/i,
  'Email sharing rejects an invalid vendor email'
);
assert.equal(
  new URL(buildDebitNoteWhatsAppUrl(note, { ...vendor, phone: '9876543210' })).pathname,
  '/919876543210',
  'ten-digit Vendor Master numbers use the ERP local-country code for WhatsApp'
);

console.log('Debit Note sharing tests passed.');

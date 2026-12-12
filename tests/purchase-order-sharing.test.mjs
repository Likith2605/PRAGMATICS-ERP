import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findPurchaseOrderVendor,
  getPurchaseOrderShareMessage,
  isValidShareEmail,
  normalizeWhatsAppPhone
} from '../src/utils/purchaseOrderSharing.js';

const vendorMaster = [
  { id: 'vendor-1', seq: 3, name: 'Acme Industrial', phone: '+91 98450 12345', email: 'orders@acme.example' },
  { id: 'vendor-2', seq: 4, name: 'Acme Industrial East', phone: '+91 98765 43210', email: 'east@acme.example' }
];

test('finds only the exact Vendor Master record by PO vendor code, id, or name', () => {
  assert.equal(findPurchaseOrderVendor({ vendorCode: 'V-003' }, vendorMaster), vendorMaster[0]);
  assert.equal(findPurchaseOrderVendor({ vendorId: 'vendor-2' }, vendorMaster), vendorMaster[1]);
  assert.equal(findPurchaseOrderVendor({ companyName: 'Acme Industrial' }, vendorMaster), vendorMaster[0]);
  assert.equal(findPurchaseOrderVendor({ companyName: 'Acme' }, vendorMaster), null);
});

test('normalizes local Indian and international WhatsApp numbers and rejects malformed contacts', () => {
  assert.equal(normalizeWhatsAppPhone('+91 98450 12345'), '919845012345');
  assert.equal(normalizeWhatsAppPhone('98450-12345'), '919845012345');
  assert.equal(normalizeWhatsAppPhone('+44 20 7946 0958'), '442079460958');
  assert.equal(normalizeWhatsAppPhone('abc 9845012345'), '');
  assert.equal(normalizeWhatsAppPhone('++91 98450 12345'), '');
  assert.equal(normalizeWhatsAppPhone('12345'), '');
});

test('validates email and creates the requested channel-specific PO copy', () => {
  assert.equal(isValidShareEmail('orders@example.com'), true);
  assert.equal(isValidShareEmail('not-an-email'), false);
  assert.match(getPurchaseOrderShareMessage('Acme Industrial', 'PO-123', 'whatsapp'), /confirm receipt/);
  assert.match(getPurchaseOrderShareMessage('Acme Industrial', 'PO-123', 'email'), /acknowledge receipt/);
});

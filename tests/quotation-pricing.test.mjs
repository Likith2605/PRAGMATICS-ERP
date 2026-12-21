import assert from 'node:assert/strict';
import { calculateTierPricedItem, selectQuantityTier, validateQuantityTiers } from '../src/utils/quotationPricing.js';

const tiers = [
  { id: 'tier-500', threshold: 500, label: 'Up to 500 pcs' },
  { id: 'tier-1000', threshold: 1000, label: '1,000 pcs' },
  { id: 'tier-2000', threshold: 2000, label: '2,000 pcs' },
  { id: 'tier-5000', threshold: 5000, label: '5,000 pcs' },
  { id: 'tier-10000', threshold: 10000, label: '10,000 pcs' }
];

assert.equal(validateQuantityTiers(tiers), '');
assert.equal(selectQuantityTier(500, tiers).tier.id, 'tier-500');
assert.equal(selectQuantityTier(750, tiers).tier.id, 'tier-1000');
assert.equal(selectQuantityTier(10000, tiers).tier.id, 'tier-10000');
assert.match(selectQuantityTier(10001, tiers).error, /exceeds the highest configured tier/i);
assert.equal(selectQuantityTier(500, tiers, 'exact').tier.id, 'tier-500');
assert.equal(selectQuantityTier(1000, tiers, 'exact').tier.id, 'tier-1000');
assert.match(selectQuantityTier(750, tiers, 'exact').error, /does not match/i);

assert.match(validateQuantityTiers([{ id: 'a', threshold: 500, label: '500' }, { id: 'b', threshold: 500, label: '500 again' }]), /duplicated/i);
assert.match(validateQuantityTiers([{ id: 'a', threshold: 1000, label: '1000' }, { id: 'b', threshold: 500, label: '500' }]), /ascending/i);
assert.match(validateQuantityTiers([{ id: 'a', threshold: 0, label: 'zero' }]), /positive whole number/i);

const item = calculateTierPricedItem({
  partNumber: 'AN-ENC-NGS-N-TOP',
  quantity: '750',
  gst: '18',
  tierPrices: { 'tier-1000': '14' }
}, { quantityTiers: tiers, pricing: { tierRule: 'ranges' } });
assert.equal(item.selectedTierId, 'tier-1000');
assert.equal(item.unitPrice, 14);
assert.equal(item.amount, 10500);
assert.equal(item.gstAmount, 1890);

const missingPrice = calculateTierPricedItem({ quantity: 750, tierPrices: {} }, { quantityTiers: tiers });
assert.match(missingPrice.pricingError, /Enter a unit price/i);
const excessive = calculateTierPricedItem({ quantity: 12000, tierPrices: { 'tier-10000': 9 } }, { quantityTiers: tiers });
assert.match(excessive.pricingError, /Configure a higher tier/i);

console.log('Quotation tier pricing checks passed.');

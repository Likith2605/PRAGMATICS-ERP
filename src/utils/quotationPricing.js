import { calculateGSTAmount, calculateLineAmount } from './calculations.js';

export const validateQuantityTiers = (tiers) => {
  if (!Array.isArray(tiers) || tiers.length === 0) return 'At least one quantity tier is required.';
  const ids = new Set();
  const thresholds = new Set();
  let previousThreshold = 0;
  for (const [index, tier] of tiers.entries()) {
    const id = String(tier?.id || '').trim();
    const label = String(tier?.label || '').trim();
    const threshold = Number(tier?.threshold);
    if (!id || ids.has(id)) return `Quantity tier ${index + 1} must have a unique ID.`;
    if (!label) return `Quantity tier ${index + 1} needs a label.`;
    if (!Number.isSafeInteger(threshold) || threshold <= 0) return `Quantity tier ${index + 1} threshold must be a positive whole number.`;
    if (thresholds.has(threshold)) return `Quantity tier threshold ${threshold} is duplicated.`;
    if (threshold <= previousThreshold) return 'Quantity tiers must be arranged in ascending threshold order.';
    ids.add(id);
    thresholds.add(threshold);
    previousThreshold = threshold;
  }
  return '';
};

export const selectQuantityTier = (quantityValue, tiers, rule = 'ranges') => {
  const quantity = Number(quantityValue);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { error: 'Order quantity must be greater than zero.' };
  }
  const configError = validateQuantityTiers(tiers);
  if (configError) return { error: configError };

  const tierRule = String(rule || 'ranges');
  if (tierRule === 'exact') {
    const tier = tiers.find((candidate) => quantity === Number(candidate.threshold));
    return tier ? { tier } : { error: 'Order quantity does not match a configured quantity tier.' };
  }
  if (tierRule !== 'ranges') {
    return { error: 'The quotation template has an unsupported quantity pricing rule.' };
  }

  const tier = tiers.find((candidate) => quantity <= Number(candidate.threshold));
  return tier
    ? { tier }
    : { error: 'Order quantity exceeds the highest configured tier. Configure a higher tier or enter a price.' };
};

export const calculateTierPricedItem = (item, config = {}) => {
  const pricing = config.pricing || {};
  const selected = selectQuantityTier(item?.quantity, config.quantityTiers, pricing.tierRule);
  if (selected.error) return { ...item, unitPrice: null, amount: 0, gstAmount: 0, selectedTierId: '', selectedTierLabel: '', pricingError: selected.error };

  const priceValue = item?.tierPrices?.[selected.tier.id];
  if (priceValue === '' || priceValue == null || !Number.isFinite(Number(priceValue)) || Number(priceValue) < 0) {
    return {
      ...item,
      unitPrice: null,
      amount: 0,
      gstAmount: 0,
      selectedTierId: selected.tier.id,
      selectedTierLabel: selected.tier.label,
      pricingError: `Enter a unit price for the ${selected.tier.label} tier.`
    };
  }

  const unitPrice = Number(priceValue);
  const quantity = Number(item.quantity);
  const gst = Number(item.gst) || 0;
  const amount = calculateLineAmount(quantity, unitPrice);
  return {
    ...item,
    unitPrice,
    amount,
    gstAmount: calculateGSTAmount(amount, gst),
    selectedTierId: selected.tier.id,
    selectedTierLabel: selected.tier.label,
    pricingError: ''
  };
};

import { normalizeQuotationItems } from './quotationItems.js';
import { validateQuantityTiers } from './quotationPricing.js';
import { isValidISODate } from '../../shared/fieldValidation.js';

const numericValue = (value) =>
  value !== '' && value != null && Number.isFinite(Number(value)) && Number(value) >= 0;

const inventoryItemByCode = (inventoryItems) => new Map(
  (Array.isArray(inventoryItems) ? inventoryItems : []).map((item) => [
    String(item?.itemCode || item?.item_code || '').trim().toLowerCase(),
    item
  ]).filter(([code]) => code)
);

const itemMasterValue = (item, keys) => {
  for (const key of keys) {
    const value = item?.[key] ?? item?.payload?.[key];
    if (value != null && String(value).trim()) return value;
  }
  return '';
};

const firstValidDueDate = (...candidates) => candidates.find(isValidISODate) || '';

export const updateCustomerPOItemField = (item, field, value) => {
  const updated = { ...item, [field]: value };
  if (field === 'amount') updated.amountManual = true;
  if (field === 'quantity' || field === 'unitPrice') updated.amountManual = false;
  if (item.quantityPricing && field === 'unitPrice') updated.unitPriceManual = true;
  if (item.quantityPricing && field === 'quantity') updated.unitPriceManual = false;
  return updated;
};

export const resolveCustomerPOItemAmount = (item, calculatedAmount) => {
  if (!item.amountManual) return { amount: calculatedAmount, amountError: false };
  if (!numericValue(item.amount)) return { amount: 0, amountError: true };
  return { amount: Number(Number(item.amount).toFixed(2)), amountError: false };
};

export const validateCustomerPOItemForSave = (item, taxMode = 'intra') => {
  if (!numericValue(item.quantity) || Number(item.quantity) <= 0) return 'Quantity must be greater than zero.';
  if (!numericValue(item.unitPrice)) return 'Price must be a non-negative number.';
  if (item.gst !== '' && item.gst != null && (!numericValue(item.gst) || Number(item.gst) > 100)) {
    return 'GST must be a number between 0 and 100.';
  }
  if (taxMode !== 'export' && !numericValue(item.gst)) return 'GST percentage is required for this tax treatment.';
  if (item.amountError || !numericValue(item.amount)) return 'Amount must be a non-negative number.';
  if (item.dueDate != null && item.dueDate !== '' && !isValidISODate(item.dueDate)) {
    return 'Due Date must be a valid YYYY-MM-DD date.';
  }
  if (item.pricingError) return item.pricingError;
  return '';
};

export const mapQuotationItemsToCustomerPO = (quotation, inventoryItems = [], projectDeliveryDate = '') => {
  const payload = quotation?.payload || quotation || {};
  const details = payload.quotationDetails || {};
  const snapshot = details.templateSnapshot || payload.templateSnapshot || {};
  const isQuantityBased = snapshot.templateType === 'quantity_based';
  const quantityTiers = Array.isArray(snapshot.quantityTiers) ? snapshot.quantityTiers : [];
  const tierRule = snapshot.pricing?.tierRule || 'ranges';
  const itemIndex = inventoryItemByCode(inventoryItems);
  const quotationDueDate = firstValidDueDate(
    details.deliveryDueDate,
    details.deliveryDate,
    payload.deliveryDueDate,
    payload.deliveryDate
  );

  return normalizeQuotationItems(payload.items, details.quotationTemplate).map((source, index) => {
    const inventoryItem = itemIndex.get(String(source.itemCode || source.itemId || '').trim().toLowerCase());
    const tierPrices = source.tierPrices && typeof source.tierPrices === 'object'
      ? source.tierPrices
      : {};
    const hasTierPricing = isQuantityBased &&
      !validateQuantityTiers(quantityTiers) &&
      quantityTiers.some((tier) => numericValue(tierPrices[tier.id]));

    return {
      ...source,
      itemCode: source.itemCode || source.item_code || source.itemId || '',
      itemName: source.itemName || source.itemDescription || source.description ||
        itemMasterValue(inventoryItem, ['materialName', 'material_name', 'itemName', 'description', 'itemDescription']),
      partNumber: source.partNumber || source.partNo || source.itemPartNumber ||
        source.drawingNo || source.drawingNumber || source.drawing_no || '',
      dueDate: firstValidDueDate(
        source.dueDate,
        source.deliveryDueDate,
        source.deliveryDate,
        source.expectedDeliveryDate,
        quotationDueDate,
        projectDeliveryDate
      ),
      hsnSac: source.hsnSac || source.hsn || source.hsnCode ||
        itemMasterValue(inventoryItem, ['hsnSac', 'hsnCode', 'hsn_code', 'hsn']),
      unit: source.unit || itemMasterValue(inventoryItem, ['unit']) || '',
      quotationLineNumber: index + 1,
      ...(hasTierPricing
        ? { quantityPricing: { quantityTiers, tierRule }, tierPrices }
        : {})
    };
  });
};

export const validateQuotationItemsForCustomerPO = (quotation, items) => {
  const reference = quotation?.reference || quotation?.payload?.quotationDetails?.quotationNumber ||
    quotation?.quotationDetails?.quotationNumber || 'selected quotation';
  const payload = quotation?.payload || quotation || {};
  const snapshot = payload.quotationDetails?.templateSnapshot || payload.templateSnapshot || {};
  const isQuantityBased = snapshot.templateType === 'quantity_based';
  const quantityTiers = Array.isArray(snapshot.quantityTiers) ? snapshot.quantityTiers : [];
  const hasValidTiers = !validateQuantityTiers(quantityTiers);
  const taxMode = payload.quotationDetails?.taxMode || 'intra';

  if (!Array.isArray(items) || items.length === 0) {
    return `Quotation ${reference} does not contain any line items.`;
  }
  for (const [index, item] of items.entries()) {
    const hasDirectPrice = numericValue(item.quantity) && Number(item.quantity) > 0 &&
      numericValue(item.unitPrice);
    const hasTierPrice = isQuantityBased && hasValidTiers &&
      quantityTiers.some((tier) => numericValue(item.tierPrices?.[tier.id]));
    if (!hasDirectPrice && !hasTierPrice) {
      return `Quotation ${reference} line ${index + 1} has no saved unit price or usable quantity-tier price.`;
    }
    if (taxMode !== 'export' && !numericValue(item.gst)) {
      return `Quotation ${reference} line ${index + 1} is missing a valid GST percentage.`;
    }
  }
  return '';
};

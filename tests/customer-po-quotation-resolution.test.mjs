import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  getEligibleQuotationsForProject,
  getCustomerPOQuotationCustomerDetails,
  hasCustomerPOCustomerData,
  isEligibleCustomerPOQuotation,
  resolveCustomerPOQuotation
} from '../src/utils/customerPOQuotation.js';
import {
  mapQuotationItemsToCustomerPO,
  resolveCustomerPOItemAmount,
  updateCustomerPOItemField,
  validateCustomerPOItemForSave,
  validateQuotationItemsForCustomerPO
} from '../src/utils/customerPOItems.js';
import { calculateTierPricedItem } from '../src/utils/quotationPricing.js';
import { calculateLineAmount } from '../src/utils/calculations.js';

const quotation = (reference, projectId, balanceStatus = 'Pending', customerName = 'Customer A') => ({
  reference,
  balanceStatus,
  payload: {
    customerDetails: { customerName },
    quotationDetails: { quotationNumber: reference, projectId },
    items: [{ itemName: 'Gear', quantity: 2, unit: 'Nos', unitPrice: 125.5, gst: '18', amount: 251 }]
  }
});

const eligible = [
  quotation('QT-001', 'PE-001'),
  quotation('QT-002', 'PE-001', 'Pending', 'Customer B'),
  quotation('QT-003', 'PE-001', 'Converted (SO-001)'),
  quotation('QT-004', 'PE-001', 'Invoiced (INV-001)'),
  quotation('QT-005', 'PE-002')
];

assert.deepEqual(
  getEligibleQuotationsForProject(eligible, 'pe-001').map((record) => record.reference),
  ['QT-001', 'QT-002']
);
assert.equal(isEligibleCustomerPOQuotation(eligible[2]), false);
assert.equal(isEligibleCustomerPOQuotation(eligible[3]), false);
assert.equal(resolveCustomerPOQuotation(eligible, 'PE-001').status, 'ambiguous');
assert.equal(resolveCustomerPOQuotation(eligible, 'PE-001', 'QT-002').quotation.reference, 'QT-002');
assert.equal(resolveCustomerPOQuotation(eligible, 'PE-002').quotation.reference, 'QT-005');
assert.equal(resolveCustomerPOQuotation(eligible, 'PE-MISSING').status, 'none');

const customerDetails = getCustomerPOQuotationCustomerDetails({
  reference: 'QT-CUSTOMER',
  payload: {
    customerDetails: {
      customerName: 'Saved Contact',
      companyName: 'Saved Company',
      customerId: 'CUST-SAVED',
      billingAddress: 'Saved Billing',
      shippingAddress: 'Saved Shipping',
      country: 'India',
      state: 'Karnataka',
      contactNumber: '+91 9876543210',
      email: 'saved@example.test',
      gstin: '29ABCDE1234F1Z5'
    }
  }
}, {
  customerId: 'CUST-MASTER',
  companyName: 'Master Company',
  billingAddress: 'Master Billing',
  shippingAddress: 'Master Shipping'
});
assert.equal(customerDetails.customerName, 'Saved Contact');
assert.equal(customerDetails.companyName, 'Saved Company');
assert.equal(customerDetails.customerId, 'CUST-SAVED');
assert.equal(customerDetails.billingAddress, 'Saved Billing');
assert.equal(customerDetails.shippingAddress, 'Saved Shipping');
assert.equal(customerDetails.country, 'India');
assert.equal(customerDetails.state, 'Karnataka');
assert.equal(customerDetails.email, 'saved@example.test');
assert.equal(customerDetails.gstNumber, '29ABCDE1234F1Z5');
assert.equal(hasCustomerPOCustomerData(customerDetails), true);
assert.equal(hasCustomerPOCustomerData({}), false);

const identifiedQuotation = quotation('QT-ID-1', 'PE-ID-1');
identifiedQuotation.payload.customerDetails.customerId = 'customer-1';
const otherCustomerQuotation = quotation('QT-ID-2', 'PE-ID-1');
otherCustomerQuotation.payload.customerDetails.customerId = 'customer-2';
assert.deepEqual(
  getEligibleQuotationsForProject(
    [identifiedQuotation, otherCustomerQuotation],
    'PE-ID-1',
    { customerId: 'customer-1' }
  ).map((record) => record.reference),
  ['QT-ID-1']
);
assert.equal(
  resolveCustomerPOQuotation(
    [otherCustomerQuotation],
    'PE-ID-1',
    '',
    { customerId: 'customer-1' }
  ).status,
  'customer-mismatch'
);

const quantityQuotation = {
  reference: 'QT-TIER-1',
  balanceStatus: 'Pending',
  payload: {
    quotationDetails: {
      quotationNumber: 'QT-TIER-1',
      quotationTemplate: 'quantity_based_pricing',
      taxMode: 'export',
      templateSnapshot: {
        templateType: 'quantity_based',
        pricing: { tierRule: 'ranges' },
        quantityTiers: [
          { id: 'tier-500', label: 'Up to 500 pcs', threshold: 500 },
          { id: 'tier-1000', label: 'Up to 1,000 pcs', threshold: 1000 }
        ]
      }
    },
    items: [
      { itemCode: 'MASTER-1', partNo: 'PART-1', itemName: '', unit: 'Nos', gst: '', quantity: '', unitPrice: '', tierPrices: { 'tier-500': '15', 'tier-1000': '14' } },
      { drawingNo: 'PART-2', itemName: 'Bracket', unit: 'Each', gst: '', quantity: '', unitPrice: '', tierPrices: { 'tier-500': '8', 'tier-1000': '7' } }
    ]
  }
};
const mappedTierItems = mapQuotationItemsToCustomerPO(quantityQuotation, [{
  item_code: 'MASTER-1',
  material_name: 'Rotor',
  unit: 'Nos',
  hsn_code: '8483'
}]);
assert.equal(mappedTierItems.length, 2);
assert.equal(mappedTierItems[0].partNumber, 'PART-1');
assert.equal(mappedTierItems[0].itemName, 'Rotor');
assert.equal(mappedTierItems[0].hsnSac, '8483');
assert.equal(mappedTierItems[0].quantity, '');
assert.equal(mappedTierItems[0].unitPrice, '');
assert.equal(validateQuotationItemsForCustomerPO(quantityQuotation, mappedTierItems), '');
const selectedTier = calculateTierPricedItem(
  { ...mappedTierItems[0], quantity: 750 },
  { quantityTiers: mappedTierItems[0].quantityPricing.quantityTiers, pricing: { tierRule: 'ranges' } }
);
assert.equal(selectedTier.unitPrice, 14);
assert.equal(selectedTier.amount, 10500);
assert.equal(selectedTier.selectedTierId, 'tier-1000');
const incompleteTierQuotation = {
  ...quantityQuotation,
  payload: {
    ...quantityQuotation.payload,
    items: quantityQuotation.payload.items.map((item, index) =>
      index === 1 ? { ...item, tierPrices: {} } : item
    )
  }
};
assert.equal(
  validateQuotationItemsForCustomerPO(
    incompleteTierQuotation,
    mapQuotationItemsToCustomerPO(incompleteTierQuotation)
  ),
  'Quotation QT-TIER-1 line 2 has no saved unit price or usable quantity-tier price.'
);
const standardQuotation = {
  reference: 'QT-STANDARD-1',
  payload: {
    quotationDetails: { quotationNumber: 'QT-STANDARD-1', taxMode: 'intra' },
    items: [{
      itemName: 'Bearing',
      itemCode: 'MASTER-2',
      drawing_no: 'BRG-1',
      quantity: 4,
      unit: 'Each',
      unitPrice: 25,
      hsnCode: '8482',
      gst: '18'
    }]
  }
};
const [standardItem] = mapQuotationItemsToCustomerPO(standardQuotation);
assert.equal(standardItem.partNumber, 'BRG-1');
assert.equal(standardItem.quantity, 4);
assert.equal(standardItem.unitPrice, 25);
assert.equal(standardItem.hsnSac, '8482');
assert.equal(validateQuotationItemsForCustomerPO(standardQuotation, [standardItem]), '');

const datedQuotation = {
  reference: 'QT-DATED-1',
  payload: {
    quotationDetails: {
      quotationNumber: 'QT-DATED-1',
      deliveryDueDate: '2026-09-20'
    },
    items: [
      { itemName: 'Item with line date', quantity: 1, unitPrice: 10, deliveryDate: '2026-09-15' },
      { itemName: 'Item with invalid date', quantity: 1, unitPrice: 20, dueDate: '2026-02-30' }
    ]
  }
};
const mappedDatedItems = mapQuotationItemsToCustomerPO(datedQuotation, [], '2026-10-01');
assert.equal(mappedDatedItems[0].dueDate, '2026-09-15');
assert.equal(mappedDatedItems[1].dueDate, '2026-09-20');
const projectDateFallback = mapQuotationItemsToCustomerPO({
  payload: {
    quotationDetails: { quotationNumber: 'QT-PROJECT-DATE' },
    items: [{ itemName: 'Project date item', dueDate: 'not-a-date' }]
  }
}, [], '2026-10-01');
assert.equal(projectDateFallback[0].dueDate, '2026-10-01');
assert.equal(mapQuotationItemsToCustomerPO({
  payload: { quotationDetails: {}, items: [{ itemName: 'No date item' }] }
}, [], '2026-02-30')[0].dueDate, '');

const amountItem = { quantity: '2', unitPrice: '20', amount: '40', amountManual: false };
const amountOverridden = updateCustomerPOItemField(amountItem, 'amount', '35.25');
assert.equal(resolveCustomerPOItemAmount(amountOverridden, 40).amount, 35.25);
const quantityChanged = updateCustomerPOItemField(amountOverridden, 'quantity', '3');
assert.equal(quantityChanged.amountManual, false);
assert.equal(
  resolveCustomerPOItemAmount(
    quantityChanged,
    calculateLineAmount(quantityChanged.quantity, quantityChanged.unitPrice)
  ).amount,
  60
);
const priceChanged = updateCustomerPOItemField(amountOverridden, 'unitPrice', '25');
assert.equal(priceChanged.amountManual, false);
assert.equal(
  resolveCustomerPOItemAmount(
    priceChanged,
    calculateLineAmount(priceChanged.quantity, priceChanged.unitPrice)
  ).amount,
  50
);
const amountCleared = updateCustomerPOItemField(amountOverridden, 'amount', '');
assert.equal(resolveCustomerPOItemAmount(amountCleared, 40).amountError, true);
assert.equal(
  validateCustomerPOItemForSave({
    quantity: 2, unitPrice: 20, gst: '18', amount: 40, dueDate: '2026-02-30'
  }),
  'Due Date must be a valid YYYY-MM-DD date.'
);
assert.equal(
  validateCustomerPOItemForSave({ quantity: 0, unitPrice: 20, gst: '18', amount: 40 }),
  'Quantity must be greater than zero.'
);
assert.equal(
  validateCustomerPOItemForSave({ quantity: 1, unitPrice: -1, gst: '18', amount: 40 }),
  'Price must be a non-negative number.'
);
assert.equal(
  validateCustomerPOItemForSave({ quantity: 1, unitPrice: 10, gst: '101', amount: 10 }),
  'GST must be a number between 0 and 100.'
);
assert.equal(
  validateCustomerPOItemForSave({ quantity: 1, unitPrice: 10, gst: '18', amount: -1 }),
  'Amount must be a non-negative number.'
);
const tierPriceItem = { quantityPricing: { quantityTiers: [] }, unitPrice: 14, amount: 28, amountManual: true };
assert.equal(updateCustomerPOItemField(tierPriceItem, 'unitPrice', '15').unitPriceManual, true);
assert.equal(updateCustomerPOItemField(tierPriceItem, 'quantity', '3').unitPriceManual, false);

const [page, quotationRoutes, customerPoRoutes, quotationCss, pdfGenerator] = await Promise.all([
  readFile(new URL('../src/pages/CustomerPurchaseOrderPage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../server/quotationRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../server/customerPurchaseOrderRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/styles/quotation.css', import.meta.url), 'utf8'),
  readFile(new URL('../src/services/pdfGenerator.js', import.meta.url), 'utf8')
]);

assert.match(page, /getEnquiry\(projectId\)/);
assert.match(page, /getMaster\('customers', project\.customerId\)/);
assert.match(page, /resolveCustomerPOQuotation\(quotations, projectId/);
assert.doesNotMatch(page, /getInventoryItem/);
assert.doesNotMatch(page, /mapQuotationItemsToCustomerPO/);
assert.doesNotMatch(page, /validateQuotationItemsForCustomerPO/);
assert.doesNotMatch(page, /setItems\(quotationItems\)/);
assert.match(page, /getCustomerPOQuotationCustomerDetails\(quotation, projectLink\.customer\)/);
assert.match(page, /Customer details populated from Sales Quotation/);
assert.match(page, /calculateTierPricedItem\(item/);
assert.match(page, /value=\{item\.partNumber \|\| ''\}\s*onChange=\{\(e\) => handleFieldChange\(idx, 'partNumber', e\.target\.value\)\}/);
assert.match(page, /handleFieldChange\(idx, 'partNumber'/);
assert.match(page, /<th style=\{\{ textAlign: 'left' \}\}>Item \/ Part No\.<\/th>/);
assert.match(page, /<col style=\{\{ width: '15%' \}\}\s*\/><col style=\{\{ width: '30%' \}\}\s*\/>/);
assert.match(page, /customer-po-print-sheet/);
assert.match(page, /orientation: 'landscape'/);
assert.match(quotationCss, /\.customer-po-print-sheet \.doc-items-table\s*\{[^}]*table-layout:\s*fixed/s);
assert.match(quotationCss, /\.customer-po-print-sheet \.customer-po-part-number\s*\{[^}]*overflow-wrap:\s*anywhere/s);
assert.match(quotationCss, /\.customer-po-print-sheet \.customer-po-description,\s*\.customer-po-print-sheet \.customer-po-description \.doc-item-title\s*\{[^}]*word-break:\s*normal/s);
assert.match(quotationCss, /\.customer-po-print-sheet \.customer-po-description,\s*\.customer-po-print-sheet \.customer-po-description \.doc-item-title\s*\{[^}]*font-weight:\s*400/s);
assert.match(quotationCss, /\.doc-items-table th\s*\{[^}]*font-weight:\s*700/s);
assert.match(quotationCss, /\.customer-po-print-sheet \.doc-items-table tr,\s*\.customer-po-print-sheet \.doc-items-table td,\s*\.customer-po-print-sheet \.doc-items-table th\s*\{\s*height:\s*auto !important/s);
assert.match(pdfGenerator, /const addCustomerPOTablePages = \(pdf, canvas, sheet\) =>/);
assert.match(pdfGenerator, /const paginatedCustomerPO = docElement\.classList\.contains\('customer-po-print-sheet'\)/);
assert.match(pdfGenerator, /const repeatedHeader = segments\.length > 0/);
assert.doesNotMatch(page, /<th[^>]*>Drawing No\.<\/th>/);
const poItemsTable = page.match(/<table className="item-table">([\s\S]*?)<\/table>/)?.[1] || '';
const poItemHeaders = [...poItemsTable.matchAll(/<th[^>]*>(.*?)<\/th>/g)].map(([, label]) => label);
assert.deepEqual(poItemHeaders, [
  'SL.No', 'Item / Part No.', 'Item Description', 'HSN/SAC', 'Qty', 'Unit',
  'Price', 'GST%', 'Due Date', 'Amount', 'Action'
]);
assert.doesNotMatch(poItemsTable, /Item ID|item\.itemCode|item\.itemId|readOnly/);
assert.match(poItemsTable, /handleFieldChange\(idx, 'itemName'/);
assert.match(poItemsTable, /handleFieldChange\(idx, 'partNumber'/);
assert.match(poItemsTable, /handleFieldChange\(idx, 'hsnSac'/);
assert.match(poItemsTable, /handleFieldChange\(idx, 'quantity'/);
assert.match(poItemsTable, /handleFieldChange\(idx, 'unitPrice'/);
assert.match(poItemsTable, /handleFieldChange\(idx, 'gst'/);
assert.match(poItemsTable, /handleFieldChange\(idx, 'dueDate'/);
assert.match(poItemsTable, /handleFieldChange\(idx, 'amount'/);
assert.match(poItemsTable, /<AddableSelect value=\{item\.unit/);
assert.match(poItemsTable, /value=\{item\.gst \?\? ''\}/);
assert.match(poItemsTable, /Manual amount; Qty or Price changes recalculate it\./);
assert.match(poItemsTable, /type="date"[\s\S]*value=\{item\.dueDate \|\| ''\}/);
assert.match(page, /calculateGSTAmount\(amount, gstPercent\)/);
assert.match(page, /calculateTotals\(computedItems, poDetails\.discount, taxMode\)/);
assert.match(page, /setItems\(items\.filter\(\(_, i\) => i !== idx\)\)/);
assert.match(page, /setItems\(\[\.\.\.items, \{ \.\.\.emptyItem \}\]\)/);
assert.match(page, /partNumber: item\.partNumber \|\| item\.drawingNo \|\| item\.drawingNumber \|\| ''\s*\}\)\)/);
assert.match(page, /<td className="text-center">\{item\.dueDate \|\| '-'\}<\/td>/);
assert.match(page, /item\.partNumber \|\| item\.drawingNo \|\| item\.drawingNumber \|\| '-'/);
assert.doesNotMatch(page, /quotationDetails\.discount/);
assert.doesNotMatch(page, /quotationDetails\.currency/);
assert.doesNotMatch(page, /quotationDetails\.taxMode/);
assert.match(page, /Multiple eligible Sales Quotations/);
assert.match(page, /No eligible Sales Quotation found/);
assert.doesNotMatch(page, /getFullProjectData|localStorage|indexedDB|directData\.items/);
assert.match(quotationRoutes, /SELECT \* FROM quotations WHERE deleted_at IS NULL ORDER BY/);
assert.match(quotationRoutes, /payload: \{\s*\.\.\.payload/);
assert.match(quotationRoutes, /unit_price,line_amount,payload/);
assert.match(customerPoRoutes, /validateCustomerPOReferences\(client, livePayload\)/);
assert.match(customerPoRoutes, /Quotation \$\{quotationRef\} is not linked to Project ID/);
assert.match(customerPoRoutes, /Due Date must be a valid YYYY-MM-DD date/);
assert.match(customerPoRoutes, /JSON\.stringify\(itemData\)/);
assert.match(customerPoRoutes, /SELECT item_data FROM customer_purchase_order_items/);

console.log('Customer PO resolves only eligible PostgreSQL quotations and does not choose ambiguously.');

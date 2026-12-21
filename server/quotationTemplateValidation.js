import { validateQuantityTiers } from '../src/utils/quotationPricing.js';

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const validId = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const validFieldTypes = new Set(['text', 'textarea', 'number', 'select', 'readonly']);
const requiredColumnIds = {
  standard: ['itemName', 'quantity', 'unitPrice', 'amount'],
  quantity_based: ['partNumber', 'itemName', 'unit', 'gst']
};
const booleanDisplayKeys = ['currency', 'tax', 'companyInfo', 'customerInfo', 'terms', 'header', 'footer'];

const safeString = (value, label, maxLength) => {
  const result = String(value ?? '').trim();
  if (result.length > maxLength) throw badRequest(`${label} must be ${maxLength} characters or fewer.`);
  return result;
};

const normalizeColumns = (value) => {
  if (!Array.isArray(value) || value.length === 0) throw badRequest('At least one quotation column is required.');
  const seen = new Set();
  return value.map((column, index) => {
    const id = safeString(column?.id, `Column ${index + 1} ID`, 48);
    const label = safeString(column?.label, `Column ${index + 1} label`, 80);
    const type = String(column?.type || 'text');
    if (!validId.test(id)) throw badRequest(`Column ${index + 1} has an invalid ID.`);
    if (seen.has(id)) throw badRequest(`Column ID "${id}" is duplicated.`);
    if (!label) throw badRequest(`Column ${index + 1} needs a label.`);
    if (!validFieldTypes.has(type)) throw badRequest(`Column "${label}" has an unsupported field type.`);
    seen.add(id);
    return {
      ...column,
      id,
      label,
      type,
      required: column?.required === true
    };
  });
};

export const validateQuotationTemplate = ({ name, description = '', templateType, config }) => {
  const normalizedName = safeString(name, 'Template name', 100);
  const normalizedDescription = safeString(description, 'Template description', 1000);
  if (!normalizedName) throw badRequest('Template name is required.');
  if (!['standard', 'quantity_based'].includes(templateType)) throw badRequest('Template type must be Standard or Quantity-Based Pricing.');
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw badRequest('Template configuration is required.');

  const normalizedConfig = { ...config, templateType, columns: normalizeColumns(config.columns) };
  const columnIds = new Set(normalizedConfig.columns.map((column) => column.id));
  for (const id of requiredColumnIds[templateType]) {
    if (!columnIds.has(id)) throw badRequest(`Template configuration must include the "${id}" column.`);
  }

  const tiers = config.quantityTiers ?? [];
  if (templateType === 'quantity_based') {
    const tierError = validateQuantityTiers(tiers);
    if (tierError) throw badRequest(tierError);
  } else if (!Array.isArray(tiers)) {
    throw badRequest('Quantity tiers must be an array.');
  }

  const pricing = config.pricing && typeof config.pricing === 'object' ? config.pricing : {};
  const tierRule = String(pricing.tierRule || 'ranges');
  if (!['ranges', 'exact'].includes(tierRule)) throw badRequest('Unsupported quantity pricing rule.');
  const units = Array.isArray(config.units)
    ? [...new Set(config.units.map((unit) => safeString(unit, 'Unit option', 40)).filter(Boolean))]
    : [];
  if (units.length === 0) throw badRequest('At least one unit option is required.');

  const displaySource = config.display && typeof config.display === 'object' ? config.display : {};
  const display = Object.fromEntries(booleanDisplayKeys.map((key) => [key, displaySource[key] !== false]));
  const taxDefault = Number(config.tax?.defaultGst ?? 18);
  if (!Number.isFinite(taxDefault) || taxDefault < 0 || taxDefault > 100) throw badRequest('Default GST must be between 0 and 100.');

  const layoutSource = config.layout && typeof config.layout === 'object' ? config.layout : {};
  const pageSize = ['A4', 'A3', 'Letter'].includes(layoutSource.pageSize) ? layoutSource.pageSize : 'A4';
  const orientation = ['portrait', 'landscape'].includes(layoutSource.orientation) ? layoutSource.orientation : 'portrait';
  const branding = config.branding && typeof config.branding === 'object' ? config.branding : {};
  const logoUrl = safeString(branding.logoUrl, 'Logo URL', 2048);
  if (logoUrl && !/^https:\/\//i.test(logoUrl) && !/^data:image\/(?:png|jpeg|webp);base64,/i.test(logoUrl)) {
    throw badRequest('Logo must use HTTPS or a supported image data URL.');
  }

  normalizedConfig.quantityTiers = tiers.map((tier) => ({
    id: String(tier.id).trim(),
    threshold: Number(tier.threshold),
    label: String(tier.label).trim()
  }));
  normalizedConfig.pricing = { ...pricing, tierRule };
  normalizedConfig.units = units;
  normalizedConfig.display = display;
  normalizedConfig.sections = {
    companyInfo: display.companyInfo,
    customerInfo: display.customerInfo,
    terms: display.terms,
    ...(config.sections || {})
  };
  normalizedConfig.tax = { ...(config.tax || {}), defaultGst: taxDefault };
  normalizedConfig.termsAndConditions = safeString(config.termsAndConditions, 'Default terms and conditions', 10000);
  normalizedConfig.header = {
    ...(config.header || {}),
    title: safeString(config.header?.title || 'Quotation', 'Header title', 120),
    text: safeString(config.header?.text, 'Header text', 2000)
  };
  normalizedConfig.footer = safeString(config.footer, 'Footer text', 2000);
  normalizedConfig.branding = { logoUrl };
  normalizedConfig.layout = { pageSize, orientation };
  const configJson = JSON.stringify(normalizedConfig);
  if (Buffer.byteLength(configJson) > 1024 * 1024) throw badRequest('Template configuration exceeds the 1 MB size limit.');
  return { name: normalizedName, description: normalizedDescription, templateType, config: normalizedConfig };
};

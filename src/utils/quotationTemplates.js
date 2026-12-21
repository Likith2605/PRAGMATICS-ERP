export const CORE_QUOTATION_COLUMNS = [
  { id: 'partNumber', label: 'Item / Part No.', type: 'text', width: '150px' },
  { id: 'itemName', label: 'Item Description', type: 'text', main: true, width: '260px', required: true },
  { id: 'hsnSac', label: 'HSN/SAC', type: 'text', width: '110px' },
  { id: 'quantity', label: 'Qty', type: 'number', width: '90px', required: true },
  { id: 'unit', label: 'Unit', type: 'select', width: '110px' },
  { id: 'unitPrice', label: 'Price', type: 'number', width: '125px', required: true },
  { id: 'gst', label: 'GST%', type: 'number', width: '85px' },
  { id: 'amount', label: 'Amount', type: 'readonly', width: '140px' }
];

export const ITEM_COLUMNS = CORE_QUOTATION_COLUMNS.slice(0, 2);
export const COMMON_COLUMNS = CORE_QUOTATION_COLUMNS.slice(2);
export const DEFAULT_QUOTATION_TEMPLATES = [
  {
    id: 'standard_part',
    label: 'Standard Quotation',
    columns: CORE_QUOTATION_COLUMNS
  },
  {
    id: 'machine_equipment',
    label: 'Machine / Equipment',
    columns: [
      ...CORE_QUOTATION_COLUMNS,
      { id: 'techSpecs', label: 'Tech Specs', type: 'textarea', secondary: true, width: '200px' },
      { id: 'scope', label: 'Scope of Supply', type: 'textarea', secondary: true, width: '180px' }
    ]
  }
];

export const getQuotationTemplates = () => {
  if (typeof localStorage === 'undefined') return DEFAULT_QUOTATION_TEMPLATES;
  try {
    const stored = JSON.parse(localStorage.getItem('customQuotationTemplates') || '[]');
    return [...DEFAULT_QUOTATION_TEMPLATES, ...(Array.isArray(stored) ? stored : [])];
  } catch {
    return DEFAULT_QUOTATION_TEMPLATES;
  }
};

export const getTemplateConfig = (template, templates = []) => {
  if (!template) return null;
  const direct = template.config || template.templateSnapshot || template;
  if (Array.isArray(direct.columns)) return direct;
  const id = typeof template === 'string' ? template : template.id || template.quotationTemplate;
  const listed = templates.find((candidate) => candidate.id === id);
  if (listed?.config?.columns) return listed.config;
  const builtIn = DEFAULT_QUOTATION_TEMPLATES.find((candidate) => candidate.id === id);
  if (builtIn) return { ...builtIn, templateType: 'standard' };
  return null;
};

const getLegacyTemplateColumns = (templateId) => {
  if (typeof localStorage === 'undefined') return [];
  try {
    const stored = JSON.parse(localStorage.getItem('customQuotationTemplates') || '[]');
    const legacy = Array.isArray(stored) ? stored.find((template) => template.id === templateId) : null;
    if (!legacy) return [];
    const extra = (legacy.columns || []).filter((column) =>
      !CORE_QUOTATION_COLUMNS.some((base) => base.id === column.id) && column.id !== 'drawingNo'
    );
    return [...CORE_QUOTATION_COLUMNS, ...extra];
  } catch {
    return [];
  }
};

export const getTemplateColumns = (template, templates = []) => {
  const config = getTemplateConfig(template, templates);
  if (config?.columns) return config.columns;
  const id = typeof template === 'string' ? template : template?.id || template?.quotationTemplate;
  return getLegacyTemplateColumns(id);
};

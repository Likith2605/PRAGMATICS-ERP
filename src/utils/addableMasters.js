import { hasAnyPermission, hasPermission } from './permissions.js';
import { createMaster, getCachedMasters, listMasters } from '../services/masterApi.js';

export const DEFAULT_UNITS = [
  'Nos', 'Set', 'Pair', 'Kit', 'Assembly', 'Kg', 'g', 'm', 'mm', 'L', 'Box', 'Pack', 'Roll', 'Bundle'
];

export const DEFAULT_INVENTORY_CATEGORIES = [
  'Raw Material', 'Standard Part', 'Machined Component', 'Fastener', 'Consumable'
];

const normalize = (value) => String(value || '').trim().toLocaleLowerCase();

/*
 * Units and inventory categories are permanent master records. The only
 * authority is /api/masters/uoms and /api/masters/inventoryCategories. The
 * browser arrays (`customUnits`, `deletedDefaultUnits`,
 * `customInventoryCategories`, `deletedDefaultInventoryCategories`) are never
 * read as a live option source.
 */
const authorityValues = (kind, field) => getCachedMasters(kind)
  .map((record) => String(record?.[field] ?? record?.name ?? '').trim())
  .filter(Boolean);

export const getCustomUnits = () => [...new Set(authorityValues('uoms', 'code'))];
export const getAvailableUnits = () => [...new Set([...DEFAULT_UNITS, ...getCustomUnits()])];
export const getInventoryCategories = () => [...new Set([
  ...DEFAULT_INVENTORY_CATEGORIES,
  ...authorityValues('inventoryCategories', 'name')
])];

export const hydrateAddableMasterAuthority = async () => {
  const requests = [];
  if (hasAnyPermission(['inventory.view', 'purchase_request.view', 'material_request.view', 'settings.view'])) {
    requests.push(listMasters('uoms'));
  }
  if (hasAnyPermission(['inventory.view', 'store.module', 'settings.view'])) {
    requests.push(listMasters('inventoryCategories'));
  }
  await Promise.all(requests);
};

export const addCustomUnit = async ({ name, symbol }) => {
  const code = String(symbol || name || '').trim();
  if (!code) throw new Error('Unit symbol is required.');
  if (getAvailableUnits().some((unit) => normalize(unit) === normalize(code))) {
    throw new Error(`Unit symbol “${code}” already exists.`);
  }
  const response = await createMaster('uoms', {
    code,
    name: String(name || code).trim(),
    symbol: code,
    description: ''
  });
  return response.record?.code || code;
};

export const addInventoryCategory = async (name) => {
  if (!hasPermission('inventory.adjust')) throw new Error('Permission denied: inventory.adjust.');
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Category name is required.');
  if (getInventoryCategories().some((category) => normalize(category) === normalize(cleanName))) {
    throw new Error(`Category “${cleanName}” already exists.`);
  }
  const response = await createMaster('inventoryCategories', { name: cleanName });
  return response.record?.name || cleanName;
};

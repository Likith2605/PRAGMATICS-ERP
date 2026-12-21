export const STORE_MANAGER_PERMISSION_MATRIX = Object.freeze([
  'store.module',
  'delivery.view',
  'delivery.create',
  'delivery.sales_order.lookup',
  'delivery.invoice.lookup',
  'material_request.view',
  'material_request.create',
  'material_request.edit',
  'material_request.submit',
  'material_request.approve',
  'material_issue.view',
  'material_issue.create',
  'material_issue.confirm',
  'material_return.view',
  'material_return.create',
  'inventory.view',
  'inventory.manage',
  'inventory.adjust',
  'inventory.transaction.view',
  'purchase_request.create',
  'purchase_request.view',
  'store.audit.view',
  'employee.view',
  'project.view',
  'job_card.view',
  'ht_outsource.view',
  'ht_outsource.store_action',
  'indent.view',
  'indent.create',
  'indent.edit',
  'indent.submit',
  'purchase.order.receipt.view',
  'receipt.view',
  'receipt.create',
  'receipt.quality.manage',
  'arrival.create',
  'rejection.view',
  'rejection.forward',
  'debitnote.view',
  'debitnote.create'
]);

export const STORE_MANAGER_REQUIRED_READ_PERMISSIONS = Object.freeze([
  'store.module',
  'delivery.sales_order.lookup',
  'delivery.invoice.lookup',
  'material_request.view',
  'material_issue.view',
  'material_return.view',
  'inventory.view',
  'inventory.transaction.view',
  'purchase_request.view',
  'indent.view',
  'purchase.order.receipt.view',
  'receipt.view'
]);

export const withStoreManagerPermissions = (roleKey, permissions) => {
  const configured = Array.isArray(permissions) ? permissions : [];
  if (roleKey !== 'store_manager') return configured;
  return [...new Set([...configured, ...STORE_MANAGER_PERMISSION_MATRIX])];
};

export const withDeliveryChallanDepartmentPermissions = (roleKey, permissions) => {
  const configured = Array.isArray(permissions) ? permissions : [];
  if (['sales_manager', 'sales_employee', 'sales_executive'].includes(roleKey)) {
    return [...new Set([...configured.filter((permission) => !['delivery.view', 'delivery.create'].includes(permission)), 'delivery.status.view'])];
  }
  if (['store_manager', 'store_incharge', 'store_employee'].includes(roleKey)) {
    return [...new Set([...configured, 'delivery.view', 'delivery.create', 'delivery.status.view', 'delivery.sales_order.lookup', 'delivery.invoice.lookup'])];
  }
  return configured;
};

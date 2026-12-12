export const blankMachineryAsset = () => ({
  name: '',
  serialNumber: '',
  modelNumber: '',
  location: '',
  department: '',
  employeeId: '',
  machineTypeId: '',
  machineCategoryId: '',
  machineMake: '',
  purchaseCost: '',
  purchaseDate: '',
  warrantyPeriodDays: '',
  maintenanceFrequencyDays: '',
  nextMaintenanceDate: '',
  status: 'Active',
  description: '',
  customFields: []
});

const dateInputValue = (value) => {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
};

export const machineryAssetFormValue = (asset) => {
  const source = asset || {};
  return {
    ...blankMachineryAsset(),
    ...source,
    purchaseDate: dateInputValue(source.purchaseDate),
    nextMaintenanceDate: dateInputValue(source.nextMaintenanceDate),
    customFields: (Array.isArray(source.customFields) ? source.customFields : []).map((field) => ({
      id: field.id || crypto.randomUUID(),
      name: field.name || field.fieldName || '',
      value: field.value ?? field.fieldValue ?? ''
    }))
  };
};

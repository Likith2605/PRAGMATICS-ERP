import assert from 'node:assert/strict';
import { blankMachineryAsset, machineryAssetFormValue } from '../src/utils/machineryAssetForm.js';

const freshForm = machineryAssetFormValue(null);
assert.deepEqual(freshForm, blankMachineryAsset());
assert.equal(freshForm.status, 'Active');
assert.deepEqual(freshForm.customFields, []);

const existingForm = machineryAssetFormValue({
  purchaseDate: '2025-03-04T00:00:00.000Z',
  nextMaintenanceDate: '2025-06-04',
  customFields: [{ id: 'field-1', fieldName: 'Power', fieldValue: '5 kW' }]
});
assert.equal(existingForm.purchaseDate, '2025-03-04');
assert.equal(existingForm.nextMaintenanceDate, '2025-06-04');
assert.deepEqual(existingForm.customFields, [{ id: 'field-1', name: 'Power', value: '5 kW' }]);

console.log('Machinery asset form initialization passed.');

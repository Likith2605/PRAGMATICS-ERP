/**
 * New Inspection Project Project ID suggestions and manual entry guard.
 *
 * Source-only plus pure-helper checks: no database writes, no browser storage
 * access, and no running backend required.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const {
  applySalesOrderDrawingSelection,
  applySalesOrderProjectSelection,
  buildSalesOrderProjectOptions,
  findSalesOrderDrawingItem,
  findSalesOrderProjectOption,
  hasInspectionProjectForProjectId
} = await import('../src/utils/salesOrderProjectOptions.js');

let passed = 0;
const check = (condition, label) => {
  assert.ok(condition, label);
  passed += 1;
  console.log(`PASS ${label}`);
};
const equal = (actual, expected, label) => {
  assert.deepEqual(actual, expected, label);
  passed += 1;
  console.log(`PASS ${label}`);
};

const makeOrder = ({
  projectId = 'PE-2627-0001',
  soNumber = 'SO-1',
  poNumber = 'PO-1',
  customer = 'Acme Engineering',
  status = 'Confirmed',
  orderStatus = 'Confirmed',
  drawings = ['DWG-1', 'DWG-2'],
  ...rest
} = {}) => ({
  reference: soNumber,
  status,
  payload: {
    soDetails: { projectId, soNumber, customerPoNumber: poNumber, orderStatus },
    customerDetails: { companyName: customer },
    items: drawings.map((drawingNo, index) => ({
      drawingNo,
      itemName: `Part ${index + 1}`,
      materialSpec: index === 0 ? 'MS' : 'SS'
    }))
  },
  ...rest
});

const blankForm = {
  projectId: '',
  drawingNumber: '',
  partName: '',
  material: '',
  customerName: '',
  customerPO: '',
  remarks: ''
};

console.log('\n== 1-5: suggestions come only from eligible Sales Orders');
const active = makeOrder();
equal(buildSalesOrderProjectOptions([active]).map((option) => option.projectId), ['PE-2627-0001'],
  'eligible Sales Order Project IDs populate the suggestions');

const legacyLinked = makeOrder({ projectId: 'PE-2021-0001', soNumber: 'SO-LEGACY' });
equal(buildSalesOrderProjectOptions([legacyLinked]).map((option) => option.projectId), ['PE-2021-0001'],
  'an old ID is suggested only when it is linked to a real Sales Order');
equal(buildSalesOrderProjectOptions([active]).map((option) => option.projectId), ['PE-2627-0001'],
  'unlinked old IDs are absent from the suggestions');

const duplicate = makeOrder({
  projectId: 'pe-2627-0001',
  soNumber: 'SO-2',
  poNumber: 'PO-2',
  drawings: ['DWG-2', 'DWG-3']
});
const deduped = buildSalesOrderProjectOptions([active, duplicate]);
equal(deduped.map((option) => option.projectId), ['PE-2627-0001'],
  'duplicate Project ID suggestions appear only once');
equal(deduped[0].drawingNumbers, ['DWG-1', 'DWG-2', 'DWG-3'],
  'related drawing numbers are unique and come only from the linked Sales Orders');

equal(buildSalesOrderProjectOptions([makeOrder({ status: 'Cancelled' })]), [],
  'cancelled Sales Orders are excluded');
equal(buildSalesOrderProjectOptions([makeOrder({ orderStatus: 'Cancelled' })]), [],
  'cancelled payload status is excluded');
equal(buildSalesOrderProjectOptions([makeOrder({ status: 'Void' })]), [],
  'voided Sales Orders are excluded');
equal(buildSalesOrderProjectOptions([makeOrder({ deletedAt: '2026-11-30T00:00:00Z' })]), [],
  'deleted Sales Orders are excluded');
equal(buildSalesOrderProjectOptions([makeOrder({ status: 'Closed' })]).length, 1,
  'existing non-cancelled statuses such as Closed remain eligible');

equal(buildSalesOrderProjectOptions([makeOrder({ projectId: '' })]), [],
  'Sales Orders without a Project ID are excluded');
equal(buildSalesOrderProjectOptions([makeOrder({ projectId: '   ' })]), [],
  'blank Project IDs are excluded');
equal(buildSalesOrderProjectOptions([]), [], 'no eligible Sales Orders produce no suggestions');

console.log('\n== 8: selecting a Sales Order Project ID loads related details');
const selection = findSalesOrderProjectOption(deduped, 'pe-2627-0001');
check(Boolean(selection), 'selected Project ID resolves to its Sales Order option');
equal(selection.customerName, 'Acme Engineering', 'customer comes from the linked Sales Order');
equal(selection.customerPO, 'PO-1', 'customer PO comes from the linked Sales Order');
check(findSalesOrderDrawingItem(selection, 'DWG-1')?.itemName === 'Part 1',
  'drawing selection resolves item details from the linked Sales Order');
equal(findSalesOrderDrawingItem(selection, 'UNRELATED'), null,
  'unrelated drawings are not offered');

const selectedForm = applySalesOrderProjectSelection(blankForm, deduped, 'PE-2627-0001');
equal(selectedForm.partName, 'Part 1', 'selected Sales Order fills the part name');
equal(selectedForm.material, 'MS', 'selected Sales Order fills the material');
equal(selectedForm.customerName, 'Acme Engineering', 'selected Sales Order fills the customer');
equal(selectedForm.customerPO, 'PO-1', 'selected Sales Order fills the customer PO');
const selectedDrawing = applySalesOrderDrawingSelection(selectedForm, deduped, 'DWG-2');
equal(selectedDrawing.partName, 'Part 2', 'related drawing choice fills its own item details');
equal(selectedDrawing.material, 'SS', 'related drawing choice fills its own material');

console.log('\n== 6-7, 9: manual Project ID entry is editable and independent');
const manualForm = applySalesOrderProjectSelection(blankForm, deduped, 'MANUAL-9001');
equal(manualForm.projectId, 'MANUAL-9001', 'manually entered Project ID is accepted');
check(!manualForm.partName && !manualForm.material && !manualForm.customerName && !manualForm.customerPO,
  'unmatched manual IDs do not receive fabricated Sales Order details');

const spacedManual = applySalesOrderProjectSelection(blankForm, deduped, '  MANUAL-9002  ');
equal(spacedManual.projectId, '  MANUAL-9002  ', 'manual Project ID text is not generated or replaced');

const handEntered = {
  ...blankForm,
  projectId: 'MANUAL-9003',
  partName: 'Manual Part',
  material: 'Manual Material',
  customerName: 'Manual Customer',
  customerPO: 'MANUAL-PO'
};
const keptManual = applySalesOrderProjectSelection(handEntered, deduped, 'MANUAL-9004');
equal(keptManual.projectId, 'MANUAL-9004', 'automatic selection logic does not overwrite manual ID entry');
equal(keptManual.customerName, 'Manual Customer', 'manually entered customer is retained');
equal(keptManual.customerPO, 'MANUAL-PO', 'manually entered PO is retained');
equal(keptManual.partName, 'Manual Part', 'manually entered part name is retained');
equal(keptManual.material, 'Manual Material', 'manually entered material is retained');

const manualDrawing = applySalesOrderDrawingSelection(keptManual, deduped, 'MANUAL-DWG');
equal(manualDrawing.drawingNumber, 'MANUAL-DWG', 'manual Drawing Number entry is allowed');
equal(manualDrawing.customerName, 'Manual Customer', 'manual drawing entry does not replace customer details');
check(manualDrawing.partName === 'Manual Part' && manualDrawing.material === 'Manual Material',
  'unmatched manual drawing does not invent item details');

const leftMatched = applySalesOrderProjectSelection(selectedForm, deduped, 'MANUAL-9005');
equal(leftMatched.projectId, 'MANUAL-9005', 'leaving a matched Sales Order preserves the manual ID');
check(!leftMatched.customerName && !leftMatched.customerPO && !leftMatched.partName,
  'stale Sales Order details are cleared when switching to an unmatched manual ID');

console.log('\n== 10-12: page behavior, duplicate guard and source authority');
const page = await read('src/pages/ballooning/NewProject.jsx');
const helper = await read('src/utils/salesOrderProjectOptions.js');
const salesOrderApi = await read('src/services/salesOrderApi.js');
const salesOrderRoute = await read('server/salesOrderRoutes.js');
const salesOrderPage = await read('src/pages/SalesOrderPage.jsx');

check(page.includes("import { listSalesOrders } from '../../services/salesOrderApi'"),
  'New Inspection Project imports the PostgreSQL Sales Order API');
check(page.includes('buildSalesOrderProjectOptions(await listSalesOrders())'),
  'suggestions are built from the Sales Orders API response');
check(page.includes('type="text"') && page.includes('list="sales-order-project-ids"'),
  'Project ID is a free-text input with Sales Order suggestions');
check(page.includes('<datalist id="sales-order-project-ids">'),
  'Sales Order Project IDs are offered as editable suggestions, not forced options');
check(page.includes('applySalesOrderProjectSelection(prev, projectOptions, enteredProjectId)'),
  'typed Project IDs are handled by the manual-safe selection helper');
check((page.match(/readOnly=\{Boolean\(selectedOption\)\}/g) || []).length === 4,
  'part, customer, material and PO fields stay editable for manual IDs');
check(!page.includes('Select a valid Sales Order Project ID.'),
  'submit does not reject manual IDs that are not linked to a Sales Order');
check(page.includes('No Sales Order Project IDs available'), 'the exact empty state is present');
check(page.includes("api.get('/projects')") &&
  page.includes('hasInspectionProjectForProjectId(existingProjects, form.projectId)'),
  'existing Inspection Projects are checked before creating another');
equal(hasInspectionProjectForProjectId([{ projectId: 'PE-2021-0001' }], 'pe-2021-0001'), true,
  'duplicate detection is case-insensitive');
equal(hasInspectionProjectForProjectId([], 'MANUAL-9001'), false,
  'manual IDs are not duplicates when no Inspection Project exists');
check(page.includes("api.post('/projects'"), 'users can still create an Inspection Project manually');
check(!salesOrderPage.includes("api.post('/projects'"), 'Sales Order creation does not create an Inspection Project');
check(!salesOrderRoute.includes('INSERT INTO projects'), 'Sales Order API does not create an Inspection Project');
check(salesOrderApi.includes("request('/sales-orders')"), 'Sales Orders are fetched through /api/sales-orders');
check(salesOrderRoute.includes('SELECT * FROM sales_orders WHERE deleted_at IS NULL'),
  'the Sales Orders API excludes soft-deleted records in PostgreSQL');

for (const forbidden of ['getAllProjectsSummary', 'getFullProjectData', 'projectTracker', 'legacyPOData', 'localStorage', 'indexedDB', 'enquiry', 'Enquiry']) {
  check(!page.includes(forbidden), `New Inspection Project does not use ${forbidden}`);
  check(!helper.includes(forbidden), `Sales Order option helper does not use ${forbidden}`);
}
check(!/PE-\d{4}-\d{4}/.test(helper), 'the helper contains no hardcoded Project IDs');
check(!/PE-\d{4}-\d{4}/.test(page), 'the page contains no hardcoded Project IDs');

console.log(`\nInspection Project Sales Order Project ID fix: ${passed} checks passed`);

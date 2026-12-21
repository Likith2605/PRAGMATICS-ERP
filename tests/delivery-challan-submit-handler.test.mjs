import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from '@babel/parser';
import { deliveryQuantityRow, normalizeDeliveryQuantity, validateDispatchQuantity } from '../src/utils/deliveryChallanInvoice.js';

const source = await readFile(new URL('../src/pages/DeliveryChallanPage.jsx', import.meta.url), 'utf8');
const ast = parse(source, { sourceType: 'module', plugins: ['jsx'] });
let handlerNode;
for (const statement of ast.program.body) {
  if (statement.type !== 'VariableDeclaration') continue;
  for (const declaration of statement.declarations) {
    if (declaration.id?.name === 'DeliveryChallanPage' && declaration.init?.body?.body) {
      for (const child of declaration.init.body.body) {
        if (child.type === 'VariableDeclaration') {
          const found = child.declarations.find((entry) => entry.id?.name === 'handleSaveDC');
          if (found) handlerNode = found.init;
        }
      }
    }
  }
}
assert.ok(handlerNode, 'extract the real handleSaveDC function from DeliveryChallanPage');
const handlerSource = source.slice(handlerNode.start, handlerNode.end);
assert.match(source, /<form noValidate[\s\S]*?await handleSaveDC\(event\)/, 'real form submit awaits the handler');

const runScenario = async ({ validationFails = false, apiFails = false, itemCount = 1 } = {}) => {
  const calls = { create: 0, saving: [], errors: [], view: [] };
  const savingDCRef = { current: false };
  const payloadItems = Array.from({ length: itemCount }, (_, index) => ({
    invoiceLineId: `line-${index + 1}`, lineNumber: index + 1,
    itemPartNo: `PART-TEST-${index + 1}`, itemDescription: 'Invoice linked dispatch fixture',
    itemName: 'Invoice linked dispatch fixture', quantity: validationFails ? 0 : (itemCount > 1 ? 1 : 2.5), unit: 'Nos',
    invoiceQuantity: itemCount > 1 ? 1 : 10, prevDeliveredQty: itemCount > 1 ? 0 : 1.5,
    remainingQty: itemCount > 1 ? 1 : 8.5, amount: 250
  }));
  const deps = {
    traceDeliverySave: () => {}, savingDCRef, deliveryQuantityRow, normalizeDeliveryQuantity, validateDispatchQuantity,
    setSavingDC: (value) => calls.saving.push(value), setSaveError: (value) => calls.errors.push(value),
    dcDetails: { dcNumber: 'DC-TEST-UI-001', dcDate: '2026-12-21', dispatchDate: '2026-12-21', invoiceRef: 'INV-TEST-001', invoiceNumberManual: 'INV-TEST-001', deliveryLocation: 'Test Ship To, Mysuru', salesOrderRef: '' },
    storeType: 'regular', customerDetails: { customerName: 'Disposable UI Test', companyName: 'Disposable UI Test Ltd', address: 'Test Ship To, Mysuru' }, companyDetails: {},
    computedItems: payloadItems, setSaveErrors: () => {}, setStoreTypeError: () => {},
    dispatchRequests: [], history: [], editingChallan: null, totals: { subtotal: 250, grandTotal: 250 }, amountInWords: 'Two Hundred Fifty Rupees Only', currencyCode: 'INR', totalINR: 250,
    createTokenRef: { current: { token: '', fingerprint: '' } },
    dispatchRequestRepeat: false, setDispatchRequestRepeat: () => {},
    createDeliveryChallan: async (payload, token) => {
      calls.create += 1;
      calls.payload = payload;
      calls.token = token;
      if (apiFails) throw new Error('Simulated API failure');
      return { record: { reference: 'DC-TEST-UI-001', payload, version: 1 } };
    },
    updateDeliveryChallan: async () => { throw new Error('Unexpected edit path'); },
    setEditingChallan: () => {}, setHistory: () => {}, setSelectedDC: (value) => calls.view.push(value),
    setMode: () => {}, setDispatchError: () => {}, listDeliveryChallans: async () => [],
    setHistoryError: () => {}, pullRecordsFromServer: async () => {}, refreshProductionDispatchRequests: async () => {}, setDispatchRequests: () => {}
  };
  const makeHandler = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps; return (${handlerSource});`);
  const handler = makeHandler(deps);
  const priorError = console.error;
  console.error = () => {};
  try {
    await handler({ preventDefault() {}, currentTarget: { checkValidity: () => true } });
  } finally {
    console.error = priorError;
  }
  assert.equal(savingDCRef.current, false, 'saving ref always releases');
  assert.equal(calls.saving.at(-1), false, 'saving state always returns to false');
  return calls;
};

const success = await runScenario();
assert.equal(success.create, 1, `valid invoice-linked dispatch invokes create API exactly once; observed errors: ${JSON.stringify(success.errors)}`);
assert.equal(success.payload.invoiceRef, 'INV-TEST-001');
assert.equal(success.payload.storeType, 'regular');
assert.equal(success.payload.dcDetails.deliveryLocation, 'Test Ship To, Mysuru');
assert.equal(success.payload.items[0].quantity, 2.5);
assert.equal(success.view.length, 1, 'success opens the returned challan');

const invalid = await runScenario({ validationFails: true });
assert.equal(invalid.create, 0, 'invalid dispatch quantity is rejected before API invocation');

const multipleInvoiceRows = await runScenario({ itemCount: 6 });
assert.equal(multipleInvoiceRows.create, 1, 'six invoice rows with dispatch quantity 1 reach the API exactly once');
assert.equal(multipleInvoiceRows.payload.items.length, 6);
assert.ok(multipleInvoiceRows.payload.items.every((line) => line.quantity === 1), 'all six normalized dispatch quantities remain 1 in the payload');

const failed = await runScenario({ apiFails: true });
assert.equal(failed.create, 1, 'API failure scenario reaches the API exactly once');
assert.ok(failed.errors.includes('Simulated API failure'), 'API error is surfaced');

console.log('Delivery Challan real save-handler scenarios passed: success, validation rejection, API failure.');

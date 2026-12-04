/**
 * Test-only mirror of the PostgreSQL stock-posting endpoints.
 *
 * Production code never writes inventory state from the browser: the server
 * endpoint owns balance, ledger, lot and audit writes. Legacy workflow suites
 * assert those side effects through localStorage, so this helper emulates the
 * confirmed server response and mirrors it into browser state. It is installed
 * by tests only and wraps whatever fetch stub is already active.
 */
const postedMovements = new Map();

const read = (key, fallback = []) => {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(key) || 'null');
    return value == null ? fallback : value;
  } catch {
    return fallback;
  }
};
const write = (key, value) => globalThis.localStorage?.setItem(key, JSON.stringify(value));
const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body
});

export const installWorkflowStockPostingStub = () => {
  const upstream = globalThis.fetch;
  if (!upstream || upstream.__workflowStockStub) return upstream;
  const stub = async (input, options = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const receiptMatch = url.pathname.match(/^\/api\/material-receipt-quality-checks\/([^/]+)\/post-stock$/);
    const indentMatch = url.pathname.match(/^\/api\/procurement\/purchase-indent-quality-checks\/([^/]+)\/post-stock$/);
    if (options.method === 'POST' && (receiptMatch || indentMatch)) {
      const qcNumber = decodeURIComponent((receiptMatch || indentMatch)[1]);
      const W = await import('../../src/utils/workflowService.js');
      const S = await import('../../src/utils/storeService.js');
      const qc = W.getQualityCheck(qcNumber);
      if (!qc) return jsonResponse({ error: 'PostgreSQL Quality Check not found; stock cannot be posted.' }, 404);
      if (qc.postedToInventory && postedMovements.has(qcNumber)) {
        return jsonResponse({ record: qc, movements: postedMovements.get(qcNumber), duplicate: true });
      }
      if (!['Approved', 'Partially Approved'].includes(String(qc.status))) {
        return jsonResponse({ error: `Only approved inspection quantity may enter stock (current: ${qc.status}).` }, 409);
      }
      const accepted = (qc.items || []).filter((line) => Number(line.acceptedQty) > 0);
      if (!accepted.length) return jsonResponse({ error: 'No accepted quantity is available to post.' }, 409);

      const receipt = qc.receiptNumber ? W.getReceipt(qc.receiptNumber) : null;
      const nextInv = [...S.getInventoryItems()];
      // Node suites do not hydrate the authority cache before posting, so keep
      // any seeded master rows from localStorage as the server snapshot would.
      for (const item of read('inventoryItems', [])) {
        if (!nextInv.some((known) => String(known.itemCode || '') === String(item.itemCode || ''))) nextInv.push(item);
      }
      const txs = read('stockTransactions', []);
      const movements = [];
      for (const [index, line] of accepted.entries()) {
        const receiptLine = (receipt?.items || []).find((item) =>
          String(item.materialCode || '') === String(line.materialCode || '') ||
          String(item.itemName || '') === String(line.materialName || '')
        );
        const batchNo = line.batchNumber || receiptLine?.batchNumber || '';
        const lotNumber = line.lotNumber || receiptLine?.lotNumber || '';
        const matchIdx = nextInv.findIndex((item) =>
          (line.materialCode && String(item.itemCode || '').toLowerCase() === String(line.materialCode).toLowerCase()) ||
          (line.materialName && String(item.itemName || '').toLowerCase() === String(line.materialName).toLowerCase())
        );
        let balanceAfter;
        if (matchIdx >= 0) {
          balanceAfter = Number(nextInv[matchIdx].currentQty || 0) + Number(line.acceptedQty);
          nextInv[matchIdx] = { ...nextInv[matchIdx], currentQty: balanceAfter };
        } else {
          balanceAfter = Number(line.acceptedQty);
          nextInv.unshift({
            id: `item-${Date.now()}-${index}`,
            itemCode: line.materialCode || '',
            itemName: line.materialName || '',
            category: 'Raw Material',
            hsnSac: '',
            unit: line.unit || 'Nos',
            currentQty: balanceAfter,
            reservedQty: 0,
            location: 'Main Store',
            warehouse: 'Main Store'
          });
        }
        const batchRecord = {
          id: `batch-${qcNumber}-${index + 1}`,
          batchNumber: batchNo,
          supplierBatchNumber: batchNo,
          lotNumber,
          itemCode: line.materialCode || '',
          itemName: line.materialName || '',
          receivedQty: Number(line.receivedQty) || 0,
          acceptedQty: Number(line.acceptedQty),
          rejectedQty: Number(line.rejectedQty) || 0,
          qtyReceived: Number(line.acceptedQty),
          availableQty: Number(line.acceptedQty),
          qcStatus: qc.status,
          status: 'In Stock'
        };
        const batchList = read('inventoryBatches', []);
        const existingBatch = batchList.findIndex((batch) => batch.id === batchRecord.id);
        if (existingBatch >= 0) batchList[existingBatch] = { ...batchList[existingBatch], ...batchRecord };
        else batchList.unshift(batchRecord);
        write('inventoryBatches', batchList);
        const batchCache = S.getInventoryBatches();
        batchCache.splice(0, batchCache.length, ...batchList);
        const movement = {
          id: `stock-movement-${qcNumber}-${index + 1}`,
          line_number: index + 1,
          qc_number: qcNumber,
          receipt_number: qc.receiptNumber || '',
          indent_number: qc.indentNumber || '',
          po_number: qc.poNumber || '',
          material_code: line.materialCode || '',
          material_name: line.materialName || '',
          quantity: Number(line.acceptedQty),
          unit: line.unit || 'Nos',
          balance_before: balanceAfter - Number(line.acceptedQty),
          balance_after: balanceAfter,
          batch_number: batchNo,
          lot_number: lotNumber
        };
        movements.push(movement);
        txs.unshift({
          id: `tx-${Date.now()}-${index}`,
          date: new Date().toISOString().slice(0, 10),
          itemCode: line.materialCode || '-',
          itemName: line.materialName || '-',
          unit: line.unit || 'Nos',
          type: 'IN',
          quantity: Number(line.acceptedQty),
          acceptedQty: Number(line.acceptedQty),
          rejectedQty: Number(line.rejectedQty) || 0,
          balanceAfter,
          reason: 'Purchase Inward (Quality Approved Material)',
          source: 'Quality Approved Material',
          reference: qc.receiptNumber || qc.indentNumber || qcNumber,
          transactionNumber: qc.receiptNumber || qcNumber,
          poReference: qc.poNumber || '',
          poNumber: qc.poNumber || '',
          receiptNumber: qc.receiptNumber || '',
          qcNumber,
          projectId: qc.projectId || '',
          soNumber: qc.soNumber || '',
          indentNumber: qc.indentNumber || '',
          batchNo,
          lotNumber,
          receivedBy: 'Test Store',
          postedAt: new Date().toISOString()
        });
      }
      S.saveInventoryItems(nextInv);
      write('stockTransactions', txs);
      const postedQty = accepted.reduce((sum, line) => sum + Number(line.acceptedQty), 0);
      const record = {
        ...qc,
        postedToInventory: true,
        postedAt: new Date().toISOString(),
        postedBy: 'Test Store',
        inventoryPostedQty: postedQty,
        history: [...(qc.history || []), { action: 'Accepted material added to PostgreSQL inventory', at: new Date().toISOString(), by: 'Test Store' }]
      };
      for (const key of ['qualityChecks']) {
        const list = read(key, []);
        const idx = list.findIndex((item) => String(item.qcNumber) === String(qcNumber));
        if (idx >= 0) { list[idx] = { ...list[idx], ...record }; write(key, list); }
      }
      let postedReceipt = receipt;
      if (receipt) {
        const list = read('materialReceipts', []);
        const idx = list.findIndex((item) => String(item.receiptNumber) === String(qc.receiptNumber));
        if (idx >= 0) {
          postedReceipt = { ...list[idx], postedToInventory: true, inventoryPosted: true };
          list[idx] = postedReceipt;
          write('materialReceipts', list);
        }
      }
      if (qc.indentNumber) {
        const indents = read('purchaseIndents', []);
        const idx = indents.findIndex((item) => String(item.indentNumber) === String(qc.indentNumber));
        if (idx >= 0) {
          indents[idx] = { ...indents[idx], inventoryPosted: true, inventoryPostedQty: postedQty };
          write('purchaseIndents', indents);
        }
      }
      if (qc.poNumber) W.syncPOStatus(qc.poNumber, { force: true });
      postedMovements.set(qcNumber, movements);
      const body = { record, movements, duplicate: false };
      if (receiptMatch) {
        body.receipt = postedReceipt;
        body.inventoryItems = nextInv;
        body.stockTransactions = txs;
      } else {
        body.indent = W.getIndent(qc.indentNumber);
      }
      return jsonResponse(body);
    }
    if (url.pathname === '/api/inventory/lots' && (!options.method || options.method === 'GET')) {
      return jsonResponse({
        records: read('inventoryBatches', []).map((batch) => ({
          id: batch.id,
          item_code: batch.itemCode || '',
          batch_number: batch.batchNumber || '',
          lot_number: batch.lotNumber || '',
          available_qty: batch.availableQty || 0,
          initial_qty: batch.qtyReceived || 0,
          unit: batch.unit || 'Nos',
          status: batch.status || 'Active',
          payload: batch
        }))
      });
    }
    return upstream(input, options);
  };
  stub.__workflowStockStub = true;
  globalThis.fetch = stub;
  return stub;
};

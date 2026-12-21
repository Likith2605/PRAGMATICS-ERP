const text = (value) => String(value ?? '').trim();
const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const itemCodeOf = (item) =>
  text(item?.itemCode || item?.item_code || item?.materialCode || item?.material_id || item?.itemId);
const itemsOf = (payload) =>
  Array.isArray(payload?.items) ? payload.items :
    Array.isArray(payload?.payload?.items) ? payload.payload.items : [];
const poItemKey = (item, index) =>
  text(item?.id || item?.lineId || item?.line_id || item?.lineNumber || item?.lineIndex || index);

export const getProjectSupplySummary = async (client, projectId, itemCodes = []) => {
  const project = text(projectId);
  const codes = [...new Set(itemCodes.map(text).filter(Boolean))];
  const summary = new Map(codes.map((code) => [code, {
    availableQty: 0,
    pendingSupplyQty: 0,
    purchaseQty: 0
  }]));
  if (!project || !codes.length) return summary;

  const balances = await client.query(
    `SELECT item_code,quantity FROM project_store_balances
      WHERE lower(project_id)=lower($1) AND item_code=ANY($2::text[])`,
    [project, codes]
  );
  balances.rows.forEach((row) => {
    const entry = summary.get(text(row.item_code));
    if (entry) entry.availableQty = number(row.quantity);
  });

  const purchaseOrders = await client.query(
    `SELECT po.po_number,po.indent_number,po.status,po.payload
       FROM purchase_orders po
       LEFT JOIN purchase_indents indent ON indent.indent_number=po.indent_number
      WHERE po.deleted_at IS NULL
        AND lower(COALESCE(indent.project_id,''))=lower($1)
        AND upper(COALESCE(po.status,'')) NOT IN ('CANCELLED','CANCELED','REJECTED','DELETED','DRAFT','CLOSED')
      ORDER BY po.po_number`,
    [project]
  );
  const poNumbers = purchaseOrders.rows.map((row) => row.po_number);
  const receivedByPoKey = new Map();
  if (poNumbers.length) {
    const receipts = await client.query(
      `SELECT receipt.po_number,line.po_item_key,COALESCE(SUM(line.received_qty),0)::numeric AS received_qty
         FROM project_store_receipt_lines line
         JOIN project_store_receipts receipt ON receipt.receipt_number=line.receipt_number
        WHERE receipt.po_number=ANY($1::text[]) AND receipt.replacement_resolution_id IS NULL
        GROUP BY receipt.po_number,line.po_item_key`,
      [poNumbers]
    );
    receipts.rows.forEach((row) =>
      receivedByPoKey.set(`${row.po_number}\u0000${row.po_item_key}`, number(row.received_qty)));
  }

  const poQuantityByIndentCode = new Map();
  const pendingPoByCode = new Map();
  purchaseOrders.rows.forEach((row) => {
    itemsOf(row.payload).forEach((item, index) => {
      const code = itemCodeOf(item);
      if (!summary.has(code)) return;
      const ordered = number(item?.purchaseQty ?? item?.orderedQty ?? item?.quantity ?? item?.qty);
      const key = poItemKey(item, index);
      const received = receivedByPoKey.get(`${row.po_number}\u0000${key}`) || 0;
      const outstanding = Math.max(0, ordered - received);
      pendingPoByCode.set(code, (pendingPoByCode.get(code) || 0) + outstanding);
      if (row.indent_number) {
        const indentKey = `${row.indent_number}\u0000${code}`;
        poQuantityByIndentCode.set(indentKey, (poQuantityByIndentCode.get(indentKey) || 0) + ordered);
      }
    });
  });

  const indents = await client.query(
    `SELECT indent_number,payload FROM purchase_indents
      WHERE deleted_at IS NULL
        AND lower(project_id)=lower($1)
        AND upper(COALESCE(purchase_type,payload->>'purchaseType',''))='PROJECT_PO'
        AND upper(COALESCE(status,'')) NOT IN ('CANCELLED','CANCELED','REJECTED','DELETED','CLOSED')
      ORDER BY indent_number`,
    [project]
  );
  const pendingIndentByCode = new Map();
  indents.rows.forEach((row) => {
    itemsOf(row.payload).forEach((item) => {
      const code = itemCodeOf(item);
      if (!summary.has(code)) return;
      const indentQty = number(item?.purchaseQty ?? item?.requiredQty ?? item?.quantity);
      const allocated = poQuantityByIndentCode.get(`${row.indent_number}\u0000${code}`) || 0;
      pendingIndentByCode.set(code, (pendingIndentByCode.get(code) || 0) + Math.max(0, indentQty - allocated));
    });
  });

  summary.forEach((entry, code) => {
    entry.pendingSupplyQty = (pendingPoByCode.get(code) || 0) + (pendingIndentByCode.get(code) || 0);
    entry.purchaseQty = Math.max(0, 0);
  });
  return summary;
};

export const applyProjectSupplySummary = (summary, requiredQty) => {
  const required = number(requiredQty);
  const available = number(summary?.availableQty);
  const pending = number(summary?.pendingSupplyQty);
  return {
    availableQty: available,
    pendingSupplyQty: pending,
    purchaseQty: Math.max(0, required - available - pending)
  };
};

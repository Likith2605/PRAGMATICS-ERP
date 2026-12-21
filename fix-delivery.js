const fs = require('fs');
let c = fs.readFileSync('server/deliveryChallanRoutes.js', 'utf-8');

// Insert the new functions after line 95 (the "};" closing confirmDispatchRequest)
// The pattern is: "};\\r\\n\\r\\nrouter.get" but we need to find the exact spot

// Let me just insert after the confirmDispatchRequest function's closing brace
// The confirmDispatchRequest ends with: "};\n\nrouter.get"

const insertCode = `
// NEW: Validate Delivery Challan items against a Customer Invoice
const validateInvoiceLines = async (client, payload, currentDcNumber = "") => {
  const invoiceNumber = String(payload?.invoiceDetails?.invoiceNumber || "").trim();
  if (!invoiceNumber) throw bad("An Invoice number is required for invoice-based Delivery Challan creation.");

  // Fetch the invoice and its items
  const invoiceResult = await client.query("SELECT * FROM customer_invoices WHERE invoice_number=$1 AND deleted_at IS NULL FOR UPDATE", [invoiceNumber]);
  if (!invoiceResult.rowCount) throw bad(`Customer Invoice ${invoiceNumber} is not available in PostgreSQL.`);
  const invoice = invoiceResult.rows[0];
  const payloadData = invoice.payload || {};
  const details = payloadData.invoiceDetails || {};

  // Build a map of line_number -> { quantity: number, itemName, itemPartNo, hsnSac, unit }
  const itemRows = await client.query(
    "SELECT line_number, item_name, quantity, unit_price, line_amount, payload FROM customer_invoice_items WHERE invoice_number=$1 ORDER BY line_number",
    [invoiceNumber]
  );
  if (!itemRows.rowCount) throw bad(`Customer Invoice ${invoiceNumber} has no item lines available.`);

  // Calculate already dispatched quantity per line from all existing delivery challans
  const previousChallans = await client.query(
    "SELECT dc.dc_number, di.line_number, di.quantity, di.payload FROM delivery_challans dc JOIN delivery_challan_items di ON di.dc_number = dc.dc_number WHERE dc.deleted_at IS NULL AND lower(dc.status) NOT IN ('cancelled','canceled')"
  );
  const alreadyDispatched = new Map();
  for (const prev of previousChallans.rows) {
    const saved = prev.payload || {};
    let lineNumber = Number(saved.lineNumber || saved.salesOrderLineNumber || 0);
    // Also try to match by item part number or name if lineNumber not available
    if (!lineNumber) {
      const code = itemPartNumber(saved).toLowerCase();
      const name = itemName(saved).toLowerCase();
      const matches = itemRows.rows.filter((row) => {
        const source = row.payload || {};
        const sourceCode = String(source.itemPartNo || source.item_part_no || "").trim().toLowerCase();
        const sourceName = String(row.item_name || source.itemName || source.item_name || "").trim().toLowerCase();
        return (code && sourceCode && code === sourceName) || (!code && name && sourceName === name);
      });
      if (matches.length > 0) lineNumber = Number(matches[0].line_number) || 0;
    }
    if (lineNumber) {
      alreadyDispatched.set(lineNumber, (alreadyDispatched.get(lineNumber) || 0) + Number(prev.quantity || 0));
    }
  }

  // Also count dispatched delivery challans (status = 'Dispatched')
  const dispatchedChallans = await client.query(
    "SELECT dc.dc_number, di.line_number, di.quantity, di.payload FROM delivery_challans dc JOIN delivery_challan_items di ON di.dc_number = dc.dc_number WHERE lower(dc.status) = 'dispatched'"
  );
  for (const dcRow of dispatchedChallans.rows) {
    const saved = dcRow.payload || {};
    let lineNumber = Number(saved.lineNumber || saved.salesOrderLineNumber || 0);
    if (!lineNumber) {
      const code = itemPartNumber(saved).toLowerCase();
      const name = itemName(saved).toLowerCase();
      const matches = itemRows.rows.filter((row) => {
        const source = row.payload || {};
        const sourceCode = String(source.itemPartNo || source.item_part_no || "").trim().toLowerCase();
        const sourceName = String(row.item_name || source.itemName || source.item_name || "").trim().toLowerCase();
        return (code && sourceCode && code === sourceCode) || (!code && name && sourceName === name);
      });
      if (matches.length > 0) lineNumber = Number(matches[0].line_number) || 0;
    }
    if (lineNumber) {
      alreadyDispatched.set(lineNumber, (alreadyDispatched.get(lineNumber) || 0) + Number(dcRow.quantity || 0));
    }
  }

  // Also count from delivery challans linked to this invoice (delivery_challan_ref)
  const invoiceLinkedChallans = await client.query(
    "SELECT dc.dc_number, di.line_number, di.quantity, di.payload FROM delivery_challans dc JOIN delivery_challan_items di ON di.dc_number = dc.dc_number WHERE lower(dc.status) NOT IN ('cancelled','canceled') AND lower(dc.delivery_challan_ref) = lower($1)",
    [invoiceNumber]
  );
  for (const ic of invoiceLinkedChallans.rows) {
    const saved = ic.payload || {};
    let lineNumber = Number(saved.lineNumber || saved.salesOrderLineNumber || 0);
    if (!lineNumber) {
      const code = itemPartNumber(saved).toLowerCase();
      const name = itemName(saved).toLowerCase();
      const matches = itemRows.rows.filter((row) => {
        const source = row.payload || {};
        const sourceCode = String(source.itemPartNo || source.item_part_no || "").trim().toLowerCase();
        const sourceName = String(row.item_name || source.itemName || source.item_name || "").trim().toLowerCase();
        return (code && sourceCode && code === sourceCode) || (!code && name && sourceName === name);
      });
      if (matches.length > 0) lineNumber = Number(matches[0].line_number) || 0;
    }
    if (lineNumber) {
      alreadyDispatched.set(lineNumber, (alreadyDispatched.get(lineNumber) || 0) + Number(ic.quantity || 0));
    }
  }

  // Build a map of submitted items by line number
  const submittedByLine = new Map();
  for (const item of payload.items) {
    const lineNumber = Number(item.lineNumber || item.line_number || 0);
    if (!lineNumber) throw bad(`Delivery Challan item "${itemName(item)}" must have a lineNumber.`);
    submittedByLine.set(lineNumber, item);
  }

  // Validate each invoice item line
  const lineItems = itemRows.rows;
  for (const line of lineItems) {
    const lineNum = Number(line.line_number);
    const submittedItem = submittedByLine.get(lineNum);
    const alreadyDisp = alreadyDispatched.get(lineNum) || 0;
    const invoiceQuantity = Number(line.quantity || 0);
    const remaining = invoiceQuantity - alreadyDisp;

    if (!submittedItem) {
      // No items submitted for this line - continue (optional: could show warning)
      continue;
    }

    const dispatchQty = Number(submittedItem.quantity || 0);
    if (dispatchQty <= 0) throw bad(`Dispatch quantity for Invoice ${invoiceNumber} line ${lineNum} must be positive.`);
    if (dispatchQty > remaining) {
      throw bad(`Dispatch quantity for Invoice ${invoiceNumber} line ${lineNum} (${dispatchQty}) exceeds remaining invoice quantity (${remaining}).`);
    }

    // Store line number on the item for later use
    submittedItem.__lineNumber = lineNum;
  }

  // Validate that all submitted items correspond to valid invoice lines
  const submittedLineNumbers = Array.from(submittedByLine.keys());
  for (const ln of submittedLineNumbers) {
    const lineItem = lineItems.find((li) => Number(li.line_number) === ln);
    if (!lineItem) throw bad(`Invoice ${invoiceNumber} has no item at line ${ln}.`);
  }
};

// NEW: Fetch invoice items for Delivery Challan creation
const getInvoiceItems = async (client, invoiceNumber) => {
  const result = await client.query(
    "SELECT line_number, item_name, quantity, unit_price, line_amount, payload FROM customer_invoice_items WHERE invoice_number=$1 ORDER BY line_number",
    [invoiceNumber]
  );
  if (!result.rowCount) return [];
  return result.rows.map((row) => ({
    lineNumber: Number(row.line_number),
    itemName: String(row.item_name || ""),
    description: String(row.item_name || ""),
    quantity: Number(row.quantity || 0),
    unitPrice: Number(row.unit_price || 0),
    lineAmount: Number(row.line_amount || 0),
    payload: row.payload || {},
    hsnSac: String(row.payload?.hsnSac || row.payload?.hsnCode || row.payload?.hsn || row.payload?.sac || ""),
    unit: String(row.payload?.unit || "Nos"),
    drawingNo: String(row.payload?.drawingNo || row.payload?.drawingNumber || row.payload?.drawing_no || ""),
    lotNumber: String(row.payload?.lotNumber || row.payload?.lot_number || ""),
  }));
};

const resolveDispatchInvoiceLine = (request, rows) => {
  const requestedLine = Number(request.lineNumber || request.line_number || 0);
  if (requestedLine) return rows.find((row) => Number(row.line_number) === requestedLine) || null;

  const requestedCode = String(request.partCode || "").trim().toLowerCase();
  const codeMatches = requestedCode ? rows.filter((row) => {
    const item = row.payload || {};
    return [itemPartNumber(item), itemDrawingNumber(item)].some((value) => value.toLowerCase() === requestedCode);
  }) : [];
  if (codeMatches.length === 1) return codeMatches[0];
  if (codeMatches.length > 1) return null;

  const requestedName = String(request.partName || "").trim().toLowerCase();
  const nameMatches = requestedName ? rows.filter((row) =>
    String(row.item_name || row.payload?.itemName || row.payload?.item_name || row.payload?.name || "").trim().toLowerCase() === requestedName
  ) : [];
  return nameMatches.length === 1 ? nameMatches[0] : null;
};
`;

// Find the position to insert - after the confirmDispatchRequest function
// Look for the pattern: "};\n\nrouter.get"
const pattern = "};\r\n\r\nrouter.get";
const replacement = "};\r\n\r\n" + insertCode.replace(/\r\n/g, "\r\n") + "\r\n\r\nrouter.get";

if (c.includes(pattern)) {
  c = c.replace(pattern, replacement);
  console.log("Inserted new functions successfully");
} else {
  // Try without \r
  const pattern2 = "};\n\nrouter.get";
  if (c.includes(pattern2)) {
    c = c.replace(pattern2, replacement);
    console.log("Inserted new functions successfully (LF)");
  } else {
    console.log("Pattern not found. Looking for alternative...");
    // Just find router.get and insert before it
    const idx = c.indexOf("router.get('");
    if (idx > 0) {
      c = c.substring(0, idx) + insertCode + c.substring(idx);
      console.log("Inserted at router.get position");
    } else {
      console.log("Could not find insertion point");
    }
  }
}

fs.writeFileSync('server/deliveryChallanRoutes.js', c);
console.log("Done");

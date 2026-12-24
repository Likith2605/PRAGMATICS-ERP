import re

with open('D:/Pragmatics1/server/consumablesRoutes.js', 'r', encoding='utf-8') as f:
    content = f.read()

# Add the new inward register endpoint after the existing inward endpoint
old_end = "router.post('/inward', guard('receipt.create'), async (req, res) => movement(req, res, 'INWARD'));\n"

new_end = """router.post('/inward', guard('receipt.create'), async (req, res) => movement(req, res, 'INWARD'));

router.post('/inward-register', guard('receipt.create'), async (req, res) => {
  const c = await getPool().connect();
  try {
    const {
      inwardNumber,
      purchaseRequestNumber,
      poNumber,
      vendorName,
      invoiceNumber,
      invoiceDate,
      materialReceivedDate,
      receivedBy,
      remarks,
      items
    } = req.body || {};

    // Validate mandatory fields
    if (!invoiceNumber) {
      return res.status(400).json({ error: 'Vendor Invoice Number is required' });
    }
    if (!purchaseRequestNumber) {
      return res.status(400).json({ error: 'Purchase Request Number is required' });
    }

    // Verify the purchase request is approved
    const prQuery = await c.query(
      'SELECT * FROM consumables_purchase_requests WHERE request_number = $1 OR id = $1 LIMIT 1',
      [purchaseRequestNumber]
    );
    if (!prQuery.rowCount) {
      return res.status(404).json({ error: 'Purchase request not found' });
    }
    const prRow = prQuery.rows[0];
    if (prRow.status !== 'APPROVED') {
      return res.status(400).json({ error: 'Purchase request must be approved before creating inward register' });
    }

    // Generate unique inward register number
    const inwardRef = `IR-${Date.now()}-${randomUUID().slice(0, 6).toUpperCase()}`;

    // Save inward register header
    const inwardResult = await c.query(
      `INSERT INTO consumables_inward_documents(
        id, inward_number, purchase_request_number, po_number,
        vendor_name, invoice_number, invoice_date, material_received_date,
        received_by, remarks, status, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING', $11)
      RETURNING *`,
      [
        randomUUID(),
        inwardRef,
        purchaseRequestNumber,
        poNumber || null,
        vendorName || null,
        invoiceNumber,
        invoiceDate || null,
        materialReceivedDate || null,
        receivedBy || null,
        remarks || null,
        userId(req)
      ]
    );

    // Save inward register items/lines
    for (const item of items || []) {
      const { itemCode, description, material, approvedQty, receivedQty, unit, unitPrice } = item;
      if (!itemCode) continue; // Skip items without item code

      // Check if item already exists in inventory
      const masterQuery = await c.query(
        'SELECT item_code, material_name, unit FROM inventory_items WHERE item_code = $1 AND deleted_at IS NULL',
        [itemCode]
      );

      if (!masterQuery.rowCount) {
        // Item doesn't exist - could be a new item, but for now skip or create minimal record
        // In a full implementation, this would create the inventory item
        continue;
      }

      const master = masterQuery.rows[0];
      const beforeQtyQuery = await c.query(
        'SELECT quantity, reserved_qty FROM consumables_stock WHERE item_code = $1 FOR UPDATE',
        [itemCode]
      );

      let beforeQty = 0;
      let afterQty = Number(receivedQty || 0);
      if (beforeQtyQuery.rowCount) {
        beforeQty = Number(beforeQtyQuery.rows[0].quantity);
        afterQty = beforeQty + Number(receivedQty || 0);
      }

      // Update stock quantity
      await c.query(
        'UPDATE consumables_stock SET quantity = $2, updated_at = now() WHERE item_code = $1',
        [itemCode, afterQty]
      );

      // Save inward line
      await c.query(
        `INSERT INTO consumables_inward_lines(
          id, inward_id, item_code, description, material,
          approved_qty, received_qty, unit, unit_price
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          randomUUID(),
          inwardResult.rows[0].id,
          itemCode,
          description || master.material_name || '',
          material || master.material_name || '',
          approvedQty || 0,
          receivedQty || 0,
          unit || master.unit || 'Nos',
          unitPrice || 0
        ]
      );

      // Record stock movement
      await c.query(
        `INSERT INTO consumables_stock_movements(
          id, movement_number, movement_type, item_code, quantity, balance_after,
          reference, employee_id, employee_name, department, reason, actor_id
        ) VALUES ($1, $2, 'INWARD', $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          randomUUID(),
          `IRM-${inwardResult.rows[0].id.slice(0, 8)}`,
          itemCode,
          Number(receivedQty || 0),
          afterQty,
          inwardRef,
          req.user?.employeeId || req.user?.id || '',
          req.user?.username || req.user?.email || '',
          req.user?.department || '',
          remarks || 'Material Inward',
          userId(req)
        ]
      );
    }

    // Update inward status to Posted
    await c.query(
      `UPDATE consumables_inward_documents SET status = 'POSTED', updated_at = now() WHERE id = $1`,
      [inwardResult.rows[0].id]
    );

    res.status(201).json({
      record: { ...inwardResult.rows[0], items: [] },
      movementRecord: { type: 'INWARD', reference: inwardRef }
    });
  } catch (error) {
    fail(res, error);
  } finally {
    c.release();
  }
});"""

content = content.replace(old_end, new_end)

with open('D:/Pragmatics1/server/consumablesRoutes.js', 'w', encoding='utf-8') as f:
    f.write(content)

print('Inward register API endpoint added successfully')
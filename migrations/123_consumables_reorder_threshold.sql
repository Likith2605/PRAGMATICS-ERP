ALTER TABLE consumables_stock
  ADD COLUMN IF NOT EXISTS reorder_quantity numeric(14,4) NOT NULL DEFAULT 0
  CHECK (reorder_quantity >= 0);

UPDATE consumables_stock cs
SET reorder_quantity = COALESCE(i.reorder_level, 0)
FROM inventory_items i
WHERE i.item_code = cs.item_code
  AND cs.reorder_quantity = 0;

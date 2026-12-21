-- Keep an optional Inventory Item Master reference alongside the saved part number.
ALTER TABLE production_requirement_items
  ADD COLUMN IF NOT EXISTS inventory_item_id text;

UPDATE production_requirement_items AS requirement_item
   SET inventory_item_id = inventory_item.item_code
  FROM inventory_items AS inventory_item
 WHERE requirement_item.inventory_item_id IS NULL
   AND COALESCE(
     NULLIF(requirement_item.payload->>'inventoryItemId', ''),
     NULLIF(requirement_item.payload->>'itemId', '')
   ) = inventory_item.item_code;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'production_requirement_items_inventory_item_fk'
       AND conrelid = 'production_requirement_items'::regclass
  ) THEN
    ALTER TABLE production_requirement_items
      ADD CONSTRAINT production_requirement_items_inventory_item_fk
      FOREIGN KEY (inventory_item_id)
      REFERENCES inventory_items(item_code)
      ON DELETE SET NULL;
  END IF;
END
$$;

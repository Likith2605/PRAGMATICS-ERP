-- Preserve the Sales Order line that contributed an Item Requirement row.
ALTER TABLE production_requirement_items
  ADD COLUMN IF NOT EXISTS source_sales_order_ref text NOT NULL DEFAULT '';
ALTER TABLE production_requirement_items
  ADD COLUMN IF NOT EXISTS source_sales_order_line_id text NOT NULL DEFAULT '';

UPDATE production_requirement_items
   SET source_sales_order_ref = COALESCE(
         NULLIF(BTRIM(source_sales_order_ref), ''),
         NULLIF(BTRIM(payload->>'sourceSalesOrderRef'), ''),
         NULLIF(BTRIM(payload->>'source_sales_order_ref'), ''),
         ''
       ),
       source_sales_order_line_id = COALESCE(
         NULLIF(BTRIM(source_sales_order_line_id), ''),
         NULLIF(BTRIM(payload->>'sourceSalesOrderLineId'), ''),
         NULLIF(BTRIM(payload->>'source_sales_order_line_id'), ''),
         ''
       );

CREATE INDEX IF NOT EXISTS production_requirement_items_sales_order_source_idx
  ON production_requirement_items(source_sales_order_ref, source_sales_order_line_id)
  WHERE source_sales_order_ref <> '';

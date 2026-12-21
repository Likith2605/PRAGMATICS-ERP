ALTER TABLE consumables_inward_lines ADD COLUMN IF NOT EXISTS line_number integer;
WITH numbered AS (
  SELECT id,row_number() OVER (PARTITION BY inward_id ORDER BY po_item_key,id)::integer AS line_number
  FROM consumables_inward_lines
)
UPDATE consumables_inward_lines line SET line_number=numbered.line_number
  FROM numbered WHERE line.id=numbered.id AND line.line_number IS NULL;
ALTER TABLE consumables_inward_lines ALTER COLUMN line_number SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS consumables_inward_line_number_idx
  ON consumables_inward_lines(inward_id,line_number);

-- Production Item Requirements accept manually entered part numbers and descriptions.
-- Existing material columns remain available to downstream workflow consumers.
ALTER TABLE production_requirement_items
  ADD COLUMN IF NOT EXISTS item_part_no text NOT NULL DEFAULT '';
ALTER TABLE production_requirement_items
  ADD COLUMN IF NOT EXISTS material_description text NOT NULL DEFAULT '';

UPDATE production_requirement_items
   SET item_part_no = COALESCE(
         NULLIF(BTRIM(item_part_no), ''),
         NULLIF(BTRIM(payload->>'itemPartNo'), ''),
         NULLIF(BTRIM(payload->>'item_part_no'), ''),
         NULLIF(BTRIM(payload->>'itemCode'), ''),
         NULLIF(BTRIM(payload->>'item_code'), ''),
         NULLIF(BTRIM(material_code), ''),
         NULLIF(BTRIM(payload->>'itemName'), ''),
         NULLIF(BTRIM(payload->>'item_name'), ''),
         NULLIF(BTRIM(material_name), ''),
         ''
       ),
       material_description = COALESCE(
         NULLIF(BTRIM(material_description), ''),
         NULLIF(BTRIM(payload->>'materialDescription'), ''),
         NULLIF(BTRIM(payload->>'material_description'), ''),
         NULLIF(BTRIM(payload->>'description'), ''),
         NULLIF(BTRIM(payload->>'itemName'), ''),
         NULLIF(BTRIM(payload->>'item_name'), ''),
         NULLIF(BTRIM(material_name), ''),
         ''
       );

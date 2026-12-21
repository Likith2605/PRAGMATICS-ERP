-- Store the Project PO HSN Code separately on each Production requirement line.
ALTER TABLE production_requirement_items
  ADD COLUMN IF NOT EXISTS hsn_code text NOT NULL DEFAULT '';

UPDATE production_requirement_items
   SET hsn_code = COALESCE(
         NULLIF(BTRIM(hsn_code), ''),
         NULLIF(BTRIM(payload->>'hsnCode'), ''),
         NULLIF(BTRIM(payload->>'hsn_code'), ''),
         ''
       );

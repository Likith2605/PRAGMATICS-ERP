-- Keep this quotation-specific; drawing-number columns in other modules are unrelated.
ALTER TABLE quotation_items
  ADD COLUMN IF NOT EXISTS item_part_number text NOT NULL DEFAULT '';

-- Normalize each quotation JSON document while retaining its legacy keys.
UPDATE quotations AS q
SET payload = jsonb_set(
  q.payload,
  '{items}',
  COALESCE((
    SELECT jsonb_agg(
      CASE
        WHEN jsonb_typeof(entry.item) <> 'object' THEN entry.item
        WHEN q.payload->'quotationDetails'->>'quotationTemplate' = 'machine_equipment'
          AND COALESCE(NULLIF(entry.item->>'partNumber', ''), NULLIF(entry.item->>'drawingNo', ''), NULLIF(entry.item->>'drawingNumber', ''), NULLIF(entry.item->>'drawing_no', '')) IS NULL
          THEN entry.item || jsonb_build_object(
            'partNumber', COALESCE(NULLIF(entry.item->>'itemName', ''), ''),
            'itemName', COALESCE(NULLIF(entry.item->>'description', ''), '')
          )
        ELSE entry.item || jsonb_build_object(
          'partNumber', COALESCE(
            NULLIF(entry.item->>'partNumber', ''),
            NULLIF(entry.item->>'drawingNo', ''),
            NULLIF(entry.item->>'drawingNumber', ''),
            NULLIF(entry.item->>'drawing_no', ''),
            ''
          )
        )
      END
      ORDER BY entry.ordinality
    )
    FROM jsonb_array_elements(q.payload->'items') WITH ORDINALITY AS entry(item, ordinality)
  ), '[]'::jsonb),
  true
)
WHERE jsonb_typeof(q.payload->'items') = 'array';

-- Backfill the searchable relational line data and its JSON snapshot.
UPDATE quotation_items AS qi
SET item_part_number = COALESCE(
      NULLIF(qi.payload->>'partNumber', ''),
      NULLIF(qi.payload->>'drawingNo', ''),
      NULLIF(qi.payload->>'drawingNumber', ''),
      NULLIF(qi.payload->>'drawing_no', ''),
      CASE
        WHEN q.payload->'quotationDetails'->>'quotationTemplate' = 'machine_equipment'
          THEN NULLIF(qi.payload->>'itemName', '')
      END,
      ''
    ),
    item_name = CASE
      WHEN q.payload->'quotationDetails'->>'quotationTemplate' = 'machine_equipment'
        AND NULLIF(qi.payload->>'partNumber', '') IS NULL
        AND NULLIF(qi.payload->>'drawingNo', '') IS NULL
        AND NULLIF(qi.payload->>'drawingNumber', '') IS NULL
        AND NULLIF(qi.payload->>'drawing_no', '') IS NULL
        THEN COALESCE(NULLIF(qi.payload->>'description', ''), '')
      ELSE qi.item_name
    END,
    payload = CASE
      WHEN q.payload->'quotationDetails'->>'quotationTemplate' = 'machine_equipment'
        AND COALESCE(NULLIF(qi.payload->>'partNumber', ''), NULLIF(qi.payload->>'drawingNo', ''), NULLIF(qi.payload->>'drawingNumber', ''), NULLIF(qi.payload->>'drawing_no', '')) IS NULL
        THEN qi.payload || jsonb_build_object(
          'partNumber', COALESCE(NULLIF(qi.payload->>'itemName', ''), ''),
          'itemName', COALESCE(NULLIF(qi.payload->>'description', ''), '')
        )
      ELSE qi.payload || jsonb_build_object(
        'partNumber', COALESCE(
          NULLIF(qi.payload->>'partNumber', ''),
          NULLIF(qi.payload->>'drawingNo', ''),
          NULLIF(qi.payload->>'drawingNumber', ''),
          NULLIF(qi.payload->>'drawing_no', ''),
          ''
        )
      )
    END
FROM quotations AS q
WHERE q.quotation_number = qi.quotation_number;

CREATE INDEX IF NOT EXISTS quotation_items_part_number_idx
  ON quotation_items (item_part_number);

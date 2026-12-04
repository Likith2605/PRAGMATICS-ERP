ALTER TABLE vendor_enquiries
  ALTER COLUMN indent_number DROP NOT NULL;

DROP INDEX IF EXISTS vendor_enquiries_active_indent_idx;
CREATE INDEX IF NOT EXISTS vendor_enquiries_active_indent_idx
  ON vendor_enquiries(indent_number, updated_at DESC)
  WHERE indent_number <> '' AND deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS vendor_enquiries_enquiry_indent_idx
  ON vendor_enquiries(enquiry_number, indent_number);

CREATE TABLE IF NOT EXISTS purchase_indent_items (
  indent_number text NOT NULL REFERENCES purchase_indents(indent_number) ON DELETE CASCADE,
  line_number integer NOT NULL CHECK (line_number > 0),
  material_code text NOT NULL DEFAULT '',
  material_name text NOT NULL DEFAULT '',
  unit text NOT NULL DEFAULT '',
  required_qty numeric NOT NULL DEFAULT 0 CHECK (required_qty >= 0),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (indent_number, line_number)
);

INSERT INTO purchase_indent_items (
  indent_number, line_number, material_code, material_name, unit, required_qty, payload
)
SELECT
  i.indent_number,
  lines.ordinality::integer,
  COALESCE(lines.item->>'materialCode', lines.item->>'itemCode', ''),
  COALESCE(lines.item->>'materialName', lines.item->>'partName', ''),
  COALESCE(lines.item->>'unit', ''),
  CASE
    WHEN lines.item->>'purchaseQty' ~ '^[0-9]+([.][0-9]+)?$' THEN (lines.item->>'purchaseQty')::numeric
    ELSE 0
  END,
  lines.item
FROM purchase_indents i
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(i.payload->'items') = 'array' THEN i.payload->'items' ELSE '[]'::jsonb END
) WITH ORDINALITY AS lines(item, ordinality)
ON CONFLICT (indent_number, line_number) DO NOTHING;

CREATE TABLE IF NOT EXISTS vendor_enquiry_batches (
  batch_token text PRIMARY KEY,
  indent_number text NOT NULL REFERENCES purchase_indents(indent_number) ON DELETE RESTRICT,
  request_hash text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vendor_enquiry_batches_indent_idx
  ON vendor_enquiry_batches(indent_number, created_at DESC);

CREATE TABLE IF NOT EXISTS vendor_enquiry_batch_records (
  batch_token text NOT NULL REFERENCES vendor_enquiry_batches(batch_token) ON DELETE CASCADE,
  enquiry_number text NOT NULL UNIQUE REFERENCES vendor_enquiries(enquiry_number) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position > 0),
  PRIMARY KEY (batch_token, position)
);

CREATE TABLE IF NOT EXISTS vendor_enquiry_items (
  enquiry_number text NOT NULL,
  indent_number text NOT NULL,
  source_line_number integer NOT NULL,
  allocated_qty numeric NOT NULL CHECK (allocated_qty > 0),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (enquiry_number, source_line_number),
  FOREIGN KEY (enquiry_number, indent_number)
    REFERENCES vendor_enquiries(enquiry_number, indent_number) ON DELETE CASCADE,
  FOREIGN KEY (indent_number, source_line_number)
    REFERENCES purchase_indent_items(indent_number, line_number) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS vendor_enquiry_items_indent_line_idx
  ON vendor_enquiry_items(indent_number, source_line_number);

INSERT INTO vendor_enquiry_items (
  enquiry_number, indent_number, source_line_number, allocated_qty, payload
)
SELECT
  enquiry.enquiry_number,
  enquiry.indent_number,
  source.line_number,
  quantity.allocated_qty,
  lines.item
FROM vendor_enquiries enquiry
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(enquiry.payload->'items') = 'array' THEN enquiry.payload->'items' ELSE '[]'::jsonb END
) WITH ORDINALITY AS lines(item, ordinality)
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN lines.item->>'allocatedQty' ~ '^[0-9]+([.][0-9]+)?$'
      AND (lines.item->>'allocatedQty')::numeric > 0 THEN (lines.item->>'allocatedQty')::numeric
    WHEN lines.item->>'shortageQty' ~ '^[0-9]+([.][0-9]+)?$'
      AND (lines.item->>'shortageQty')::numeric > 0 THEN (lines.item->>'shortageQty')::numeric
    WHEN lines.item->>'requiredQty' ~ '^[0-9]+([.][0-9]+)?$'
      AND (lines.item->>'requiredQty')::numeric > 0 THEN (lines.item->>'requiredQty')::numeric
    WHEN lines.item->>'purchaseQty' ~ '^[0-9]+([.][0-9]+)?$'
      AND (lines.item->>'purchaseQty')::numeric > 0 THEN (lines.item->>'purchaseQty')::numeric
    ELSE 0
  END AS allocated_qty
) AS quantity
CROSS JOIN LATERAL (
  SELECT indent_item.line_number
  FROM purchase_indent_items indent_item
  WHERE indent_item.indent_number = enquiry.indent_number
    AND (
      (
        indent_item.line_number = lines.ordinality::integer
        AND (
          COALESCE(lines.item->>'materialCode', lines.item->>'itemCode', '') = ''
          OR indent_item.material_code = COALESCE(lines.item->>'materialCode', lines.item->>'itemCode', '')
          OR lower(indent_item.material_name) = lower(COALESCE(lines.item->>'materialName', lines.item->>'partName', ''))
        )
      )
      OR (
        COALESCE(lines.item->>'materialCode', lines.item->>'itemCode', '') <> ''
        AND indent_item.material_code = COALESCE(lines.item->>'materialCode', lines.item->>'itemCode', '')
        AND (
          SELECT count(*) = 1
          FROM purchase_indent_items candidate
          WHERE candidate.indent_number = enquiry.indent_number
            AND candidate.material_code = COALESCE(lines.item->>'materialCode', lines.item->>'itemCode', '')
        )
      )
      OR (
        COALESCE(lines.item->>'materialCode', lines.item->>'itemCode', '') = ''
        AND lower(indent_item.material_name) = lower(COALESCE(lines.item->>'materialName', lines.item->>'partName', ''))
        AND (
          SELECT count(*) = 1
          FROM purchase_indent_items candidate
          WHERE candidate.indent_number = enquiry.indent_number
            AND lower(candidate.material_name) = lower(COALESCE(lines.item->>'materialName', lines.item->>'partName', ''))
        )
      )
    )
  ORDER BY (indent_item.line_number = lines.ordinality::integer) DESC
  LIMIT 1
) AS source
WHERE enquiry.indent_number IS NOT NULL
  AND enquiry.indent_number <> ''
  AND quantity.allocated_qty > 0
ON CONFLICT (enquiry_number, source_line_number) DO NOTHING;

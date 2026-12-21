CREATE TABLE IF NOT EXISTS customer_enquiry_item_parts (
  storage_key text NOT NULL DEFAULT 'projectRequests' CHECK (storage_key = 'projectRequests'),
  enquiry_id text NOT NULL,
  line_number integer NOT NULL CHECK (line_number > 0),
  item_part_no text NOT NULL DEFAULT '',
  PRIMARY KEY (storage_key, enquiry_id, line_number),
  FOREIGN KEY (storage_key, enquiry_id)
    REFERENCES module_records(storage_key, record_id) ON DELETE CASCADE
);

INSERT INTO customer_enquiry_item_parts (storage_key, enquiry_id, line_number, item_part_no)
SELECT
  records.storage_key,
  records.record_id,
  item.line_number::integer,
  COALESCE(item.item->>'itemPartNo', item.item->>'item_part_no', '')
FROM module_records AS records
CROSS JOIN LATERAL jsonb_array_elements(
  CASE
    WHEN jsonb_typeof(records.data->'items') = 'array' THEN records.data->'items'
    ELSE '[]'::jsonb
  END
) WITH ORDINALITY AS item(item, line_number)
WHERE records.storage_key = 'projectRequests'
ON CONFLICT (storage_key, enquiry_id, line_number) DO NOTHING;

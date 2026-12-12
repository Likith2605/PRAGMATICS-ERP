ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS vendor_id text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS vendor_name text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS request_date date;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS notes text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS remarks text;

CREATE TABLE IF NOT EXISTS vyavastha_purchase_request_items (
  id text PRIMARY KEY,
  purchase_request_id text NOT NULL REFERENCES vyavastha_purchase_requests(id) ON DELETE CASCADE,
  line_number integer NOT NULL CHECK (line_number > 0),
  part_number text NOT NULL DEFAULT '',
  material_name text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  unit_price numeric(18,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  total_price numeric(18,2) NOT NULL DEFAULT 0 CHECK (total_price >= 0),
  remarks text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vyavastha_purchase_request_custom_fields (
  id text PRIMARY KEY,
  purchase_request_id text NOT NULL REFERENCES vyavastha_purchase_requests(id) ON DELETE CASCADE,
  field_name text NOT NULL,
  field_value text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vyavastha_purchase_request_attachments (
  id text PRIMARY KEY,
  purchase_request_id text NOT NULL REFERENCES vyavastha_purchase_requests(id) ON DELETE CASCADE,
  file_id text NOT NULL REFERENCES file_blobs(id),
  uploaded_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS vyavastha_purchase_request_items_request_idx
  ON vyavastha_purchase_request_items(purchase_request_id,line_number);
CREATE INDEX IF NOT EXISTS vyavastha_purchase_request_custom_fields_request_idx
  ON vyavastha_purchase_request_custom_fields(purchase_request_id);
CREATE INDEX IF NOT EXISTS vyavastha_purchase_request_attachments_request_idx
  ON vyavastha_purchase_request_attachments(purchase_request_id);

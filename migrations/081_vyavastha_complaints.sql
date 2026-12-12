ALTER TABLE vyavastha_complaints
  ADD COLUMN IF NOT EXISTS customer text,
  ADD COLUMN IF NOT EXISTS customer_id text,
  ADD COLUMN IF NOT EXISTS customer_name text,
  ADD COLUMN IF NOT EXISTS part_name text,
  ADD COLUMN IF NOT EXISTS drawing_number text,
  ADD COLUMN IF NOT EXISTS invoice_number text,
  ADD COLUMN IF NOT EXISTS invoice_date date,
  ADD COLUMN IF NOT EXISTS complaint_date date,
  ADD COLUMN IF NOT EXISTS details_of_complaint text,
  ADD COLUMN IF NOT EXISTS lot_quantity integer,
  ADD COLUMN IF NOT EXISTS rejected_quantity integer,
  ADD COLUMN IF NOT EXISTS department_id text,
  ADD COLUMN IF NOT EXISTS create_token text;

CREATE TABLE IF NOT EXISTS vyavastha_complaint_custom_fields (
  id text PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES vyavastha_complaints(id) ON DELETE CASCADE,
  field_name text NOT NULL,
  field_value text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vyavastha_complaint_attachments (
  id text PRIMARY KEY,
  complaint_id text NOT NULL REFERENCES vyavastha_complaints(id) ON DELETE CASCADE,
  file_id text NOT NULL REFERENCES file_blobs(id) ON DELETE CASCADE,
  attachment_type text NOT NULL DEFAULT 'customer',
  uploaded_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_complaints_create_token_idx
  ON vyavastha_complaints(create_token)
  WHERE create_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS vyavastha_complaint_customer_idx
  ON vyavastha_complaints(customer_id)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vyavastha_complaint_department_id_idx
  ON vyavastha_complaints(department_id)
  WHERE deleted_at IS NULL;

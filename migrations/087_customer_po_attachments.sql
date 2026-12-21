CREATE TABLE IF NOT EXISTS customer_purchase_order_attachments (
  id text PRIMARY KEY,
  customer_po_id bigint NOT NULL REFERENCES customer_purchase_orders(id) ON DELETE RESTRICT,
  file_id text NOT NULL UNIQUE REFERENCES file_blobs(id) ON DELETE RESTRICT,
  original_file_name text NOT NULL,
  mime_type text NOT NULL,
  file_size bigint NOT NULL CHECK (file_size > 0),
  uploaded_by text NOT NULL DEFAULT '',
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by text
);

CREATE INDEX IF NOT EXISTS customer_po_attachments_active_idx
  ON customer_purchase_order_attachments (customer_po_id, uploaded_at DESC)
  WHERE deleted_at IS NULL;

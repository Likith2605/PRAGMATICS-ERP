ALTER TABLE project_store_receipts
  ADD COLUMN IF NOT EXISTS invoice_date date,
  ADD COLUMN IF NOT EXISTS dc_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS dc_date date,
  ADD COLUMN IF NOT EXISTS vehicle_details text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS delivered_by text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS contact_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS transporter text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS remarks text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS documents jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE project_store_receipt_lines
  ADD COLUMN IF NOT EXISTS batch_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS lot_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mfg_date date,
  ADD COLUMN IF NOT EXISTS expiry_date date,
  ADD COLUMN IF NOT EXISTS remarks text NOT NULL DEFAULT '';

ALTER TABLE project_store_movements
  ADD COLUMN IF NOT EXISTS batch_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS lot_number text NOT NULL DEFAULT '';

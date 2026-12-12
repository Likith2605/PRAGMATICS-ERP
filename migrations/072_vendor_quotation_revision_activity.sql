ALTER TABLE vendor_quotation_revision_events
  ADD COLUMN IF NOT EXISTS actor_role text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS purchase_remarks text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS rejection_reason text NOT NULL DEFAULT '';

ALTER TABLE vendor_quotation_revision_events
  ADD COLUMN IF NOT EXISTS actor_department text NOT NULL DEFAULT '';

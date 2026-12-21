ALTER TABLE consumables_inward_documents
  ADD COLUMN IF NOT EXISTS inspection_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS qc_status text NOT NULL DEFAULT 'DIRECT_POSTED',
  ADD COLUMN IF NOT EXISTS qc_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS qc_by text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS qc_posted_at timestamptz,
  ADD COLUMN IF NOT EXISTS qc_idempotency_key text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS qc_payload_fingerprint text NOT NULL DEFAULT '';

ALTER TABLE consumables_inward_lines
  ADD COLUMN IF NOT EXISTS accepted_qty numeric(14,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rejected_qty numeric(14,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rejection_reason text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS stock_posted boolean NOT NULL DEFAULT false;

UPDATE consumables_inward_documents SET qc_status='DIRECT_POSTED' WHERE NOT inspection_required;
UPDATE consumables_inward_lines SET accepted_qty=received_qty,stock_posted=true
 WHERE inward_id IN (SELECT id FROM consumables_inward_documents WHERE NOT inspection_required);
CREATE INDEX IF NOT EXISTS consumables_inward_qc_pending_idx
  ON consumables_inward_documents(created_at DESC) WHERE inspection_required AND qc_status='QC_PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS consumables_inward_qc_key_idx
  ON consumables_inward_documents(qc_idempotency_key) WHERE qc_idempotency_key<>'';

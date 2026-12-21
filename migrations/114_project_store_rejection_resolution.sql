ALTER TABLE project_store_receipts
  ADD COLUMN IF NOT EXISTS replacement_for_receipt_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS replacement_for_line_number integer;

CREATE TABLE IF NOT EXISTS project_store_rejection_resolutions (
  resolution_id text PRIMARY KEY,
  receipt_number text NOT NULL REFERENCES project_store_receipts(receipt_number) ON DELETE RESTRICT,
  line_number integer NOT NULL,
  project_id text NOT NULL REFERENCES project_store_projects(project_id) ON DELETE RESTRICT,
  po_number text NOT NULL REFERENCES purchase_orders(po_number) ON DELETE RESTRICT,
  po_item_key text NOT NULL,
  item_code text NOT NULL REFERENCES project_store_items(item_code) ON DELETE RESTRICT,
  rejected_qty numeric(18,4) NOT NULL CHECK(rejected_qty>0),
  replacement_required_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK(replacement_required_qty>=0),
  debit_note_required_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK(debit_note_required_qty>=0),
  replacement_received_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK(replacement_received_qty>=0),
  replacement_accepted_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK(replacement_accepted_qty>=0),
  replacement_rejected_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK(replacement_rejected_qty>=0),
  debit_note_status text NOT NULL DEFAULT 'NOT_REQUIRED',
  debit_note_number text NOT NULL DEFAULT '',
  decision_reason text NOT NULL DEFAULT '',
  decision_idempotency_key text NOT NULL DEFAULT '',
  decision_payload_fingerprint text NOT NULL DEFAULT '',
  decided_by text NOT NULL DEFAULT '',
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(receipt_number,line_number),
  FOREIGN KEY(receipt_number,line_number)
    REFERENCES project_store_receipt_lines(receipt_number,line_number) ON DELETE RESTRICT,
  CHECK(replacement_required_qty+debit_note_required_qty<=rejected_qty),
  CHECK(replacement_accepted_qty<=replacement_required_qty)
);
ALTER TABLE project_store_receipts
  ADD COLUMN IF NOT EXISTS replacement_resolution_id text REFERENCES project_store_rejection_resolutions(resolution_id) ON DELETE RESTRICT;
ALTER TABLE project_store_receipt_qc_lines
  ADD COLUMN IF NOT EXISTS rejection_reason text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS project_store_rejection_resolution_po_idx
  ON project_store_rejection_resolutions(po_number,project_id,item_code);
CREATE UNIQUE INDEX IF NOT EXISTS project_store_rejection_resolution_key_idx
  ON project_store_rejection_resolutions(decision_idempotency_key) WHERE decision_idempotency_key<>'';

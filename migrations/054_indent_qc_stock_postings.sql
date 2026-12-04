-- Idempotent stock postings for Quality Checks recorded against a Purchase
-- Indent (no Material Receipt). Business stock, batches and the central ledger
-- remain owned by inventory_items / inventory_batches / stock_ledger_entries;
-- this table only records the immutable source linkage and balance evidence.
CREATE TABLE IF NOT EXISTS purchase_indent_qc_stock_movements (
  id bigserial PRIMARY KEY,
  qc_number text NOT NULL REFERENCES purchase_indent_quality_checks(qc_number) ON DELETE RESTRICT,
  indent_number text NOT NULL REFERENCES purchase_indents(indent_number) ON DELETE RESTRICT,
  po_number text NOT NULL DEFAULT '',
  line_number integer NOT NULL,
  material_key text NOT NULL,
  material_code text NOT NULL DEFAULT '',
  material_name text NOT NULL DEFAULT '',
  unit text NOT NULL DEFAULT 'Nos',
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  balance_before numeric(18,4) NOT NULL CHECK (balance_before >= 0),
  balance_after numeric(18,4) NOT NULL CHECK (balance_after >= balance_before),
  batch_number text NOT NULL DEFAULT '',
  lot_number text NOT NULL DEFAULT '',
  actor_id text,
  actor_email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(qc_number,line_number),
  CHECK (balance_after = balance_before + quantity)
);
CREATE INDEX IF NOT EXISTS indent_qc_stock_movements_indent_idx
  ON purchase_indent_qc_stock_movements(indent_number,created_at DESC);
CREATE INDEX IF NOT EXISTS indent_qc_stock_movements_material_idx
  ON purchase_indent_qc_stock_movements(material_key,created_at DESC);
CREATE TABLE IF NOT EXISTS purchase_indent_qc_stock_audit (
  id bigserial PRIMARY KEY,
  movement_id bigint NOT NULL REFERENCES purchase_indent_qc_stock_movements(id) ON DELETE RESTRICT,
  qc_number text NOT NULL,
  indent_number text NOT NULL,
  actor_id text,
  actor_email text NOT NULL,
  actor_role text NOT NULL,
  action text NOT NULL,
  before_values jsonb,
  after_values jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS indent_qc_stock_audit_movement_idx
  ON purchase_indent_qc_stock_audit(movement_id,created_at DESC);

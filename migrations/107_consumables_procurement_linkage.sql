CREATE TABLE IF NOT EXISTS consumables_inward_documents (
 id text PRIMARY KEY, inward_number text NOT NULL UNIQUE, po_number text NOT NULL DEFAULT '', vendor_id text NOT NULL DEFAULT '', vendor_name text NOT NULL DEFAULT '',
 invoice_number text NOT NULL DEFAULT '', invoice_date date, challan_number text NOT NULL DEFAULT '', received_by text NOT NULL DEFAULT '', received_by_name text NOT NULL DEFAULT '',
 remarks text NOT NULL DEFAULT '', posted boolean NOT NULL DEFAULT false, created_by text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), posted_at timestamptz
);
CREATE TABLE IF NOT EXISTS consumables_inward_lines (
 id text PRIMARY KEY, inward_id text NOT NULL REFERENCES consumables_inward_documents(id) ON DELETE RESTRICT,
 po_number text NOT NULL DEFAULT '', po_item_key text NOT NULL DEFAULT '', item_code text NOT NULL REFERENCES inventory_items(item_code) ON DELETE RESTRICT,
 ordered_qty numeric(14,4) NOT NULL DEFAULT 0, previously_received numeric(14,4) NOT NULL DEFAULT 0,
 received_qty numeric(14,4) NOT NULL CHECK(received_qty>0), unit text NOT NULL DEFAULT 'Nos', unit_cost numeric(14,2) NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS consumables_audit (
 id text PRIMARY KEY, reference text NOT NULL, action text NOT NULL, actor_id text NOT NULL DEFAULT '', actor_name text NOT NULL DEFAULT '', department text NOT NULL DEFAULT '',
 before_values jsonb, after_values jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE consumables_inward_lines ADD COLUMN IF NOT EXISTS po_item_key text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS consumables_inward_po_idx ON consumables_inward_lines(po_number,item_code);
CREATE INDEX IF NOT EXISTS consumables_audit_ref_idx ON consumables_audit(reference,created_at DESC);

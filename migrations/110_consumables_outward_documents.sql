CREATE TABLE IF NOT EXISTS consumables_outward_documents (
 id text PRIMARY KEY, outward_number text NOT NULL UNIQUE, issue_date date NOT NULL DEFAULT CURRENT_DATE,
 employee_id text NOT NULL, employee_name text NOT NULL, department text NOT NULL,
 issued_by text NOT NULL, issued_by_name text NOT NULL DEFAULT '', acknowledgement_status text NOT NULL DEFAULT 'PENDING' CHECK(acknowledgement_status IN ('PENDING','ACKNOWLEDGED')),
 acknowledged_by text NOT NULL DEFAULT '', acknowledged_at timestamptz,
 purpose text NOT NULL, remarks text NOT NULL DEFAULT '', machine_name text NOT NULL DEFAULT '',
 idempotency_key text UNIQUE, payload_fingerprint text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS consumables_outward_lines (
 id text PRIMARY KEY, outward_id text NOT NULL REFERENCES consumables_outward_documents(id) ON DELETE RESTRICT,
 item_code text NOT NULL REFERENCES inventory_items(item_code) ON DELETE RESTRICT,
 quantity numeric(14,4) NOT NULL CHECK(quantity>0), unit text NOT NULL DEFAULT 'Nos', description text NOT NULL DEFAULT '',
 balance_before numeric(14,4) NOT NULL, balance_after numeric(14,4) NOT NULL
);
CREATE INDEX IF NOT EXISTS consumables_outward_date_idx ON consumables_outward_documents(issue_date DESC);
CREATE INDEX IF NOT EXISTS consumables_outward_employee_idx ON consumables_outward_documents(employee_id,issue_date DESC);

CREATE TABLE IF NOT EXISTS inventory_locations (
  store_type text PRIMARY KEY CHECK (store_type IN ('REGULAR','PROJECT','CONSUMABLES')),
  display_name text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO inventory_locations(store_type,display_name) VALUES
 ('REGULAR','Regular Store'),('PROJECT','Project Store'),('CONSUMABLES','Consumables Store')
ON CONFLICT (store_type) DO NOTHING;

CREATE TABLE IF NOT EXISTS consumables_purchase_requests (
 id text PRIMARY KEY, request_number text NOT NULL UNIQUE,
 request_date date NOT NULL DEFAULT CURRENT_DATE, department text NOT NULL,
 requested_by text NOT NULL, status text NOT NULL DEFAULT 'SUBMITTED'
 CHECK(status IN ('SUBMITTED','UNDER_STORE_REVIEW','PENDING_APPROVAL','APPROVED','REJECTED','SENT_TO_PURCHASE','PARTIALLY_ORDERED','ORDERED','PARTIALLY_RECEIVED','COMPLETED','CANCELLED')),
 priority text NOT NULL DEFAULT 'NORMAL' CHECK(priority IN ('NORMAL','URGENT')),
 purpose text NOT NULL DEFAULT '', remarks text NOT NULL DEFAULT '', payload jsonb NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS consumables_purchase_request_items (
 id text PRIMARY KEY, request_id text NOT NULL REFERENCES consumables_purchase_requests(id) ON DELETE RESTRICT,
 item_code text NOT NULL REFERENCES inventory_items(item_code) ON DELETE RESTRICT,
 description text NOT NULL DEFAULT '', quantity numeric(14,4) NOT NULL CHECK(quantity>0),
 unit text NOT NULL DEFAULT 'Nos', ordered_qty numeric(14,4) NOT NULL DEFAULT 0 CHECK(ordered_qty>=0),
 received_qty numeric(14,4) NOT NULL DEFAULT 0 CHECK(received_qty>=0), payload jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS consumables_requests_status_idx ON consumables_purchase_requests(status,request_date DESC);
CREATE INDEX IF NOT EXISTS consumables_request_items_request_idx ON consumables_purchase_request_items(request_id);

CREATE TABLE IF NOT EXISTS consumables_stock (
 item_code text PRIMARY KEY REFERENCES inventory_items(item_code) ON DELETE RESTRICT,
 quantity numeric(14,4) NOT NULL DEFAULT 0 CHECK(quantity>=0), minimum_quantity numeric(14,4) NOT NULL DEFAULT 0 CHECK(minimum_quantity>=0),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS consumables_stock_movements (
 id text PRIMARY KEY, movement_number text NOT NULL UNIQUE, movement_type text NOT NULL CHECK(movement_type IN ('INWARD','OUTWARD','ADJUSTMENT_IN','ADJUSTMENT_OUT')),
 item_code text NOT NULL REFERENCES inventory_items(item_code) ON DELETE RESTRICT,
 quantity numeric(14,4) NOT NULL CHECK(quantity>0), balance_after numeric(14,4) NOT NULL CHECK(balance_after>=0),
 reference text NOT NULL DEFAULT '', employee_id text NOT NULL DEFAULT '', employee_name text NOT NULL DEFAULT '', department text NOT NULL DEFAULT '',
 machine_name text NOT NULL DEFAULT '', reason text NOT NULL DEFAULT '', actor_id text NOT NULL DEFAULT '',
 payload jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consumables_movements_item_date_idx ON consumables_stock_movements(item_code,created_at DESC);

CREATE TABLE IF NOT EXISTS consumables_inward_documents (
 id text PRIMARY KEY, inward_number text NOT NULL UNIQUE, po_number text NOT NULL DEFAULT '', vendor_id text NOT NULL DEFAULT '', vendor_name text NOT NULL DEFAULT '',
 invoice_number text NOT NULL DEFAULT '', invoice_date date, challan_number text NOT NULL DEFAULT '', received_by text NOT NULL DEFAULT '', received_by_name text NOT NULL DEFAULT '',
 remarks text NOT NULL DEFAULT '', posted boolean NOT NULL DEFAULT false, created_by text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), posted_at timestamptz
);
CREATE TABLE IF NOT EXISTS consumables_inward_lines (
 id text PRIMARY KEY, inward_id text NOT NULL REFERENCES consumables_inward_documents(id) ON DELETE RESTRICT,
 po_number text NOT NULL DEFAULT '', item_code text NOT NULL REFERENCES inventory_items(item_code) ON DELETE RESTRICT,
 ordered_qty numeric(14,4) NOT NULL DEFAULT 0, previously_received numeric(14,4) NOT NULL DEFAULT 0,
 received_qty numeric(14,4) NOT NULL CHECK(received_qty>0), unit text NOT NULL DEFAULT 'Nos', unit_cost numeric(14,2) NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS consumables_audit (
 id text PRIMARY KEY, reference text NOT NULL, action text NOT NULL, actor_id text NOT NULL DEFAULT '', actor_name text NOT NULL DEFAULT '', department text NOT NULL DEFAULT '',
 before_values jsonb, after_values jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consumables_inward_po_idx ON consumables_inward_lines(po_number,item_code);
CREATE INDEX IF NOT EXISTS consumables_audit_ref_idx ON consumables_audit(reference,created_at DESC);

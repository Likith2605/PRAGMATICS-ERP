ALTER TABLE project_store_balances
  ADD COLUMN IF NOT EXISTS reserved_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0);
ALTER TABLE consumables_stock
  ADD COLUMN IF NOT EXISTS reserved_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0);

CREATE TABLE IF NOT EXISTS store_material_requests (
  request_id text PRIMARY KEY,
  request_number text NOT NULL UNIQUE,
  store_type text NOT NULL CHECK (store_type IN ('PROJECT','CONSUMABLES')),
  project_id text,
  job_card_number text,
  sales_order_ref text NOT NULL DEFAULT '',
  employee_id text NOT NULL DEFAULT '',
  employee_name text NOT NULL DEFAULT '',
  department text NOT NULL DEFAULT '',
  purpose text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','APPROVED','REJECTED','CANCELLED','ISSUED')),
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  remarks text NOT NULL DEFAULT '',
  idempotency_key text NOT NULL UNIQUE,
  payload_fingerprint text NOT NULL,
  created_by text NOT NULL DEFAULT '',
  approved_by text NOT NULL DEFAULT '',
  approved_at timestamptz,
  rejected_by text NOT NULL DEFAULT '',
  rejected_at timestamptz,
  rejection_reason text NOT NULL DEFAULT '',
  issue_ref text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_material_requests_queue_idx
 ON store_material_requests(store_type,status,created_at DESC);
CREATE INDEX IF NOT EXISTS store_material_requests_project_idx
 ON store_material_requests(project_id,created_at DESC) WHERE project_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS store_material_request_events (
  event_id text PRIMARY KEY,
  request_id text NOT NULL REFERENCES store_material_requests(request_id) ON DELETE RESTRICT,
  action text NOT NULL,
  actor_id text NOT NULL DEFAULT '',
  reason text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_material_request_events_request_idx
 ON store_material_request_events(request_id,created_at);

ALTER TABLE project_store_items ADD COLUMN IF NOT EXISTS inventory_item_code text;
ALTER TABLE project_store_items ADD COLUMN IF NOT EXISTS specification text NOT NULL DEFAULT '';
UPDATE project_store_items item SET inventory_item_code=item.item_code
 WHERE item.inventory_item_code IS NULL
   AND EXISTS(SELECT 1 FROM inventory_items master WHERE master.item_code=item.item_code);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='project_store_items_inventory_item_fk') THEN
    ALTER TABLE project_store_items ADD CONSTRAINT project_store_items_inventory_item_fk
      FOREIGN KEY(inventory_item_code) REFERENCES inventory_items(item_code) ON DELETE RESTRICT;
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS project_store_items_master_mapping_idx
 ON project_store_items(inventory_item_code) WHERE inventory_item_code IS NOT NULL;

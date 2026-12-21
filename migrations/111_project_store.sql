CREATE TABLE IF NOT EXISTS project_store_projects (
  project_id text PRIMARY KEY,
  project_name text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  source_updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO project_store_projects(project_id,project_name,active,source_updated_at)
SELECT record_id,
       COALESCE(NULLIF(BTRIM(data->>'projectName'),''),NULLIF(BTRIM(data->>'name'),''),
         NULLIF(BTRIM(data->>'companyName'),''),NULLIF(BTRIM(data->>'customerName'),''),record_id),
       true,updated_at
  FROM module_records
 WHERE storage_key='projectRequests'
ON CONFLICT(project_id) DO UPDATE
  SET project_name=EXCLUDED.project_name,active=true,
      source_updated_at=EXCLUDED.source_updated_at,updated_at=now();

CREATE OR REPLACE FUNCTION project_store_sync_project_registry() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.storage_key='projectRequests' THEN
      UPDATE project_store_projects
         SET active=false,updated_at=now()
       WHERE project_id=OLD.record_id;
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.storage_key='projectRequests' THEN
    INSERT INTO project_store_projects(project_id,project_name,active,source_updated_at)
    VALUES(NEW.record_id,
      COALESCE(NULLIF(BTRIM(NEW.data->>'projectName'),''),NULLIF(BTRIM(NEW.data->>'name'),''),
        NULLIF(BTRIM(NEW.data->>'companyName'),''),NULLIF(BTRIM(NEW.data->>'customerName'),''),NEW.record_id),
      true,NEW.updated_at)
    ON CONFLICT(project_id) DO UPDATE
      SET project_name=EXCLUDED.project_name,active=true,
          source_updated_at=EXCLUDED.source_updated_at,updated_at=now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS project_store_project_registry_sync ON module_records;
CREATE TRIGGER project_store_project_registry_sync
AFTER INSERT OR UPDATE OR DELETE ON module_records
FOR EACH ROW EXECUTE FUNCTION project_store_sync_project_registry();

CREATE TABLE IF NOT EXISTS project_store_items (
  item_code text PRIMARY KEY,
  material_name text NOT NULL,
  unit text NOT NULL DEFAULT 'Nos',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS project_store_balances (
  project_id text NOT NULL REFERENCES project_store_projects(project_id) ON DELETE RESTRICT,
  item_code text NOT NULL REFERENCES project_store_items(item_code) ON DELETE RESTRICT,
  quantity numeric(18,4) NOT NULL DEFAULT 0 CHECK(quantity>=0),
  version bigint NOT NULL DEFAULT 1 CHECK(version>0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,item_code)
);

CREATE TABLE IF NOT EXISTS project_store_sequences (
  sequence_key text PRIMARY KEY,
  last_number bigint NOT NULL DEFAULT 0 CHECK(last_number>=0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS project_store_receipts (
  receipt_number text PRIMARY KEY,
  project_id text NOT NULL REFERENCES project_store_projects(project_id) ON DELETE RESTRICT,
  po_number text NOT NULL REFERENCES purchase_orders(po_number) ON DELETE RESTRICT,
  vendor_name text NOT NULL DEFAULT '',
  invoice_number text NOT NULL,
  receipt_date date NOT NULL DEFAULT CURRENT_DATE,
  status text NOT NULL DEFAULT 'QC_PENDING' CHECK(status IN ('QC_PENDING','QC_POSTED')),
  idempotency_key text NOT NULL UNIQUE,
  payload_fingerprint text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  qc_posted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS project_store_receipt_invoice_idx
  ON project_store_receipts(po_number,lower(invoice_number));
CREATE INDEX IF NOT EXISTS project_store_receipts_project_date_idx
  ON project_store_receipts(project_id,receipt_date DESC,receipt_number);
CREATE INDEX IF NOT EXISTS project_store_receipts_po_idx
  ON project_store_receipts(po_number,created_at DESC);

CREATE TABLE IF NOT EXISTS project_store_receipt_lines (
  receipt_number text NOT NULL REFERENCES project_store_receipts(receipt_number) ON DELETE RESTRICT,
  line_number integer NOT NULL CHECK(line_number>0),
  po_item_key text NOT NULL,
  item_code text NOT NULL,
  material_name text NOT NULL,
  unit text NOT NULL DEFAULT 'Nos',
  ordered_qty numeric(18,4) NOT NULL CHECK(ordered_qty>0),
  previously_received numeric(18,4) NOT NULL DEFAULT 0 CHECK(previously_received>=0),
  outstanding_before numeric(18,4) NOT NULL CHECK(outstanding_before>0),
  received_qty numeric(18,4) NOT NULL CHECK(received_qty>0 AND received_qty<=outstanding_before),
  PRIMARY KEY(receipt_number,line_number),
  UNIQUE(receipt_number,po_item_key)
);
CREATE INDEX IF NOT EXISTS project_store_receipt_lines_po_item_idx
  ON project_store_receipt_lines(po_item_key,receipt_number);

CREATE TABLE IF NOT EXISTS project_store_receipt_inspections (
  inspection_number text PRIMARY KEY,
  receipt_number text NOT NULL UNIQUE REFERENCES project_store_receipts(receipt_number) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','POSTED')),
  idempotency_key text UNIQUE,
  payload_fingerprint text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  posted_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  posted_at timestamptz,
  UNIQUE(inspection_number,receipt_number)
);

CREATE TABLE IF NOT EXISTS project_store_receipt_qc_lines (
  inspection_number text NOT NULL,
  receipt_number text NOT NULL,
  line_number integer NOT NULL,
  received_qty numeric(18,4) NOT NULL CHECK(received_qty>0),
  accepted_qty numeric(18,4) NOT NULL CHECK(accepted_qty>=0),
  rejected_qty numeric(18,4) NOT NULL CHECK(rejected_qty>=0),
  PRIMARY KEY(inspection_number,line_number),
  UNIQUE(receipt_number,line_number),
  FOREIGN KEY(inspection_number,receipt_number)
    REFERENCES project_store_receipt_inspections(inspection_number,receipt_number) ON DELETE RESTRICT,
  FOREIGN KEY(receipt_number,line_number)
    REFERENCES project_store_receipt_lines(receipt_number,line_number) ON DELETE RESTRICT,
  CHECK(accepted_qty+rejected_qty=received_qty)
);

CREATE UNIQUE INDEX IF NOT EXISTS job_cards_project_store_link_idx
  ON job_cards(job_card_number,project_id);

CREATE TABLE IF NOT EXISTS project_store_issues (
  issue_number text PRIMARY KEY,
  project_id text NOT NULL REFERENCES project_store_projects(project_id) ON DELETE RESTRICT,
  job_card_number text NOT NULL,
  issue_date date NOT NULL DEFAULT CURRENT_DATE,
  receiver_employee_id text NOT NULL,
  receiver_name text NOT NULL,
  acknowledgement_status text NOT NULL DEFAULT 'PENDING' CHECK(acknowledgement_status IN ('PENDING','ACKNOWLEDGED')),
  acknowledged_by text NOT NULL DEFAULT '',
  acknowledged_at timestamptz,
  remarks text NOT NULL DEFAULT '',
  idempotency_key text NOT NULL UNIQUE,
  payload_fingerprint text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(issue_number,project_id),
  FOREIGN KEY(job_card_number,project_id)
    REFERENCES job_cards(job_card_number,project_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS project_store_issues_project_date_idx
  ON project_store_issues(project_id,issue_date DESC,issue_number);
CREATE INDEX IF NOT EXISTS project_store_issues_job_card_idx
  ON project_store_issues(job_card_number,issue_date DESC);
CREATE INDEX IF NOT EXISTS project_store_issues_ack_employee_idx
  ON project_store_issues(receiver_employee_id,issue_date DESC)
  WHERE acknowledgement_status='PENDING';

CREATE TABLE IF NOT EXISTS project_store_issue_lines (
  issue_number text NOT NULL REFERENCES project_store_issues(issue_number) ON DELETE RESTRICT,
  line_number integer NOT NULL CHECK(line_number>0),
  item_code text NOT NULL REFERENCES project_store_items(item_code) ON DELETE RESTRICT,
  material_name text NOT NULL,
  unit text NOT NULL DEFAULT 'Nos',
  issued_qty numeric(18,4) NOT NULL CHECK(issued_qty>0),
  returned_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK(returned_qty>=0 AND returned_qty<=issued_qty),
  balance_before numeric(18,4) NOT NULL CHECK(balance_before>=issued_qty),
  balance_after numeric(18,4) NOT NULL CHECK(balance_after>=0),
  PRIMARY KEY(issue_number,line_number),
  UNIQUE(issue_number,line_number,item_code),
  CHECK(balance_after=balance_before-issued_qty)
);

CREATE TABLE IF NOT EXISTS project_store_returns (
  return_number text PRIMARY KEY,
  issue_number text NOT NULL,
  project_id text NOT NULL,
  return_date date NOT NULL DEFAULT CURRENT_DATE,
  reason text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  payload_fingerprint text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(return_number,issue_number),
  FOREIGN KEY(issue_number,project_id)
    REFERENCES project_store_issues(issue_number,project_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS project_store_returns_issue_idx
  ON project_store_returns(issue_number,created_at DESC);

CREATE TABLE IF NOT EXISTS project_store_return_lines (
  return_number text NOT NULL,
  issue_number text NOT NULL,
  line_number integer NOT NULL CHECK(line_number>0),
  issue_line_number integer NOT NULL CHECK(issue_line_number>0),
  item_code text NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK(quantity>0),
  balance_before numeric(18,4) NOT NULL CHECK(balance_before>=0),
  balance_after numeric(18,4) NOT NULL CHECK(balance_after=balance_before+quantity),
  PRIMARY KEY(return_number,line_number),
  UNIQUE(return_number,issue_line_number),
  FOREIGN KEY(return_number,issue_number)
    REFERENCES project_store_returns(return_number,issue_number) ON DELETE RESTRICT,
  FOREIGN KEY(issue_number,issue_line_number,item_code)
    REFERENCES project_store_issue_lines(issue_number,line_number,item_code) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS project_store_adjustments (
  adjustment_number text PRIMARY KEY,
  project_id text NOT NULL REFERENCES project_store_projects(project_id) ON DELETE RESTRICT,
  adjustment_date date NOT NULL DEFAULT CURRENT_DATE,
  reason text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  payload_fingerprint text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS project_store_adjustment_lines (
  adjustment_number text NOT NULL REFERENCES project_store_adjustments(adjustment_number) ON DELETE RESTRICT,
  line_number integer NOT NULL CHECK(line_number>0),
  item_code text NOT NULL REFERENCES project_store_items(item_code) ON DELETE RESTRICT,
  quantity_delta numeric(18,4) NOT NULL CHECK(quantity_delta<>0),
  balance_before numeric(18,4) NOT NULL CHECK(balance_before>=0),
  balance_after numeric(18,4) NOT NULL CHECK(balance_after>=0),
  PRIMARY KEY(adjustment_number,line_number),
  UNIQUE(adjustment_number,item_code),
  CHECK(balance_after=balance_before+quantity_delta)
);

CREATE TABLE IF NOT EXISTS project_store_movements (
  movement_id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES project_store_projects(project_id) ON DELETE RESTRICT,
  item_code text NOT NULL REFERENCES project_store_items(item_code) ON DELETE RESTRICT,
  movement_type text NOT NULL CHECK(movement_type IN ('QC_ACCEPTED','ISSUE','RETURN','ADJUSTMENT_IN','ADJUSTMENT_OUT')),
  quantity numeric(18,4) NOT NULL CHECK(quantity>0),
  balance_before numeric(18,4) NOT NULL CHECK(balance_before>=0),
  balance_after numeric(18,4) NOT NULL CHECK(balance_after>=0),
  source_doc_ref text NOT NULL,
  source_line_number integer NOT NULL CHECK(source_line_number>0),
  receipt_number text REFERENCES project_store_receipts(receipt_number) ON DELETE RESTRICT,
  inspection_number text REFERENCES project_store_receipt_inspections(inspection_number) ON DELETE RESTRICT,
  issue_number text REFERENCES project_store_issues(issue_number) ON DELETE RESTRICT,
  return_number text REFERENCES project_store_returns(return_number) ON DELETE RESTRICT,
  adjustment_number text REFERENCES project_store_adjustments(adjustment_number) ON DELETE RESTRICT,
  actor_id text NOT NULL DEFAULT '',
  actor_email text NOT NULL,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(movement_type,source_doc_ref,source_line_number,item_code),
  CHECK((receipt_number IS NOT NULL)::int+(issue_number IS NOT NULL)::int+
        (return_number IS NOT NULL)::int+(adjustment_number IS NOT NULL)::int=1),
  CHECK(
    (movement_type IN ('ISSUE','ADJUSTMENT_OUT') AND balance_after=balance_before-quantity)
    OR (movement_type IN ('QC_ACCEPTED','RETURN','ADJUSTMENT_IN') AND balance_after=balance_before+quantity)
  ),
  CHECK(
    (movement_type='QC_ACCEPTED' AND receipt_number IS NOT NULL AND inspection_number IS NOT NULL)
    OR (movement_type='ISSUE' AND issue_number IS NOT NULL)
    OR (movement_type='RETURN' AND return_number IS NOT NULL)
    OR (movement_type IN ('ADJUSTMENT_IN','ADJUSTMENT_OUT') AND adjustment_number IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS project_store_movements_project_date_idx
  ON project_store_movements(project_id,created_at DESC,movement_id);
CREATE INDEX IF NOT EXISTS project_store_movements_item_date_idx
  ON project_store_movements(project_id,item_code,created_at DESC);

CREATE TABLE IF NOT EXISTS project_store_audit (
  id text PRIMARY KEY,
  source_type text NOT NULL,
  source_ref text NOT NULL,
  action text NOT NULL,
  actor_id text NOT NULL DEFAULT '',
  actor_email text NOT NULL,
  actor_role text NOT NULL DEFAULT '',
  before_values jsonb,
  after_values jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_store_audit_source_idx
  ON project_store_audit(source_type,source_ref,created_at DESC);

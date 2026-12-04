-- Typed PostgreSQL projections for the versioned incoming-QC and rejection
-- module records. module_records remains the API-compatible read authority
-- during this dual-write stage; receipt QCs continue to use their existing API.

CREATE TABLE IF NOT EXISTS incoming_quality_checks (
  qc_number text PRIMARY KEY,
  module_record_id text UNIQUE,
  receipt_number text REFERENCES material_receipts(receipt_number) ON DELETE RESTRICT,
  po_number text REFERENCES purchase_orders(po_number) ON DELETE RESTRICT,
  arrival_number text,
  indent_number text,
  source text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT '',
  inspector text NOT NULL DEFAULT '',
  inspection_date text NOT NULL DEFAULT '',
  module_version bigint CHECK (module_version IS NULL OR module_version > 0),
  receipt_inspection_version bigint CHECK (receipt_inspection_version IS NULL OR receipt_inspection_version > 0),
  authority_rank smallint NOT NULL DEFAULT 0 CHECK (authority_rank BETWEEN 0 AND 2),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS incoming_quality_checks_receipt_idx
  ON incoming_quality_checks(receipt_number, updated_at DESC) WHERE receipt_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS incoming_quality_checks_po_idx
  ON incoming_quality_checks(po_number, updated_at DESC) WHERE po_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS incoming_quality_checks_arrival_idx
  ON incoming_quality_checks(arrival_number, updated_at DESC) WHERE arrival_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS incoming_quality_checks_status_idx
  ON incoming_quality_checks(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS incoming_quality_check_items (
  qc_number text NOT NULL REFERENCES incoming_quality_checks(qc_number) ON DELETE RESTRICT,
  line_number integer NOT NULL CHECK (line_number > 0),
  material_code text NOT NULL DEFAULT '',
  material_name text NOT NULL DEFAULT '',
  unit text NOT NULL DEFAULT 'Nos',
  received_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  accepted_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (accepted_qty >= 0),
  rejected_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
  batch_number text NOT NULL DEFAULT '',
  lot_number text NOT NULL DEFAULT '',
  result text NOT NULL DEFAULT '',
  parameters jsonb NOT NULL DEFAULT 'null'::jsonb,
  rejection_reason text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (qc_number, line_number)
);
CREATE INDEX IF NOT EXISTS incoming_quality_check_items_material_idx
  ON incoming_quality_check_items(material_code, material_name, qc_number);

CREATE TABLE IF NOT EXISTS incoming_rejection_reports (
  rejection_number text PRIMARY KEY,
  module_record_id text NOT NULL UNIQUE,
  qc_number text REFERENCES incoming_quality_checks(qc_number) ON DELETE RESTRICT,
  receipt_number text REFERENCES material_receipts(receipt_number) ON DELETE RESTRICT,
  po_number text REFERENCES purchase_orders(po_number) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT '',
  replacement_receipt_number text REFERENCES material_receipts(receipt_number) ON DELETE RESTRICT,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incoming_rejection_reports_qc_idx
  ON incoming_rejection_reports(qc_number, updated_at DESC) WHERE qc_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS incoming_rejection_reports_receipt_idx
  ON incoming_rejection_reports(receipt_number, updated_at DESC) WHERE receipt_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS incoming_rejection_reports_po_idx
  ON incoming_rejection_reports(po_number, updated_at DESC) WHERE po_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS incoming_rejection_reports_status_idx
  ON incoming_rejection_reports(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS incoming_rejection_report_items (
  rejection_number text NOT NULL REFERENCES incoming_rejection_reports(rejection_number) ON DELETE RESTRICT,
  line_number integer NOT NULL CHECK (line_number > 0),
  material_code text NOT NULL DEFAULT '',
  material_name text NOT NULL DEFAULT '',
  unit text NOT NULL DEFAULT 'Nos',
  rejected_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
  replacement_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (replacement_qty >= 0),
  batch_number text NOT NULL DEFAULT '',
  lot_number text NOT NULL DEFAULT '',
  reason text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (rejection_number, line_number)
);
CREATE INDEX IF NOT EXISTS incoming_rejection_report_items_material_idx
  ON incoming_rejection_report_items(material_code, material_name, rejection_number);

CREATE OR REPLACE FUNCTION incoming_quality_numeric(p_payload jsonb, p_field text)
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_value text := p_payload ->> p_field;
BEGIN
  IF v_value ~ '^[0-9]+([.][0-9]+)?$' THEN
    RETURN v_value::numeric;
  END IF;
  RETURN 0;
END;
$$;

CREATE OR REPLACE FUNCTION sync_incoming_quality_check(
  p_record_id text,
  p_qc_number text,
  p_receipt_number text,
  p_status text,
  p_module_version bigint,
  p_receipt_version bigint,
  p_authority_rank smallint,
  p_payload jsonb
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_qc_number text := NULLIF(btrim(p_qc_number), '');
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
  v_receipt_number text := NULLIF(btrim(p_receipt_number), '');
  v_po_candidate text;
  v_po_number text;
  v_receipt_number_fk text;
  v_authority_rank smallint;
BEGIN
  IF v_qc_number IS NULL THEN
    RETURN;
  END IF;

  v_receipt_number := COALESCE(v_receipt_number, NULLIF(btrim(v_payload ->> 'receiptNumber'), ''));
  v_po_candidate := NULLIF(btrim(v_payload ->> 'poNumber'), '');

  IF v_receipt_number IS NOT NULL THEN
    SELECT receipt_number, po_number
      INTO v_receipt_number_fk, v_po_candidate
      FROM material_receipts
     WHERE receipt_number = v_receipt_number;
  END IF;

  IF v_receipt_number_fk IS NULL AND v_receipt_number IS NOT NULL
     AND EXISTS (SELECT 1 FROM material_receipts WHERE receipt_number = v_receipt_number) THEN
    v_receipt_number_fk := v_receipt_number;
  END IF;
  IF v_po_candidate IS NOT NULL
     AND EXISTS (SELECT 1 FROM purchase_orders WHERE po_number = v_po_candidate) THEN
    v_po_number := v_po_candidate;
  END IF;

  INSERT INTO incoming_quality_checks(
    qc_number, module_record_id, receipt_number, po_number, arrival_number,
    indent_number, source, status, inspector, inspection_date, module_version,
    receipt_inspection_version, authority_rank, payload, updated_at
  )
  VALUES(
    v_qc_number, p_record_id, v_receipt_number_fk, v_po_number,
    NULLIF(btrim(v_payload ->> 'arrivalNumber'), ''),
    NULLIF(btrim(v_payload ->> 'indentNumber'), ''),
    COALESCE(v_payload ->> 'source', ''),
    COALESCE(NULLIF(p_status, ''), v_payload ->> 'status', ''),
    COALESCE(v_payload ->> 'inspector', ''),
    COALESCE(v_payload ->> 'inspectionDate', ''),
    p_module_version, p_receipt_version, p_authority_rank, v_payload, now()
  )
  ON CONFLICT(qc_number) DO UPDATE SET
    module_record_id = COALESCE(EXCLUDED.module_record_id, incoming_quality_checks.module_record_id),
    receipt_number = COALESCE(EXCLUDED.receipt_number, incoming_quality_checks.receipt_number),
    po_number = COALESCE(EXCLUDED.po_number, incoming_quality_checks.po_number),
    arrival_number = COALESCE(EXCLUDED.arrival_number, incoming_quality_checks.arrival_number),
    indent_number = COALESCE(EXCLUDED.indent_number, incoming_quality_checks.indent_number),
    source = CASE WHEN EXCLUDED.authority_rank >= incoming_quality_checks.authority_rank THEN EXCLUDED.source ELSE incoming_quality_checks.source END,
    status = CASE WHEN EXCLUDED.authority_rank >= incoming_quality_checks.authority_rank THEN EXCLUDED.status ELSE incoming_quality_checks.status END,
    inspector = CASE WHEN EXCLUDED.authority_rank >= incoming_quality_checks.authority_rank THEN EXCLUDED.inspector ELSE incoming_quality_checks.inspector END,
    inspection_date = CASE WHEN EXCLUDED.authority_rank >= incoming_quality_checks.authority_rank THEN EXCLUDED.inspection_date ELSE incoming_quality_checks.inspection_date END,
    module_version = COALESCE(EXCLUDED.module_version, incoming_quality_checks.module_version),
    receipt_inspection_version = COALESCE(EXCLUDED.receipt_inspection_version, incoming_quality_checks.receipt_inspection_version),
    authority_rank = GREATEST(EXCLUDED.authority_rank, incoming_quality_checks.authority_rank),
    payload = CASE WHEN EXCLUDED.authority_rank >= incoming_quality_checks.authority_rank THEN EXCLUDED.payload ELSE incoming_quality_checks.payload END,
    updated_at = now()
  RETURNING authority_rank INTO v_authority_rank;

  IF p_authority_rank >= v_authority_rank THEN
    DELETE FROM incoming_quality_check_items WHERE qc_number = v_qc_number;
    INSERT INTO incoming_quality_check_items(
      qc_number, line_number, material_code, material_name, unit,
      received_qty, accepted_qty, rejected_qty, batch_number, lot_number,
      result, parameters, rejection_reason, payload
    )
    SELECT
      v_qc_number, item.ordinality::integer,
      COALESCE(item.value ->> 'materialCode', item.value ->> 'itemCode', ''),
      COALESCE(item.value ->> 'materialName', item.value ->> 'itemName', ''),
      COALESCE(NULLIF(item.value ->> 'unit', ''), 'Nos'),
      incoming_quality_numeric(item.value, 'receivedQty'),
      incoming_quality_numeric(item.value, 'acceptedQty'),
      incoming_quality_numeric(item.value, 'rejectedQty'),
      COALESCE(item.value ->> 'batchNumber', item.value ->> 'batch', ''),
      COALESCE(item.value ->> 'lotNumber', ''),
      COALESCE(item.value ->> 'result', ''),
      COALESCE(item.value -> 'parameters', 'null'::jsonb),
      COALESCE(item.value ->> 'rejectionReason', item.value ->> 'reason', ''),
      item.value
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(v_payload -> 'items') = 'array' THEN v_payload -> 'items' ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS item(value, ordinality);
  END IF;

  UPDATE incoming_rejection_reports
     SET qc_number = v_qc_number
   WHERE qc_number IS NULL AND payload ->> 'qcNumber' = v_qc_number;
END;
$$;

CREATE OR REPLACE FUNCTION mirror_module_quality_check()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM sync_incoming_quality_check(
    NEW.record_id,
    COALESCE(NULLIF(NEW.data ->> 'qcNumber', ''), NEW.record_id),
    NEW.data ->> 'receiptNumber',
    NEW.data ->> 'status',
    NEW.version,
    NULL::bigint,
    1::smallint,
    NEW.data
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION mirror_receipt_quality_check()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_payload jsonb := COALESCE(NEW.payload, '{}'::jsonb) ||
    jsonb_build_object('qcNumber', NEW.qc_number, 'receiptNumber', NEW.receipt_number, 'status', NEW.status);
BEGIN
  PERFORM sync_incoming_quality_check(
    NULL::text,
    NEW.qc_number,
    NEW.receipt_number,
    NEW.status,
    NULL::bigint,
    NEW.version::bigint,
    2::smallint,
    v_payload
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION sync_incoming_rejection_report(
  p_record_id text,
  p_payload jsonb
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
  v_rejection_number text := COALESCE(NULLIF(btrim(v_payload ->> 'rejectionNumber'), ''), p_record_id);
  v_qc_candidate text := NULLIF(btrim(v_payload ->> 'qcNumber'), '');
  v_qc_number text;
  v_receipt_candidate text := NULLIF(btrim(v_payload ->> 'receiptNumber'), '');
  v_receipt_number text;
  v_po_candidate text := NULLIF(btrim(v_payload ->> 'poNumber'), '');
  v_po_number text;
  v_replacement_candidate text := NULLIF(btrim(v_payload ->> 'replacementReceiptNumber'), '');
  v_replacement_receipt_number text;
BEGIN
  IF v_qc_candidate IS NOT NULL AND EXISTS (
    SELECT 1 FROM incoming_quality_checks WHERE qc_number = v_qc_candidate
  ) THEN
    v_qc_number := v_qc_candidate;
  END IF;
  IF v_receipt_candidate IS NOT NULL AND EXISTS (
    SELECT 1 FROM material_receipts WHERE receipt_number = v_receipt_candidate
  ) THEN
    v_receipt_number := v_receipt_candidate;
  END IF;
  IF v_po_candidate IS NOT NULL AND EXISTS (
    SELECT 1 FROM purchase_orders WHERE po_number = v_po_candidate
  ) THEN
    v_po_number := v_po_candidate;
  END IF;
  IF v_replacement_candidate IS NOT NULL AND EXISTS (
    SELECT 1 FROM material_receipts WHERE receipt_number = v_replacement_candidate
  ) THEN
    v_replacement_receipt_number := v_replacement_candidate;
  END IF;

  INSERT INTO incoming_rejection_reports(
    rejection_number, module_record_id, qc_number, receipt_number, po_number,
    status, replacement_receipt_number, payload, updated_at
  )
  VALUES(
    v_rejection_number, p_record_id, v_qc_number, v_receipt_number, v_po_number,
    COALESCE(v_payload ->> 'status', ''), v_replacement_receipt_number, v_payload, now()
  )
  ON CONFLICT(rejection_number) DO UPDATE SET
    module_record_id = EXCLUDED.module_record_id,
    qc_number = COALESCE(EXCLUDED.qc_number, incoming_rejection_reports.qc_number),
    receipt_number = COALESCE(EXCLUDED.receipt_number, incoming_rejection_reports.receipt_number),
    po_number = COALESCE(EXCLUDED.po_number, incoming_rejection_reports.po_number),
    status = EXCLUDED.status,
    replacement_receipt_number = COALESCE(EXCLUDED.replacement_receipt_number, incoming_rejection_reports.replacement_receipt_number),
    payload = EXCLUDED.payload,
    updated_at = now();

  DELETE FROM incoming_rejection_report_items WHERE rejection_number = v_rejection_number;
  INSERT INTO incoming_rejection_report_items(
    rejection_number, line_number, material_code, material_name, unit,
    rejected_qty, replacement_qty, batch_number, lot_number, reason, payload
  )
  SELECT
    v_rejection_number, item.ordinality::integer,
    COALESCE(item.value ->> 'materialCode', item.value ->> 'itemCode', ''),
    COALESCE(item.value ->> 'materialName', item.value ->> 'itemName', ''),
    COALESCE(NULLIF(item.value ->> 'unit', ''), 'Nos'),
    incoming_quality_numeric(item.value, 'rejectedQty'),
    incoming_quality_numeric(item.value, 'replacementQty'),
    COALESCE(item.value ->> 'batchNumber', item.value ->> 'batch', ''),
    COALESCE(item.value ->> 'lotNumber', ''),
    COALESCE(item.value ->> 'reason', item.value ->> 'rejectionReason', ''),
    item.value
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(v_payload -> 'items') = 'array' THEN v_payload -> 'items' ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS item(value, ordinality);
END;
$$;

CREATE OR REPLACE FUNCTION mirror_module_rejection_report()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM sync_incoming_rejection_report(NEW.record_id, NEW.data);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS module_records_incoming_quality_check_sync ON module_records;
CREATE TRIGGER module_records_incoming_quality_check_sync
AFTER INSERT OR UPDATE OF data, version ON module_records
FOR EACH ROW WHEN (NEW.storage_key = 'qualityChecks')
EXECUTE FUNCTION mirror_module_quality_check();

DROP TRIGGER IF EXISTS receipt_inspections_incoming_quality_check_sync ON material_receipt_inspections;
CREATE TRIGGER receipt_inspections_incoming_quality_check_sync
AFTER INSERT OR UPDATE OF payload, status, version ON material_receipt_inspections
FOR EACH ROW
EXECUTE FUNCTION mirror_receipt_quality_check();

DROP TRIGGER IF EXISTS module_records_incoming_rejection_sync ON module_records;
CREATE TRIGGER module_records_incoming_rejection_sync
AFTER INSERT OR UPDATE OF data, version ON module_records
FOR EACH ROW WHEN (NEW.storage_key = 'rejectionReports')
EXECUTE FUNCTION mirror_module_rejection_report();

-- Existing receipt inspections are authoritative over duplicate module copies.
SELECT sync_incoming_quality_check(
  NULL::text,
  qc_number,
  receipt_number,
  status,
  NULL::bigint,
  version::bigint,
  2::smallint,
  COALESCE(payload, '{}'::jsonb) ||
    jsonb_build_object('qcNumber', qc_number, 'receiptNumber', receipt_number, 'status', status)
)
FROM material_receipt_inspections;

SELECT sync_incoming_quality_check(
  record_id,
  COALESCE(NULLIF(data ->> 'qcNumber', ''), record_id),
  data ->> 'receiptNumber',
  data ->> 'status',
  version,
  NULL::bigint,
  1::smallint,
  data
)
FROM module_records
WHERE storage_key = 'qualityChecks';

SELECT sync_incoming_rejection_report(record_id, data)
FROM module_records
WHERE storage_key = 'rejectionReports';


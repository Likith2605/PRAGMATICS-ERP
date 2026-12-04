ALTER TABLE vendor_quotations
  ADD COLUMN IF NOT EXISTS active_revision_number integer NOT NULL DEFAULT 0
    CHECK (active_revision_number >= 0);

ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS quotation_revision_number integer NOT NULL DEFAULT 0
    CHECK (quotation_revision_number >= 0);

CREATE TABLE IF NOT EXISTS vendor_quotation_revisions (
  quotation_number text NOT NULL
    REFERENCES vendor_quotations(quotation_number) ON DELETE RESTRICT,
  revision_number integer NOT NULL CHECK (revision_number >= 0),
  snapshot jsonb NOT NULL,
  submission_token text,
  submission_hash text,
  submitted_by text NOT NULL DEFAULT '',
  submitted_at timestamptz,
  PRIMARY KEY (quotation_number, revision_number),
  UNIQUE (submission_token)
);

CREATE UNIQUE INDEX IF NOT EXISTS vendor_quotation_revision_token_idx
  ON vendor_quotation_revisions(submission_token)
  WHERE submission_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS vendor_quotation_revisions_history_idx
  ON vendor_quotation_revisions(quotation_number, revision_number DESC);

CREATE TABLE IF NOT EXISTS vendor_quotation_revision_events (
  id bigserial PRIMARY KEY,
  quotation_number text NOT NULL,
  revision_number integer NOT NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'REQUESTED', 'SUBMITTED', 'APPROVED', 'REJECTED'
  )),
  actor_id text,
  actor_email text NOT NULL DEFAULT '',
  actor_name text NOT NULL DEFAULT '',
  reason text NOT NULL DEFAULT '',
  event_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (quotation_number, revision_number)
    REFERENCES vendor_quotation_revisions(quotation_number, revision_number)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS vendor_quotation_revision_events_history_idx
  ON vendor_quotation_revision_events(quotation_number, revision_number, created_at);

INSERT INTO vendor_quotation_revisions (
  quotation_number, revision_number, snapshot, submitted_by, submitted_at
)
SELECT quotation_number, 0, payload, created_by, created_at
FROM vendor_quotations
ON CONFLICT (quotation_number, revision_number) DO NOTHING;

INSERT INTO vendor_quotation_revision_events (
  quotation_number, revision_number, event_type, actor_email, actor_name,
  reason, event_key, created_at
)
SELECT
  quotation_number,
  0,
  CASE
    WHEN status = 'Rejected' THEN 'REJECTED'
    WHEN status IN ('Accepted', 'Approved', 'PO Created', 'Ordered') THEN 'APPROVED'
    ELSE 'SUBMITTED'
  END,
  COALESCE(updated_by, created_by, ''),
  COALESCE(payload->>'acceptedBy', payload->>'approvedBy', updated_by, created_by, ''),
  COALESCE(payload->>'rejectionReason', ''),
  'vendor-quotation-revision-backfill:' || quotation_number || ':0',
  updated_at
FROM vendor_quotations
WHERE status <> 'Draft'
ON CONFLICT (event_key) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'vendor_quotations_active_revision_fk'
  ) THEN
    ALTER TABLE vendor_quotations
      ADD CONSTRAINT vendor_quotations_active_revision_fk
      FOREIGN KEY (quotation_number, active_revision_number)
      REFERENCES vendor_quotation_revisions(quotation_number, revision_number)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION prevent_vendor_quotation_revision_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Vendor Quotation revision history is append-only';
END;
$$;

DROP TRIGGER IF EXISTS vendor_quotation_revisions_immutable
  ON vendor_quotation_revisions;
CREATE TRIGGER vendor_quotation_revisions_immutable
  BEFORE UPDATE OR DELETE ON vendor_quotation_revisions
  FOR EACH ROW EXECUTE FUNCTION prevent_vendor_quotation_revision_mutation();

DROP TRIGGER IF EXISTS vendor_quotation_revision_events_immutable
  ON vendor_quotation_revision_events;
CREATE TRIGGER vendor_quotation_revision_events_immutable
  BEFORE UPDATE OR DELETE ON vendor_quotation_revision_events
  FOR EACH ROW EXECUTE FUNCTION prevent_vendor_quotation_revision_mutation();

CREATE TABLE IF NOT EXISTS procurement_email_history (
  id text PRIMARY KEY,
  email_type text NOT NULL CHECK (email_type IN ('revision_request', 'vendor_enquiry')),
  quotation_number text REFERENCES vendor_quotations(quotation_number) ON DELETE RESTRICT,
  enquiry_number text REFERENCES vendor_enquiries(enquiry_number) ON DELETE RESTRICT,
  revision_number integer,
  vendor_id text NOT NULL,
  vendor_name text NOT NULL,
  recipient_email text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  sent_by text NOT NULL,
  sent_by_name text NOT NULL DEFAULT '',
  sent_by_department text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
  idempotency_key text NOT NULL UNIQUE,
  request_hash text NOT NULL,
  provider_message_id text,
  error_message text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CHECK (quotation_number IS NOT NULL OR enquiry_number IS NOT NULL),
  CHECK (revision_number IS NULL OR quotation_number IS NOT NULL),
  CHECK (
    (email_type = 'revision_request' AND quotation_number IS NOT NULL AND revision_number IS NOT NULL)
    OR (email_type = 'vendor_enquiry' AND enquiry_number IS NOT NULL)
  ),
  FOREIGN KEY (quotation_number, revision_number)
    REFERENCES vendor_quotation_revisions(quotation_number, revision_number)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS procurement_email_history_quotation_idx
  ON procurement_email_history(quotation_number, created_at DESC);
CREATE INDEX IF NOT EXISTS procurement_email_history_enquiry_idx
  ON procurement_email_history(enquiry_number, created_at DESC);

CREATE TABLE IF NOT EXISTS procurement_email_attachments (
  email_id text NOT NULL
    REFERENCES procurement_email_history(id) ON DELETE RESTRICT,
  document_id text NOT NULL
    REFERENCES procurement_documents(id) ON DELETE RESTRICT,
  PRIMARY KEY (email_id, document_id)
);

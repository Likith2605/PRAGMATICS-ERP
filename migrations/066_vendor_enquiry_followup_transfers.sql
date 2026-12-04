CREATE TABLE IF NOT EXISTS vendor_enquiry_followups (
  followup_enquiry_number text PRIMARY KEY
    REFERENCES vendor_enquiries(enquiry_number) ON DELETE RESTRICT,
  parent_enquiry_number text NOT NULL
    REFERENCES vendor_enquiries(enquiry_number) ON DELETE RESTRICT,
  source_quotation_number text NOT NULL
    REFERENCES vendor_quotations(quotation_number) ON DELETE RESTRICT,
  indent_number text NOT NULL
    REFERENCES purchase_indents(indent_number) ON DELETE RESTRICT,
  reason text NOT NULL,
  create_token text NOT NULL UNIQUE,
  request_hash text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS vendor_enquiry_followups_parent_idx
  ON vendor_enquiry_followups(parent_enquiry_number, created_at DESC);
CREATE INDEX IF NOT EXISTS vendor_enquiry_followups_quotation_idx
  ON vendor_enquiry_followups(source_quotation_number, created_at DESC);

CREATE TABLE IF NOT EXISTS vendor_enquiry_allocation_transfers (
  followup_enquiry_number text NOT NULL
    REFERENCES vendor_enquiry_followups(followup_enquiry_number) ON DELETE RESTRICT,
  source_enquiry_number text NOT NULL,
  indent_number text NOT NULL,
  source_line_number integer NOT NULL CHECK (source_line_number > 0),
  transferred_qty numeric NOT NULL CHECK (transferred_qty > 0),
  PRIMARY KEY (followup_enquiry_number, source_line_number),
  FOREIGN KEY (source_enquiry_number, source_line_number)
    REFERENCES vendor_enquiry_items(enquiry_number, source_line_number)
    ON DELETE RESTRICT,
  FOREIGN KEY (followup_enquiry_number, source_line_number)
    REFERENCES vendor_enquiry_items(enquiry_number, source_line_number)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS vendor_enquiry_allocation_transfers_source_idx
  ON vendor_enquiry_allocation_transfers(source_enquiry_number, source_line_number);

CREATE TABLE IF NOT EXISTS procurement_documents (
  id text PRIMARY KEY REFERENCES file_blobs(id) ON DELETE RESTRICT,
  enquiry_number text REFERENCES vendor_enquiries(enquiry_number) ON DELETE RESTRICT,
  quotation_number text REFERENCES vendor_quotations(quotation_number) ON DELETE RESTRICT,
  revision_number integer,
  category text NOT NULL CHECK (category IN (
    'original_vendor_quotation',
    'revised_vendor_quotation',
    'vendor_communication',
    'technical_specification',
    'rfq',
    'rejection',
    'price_comparison',
    'approval'
  )),
  uploaded_by text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (enquiry_number IS NOT NULL OR quotation_number IS NOT NULL),
  CHECK (revision_number IS NULL OR quotation_number IS NOT NULL),
  FOREIGN KEY (quotation_number, revision_number)
    REFERENCES vendor_quotation_revisions(quotation_number, revision_number)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS procurement_documents_enquiry_idx
  ON procurement_documents(enquiry_number, uploaded_at DESC);
CREATE INDEX IF NOT EXISTS procurement_documents_quotation_idx
  ON procurement_documents(quotation_number, revision_number, uploaded_at DESC);

UPDATE role_permission_catalog AS permission
SET permissions = (
      SELECT jsonb_agg(DISTINCT value)
      FROM jsonb_array_elements_text(
        permission.permissions || '["procurement.document.view","procurement.document.upload"]'::jsonb
      ) AS value
    ),
    version = permission.version + 1,
    updated_by = 'migration-067-procurement-documents',
    updated_at = now()
FROM role_catalog AS role
WHERE permission.department_id = role.department_id
  AND permission.role_id = role.id
  AND lower(trim(role.department)) IN ('purchase department', 'purchase')
  AND lower(role.role_key) IN ('purchase_manager', 'purchase_employee')
  AND jsonb_typeof(permission.permissions) = 'array'
  AND (
    NOT (permission.permissions ? 'procurement.document.view')
    OR NOT (permission.permissions ? 'procurement.document.upload')
  );

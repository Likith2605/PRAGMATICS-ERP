-- Purchase Request category/source tracking shared by Production & QC,
-- Consumables Store and Purchase workflows. Existing rows are preserved and
-- classified in place; legacy Consumables Store requests are copied into the
-- shared request tables without removing their original records.

ALTER TABLE vyavastha_purchase_requests
  ADD COLUMN IF NOT EXISTS request_category text,
  ADD COLUMN IF NOT EXISTS request_source text;

ALTER TABLE vyavastha_purchase_request_items
  ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT 'Nos';

UPDATE vyavastha_purchase_requests
SET request_category = CASE
  WHEN upper(COALESCE(NULLIF(payload->>'category',''), NULLIF(payload->>'requestCategory',''), '')) IN ('PRODUCTION','CONSUMABLES_STORE','CONSUMABLES','GENERAL')
    THEN CASE upper(COALESCE(NULLIF(payload->>'category',''), NULLIF(payload->>'requestCategory',''), ''))
      WHEN 'CONSUMABLES' THEN 'CONSUMABLES_STORE'
      ELSE upper(COALESCE(NULLIF(payload->>'category',''), NULLIF(payload->>'requestCategory',''), ''))
    END
  WHEN upper(COALESCE(payload->>'sourceType','')) IN ('CONSUMABLES_STORE','CONSUMABLES','REORDER_ALERT')
    THEN 'CONSUMABLES_STORE'
  WHEN lower(COALESCE(department,'')) = lower('Production Department')
    THEN 'PRODUCTION'
  ELSE 'GENERAL'
END
WHERE request_category IS NULL;

UPDATE vyavastha_purchase_requests
SET request_source = CASE
  WHEN NULLIF(payload->>'source','') IS NOT NULL THEN payload->>'source'
  WHEN request_category = 'PRODUCTION' THEN 'PRODUCTION_DEPARTMENT'
  WHEN request_category = 'CONSUMABLES_STORE' THEN 'CONSUMABLES_STORE'
  ELSE 'LEGACY_PURCHASE_REQUEST'
END
WHERE request_source IS NULL;

ALTER TABLE vyavastha_purchase_requests
  ALTER COLUMN request_category SET DEFAULT 'GENERAL',
  ALTER COLUMN request_source SET DEFAULT 'PURCHASE_REQUEST';

ALTER TABLE vyavastha_purchase_requests
  ALTER COLUMN request_category SET NOT NULL,
  ALTER COLUMN request_source SET NOT NULL;

CREATE INDEX IF NOT EXISTS vyavastha_purchase_requests_category_idx
  ON vyavastha_purchase_requests (request_category, request_source)
  WHERE deleted_at IS NULL;

DO $$
BEGIN
  IF to_regclass('public.consumables_purchase_requests') IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO vyavastha_purchase_requests(
    id, pr_number, department, department_id, status, requested_by_employee_id,
    vendor_id, vendor_name, request_date, notes, remarks, payload, create_token,
    created_by, updated_by, request_category, request_source, created_at, updated_at
  )
  SELECT
    'vpr-legacy-cpr-' || md5(cpr.id),
    cpr.request_number,
    COALESCE(NULLIF(cpr.department, ''), 'Store Department'),
    NULL,
    CASE
      WHEN upper(cpr.status) IN ('REJECTED','CANCELLED') THEN 'Rejected'
      WHEN upper(cpr.status) IN ('DRAFT','SUBMITTED','UNDER_STORE_REVIEW','PENDING_APPROVAL') THEN 'Pending Approval'
      ELSE 'Approved'
    END,
    COALESCE(NULLIF(cpr.payload->>'createdBy', ''), cpr.requested_by, ''),
    NULL,
    '',
    cpr.request_date,
    '',
    COALESCE(cpr.remarks, ''),
    jsonb_build_object(
      'category', 'CONSUMABLES_STORE',
      'source', 'CONSUMABLES_STORE',
      'requestCategory', 'CONSUMABLES_STORE',
      'requestSource', 'CONSUMABLES_STORE',
      'legacyConsumablesRequestId', cpr.id,
      'legacyRequestNumber', cpr.request_number,
      'legacyStatus', cpr.status,
      'legacyPriority', cpr.priority,
      'purpose', cpr.purpose,
      'department', COALESCE(NULLIF(cpr.department, ''), 'Store Department'),
      'requestDate', to_char(cpr.request_date, 'YYYY-MM-DD'),
      'requester', jsonb_build_object(
        'employeeId', COALESCE(NULLIF(cpr.payload->>'createdBy', ''), cpr.requested_by, ''),
        'name', COALESCE(NULLIF(cpr.payload->>'requestedByName', ''), cpr.requested_by, ''),
        'department', COALESCE(NULLIF(cpr.department, ''), 'Store Department')
      ),
      'items', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', 'vpr-item-legacy-' || md5(numbered.id),
          'lineNumber', numbered.line_number,
          'partNumber', numbered.item_code,
          'materialName', COALESCE(NULLIF(numbered.material_name, ''), NULLIF(numbered.description, ''), numbered.item_code),
          'description', COALESCE(NULLIF(numbered.description, ''), NULLIF(numbered.material_name, ''), numbered.item_code),
          'quantity', numbered.quantity,
          'unit', COALESCE(NULLIF(numbered.unit, ''), NULLIF(numbered.inventory_unit, ''), 'Nos'),
          'unitPrice', 0,
          'totalPrice', 0,
          'remarks', '',
          'status', CASE
            WHEN upper(cpr.status) IN ('REJECTED','CANCELLED') THEN 'Rejected'
            WHEN upper(cpr.status) IN ('DRAFT','SUBMITTED','UNDER_STORE_REVIEW','PENDING_APPROVAL') THEN 'Pending Approval'
            ELSE 'Approved'
          END,
          'approvedQty', CASE WHEN upper(cpr.status) NOT IN ('DRAFT','SUBMITTED','UNDER_STORE_REVIEW','PENDING_APPROVAL','REJECTED','CANCELLED') THEN numbered.quantity ELSE NULL END,
          'rejectedQty', CASE WHEN upper(cpr.status) IN ('REJECTED','CANCELLED') THEN numbered.quantity ELSE NULL END
        ) ORDER BY numbered.line_number)
        FROM (
          SELECT
            i.id, i.item_code, i.description, i.quantity, i.unit,
            COALESCE(NULLIF(i.description, ''), inv.material_name, i.item_code) AS material_name,
            inv.unit AS inventory_unit,
            ROW_NUMBER() OVER (ORDER BY i.id) AS line_number
          FROM consumables_purchase_request_items i
          LEFT JOIN inventory_items inv ON inv.item_code = i.item_code
          WHERE i.request_id = cpr.id
        ) numbered
      ), '[]'::jsonb),
      'customFields', CASE
        WHEN NULLIF(cpr.purpose, '') IS NOT NULL THEN
          jsonb_build_array(jsonb_build_object('id', 'legacy-purpose', 'name', 'Purpose', 'value', cpr.purpose))
        ELSE '[]'::jsonb
      END,
      'status', CASE
        WHEN upper(cpr.status) IN ('REJECTED','CANCELLED') THEN 'Rejected'
        WHEN upper(cpr.status) IN ('DRAFT','SUBMITTED','UNDER_STORE_REVIEW','PENDING_APPROVAL') THEN 'Pending Approval'
        ELSE 'Approved'
      END
    ),
    'legacy-consumables-request:' || cpr.id,
    COALESCE(NULLIF(cpr.payload->>'createdBy', ''), cpr.requested_by, ''),
    COALESCE(NULLIF(cpr.payload->>'requestedByName', ''), cpr.requested_by, ''),
    'CONSUMABLES_STORE',
    'LEGACY_CONSUMABLES_STORE',
    cpr.created_at,
    cpr.updated_at
  FROM consumables_purchase_requests cpr
  WHERE NOT EXISTS (
    SELECT 1 FROM vyavastha_purchase_requests existing
    WHERE existing.id = 'vpr-legacy-cpr-' || md5(cpr.id)
  )
  ON CONFLICT (id) DO NOTHING;

  IF to_regclass('public.consumables_purchase_request_items') IS NOT NULL THEN
    INSERT INTO vyavastha_purchase_request_items(
      id, purchase_request_id, line_number, part_number, material_name,
      description, quantity, unit_price, total_price, remarks, unit, payload, created_at
    )
    SELECT
      'vpr-item-legacy-' || md5(numbered.id),
      'vpr-legacy-cpr-' || md5(numbered.request_id),
      numbered.line_number::int,
      numbered.item_code,
      COALESCE(NULLIF(numbered.material_name, ''), NULLIF(numbered.description, ''), numbered.item_code),
      COALESCE(NULLIF(numbered.description, ''), NULLIF(numbered.material_name, ''), numbered.item_code),
      numbered.quantity,
      0,
      0,
      '',
      COALESCE(NULLIF(numbered.unit, ''), NULLIF(numbered.inventory_unit, ''), 'Nos'),
      jsonb_build_object(
        'id', 'vpr-item-legacy-' || md5(numbered.id),
        'lineNumber', numbered.line_number,
        'partNumber', numbered.item_code,
        'materialName', COALESCE(NULLIF(numbered.material_name, ''), NULLIF(numbered.description, ''), numbered.item_code),
        'description', COALESCE(NULLIF(numbered.description, ''), NULLIF(numbered.material_name, ''), numbered.item_code),
        'quantity', numbered.quantity,
        'unit', COALESCE(NULLIF(numbered.unit, ''), NULLIF(numbered.inventory_unit, ''), 'Nos'),
        'unitPrice', 0,
        'totalPrice', 0,
        'remarks', ''
      ),
      numbered.created_at
    FROM (
      SELECT
        i.id, i.request_id, i.item_code, i.description, i.quantity, i.unit,
        COALESCE(NULLIF(i.description, ''), inv.material_name, i.item_code) AS material_name,
        inv.unit AS inventory_unit,
        cpr.created_at,
        ROW_NUMBER() OVER (PARTITION BY i.request_id ORDER BY i.id) AS line_number
      FROM consumables_purchase_requests cpr
      JOIN consumables_purchase_request_items i ON i.request_id = cpr.id
      LEFT JOIN inventory_items inv ON inv.item_code = i.item_code
    ) numbered
    WHERE EXISTS (
      SELECT 1 FROM vyavastha_purchase_requests existing
      WHERE existing.id = 'vpr-legacy-cpr-' || md5(numbered.request_id)
    )
    ON CONFLICT (id) DO NOTHING;
  END IF;

  IF to_regclass('public.consumables_purchase_request_items') IS NOT NULL
     AND to_regclass('public.file_blobs') IS NOT NULL THEN
    INSERT INTO vyavastha_purchase_request_attachments(
      id, purchase_request_id, file_id, uploaded_by, created_at
    )
    SELECT
      'vpr-att-legacy-' || md5(cpr.id || ':' || COALESCE(att->>'id', att->>'fileId', '')),
      'vpr-legacy-cpr-' || md5(cpr.id),
      file_blob.id,
      COALESCE(att->>'uploadedBy', ''),
      cpr.created_at
    FROM consumables_purchase_requests cpr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(cpr.payload->'attachments') = 'array'
        THEN cpr.payload->'attachments'
        ELSE '[]'::jsonb
      END
    ) att
    JOIN file_blobs file_blob
      ON file_blob.id = COALESCE(att->>'fileId', att->>'id')
    WHERE EXISTS (
      SELECT 1 FROM vyavastha_purchase_requests existing
      WHERE existing.id = 'vpr-legacy-cpr-' || md5(cpr.id)
    )
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

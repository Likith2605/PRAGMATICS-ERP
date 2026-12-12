UPDATE role_permission_catalog AS permission
SET permissions = (
      SELECT jsonb_agg(DISTINCT value ORDER BY value)
      FROM jsonb_array_elements_text(
        permission.permissions || '[
          "purchase_request.view",
          "vendor_enquiry.create",
          "indent.view",
          "vendor_quotation.revision",
          "vendor_quotation.revision.request",
          "vendor_quotation.revision.submit",
          "vendor_enquiry.followup.create",
          "procurement.document.view",
          "procurement.document.upload"
        ]'::jsonb
      ) AS permission_values(value)
    ),
    version = permission.version + 1,
    updated_by = 'migration-069-vendor-quotation-followup-permissions',
    updated_at = now()
FROM role_catalog AS role
WHERE permission.department_id = role.department_id
  AND permission.role_id = role.id
  AND lower(trim(role.department)) IN ('purchase department', 'purchase')
  AND lower(role.role_key) IN ('purchase_manager', 'purchase_employee')
  AND jsonb_typeof(permission.permissions) = 'array'
  AND NOT permission.permissions @> '[
    "purchase_request.view",
    "vendor_enquiry.create",
    "indent.view",
    "vendor_quotation.revision",
    "vendor_quotation.revision.request",
    "vendor_quotation.revision.submit",
    "vendor_enquiry.followup.create",
    "procurement.document.view",
    "procurement.document.upload"
  ]'::jsonb;

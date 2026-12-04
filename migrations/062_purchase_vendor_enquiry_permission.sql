UPDATE role_permission_catalog AS permission
SET permissions = permission.permissions || '["vendor_enquiry.create"]'::jsonb,
    version = permission.version + 1,
    updated_by = 'migration-062-vendor-enquiry-create',
    updated_at = now()
FROM role_catalog AS role
WHERE permission.department_id = role.department_id
  AND permission.role_id = role.id
  AND lower(trim(role.department)) IN ('purchase department', 'purchase')
  AND lower(role.role_key) IN ('purchase_manager', 'purchase_employee')
  AND jsonb_typeof(permission.permissions) = 'array'
  AND NOT (permission.permissions ? 'vendor_enquiry.create');

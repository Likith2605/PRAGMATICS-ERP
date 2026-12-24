-- Allow both built-in Production roles to raise and track their own Production
-- purchase requests. Approval remains restricted to roles explicitly granted
-- purchase_request.approve (Purchase Department / Administrator).
UPDATE role_permission_catalog AS permission
   SET department = role.department,
       role_key = role.role_key,
       permissions = (
         SELECT COALESCE(jsonb_agg(permission_key ORDER BY permission_key), '[]'::jsonb)
           FROM (
             SELECT DISTINCT permission_key
               FROM (
                 SELECT jsonb_array_elements_text(permission.permissions) AS permission_key
                 UNION
                 SELECT unnest(ARRAY['purchase_request.create', 'purchase_request.view']::text[]) AS permission_key
               ) AS combined
           ) AS distinct_permissions
       ),
       version = permission.version + 1,
       updated_by = 'migration-122-production-purchase-request-permissions',
       updated_at = now()
  FROM role_catalog AS role
 WHERE permission.department_id = role.department_id
   AND permission.role_id = role.id
   AND lower(trim(role.department)) = 'production department'
   AND role.role_key IN ('production_manager', 'production_employee')
   AND (
     permission.department IS DISTINCT FROM role.department
     OR permission.role_key IS DISTINCT FROM role.role_key
     OR NOT permission.permissions @> '["purchase_request.create","purchase_request.view"]'::jsonb
   );

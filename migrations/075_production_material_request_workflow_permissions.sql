-- Align saved Production permissions with the draft/submit workflow and keep
-- approval authority with Store Managers rather than Production.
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
                 SELECT unnest(ARRAY[
                   'material_request.view',
                   'material_request.create',
                   'material_request.edit',
                   'material_request.submit'
                 ]::text[]) AS permission_key
               ) AS combined
              WHERE permission_key <> 'material_request.approve'
           ) AS distinct_permissions
       ),
       version = permission.version + 1,
       updated_by = 'migration-075-production-material-request-workflow-permissions',
       updated_at = now()
  FROM role_catalog AS role
 WHERE permission.department_id = role.department_id
   AND permission.role_id = role.id
   AND lower(trim(role.department)) = 'production department'
   AND role.role_key IN ('production_manager', 'production_employee')
   AND (
     permission.department IS DISTINCT FROM role.department
     OR permission.role_key IS DISTINCT FROM role.role_key
     OR NOT permission.permissions @> '[
       "material_request.view",
       "material_request.create",
       "material_request.edit",
       "material_request.submit"
     ]'::jsonb
     OR permission.permissions @> '["material_request.approve"]'::jsonb
   );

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
                 SELECT 'material_request.approve'::text AS permission_key
               ) AS combined
           ) AS distinct_permissions
       ),
       version = permission.version + 1,
       updated_by = 'migration-075-production-material-request-workflow-permissions',
       updated_at = now()
  FROM role_catalog AS role
 WHERE permission.department_id = role.department_id
   AND permission.role_id = role.id
   AND lower(trim(role.department)) = 'store department'
   AND role.role_key = 'store_manager'
   AND (
     permission.department IS DISTINCT FROM role.department
     OR permission.role_key IS DISTINCT FROM role.role_key
     OR NOT permission.permissions @> '["material_request.approve"]'::jsonb
   );

UPDATE role_permission_catalog AS permission
   SET permissions = (
         SELECT COALESCE(jsonb_agg(permission_key ORDER BY permission_key), '[]'::jsonb)
           FROM (
             SELECT DISTINCT permission_key
               FROM (
                 SELECT jsonb_array_elements_text(permission.permissions) AS permission_key
                 UNION
                 SELECT 'material_request.submit'::text AS permission_key
               ) AS combined
           ) AS distinct_permissions
       ),
       version = permission.version + 1,
       updated_by = 'migration-075-production-material-request-workflow-permissions',
       updated_at = now()
  FROM role_catalog AS role
 WHERE permission.department_id = role.department_id
   AND permission.role_id = role.id
   AND lower(trim(role.department)) = 'store department'
   AND role.role_key IN ('store_manager', 'store_incharge', 'store_employee')
   AND NOT permission.permissions @> '["material_request.submit"]'::jsonb;

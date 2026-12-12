-- Repair stale saved Production role snapshots without granting Inventory writes.
UPDATE role_permission_catalog AS permission
   SET department = role.department,
       role_key = role.role_key,
       permissions = (
         SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb)
           FROM (
             SELECT DISTINCT value
               FROM (
                 SELECT jsonb_array_elements_text(permission.permissions) AS value
                 UNION
                 SELECT unnest(ARRAY[
                   'production.view',
                   'job_card.view',
                   'material_request.view',
                   'material_issue.view',
                   'indent.view',
                   'inventory.item.lookup'
                 ]::text[]) AS value
               ) AS combined
           ) AS distinct_permissions
       ),
       version = permission.version + 1,
       updated_by = 'migration-074-production-job-card-read-permissions',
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
       "production.view",
       "job_card.view",
       "material_request.view",
       "material_issue.view",
       "indent.view",
       "inventory.item.lookup"
     ]'::jsonb
   );

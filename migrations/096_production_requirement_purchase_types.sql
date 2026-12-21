ALTER TABLE production_requirements
  ADD COLUMN IF NOT EXISTS purchase_type text NOT NULL DEFAULT 'REGULAR_PO';

UPDATE production_requirements
   SET purchase_type = CASE upper(trim(COALESCE(payload->>'purchaseType', purchase_type, 'REGULAR_PO')))
     WHEN 'PROJECT_PO' THEN 'PROJECT_PO'
     WHEN 'CONSUMABLES' THEN 'CONSUMABLES'
     ELSE 'REGULAR_PO'
   END;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'production_requirements_purchase_type_check'
       AND conrelid = 'production_requirements'::regclass
  ) THEN
    ALTER TABLE production_requirements
      ADD CONSTRAINT production_requirements_purchase_type_check
      CHECK (purchase_type IN ('REGULAR_PO', 'PROJECT_PO', 'CONSUMABLES'));
  END IF;
END $$;

ALTER TABLE purchase_indents
  ADD COLUMN IF NOT EXISTS purchase_type text;
ALTER TABLE purchase_indents
  ADD COLUMN IF NOT EXISTS source_production_requirement_number text;

UPDATE purchase_indents
   SET purchase_type = upper(trim(payload->>'purchaseType'))
 WHERE upper(trim(COALESCE(payload->>'purchaseType', ''))) IN ('REGULAR_PO', 'PROJECT_PO', 'CONSUMABLES');

UPDATE purchase_indents AS indent
   SET purchase_type = COALESCE(indent.purchase_type, requirement.purchase_type),
       source_production_requirement_number = COALESCE(
         NULLIF(trim(indent.source_production_requirement_number), ''),
         NULLIF(trim(indent.payload->>'sourceProductionRequirementNumber'), ''),
         NULLIF(trim(indent.payload->>'requirementNumber'), '')
       )
  FROM production_requirements AS requirement
 WHERE indent.payload->>'sourceType' IN ('productionRequirement', 'productionProjectRequirement')
   AND requirement.requirement_number = COALESCE(
         NULLIF(trim(indent.payload->>'sourceProductionRequirementNumber'), ''),
         NULLIF(trim(indent.payload->>'requirementNumber'), '')
       );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'purchase_indents_purchase_type_check'
       AND conrelid = 'purchase_indents'::regclass
  ) THEN
    ALTER TABLE purchase_indents
      ADD CONSTRAINT purchase_indents_purchase_type_check
      CHECK (purchase_type IS NULL OR purchase_type IN ('REGULAR_PO', 'PROJECT_PO', 'CONSUMABLES'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'purchase_indents_source_production_requirement_fk'
       AND conrelid = 'purchase_indents'::regclass
  ) THEN
    ALTER TABLE purchase_indents
      ADD CONSTRAINT purchase_indents_source_production_requirement_fk
      FOREIGN KEY (source_production_requirement_number)
      REFERENCES production_requirements(requirement_number)
      ON DELETE RESTRICT NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS purchase_indents_source_production_requirement_idx
  ON purchase_indents(source_production_requirement_number)
  WHERE source_production_requirement_number IS NOT NULL;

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
                 SELECT 'project_requirement.view'::text
                 UNION
                 SELECT 'project_requirement.indent.create'::text
               ) AS combined
           ) AS distinct_permissions
       ),
       version = permission.version + 1,
       updated_by = 'migration-096-production-requirement-purchase-types',
       updated_at = now()
  FROM role_catalog AS role
 WHERE permission.department_id = role.department_id
   AND permission.role_id = role.id
   AND lower(trim(role.department)) = 'purchase department'
   AND role.role_key IN ('purchase_manager', 'purchase_employee')
   AND (
     permission.department IS DISTINCT FROM role.department
     OR permission.role_key IS DISTINCT FROM role.role_key
     OR NOT permission.permissions @> '["project_requirement.view","project_requirement.indent.create"]'::jsonb
   );

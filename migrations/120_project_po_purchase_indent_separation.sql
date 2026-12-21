-- Separate Regular Store and Project Store Purchase Indents without touching
-- payloads or moving/deleting historical records. Every existing indent
-- receives an explicit purchase_type derived from its stored type/source.
UPDATE purchase_indents AS indent
   SET purchase_type = 'PROJECT_PO'
 WHERE COALESCE(NULLIF(trim(indent.purchase_type), ''), '') = ''
   AND (
     upper(trim(COALESCE(indent.payload->>'purchaseType', ''))) = 'PROJECT_PO'
     OR indent.payload->>'sourceType' = 'productionProjectRequirement'
     OR EXISTS (
       SELECT 1
         FROM production_requirements AS requirement
        WHERE requirement.requirement_number = COALESCE(
                NULLIF(trim(indent.source_production_requirement_number), ''),
                NULLIF(trim(indent.payload->>'sourceProductionRequirementNumber'), ''),
                NULLIF(trim(indent.payload->>'requirementNumber'), '')
              )
          AND requirement.purchase_type = 'PROJECT_PO'
     )
   );

UPDATE purchase_indents AS indent
   SET purchase_type = 'CONSUMABLES'
 WHERE COALESCE(NULLIF(trim(indent.purchase_type), ''), '') = ''
   AND (
     upper(trim(COALESCE(indent.payload->>'purchaseType', ''))) = 'CONSUMABLES'
     OR COALESCE(trim(indent.payload->>'sourceConsumablesRequestId'), '') <> ''
   );

UPDATE purchase_indents
   SET purchase_type = 'REGULAR_PO'
 WHERE COALESCE(NULLIF(trim(purchase_type), ''), '') = '';

-- Keep the source requirement reference in its dedicated column for every
-- Project PO indent so later migration/API queries can rely on it.
UPDATE purchase_indents
   SET source_production_requirement_number = COALESCE(
     NULLIF(trim(source_production_requirement_number), ''),
     NULLIF(trim(payload->>'sourceProductionRequirementNumber'), ''),
     NULLIF(trim(payload->>'requirementNumber'), '')
   )
 WHERE purchase_type = 'PROJECT_PO'
   AND COALESCE(trim(source_production_requirement_number), '') = '';

CREATE INDEX IF NOT EXISTS purchase_indents_purchase_type_idx
  ON purchase_indents(purchase_type, updated_at DESC)
  WHERE deleted_at IS NULL;

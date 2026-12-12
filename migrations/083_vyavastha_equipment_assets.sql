CREATE TABLE IF NOT EXISTS vyavastha_equipment_types (
  id text PRIMARY KEY,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_equipment_types_name_idx
  ON vyavastha_equipment_types (lower(name));

CREATE TABLE IF NOT EXISTS vyavastha_equipment_categories (
  id text PRIMARY KEY,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_equipment_categories_name_idx
  ON vyavastha_equipment_categories (lower(name));

ALTER TABLE vyavastha_assets
  ADD COLUMN IF NOT EXISTS equipment_type text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS equipment_type_id text REFERENCES vyavastha_equipment_types(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS equipment_category text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS equipment_category_id text REFERENCES vyavastha_equipment_categories(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS equipment_make text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS calibration_range text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS last_calibrated_on date,
  ADD COLUMN IF NOT EXISTS calibration_due_date date,
  ADD COLUMN IF NOT EXISTS certificate_number text NOT NULL DEFAULT '';

INSERT INTO vyavastha_equipment_types (id,name,created_by)
SELECT 'equipment-type-' || md5(lower(trim(COALESCE(NULLIF(payload->>'equipmentType',''),NULLIF(equipment_type,''),machine_type)))),
       trim(COALESCE(NULLIF(payload->>'equipmentType',''),NULLIF(equipment_type,''),machine_type)),'migration'
FROM vyavastha_assets
WHERE asset_type='equipment'
  AND nullif(trim(COALESCE(NULLIF(payload->>'equipmentType',''),NULLIF(equipment_type,''),machine_type)),'') IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO vyavastha_equipment_categories (id,name,created_by)
SELECT 'equipment-category-' || md5(lower(trim(COALESCE(NULLIF(payload->>'equipmentCategory',''),NULLIF(equipment_category,''),machine_category)))),
       trim(COALESCE(NULLIF(payload->>'equipmentCategory',''),NULLIF(equipment_category,''),machine_category)),'migration'
FROM vyavastha_assets
WHERE asset_type='equipment'
  AND nullif(trim(COALESCE(NULLIF(payload->>'equipmentCategory',''),NULLIF(equipment_category,''),machine_category)),'') IS NOT NULL
ON CONFLICT DO NOTHING;

UPDATE vyavastha_assets asset
SET equipment_type = COALESCE(NULLIF(asset.payload->>'equipmentType',''),NULLIF(asset.equipment_type,''),NULLIF(asset.machine_type,''),''),
    equipment_type_id = (
      SELECT id FROM vyavastha_equipment_types
      WHERE lower(name)=lower(COALESCE(NULLIF(asset.payload->>'equipmentType',''),NULLIF(asset.equipment_type,''),asset.machine_type))
      LIMIT 1
    ),
    equipment_category = COALESCE(NULLIF(asset.payload->>'equipmentCategory',''),NULLIF(asset.equipment_category,''),NULLIF(asset.machine_category,''),''),
    equipment_category_id = (
      SELECT id FROM vyavastha_equipment_categories
      WHERE lower(name)=lower(COALESCE(NULLIF(asset.payload->>'equipmentCategory',''),NULLIF(asset.equipment_category,''),asset.machine_category))
      LIMIT 1
    ),
    equipment_make = COALESCE(NULLIF(asset.payload->>'equipmentMake',''),NULLIF(asset.equipment_make,''),NULLIF(asset.machine_make,''),''),
    calibration_range = COALESCE(NULLIF(asset.payload->>'calibrationRange',''),asset.calibration_range,''),
    certificate_number = COALESCE(NULLIF(asset.payload->>'certificateNumber',''),asset.certificate_number,'')
WHERE asset.asset_type='equipment';

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_equipment_assets_serial_number_idx
  ON vyavastha_assets (lower(serial_number))
  WHERE asset_type='equipment' AND serial_number<>'' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS vyavastha_equipment_assets_department_status_idx
  ON vyavastha_assets (lower(department),lower(status))
  WHERE asset_type='equipment' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS vyavastha_equipment_assets_type_category_idx
  ON vyavastha_assets (equipment_type_id,equipment_category_id)
  WHERE asset_type='equipment' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS vyavastha_machinery_types (
  id text PRIMARY KEY,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_machinery_types_name_idx
  ON vyavastha_machinery_types (lower(name));

CREATE TABLE IF NOT EXISTS vyavastha_machinery_categories (
  id text PRIMARY KEY,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_machinery_categories_name_idx
  ON vyavastha_machinery_categories (lower(name));

ALTER TABLE vyavastha_assets
  ADD COLUMN IF NOT EXISTS serial_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS model_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS machine_type text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS machine_type_id text REFERENCES vyavastha_machinery_types(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS machine_category text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS machine_category_id text REFERENCES vyavastha_machinery_categories(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS machine_make text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS purchase_cost numeric(14,2),
  ADD COLUMN IF NOT EXISTS purchase_date date,
  ADD COLUMN IF NOT EXISTS warranty_period_days integer CHECK (warranty_period_days IS NULL OR warranty_period_days >= 0),
  ADD COLUMN IF NOT EXISTS maintenance_frequency_days integer CHECK (maintenance_frequency_days IS NULL OR maintenance_frequency_days >= 0),
  ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS custom_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS department_record_id text REFERENCES department_catalog(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_employee_record_id text REFERENCES employees(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS vyavastha_machinery_serial_number_idx
  ON vyavastha_assets (lower(serial_number))
  WHERE asset_type='machinery' AND serial_number<>'' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS vyavastha_machinery_department_idx
  ON vyavastha_assets (lower(department), lower(machine_type), lower(status))
  WHERE asset_type='machinery' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS vyavastha_asset_attachments (
  id text PRIMARY KEY,
  asset_id text NOT NULL REFERENCES vyavastha_assets(id) ON DELETE CASCADE,
  file_id text NOT NULL UNIQUE REFERENCES file_blobs(id) ON DELETE CASCADE,
  uploaded_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS vyavastha_asset_attachments_asset_idx
  ON vyavastha_asset_attachments (asset_id, created_at);

INSERT INTO vyavastha_machinery_types (id, name, created_by)
SELECT 'machine-type-' || md5(lower(trim(payload->>'machineType'))),
       trim(payload->>'machineType'),
       'migration'
FROM vyavastha_assets
WHERE asset_type='machinery'
  AND nullif(trim(payload->>'machineType'), '') IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO vyavastha_machinery_categories (id, name, created_by)
SELECT 'machine-category-' || md5(lower(trim(payload->>'machineCategory'))),
       trim(payload->>'machineCategory'),
       'migration'
FROM vyavastha_assets
WHERE asset_type='machinery'
  AND nullif(trim(payload->>'machineCategory'), '') IS NOT NULL
ON CONFLICT DO NOTHING;

UPDATE vyavastha_assets asset
SET machine_type = COALESCE(NULLIF(asset.payload->>'machineType', ''), ''),
    machine_type_id = (
      SELECT id FROM vyavastha_machinery_types
      WHERE lower(name)=lower(COALESCE(asset.payload->>'machineType',''))
      LIMIT 1
    ),
    machine_category = COALESCE(NULLIF(asset.payload->>'machineCategory', ''), ''),
    machine_category_id = (
      SELECT id FROM vyavastha_machinery_categories
      WHERE lower(name)=lower(COALESCE(asset.payload->>'machineCategory',''))
      LIMIT 1
    ),
    serial_number = COALESCE(NULLIF(asset.payload->>'serialNumber', ''), ''),
    model_number = COALESCE(NULLIF(asset.payload->>'modelNumber', ''), ''),
    machine_make = COALESCE(NULLIF(asset.payload->>'machineMake', ''), ''),
    description = COALESCE(NULLIF(asset.payload->>'description', ''), ''),
    purchase_cost = CASE
      WHEN asset.payload->>'purchaseCost' ~ '^[0-9]{1,12}(\.[0-9]{1,2})?$'
      THEN (asset.payload->>'purchaseCost')::numeric(14,2)
      ELSE NULL
    END,
    warranty_period_days = CASE
      WHEN asset.payload->>'warrantyPeriodDays' ~ '^[0-9]{1,9}$'
      THEN (asset.payload->>'warrantyPeriodDays')::integer
      ELSE NULL
    END,
    maintenance_frequency_days = CASE
      WHEN asset.payload->>'maintenanceFrequencyDays' ~ '^[0-9]{1,9}$'
      THEN (asset.payload->>'maintenanceFrequencyDays')::integer
      ELSE NULL
    END,
    custom_fields = CASE
      WHEN jsonb_typeof(asset.payload->'customFields')='array' THEN asset.payload->'customFields'
      ELSE '[]'::jsonb
    END,
    department_record_id = (
      SELECT id FROM department_catalog
      WHERE lower(name)=lower(asset.department) AND deleted_at IS NULL
      LIMIT 1
    ),
    assigned_employee_record_id = (
      SELECT id FROM employees
      WHERE asset.assigned_employee_id<>'' AND lower(employee_id)=lower(asset.assigned_employee_id) AND deleted_at IS NULL
      LIMIT 1
    )
WHERE asset.asset_type='machinery';

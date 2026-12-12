CREATE TABLE IF NOT EXISTS vyavastha_assets (
  id text PRIMARY KEY,
  asset_id text NOT NULL,
  asset_type text NOT NULL CHECK (asset_type IN ('it','machinery','equipment')),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'Active',
  department text NOT NULL DEFAULT '',
  assigned_employee_id text NOT NULL DEFAULT '',
  assigned_employee_name text NOT NULL DEFAULT '',
  location text NOT NULL DEFAULT '',
  next_maintenance_date date,
  last_maintenance_date date,
  maintenance_frequency text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by text,
  delete_reason text
);
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS id text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS asset_id text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS asset_type text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS status text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS department text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS assigned_employee_id text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS assigned_employee_name text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS location text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS next_maintenance_date date;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS last_maintenance_date date;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS maintenance_frequency text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS payload jsonb;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS version integer;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS updated_by text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS updated_at timestamptz;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS deleted_by text;
ALTER TABLE vyavastha_assets ADD COLUMN IF NOT EXISTS delete_reason text;

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_assets_asset_id_idx
  ON vyavastha_assets (lower(asset_id)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vyavastha_assets_employee_idx
  ON vyavastha_assets (lower(assigned_employee_id)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vyavastha_assets_type_status_idx
  ON vyavastha_assets (asset_type,status) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS vyavastha_complaints (
  id text PRIMARY KEY,
  complaint_id text NOT NULL,
  department text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'Open',
  priority text NOT NULL DEFAULT 'Medium',
  assigned_employee_id text NOT NULL DEFAULT '',
  created_by_employee_id text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by text,
  delete_reason text
);
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS id text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS complaint_id text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS department text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS status text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS priority text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS assigned_employee_id text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS created_by_employee_id text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS payload jsonb;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS version integer;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS updated_by text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS updated_at timestamptz;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS deleted_by text;
ALTER TABLE vyavastha_complaints ADD COLUMN IF NOT EXISTS delete_reason text;

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_complaints_complaint_id_idx
  ON vyavastha_complaints (lower(complaint_id)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vyavastha_complaints_owner_idx
  ON vyavastha_complaints (lower(created_by_employee_id)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS vyavastha_complaints_department_idx
  ON vyavastha_complaints (lower(department)) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS vyavastha_purchase_requests (
  id text PRIMARY KEY,
  pr_number text NOT NULL,
  department text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'Pending Approval',
  requested_by_employee_id text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  create_token text,
  created_by text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by text,
  delete_reason text
);
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS id text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS pr_number text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS department text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS status text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS requested_by_employee_id text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS payload jsonb;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS version integer;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS create_token text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS updated_by text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS updated_at timestamptz;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS deleted_by text;
ALTER TABLE vyavastha_purchase_requests ADD COLUMN IF NOT EXISTS delete_reason text;

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_purchase_requests_number_idx
  ON vyavastha_purchase_requests (lower(pr_number)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_purchase_requests_token_idx
  ON vyavastha_purchase_requests (create_token) WHERE create_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS vyavastha_purchase_requests_owner_idx
  ON vyavastha_purchase_requests (lower(requested_by_employee_id)) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS vyavastha_skill_matrices (
  employee_id text PRIMARY KEY,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vyavastha_import_jobs (
  id text PRIMARY KEY,
  entity_type text NOT NULL,
  file_name text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'Completed',
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS vyavastha_import_jobs_created_idx
  ON vyavastha_import_jobs (created_at DESC);

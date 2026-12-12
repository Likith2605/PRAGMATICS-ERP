ALTER TABLE vyavastha_complaints
  ALTER COLUMN id TYPE text USING id::text;

ALTER TABLE vyavastha_complaints
  ADD COLUMN IF NOT EXISTS assigned_employee_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS created_by_employee_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_by text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS deleted_by text,
  ADD COLUMN IF NOT EXISTS delete_reason text;

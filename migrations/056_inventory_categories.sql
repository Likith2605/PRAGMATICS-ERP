-- PostgreSQL authority for inventory categories used by Inventory and Store.
-- Additive only: no LocalStorage key is imported, rewritten, or deleted.
CREATE TABLE IF NOT EXISTS inventory_categories (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'Active',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1,
  create_token text,
  source_key text,
  legacy_id text,
  created_by text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by text,
  delete_reason text
);

CREATE UNIQUE INDEX IF NOT EXISTS inventory_categories_name_idx
  ON inventory_categories (lower(name)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS inventory_categories_create_token_idx
  ON inventory_categories (create_token) WHERE create_token IS NOT NULL AND create_token <> '';
CREATE UNIQUE INDEX IF NOT EXISTS inventory_categories_legacy_identity_idx
  ON inventory_categories (source_key, legacy_id) WHERE source_key IS NOT NULL AND legacy_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS inventory_categories_recycle_bin_idx
  ON inventory_categories (deleted_at DESC) WHERE deleted_at IS NOT NULL;

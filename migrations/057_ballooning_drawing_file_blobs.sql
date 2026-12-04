-- Ballooning drawing bytes are stored in file_blobs. Keep storage_name and
-- the original disk files during the compatibility/rollback period.
ALTER TABLE ballooning_drawings
  ALTER COLUMN storage_name DROP NOT NULL;

ALTER TABLE ballooning_drawings
  ADD COLUMN IF NOT EXISTS file_id text REFERENCES file_blobs(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS content_size_bytes bigint CHECK (content_size_bytes IS NULL OR content_size_bytes >= 0),
  ADD COLUMN IF NOT EXISTS content_sha256 text,
  ADD COLUMN IF NOT EXISTS migrated_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS ballooning_drawings_file_id_idx
  ON ballooning_drawings (file_id)
  WHERE file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ballooning_drawings_migration_pending_idx
  ON ballooning_drawings (id)
  WHERE file_id IS NULL AND storage_name IS NOT NULL;

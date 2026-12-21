ALTER TABLE consumables_inward_documents ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS consumables_inward_idempotency_key_idx
 ON consumables_inward_documents(idempotency_key) WHERE idempotency_key IS NOT NULL;

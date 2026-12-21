ALTER TABLE consumables_inward_documents ADD COLUMN IF NOT EXISTS payload_fingerprint text NOT NULL DEFAULT '';

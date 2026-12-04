-- Additive optimistic-concurrency support for whole-key ERP state.
-- Existing rows remain version 1; no data is rewritten and no key is removed.
ALTER TABLE erp_state ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1;

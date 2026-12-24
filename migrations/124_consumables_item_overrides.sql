ALTER TABLE consumables_stock
  ADD COLUMN IF NOT EXISTS item_overrides jsonb NOT NULL DEFAULT '{}'::jsonb;

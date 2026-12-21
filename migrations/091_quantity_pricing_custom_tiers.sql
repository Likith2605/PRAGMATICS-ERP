-- Custom PCS tiers are quotation-specific and stored in template_snapshot JSONB
-- and tier_prices JSONB. No fixed tier columns are added.
ALTER TABLE quotation_items
  ADD COLUMN IF NOT EXISTS tier_prices jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS quotation_items_tier_prices_gin_idx
  ON quotation_items USING gin (tier_prices);

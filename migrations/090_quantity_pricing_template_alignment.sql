-- Align the built-in Quantity-Based Pricing template with tiered unit-price
-- quotations and remove legacy selected-tier/amount fields.
UPDATE quotation_templates
SET
  config = jsonb_set(
    jsonb_set(
      jsonb_set(
        jsonb_set(
          jsonb_set(
            config,
            '{templateType}',
            '"quantity_based"'::jsonb,
            true
          ),
          '{columns}',
          '[
            {"id":"partNumber","label":"Item / Part No.","type":"text","required":true},
            {"id":"itemName","label":"Description","type":"text","required":true},
            {"id":"unit","label":"Unit","type":"select","required":true},
            {"id":"gst","label":"GST%","type":"number"}
          ]'::jsonb,
          true
        ),
        '{quantityTiers}',
        '[
          {"id":"tier-500","threshold":500,"label":"Up to 500 pcs"},
          {"id":"tier-1000","threshold":1000,"label":"1,000 pcs"},
          {"id":"tier-2000","threshold":2000,"label":"2,000 pcs"}
        ]'::jsonb,
        true
      ),
      '{pricing}',
      '{"tierRule":"ranges","lineAmount":"unit_prices_only"}'::jsonb,
      true
    ),
    '{layout}',
    '{"pageSize":"A3","orientation":"landscape"}'::jsonb,
    true
  ),
  version = version + 1,
  updated_by = 'system',
  updated_at = now()
WHERE id = 'quantity_based_pricing';

-- Preserve the normalized tier-prices JSONB and existing quotation payload
-- snapshots. Existing quotations remain immutable template snapshots.
ALTER TABLE quotation_items
  ADD COLUMN IF NOT EXISTS tier_prices jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS quotation_items_tier_prices_gin_idx
  ON quotation_items USING gin (tier_prices);

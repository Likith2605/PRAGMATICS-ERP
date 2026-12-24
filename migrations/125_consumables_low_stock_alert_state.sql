CREATE TABLE IF NOT EXISTS consumables_low_stock_alert_state (
  item_code text PRIMARY KEY REFERENCES inventory_items(item_code) ON DELETE CASCADE,
  is_active boolean NOT NULL DEFAULT false,
  episode bigint NOT NULL DEFAULT 0 CHECK (episode >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS erp_notifications_consumables_low_stock_idx
  ON erp_notifications(reference_id, created_at DESC)
  WHERE notification_type = 'consumables_low_stock_alert';

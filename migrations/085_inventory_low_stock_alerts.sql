CREATE TABLE IF NOT EXISTS inventory_low_stock_alert_state (
  item_code text PRIMARY KEY REFERENCES inventory_items(item_code) ON DELETE CASCADE,
  is_active boolean NOT NULL DEFAULT false,
  episode bigint NOT NULL DEFAULT 0 CHECK (episode >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE erp_notifications
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

CREATE INDEX IF NOT EXISTS erp_notifications_low_stock_history_idx
  ON erp_notifications(reference_id, created_at DESC)
  WHERE notification_type = 'low_stock_alert';

CREATE TABLE IF NOT EXISTS erp_notifications (
  id text PRIMARY KEY,
  event_key text NOT NULL UNIQUE,
  target_department text NOT NULL,
  notification_type text NOT NULL,
  title text NOT NULL,
  message text NOT NULL,
  reference_id text NOT NULL REFERENCES production_requirements(requirement_number) ON DELETE CASCADE,
  navigation_path text NOT NULL,
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS erp_notifications_department_created_idx
  ON erp_notifications (target_department, created_at DESC);

CREATE TABLE IF NOT EXISTS erp_notification_reads (
  notification_id text NOT NULL REFERENCES erp_notifications(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, user_id)
);

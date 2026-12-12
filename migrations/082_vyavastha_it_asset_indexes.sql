CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_it_assets_serial_number_idx
  ON vyavastha_assets (lower(serial_number))
  WHERE asset_type = 'it' AND serial_number <> '' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS vyavastha_it_assets_department_status_idx
  ON vyavastha_assets (lower(department), lower(status))
  WHERE asset_type = 'it' AND deleted_at IS NULL;

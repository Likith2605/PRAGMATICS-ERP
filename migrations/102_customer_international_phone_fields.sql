-- Add explicit international phone components without rewriting legacy values.
-- Existing unprefixed numbers are intentionally not assigned a country code.
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS country_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS national_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS country_iso text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS customers_country_phone_idx
  ON customers(country_iso, national_number) WHERE deleted_at IS NULL AND national_number <> '';

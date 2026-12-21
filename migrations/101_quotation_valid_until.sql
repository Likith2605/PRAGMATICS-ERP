-- Optional quotation expiry date. The JSONB payload remains the canonical
-- document snapshot; this nullable DATE column supports relational reporting.
ALTER TABLE quotations
  ADD COLUMN IF NOT EXISTS valid_until date;

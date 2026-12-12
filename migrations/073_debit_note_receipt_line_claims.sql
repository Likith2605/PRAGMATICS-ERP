ALTER TABLE debit_note_items
  ADD COLUMN IF NOT EXISTS receipt_line_number integer;

UPDATE debit_note_items
   SET receipt_line_number=(payload->>'receiptLineNumber')::integer
 WHERE receipt_line_number IS NULL
   AND COALESCE(payload->>'receiptLineNumber','') ~ '^[1-9][0-9]*$';

CREATE INDEX IF NOT EXISTS debit_note_items_receipt_line_idx
  ON debit_note_items (debit_note_number, receipt_line_number)
  WHERE receipt_line_number IS NOT NULL;

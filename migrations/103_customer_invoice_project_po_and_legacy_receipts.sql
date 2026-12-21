-- Preserve the retired invoice-level receipt aggregates before removing them
-- from the invoice schema. Real payment records and advance adjustments remain
-- in their existing tables and are not changed by this migration.
CREATE TABLE IF NOT EXISTS customer_invoice_legacy_receipts (
  invoice_number text PRIMARY KEY REFERENCES customer_invoices(invoice_number) ON DELETE RESTRICT,
  amount numeric(18,4) NOT NULL DEFAULT 0,
  amount_inr numeric(18,4) NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'INR',
  archived_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE customer_invoice_legacy_receipts IS
  'Preserves pre-103 invoice-level receipt aggregates after removal from active Customer Invoice fields; not a payment transaction ledger.';

INSERT INTO customer_invoice_legacy_receipts(invoice_number,amount,amount_inr,currency)
SELECT invoice_number,
       CASE WHEN amount_received > 0 THEN amount_received
            WHEN COALESCE(payload #>> '{invoiceDetails,amountReceived}', '') ~ '^[0-9]+([.][0-9]+)?$'
              THEN (payload #>> '{invoiceDetails,amountReceived}')::numeric
            ELSE 0 END,
       CASE WHEN received_inr > 0 THEN received_inr
            WHEN COALESCE(payload->>'receivedINR', '') ~ '^[0-9]+([.][0-9]+)?$'
              THEN (payload->>'receivedINR')::numeric
            ELSE 0 END,
       currency
FROM customer_invoices
WHERE amount_received > 0 OR received_inr > 0
   OR (COALESCE(payload #>> '{invoiceDetails,amountReceived}', '') ~ '^[0-9]+([.][0-9]+)?$'
       AND (payload #>> '{invoiceDetails,amountReceived}')::numeric > 0)
   OR (COALESCE(payload->>'receivedINR', '') ~ '^[0-9]+([.][0-9]+)?$'
       AND (payload->>'receivedINR')::numeric > 0)
ON CONFLICT(invoice_number) DO NOTHING;

ALTER TABLE customer_invoices
  ADD COLUMN IF NOT EXISTS customer_po_number text NOT NULL DEFAULT '';

UPDATE customer_invoices AS invoice
SET project_id = COALESCE(NULLIF(BTRIM(invoice.project_id), ''), BTRIM(so.project_id)),
    customer_po_number = COALESCE(
      NULLIF(BTRIM(invoice.payload #>> '{invoiceDetails,customerPoNumber}'), ''),
      NULLIF(BTRIM(so.customer_po_number), ''),
      NULLIF(BTRIM(so.payload #>> '{soDetails,customerPoNumber}'), ''),
      ''
    )
FROM sales_orders AS so
WHERE invoice.deleted_at IS NULL
  AND (LOWER(BTRIM(so.so_number)) = LOWER(BTRIM(invoice.sales_order_ref))
       OR LOWER(BTRIM(so.payload #>> '{soDetails,soNumber}')) = LOWER(BTRIM(invoice.sales_order_ref)))
  AND (BTRIM(invoice.project_id) = '' OR BTRIM(invoice.customer_po_number) = '');

UPDATE customer_invoices AS invoice
SET customer_po_number = BTRIM(invoice.payload #>> '{invoiceDetails,customerPoNumber}')
WHERE BTRIM(invoice.customer_po_number) = ''
  AND BTRIM(COALESCE(invoice.payload #>> '{invoiceDetails,customerPoNumber}', '')) <> '';

CREATE INDEX IF NOT EXISTS customer_invoices_project_idx
  ON customer_invoices(lower(project_id)) WHERE deleted_at IS NULL AND project_id <> '';
CREATE INDEX IF NOT EXISTS customer_invoices_customer_po_idx
  ON customer_invoices(lower(customer_po_number)) WHERE deleted_at IS NULL AND customer_po_number <> '';

ALTER TABLE customer_invoices
  DROP COLUMN IF EXISTS amount_received,
  DROP COLUMN IF EXISTS received_inr;

-- Allow Consumables Purchase Requests to be saved as Draft before submission.
-- Existing statuses and constraint values are preserved; DRAFT is added.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE rel.relname = 'consumables_purchase_requests'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE consumables_purchase_requests DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE consumables_purchase_requests
  ADD CONSTRAINT consumables_purchase_requests_status_check
  CHECK (status IN ('DRAFT','SUBMITTED','UNDER_STORE_REVIEW','PENDING_APPROVAL','APPROVED','REJECTED','SENT_TO_PURCHASE','PARTIALLY_ORDERED','ORDERED','PARTIALLY_RECEIVED','COMPLETED','CANCELLED'));

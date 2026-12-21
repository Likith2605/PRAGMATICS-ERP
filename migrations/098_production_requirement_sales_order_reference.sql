-- Tie a supplied Production requirement Sales Order to its PostgreSQL record.
-- NOT VALID preserves older references while enforcing new writes.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'production_requirements_sales_order_fk'
       AND conrelid = 'production_requirements'::regclass
  ) THEN
    ALTER TABLE production_requirements
      ADD CONSTRAINT production_requirements_sales_order_fk
      FOREIGN KEY (so_number)
      REFERENCES sales_orders(so_number)
      ON DELETE RESTRICT
      NOT VALID;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS production_requirements_so_number_idx
  ON production_requirements(so_number)
  WHERE so_number IS NOT NULL AND so_number <> '';

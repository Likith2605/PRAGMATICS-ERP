ALTER TABLE vendor_enquiry_items
  ADD COLUMN IF NOT EXISTS enquiry_qty numeric;

UPDATE vendor_enquiry_items
SET enquiry_qty = allocated_qty
WHERE enquiry_qty IS NULL;

ALTER TABLE vendor_enquiry_items
  ALTER COLUMN enquiry_qty SET NOT NULL,
  ALTER COLUMN enquiry_qty SET DEFAULT 0;

ALTER TABLE vendor_enquiry_items
  ADD CONSTRAINT vendor_enquiry_items_enquiry_qty_positive CHECK (enquiry_qty > 0);

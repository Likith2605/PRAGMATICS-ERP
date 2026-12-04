ALTER TABLE erp_notifications
  DROP CONSTRAINT IF EXISTS erp_notifications_reference_id_fkey;

INSERT INTO erp_notifications (
  id,
  event_key,
  target_department,
  notification_type,
  title,
  message,
  reference_id,
  navigation_path,
  created_by,
  created_at
)
SELECT
  'vq-pending-' || md5(quotation_number),
  'vendor-quotation-submitted:' || quotation_number,
  'Admin',
  'vendor_quotation_pending_approval',
  'Vendor Quotation Awaiting Approval',
  'Vendor ' || vendor_name || ' submitted Vendor Quotation ' || quotation_number || '. Admin approval is required.',
  quotation_number,
  '/vendor-quotations?quotation=' || quotation_number,
  COALESCE(created_by, ''),
  created_at
FROM vendor_quotations
WHERE deleted_at IS NULL
  AND status = 'Received'
ON CONFLICT (event_key) DO NOTHING;

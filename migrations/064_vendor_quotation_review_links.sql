UPDATE erp_notifications
SET navigation_path = '/vendor-quotations/review/' || replace(reference_id, '/', '%2F')
WHERE notification_type IN (
  'vendor_quotation_pending_approval',
  'vendor_quotation_approved',
  'vendor_quotation_rejected'
);

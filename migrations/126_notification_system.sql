-- Persistent, permission-aware ERP notification system.
-- Additive and idempotent: extends the existing erp_notifications table and
-- adds a failure log for notification delivery problems.

ALTER TABLE erp_notifications
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS severity text NOT NULL DEFAULT 'neutral',
  ADD COLUMN IF NOT EXISTS source_department text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS document_type text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS document_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS action text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS action_required text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS initiator_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS initiator_email text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS target_role_keys text[],
  ADD COLUMN IF NOT EXISTS target_permission text,
  ADD COLUMN IF NOT EXISTS target_user_id text,
  ADD COLUMN IF NOT EXISTS target_employee_id text,
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Backfill existing rows from their notification type / reference so legacy
-- notifications participate in category, severity and document metadata.
UPDATE erp_notifications
   SET category = CASE
         WHEN notification_type IN ('low_stock_alert', 'consumables_low_stock_alert') THEN 'alerts'
         WHEN notification_type ILIKE '%transfer%' OR notification_type ILIKE '%handover%'
           OR notification_type ILIKE '%dispatch%' OR notification_type ILIKE '%issued%' THEN 'transfers'
         WHEN notification_type ILIKE '%approval%' OR notification_type ILIKE '%approve%'
           OR notification_type ILIKE '%approved%' OR notification_type ILIKE '%reject%'
           OR notification_type ILIKE '%decision%' OR notification_type ILIKE '%eligibility%' THEN 'approvals'
         WHEN notification_type ILIKE '%submit%' OR notification_type ILIKE '%request%'
           OR notification_type ILIKE '%created%' OR notification_type ILIKE '%enquiry%'
           OR notification_type ILIKE '%indent%' OR notification_type ILIKE '%receipt%' THEN 'requests'
         ELSE 'general'
       END,
       severity = CASE
         WHEN notification_type IN ('low_stock_alert', 'consumables_low_stock_alert') THEN
           CASE WHEN upper(title) LIKE '%CRITICAL%' OR message ILIKE '%out of stock%' THEN 'critical' ELSE 'danger' END
         WHEN notification_type ILIKE '%reject%' THEN 'danger'
         WHEN notification_type ILIKE '%approv%' OR notification_type ILIKE '%pending%' THEN 'warning'
         WHEN notification_type ILIKE '%issued%' OR notification_type ILIKE '%transfer%'
           OR notification_type ILIKE '%dispatch%' THEN 'info'
         ELSE 'neutral'
       END,
       source_department = CASE
         WHEN source_department = '' THEN COALESCE(NULLIF(created_by, ''), '')
         ELSE source_department
       END,
       document_type = CASE WHEN document_type = '' THEN notification_type ELSE document_type END,
       document_number = CASE WHEN document_number = '' THEN reference_id ELSE document_number END,
       action = CASE WHEN action = '' THEN title ELSE action END,
       action_required = CASE
         WHEN action_required = '' AND notification_type IN ('vendor_quotation_pending_approval', 'vendor_quotation_revision_pending_approval', 'purchase_indent_pending_approval', 'project_po_purchase_indent_approved', 'purchase_indent_pending_approval') THEN 'Review and approve'
         WHEN action_required = '' AND notification_type IN ('debit_note_eligibility', 'debit_note_invoice_pending') THEN 'Create Debit Note'
         WHEN action_required = '' AND notification_type LIKE '%material_request_submitted%' THEN 'Review Material Request'
         ELSE action_required
       END,
       initiator_name = CASE WHEN initiator_name = '' THEN created_by ELSE initiator_name END,
       initiator_email = CASE WHEN initiator_email = '' THEN created_by ELSE initiator_email END
 WHERE metadata = '{}'::jsonb
   AND (document_type = '' OR action = '' OR category = 'general');

CREATE INDEX IF NOT EXISTS erp_notifications_target_department_created_idx
  ON erp_notifications (target_department, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS erp_notifications_created_idx
  ON erp_notifications (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS erp_notifications_category_created_idx
  ON erp_notifications (category, created_at DESC);
CREATE INDEX IF NOT EXISTS erp_notifications_target_user_idx
  ON erp_notifications (target_user_id, created_at DESC)
  WHERE target_user_id IS NOT NULL AND target_user_id <> '';
CREATE INDEX IF NOT EXISTS erp_notifications_target_employee_idx
  ON erp_notifications (target_employee_id, created_at DESC)
  WHERE target_employee_id IS NOT NULL AND target_employee_id <> '';
CREATE INDEX IF NOT EXISTS erp_notifications_department_unread_idx
  ON erp_notifications (target_department, created_at DESC)
  WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS erp_notification_reads_user_read_idx
  ON erp_notification_reads (user_id, read_at);

CREATE TABLE IF NOT EXISTS erp_notification_failures (
  id text PRIMARY KEY,
  event_key text NOT NULL,
  event_type text NOT NULL DEFAULT '',
  document_type text NOT NULL DEFAULT '',
  document_number text NOT NULL DEFAULT '',
  source_department text NOT NULL DEFAULT '',
  target_department text NOT NULL DEFAULT '',
  actor_id text NOT NULL DEFAULT '',
  actor_email text NOT NULL DEFAULT '',
  error_message text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_occurred_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS erp_notification_failures_event_error_idx
  ON erp_notification_failures (event_key, error_message);
CREATE INDEX IF NOT EXISTS erp_notification_failures_actor_idx
  ON erp_notification_failures (actor_email, created_at DESC);
CREATE INDEX IF NOT EXISTS erp_notification_failures_open_idx
  ON erp_notification_failures (status, created_at DESC);

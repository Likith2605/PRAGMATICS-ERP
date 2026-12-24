-- Migration 123: Remove separate Consumables Purchase Requests feature
-- This migration drops the dedicated tables created for the separate
-- consumables_purchase_requests feature, keeping the shared Vyavastha
-- purchase request tables intact.

-- Drop the consumables purchase request attachments table
DROP TABLE IF EXISTS consumables_purchase_request_attachments CASCADE;

-- Drop the consumables purchase request items table
DROP TABLE IF EXISTS consumables_purchase_request_items CASCADE;

-- Drop the consumables purchase requests table
DROP TABLE IF EXISTS consumables_purchase_requests CASCADE;

-- Note: No data loss occurs as these tables contained 0 rows.
-- The shared vyavastha_purchase_requests table and its items are unaffected.
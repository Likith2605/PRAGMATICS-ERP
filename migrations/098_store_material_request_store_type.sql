-- 098_store_material_request_store_type
-- Add store_type column to material_requests table

ALTER TABLE material_requests ADD COLUMN IF NOT EXISTS store_type text;

-- Set store_type based on existing project_id
-- Projects with a project_id are Project Store requests
-- Requests without a project_id are Regular Store requests
UPDATE material_requests SET store_type = 'PROJECT_STORE' WHERE project_id IS NOT NULL AND project_id != '' AND (store_type IS NULL OR store_type = '');

UPDATE material_requests SET store_type = 'REGULAR_STORE' WHERE (project_id IS NULL OR project_id = '') AND (store_type IS NULL OR store_type = '');

-- Add comment
COMMENT ON COLUMN material_requests.store_type IS 'Store type: REGULAR_STORE, PROJECT_STORE, or CONSUMABLES_STORE';
ALTER TABLE vyavastha_purchase_requests
  ADD COLUMN IF NOT EXISTS department_id text;

UPDATE vyavastha_purchase_requests request
SET department_id = department.id
FROM department_catalog department
WHERE request.department_id IS NULL
  AND lower(request.department) = lower(department.name);

CREATE INDEX IF NOT EXISTS vyavastha_purchase_requests_department_id_idx
  ON vyavastha_purchase_requests (department_id)
  WHERE deleted_at IS NULL;

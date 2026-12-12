CREATE TABLE IF NOT EXISTS hr_employee_profiles (
  employee_id text PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  first_name text NOT NULL,
  middle_name text NOT NULL DEFAULT '',
  last_name text NOT NULL,
  gender text NOT NULL DEFAULT '',
  date_of_birth date,
  blood_group text NOT NULL DEFAULT '',
  personal_contact text NOT NULL DEFAULT '',
  personal_email text NOT NULL DEFAULT '',
  official_email text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  employment_type text NOT NULL DEFAULT 'permanent'
    CHECK (employment_type IN ('permanent','contract','temporary','intern')),
  reporting_manager_id text REFERENCES employees(id) ON DELETE SET NULL,
  employment_status text NOT NULL DEFAULT 'active'
    CHECK (employment_status IN ('active','inactive','on_leave')),
  work_location text NOT NULL DEFAULT '',
  emergency_contact_person text NOT NULL DEFAULT '',
  emergency_relationship text NOT NULL DEFAULT '',
  emergency_contact_number text NOT NULL DEFAULT '',
  emergency_address text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE hr_employee_profiles
  ADD COLUMN IF NOT EXISTS highest_qualification text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS permanent_address text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS hobbies text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS department_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS custom_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS sensitive_data_ciphertext text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS hr_employee_profiles_department_idx
  ON hr_employee_profiles (department_id);

CREATE TABLE IF NOT EXISTS hr_employee_documents (
  id text PRIMARY KEY,
  employee_id text NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  file_id text NOT NULL UNIQUE REFERENCES file_blobs(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN (
    'employee_photograph','resume','identity_proof','address_proof',
    'educational_certificate','experience_certificate','appointment_letter','other'
  )),
  file_name text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS hr_employee_documents_employee_idx
  ON hr_employee_documents (employee_id, created_at DESC);

ALTER TABLE vyavastha_skill_matrices
  ADD COLUMN IF NOT EXISTS employee_record_id text REFERENCES employees(id) ON DELETE CASCADE;

UPDATE vyavastha_skill_matrices matrix
SET employee_record_id=employee.id
FROM employees employee
WHERE matrix.employee_record_id IS NULL
  AND lower(matrix.employee_id)=lower(employee.employee_id);

CREATE UNIQUE INDEX IF NOT EXISTS vyavastha_skill_matrices_employee_record_idx
  ON vyavastha_skill_matrices (employee_record_id)
  WHERE employee_record_id IS NOT NULL;

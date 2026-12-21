ALTER TABLE project_store_receipt_lines
  ADD COLUMN IF NOT EXISTS sales_order_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS source_requirement_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS source_requirement_line_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS source_indent_number text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS project_store_receipt_lines_requirement_idx
  ON project_store_receipt_lines(source_requirement_number,source_requirement_line_id);

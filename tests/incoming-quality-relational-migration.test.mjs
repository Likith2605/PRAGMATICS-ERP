import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migration = await readFile(new URL('../migrations/058_incoming_quality_relational.sql', import.meta.url), 'utf8');
const recordsRoutes = await readFile(new URL('../server/moduleRecordsRoutes.js', import.meta.url), 'utf8');
const receiptRoutes = await readFile(new URL('../server/materialReceiptRoutes.js', import.meta.url), 'utf8');
const workflowRecordsTest = await readFile(new URL('./workflow-ledger-records-api.test.mjs', import.meta.url), 'utf8');
const database = await readFile(new URL('../server/database.js', import.meta.url), 'utf8');
const importScript = await readFile(new URL('../scripts/import-ballooning-drawings.mjs', import.meta.url), 'utf8');

for (const table of [
  'incoming_quality_checks',
  'incoming_quality_check_items',
  'incoming_rejection_reports',
  'incoming_rejection_report_items'
]) {
  assert.match(migration, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`), `${table} has a relational schema`);
}

assert.match(migration, /qc_number text PRIMARY KEY/);
assert.match(migration, /rejection_number text PRIMARY KEY/);
assert.match(migration, /receipt_number text REFERENCES material_receipts\(receipt_number\)/);
assert.match(migration, /po_number text REFERENCES purchase_orders\(po_number\)/);
assert.match(migration, /qc_number text REFERENCES incoming_quality_checks\(qc_number\)/);
assert.match(migration, /incoming_quality_check_items[\s\S]*?PRIMARY KEY \(qc_number, line_number\)/);
assert.match(migration, /incoming_rejection_report_items[\s\S]*?PRIMARY KEY \(rejection_number, line_number\)/);
assert.match(migration, /module_records_incoming_quality_check_sync/);
assert.match(migration, /receipt_inspections_incoming_quality_check_sync/);
assert.match(migration, /module_records_incoming_rejection_sync/);
assert.match(migration, /WHERE storage_key = 'qualityChecks'/);
assert.match(migration, /WHERE storage_key = 'rejectionReports'/);
assert.match(migration, /NULL::text/);
assert.match(migration, /NULL::bigint/);
assert.match(migration, /module_version bigint/);
assert.match(migration, /1::smallint/);
assert.match(migration, /2::smallint/);
assert.match(migration, /FROM material_receipt_inspections/);
assert.doesNotMatch(migration, /CREATE TABLE IF NOT EXISTS quality_checks\b/,
  'the existing drawing-inspection quality_checks table is not reused');
assert.match(recordsRoutes, /SELECT record_id, data, version, updated_at, updated_by FROM module_records WHERE storage_key = \$1 ORDER BY record_id/,
  'the existing records API read contract remains available');
assert.match(receiptRoutes, /material_receipt_inspections/);
assert.match(workflowRecordsTest, /current_database\(\) AS name/);
assert.match(workflowRecordsTest, /incoming_rejection_reports/);
assert.match(database, /ERP_TEST_DATABASE_NAME \|\| 'vyavastha_test'/);
assert.match(importScript, /ERP_TEST_DATABASE_NAME \|\| 'vyavastha_test'/);

console.log('Incoming QC relational migration checks passed.');

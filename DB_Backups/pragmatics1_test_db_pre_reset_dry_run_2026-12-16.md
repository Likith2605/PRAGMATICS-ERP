# PRAGMATICS1 PostgreSQL Business-Data Reset — Dry-Run Report

**Status: DRY RUN ONLY. No deletion has been executed. No `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, or DDL was issued; database inspection used read-only transactions.**

## Target and evidence

- Database: `pragmatics1_test_db` (resolved from the workspace `.env`; local PostgreSQL 18.6).
- Read-only row-count snapshot: `2026-12-16T04:59:39.829Z`.
- PostgreSQL schemas inspected: `public` (159 base tables), `pg_catalog` (64 base tables), and `information_schema` (4 base tables). `public` is the only application schema.
- Inspected all 159 application tables, their columns and row counts, all 140 public foreign-key relationships, and constraint validation state.
- The database remained active during preflight: audit/session row counts increased. Counts below are the stated snapshot only; before execution, counts must be rechecked and the operation must abort if the approved target set changed.

## Backup

- Full custom-format `pg_dump`: `pragmatics1_test_db_pre_reset_2026-12-16T04-59-14-740Z.backup`
- Size: 49,928,099 bytes
- SHA-256: `0a23a7cfc172bb55c57912ec096abc4d2f3adefe218093c5057393eaba769ba6`
- Verification: non-empty file; `pg_restore --list` succeeded.
- The dump includes database-resident `file_blobs`. It does not include external files in `storage`.

## Proposed DELETE targets

The following **67 tables** contain **757 rows** proposed for explicit, child-first `DELETE`. Tables with zero rows are not listed because they have no current rows to remove.

### Sales, enquiries, and customer-facing records

| Table | Current rows |
|---|---:|
| `customer_enquiry_item_parts` | 9 |
| `customer_invoice_audit` | 3 |
| `customer_invoice_items` | 2 |
| `customer_invoices` | 2 |
| `customer_purchase_order_items` | 10 |
| `customer_purchase_orders` | 3 |
| `delivery_challan_audit` | 2 |
| `delivery_challan_items` | 1 |
| `delivery_challans` | 1 |
| `quotation_items` | 10 |
| `quotations` | 3 |
| `sales_order_items` | 10 |
| `sales_orders` | 3 |
| `enquiry_tombstones` | 2 |

### Purchase, procurement, and supplier records

| Table | Current rows |
|---|---:|
| `debit_note_audit` | 6 |
| `debit_note_items` | 1 |
| `debit_notes` | 1 |
| `procurement_documents` | 1 |
| `procurement_record_audit` | 52 |
| `purchase_indent_items` | 6 |
| `purchase_indents` | 2 |
| `purchase_order_audit` | 24 |
| `purchase_orders` | 3 |
| `vendor_enquiries` | 5 |
| `vendor_enquiry_batch_records` | 5 |
| `vendor_enquiry_batches` | 2 |
| `vendor_enquiry_items` | 8 |
| `vendor_quotation_revision_events` | 12 |
| `vendor_quotation_revisions` | 6 |
| `vendor_quotations` | 5 |

### Store, receipts, stock, and production

| Table | Current rows |
|---|---:|
| `inventory_batches` | 5 |
| `inventory_location_balances` | 5 |
| `inventory_location_batch_balances` | 5 |
| `job_card_audit` | 4 |
| `job_card_operations` | 6 |
| `job_cards` | 1 |
| `material_issue_audit` | 8 |
| `material_receipt_audit` | 12 |
| `material_receipt_inspection_audit` | 12 |
| `material_receipt_inspection_items` | 6 |
| `material_receipt_inspections` | 4 |
| `material_receipt_items` | 6 |
| `material_receipts` | 4 |
| `material_request_items` | 10 |
| `material_requests` | 2 |
| `production_requirement_items` | 9 |
| `production_requirements` | 3 |
| `receipt_stock_movement_audit` | 6 |
| `receipt_stock_movements` | 6 |
| `stock_ledger_entries` | 11 |
| `store_issue_items` | 5 |
| `store_issues` | 2 |

### Quality, inspection, and ballooning records

| Table | Current rows |
|---|---:|
| `incoming_quality_check_items` | 8 |
| `incoming_quality_checks` | 6 |
| `incoming_rejection_report_items` | 12 |
| `incoming_rejection_reports` | 7 |
| `quality_checks` | 38 |
| `quality_dimensions` | 210 |
| `quality_drawings` | 14 |
| `quality_measurements` | 100 |
| `ballooning_balloons` | 3 |
| `ballooning_characteristics` | 3 |
| `ballooning_drawings` | 2 |
| `ballooning_inspections` | 2 |
| `ballooning_projects` | 2 |

### Notifications

| Table | Current rows |
|---|---:|
| `erp_notification_reads` | 2 |
| `erp_notifications` | 16 |

## Selective changes to shared tables

| Table | Current rows | Proposed change | Retained |
|---|---:|---|---:|
| `erp_audit_log` | 759 | Delete 575 transaction-scoped rows using exact operational module/action matches | 184 |
| `module_records` | 32 | Delete 21 records for `productionDispatchRequests`, `projectRequests`, `qualityChecks`, `rejectionReports`, and `stockTransactions` | 11 `inventoryItems` master records |
| `erp_state` | 51 | Delete only `notifications` (7 array entries) and `storeDashboardSeen` (31 entries); reset 12 transaction counters listed below | 49 rows remain; 37 other keys stay unchanged |
| `file_blobs` | 39 | Delete only 3 uniquely linked transaction files: 2 ballooning drawings and 1 procurement document | 36 unlinked/ambiguous blobs |

The audit deletion matches these exact `module` values: `Ballooning`, `Customer Purchase Orders`, `customerPOSequence`, `employeeIssueSequence`, `htOutsourceRequests`, `internalReceiptBatchSequence`, `inventoryBatches`, `job_cards`, `materialReceiptSequence`, `materialRequests`, `materialReturnHistory`, `notifications`, `notificationsSeq`, `Procurement Documents`, `production_requirements`, `productionDispatchRequests`, `projectRequests`, `purchaseIndentSequence`, `purchaseOrderSequence`, `qualityChecks`, `qualityCheckSequence`, `quotations`, `rejectionReports`, `rejectionReportSequence`, `replacementReceiptSequence`, `salesOrders`, `storeAuditLog`, `storeDashboardSeen`, `storeIssueHistory`, `vendorEnquirySequence`, `vendorQuotationSequence`, and `storeClientEvents`; additionally, `inventoryItems` audit rows are targeted only for actions `STOCK_IN`, `STOCK_OPENING`, and `STOCK_OUT`. Employee, customer, vendor, machine, company-setting, login, role, and other unmatched audit records are retained.

Transaction sequence keys to reset to the generator baseline (0): `customerPOSequence`, `employeeIssueSequence`, `htOutsourceSequence`, `internalReceiptBatchSequence`, `materialReceiptSequence`, `purchaseIndentSequence`, `purchaseOrderSequence`, `qualityCheckSequence`, `rejectionReportSequence`, `replacementReceiptSequence`, `vendorEnquirySequence`, and `vendorQuotationSequence`. This is a value update, not row deletion.

| Sequence table | Current rows | Proposed change |
|---|---:|---|
| `customer_invoice_sequences` | 1 | Reset transactional counter |
| `customer_po_sequences` | 1 | Reset transactional counter |
| `export_invoice_sequences` | 1 | Reset transactional counter |
| `procurement_sequences` | 7 | Reset transactional counters |
| `production_sequences` | 1 | Reset transactional counter |
| `quotation_sequences` | 1 | Reset transactional counter |
| `store_sequences` | 2 | Reset transactional counters |

These 14 counter rows will be updated only after their associated transaction records are deleted. Master-number counters, including `vendorMasterSequence`, are preserved. `advance_sequences` has 0 rows and is untouched.

## Protected data and current counts

| Protected data | Current count |
|---|---:|
| Employees | 6 |
| Vendor master | 20 |
| Inventory master | 20 |
| Customers | 22 |
| Company settings | 1 |
| Machine master | 17 |
| Employee password hashes | 6 |
| `erp_sessions` | 193 |
| `master_idempotency` (all 26 rows are for company settings, customers, or employees) | 26 |
| `quality_instruments` | 6 |
| `quotation_templates` | 3 |
| `schema_migrations` | 102 |
| `module_records` inventory master rows | 11 |

The database also has `erpUsers` (2 entries), plus department/role catalog tables and their persisted state keys; those are protected even where their current physical row counts are 0. `hr_employee_profiles` and `hr_employee_documents` have 0 rows and are preserved as employee-master data. `erp_system_settings` has 0 rows and is preserved.

The requested choice to zero derived inventory quantities is recorded. Current on-hand quantity is already zero for all 20 `inventory_items`; serialized `inventoryItems` records also have zero current/reserved quantities. Therefore no inventory-master value change is expected; all inventory master rows and IDs remain unchanged.

There are 68 external files under `storage` (3,672,003 bytes). Both `ballooning_drawings` rows have empty `storage_name`; no external file has a verified transaction-only link. **No external files are proposed for deletion.**

## Dependency order and constraints

Use one database transaction and explicit `DELETE` statements only—no `TRUNCATE`, `CASCADE`, dropped constraints, or dropped/recreated tables.

1. Delete detail, audit/history, and dependent rows first: notification reads; enquiry item parts; invoice/PO/challan/quotation/debit-note line items and audit rows; store issue/request details; inspection/rejection children; receipt inspection and stock movement children; job-card operations/audits; vendor-enquiry batch/item rows; revision events; and procurement email/document dependents.
2. Delete transaction parents after their children: procurement documents and vendor quotation revisions before vendor quotations/enquiries; purchase orders before purchase indents; vendor enquiries before purchase indents; purchase indents before production requirements; production requirements before sales orders; store issues before material requests; receipt/incoming-quality/rejection children before material receipts; quality measurements/checks before drawings; and ballooning characteristics/balloons/inspections/approvals before drawings/projects.
3. `customer_enquiry_item_parts` has an `ON DELETE CASCADE` FK to `module_records`; delete its 9 child rows explicitly before deleting the 5 `projectRequests` module records.
4. The `vendor_quotations` ↔ `vendor_quotation_revisions` relationship includes `vendor_quotations_active_revision_fk` (`DEFERRABLE INITIALLY DEFERRED`) and a revision-to-quotation `RESTRICT` FK. Defer only the named deferrable constraint within the transaction, delete revision-event/document dependents, then revisions, then quotations; do not disable the constraint.
5. Delete the 3 uniquely linked `file_blobs` only after their transaction-document/drawing rows and all referencing rows are removed. Leave every unlinked blob and external file untouched.
6. Reset the listed transaction counters, verify protected master counts and FK references, validate the three currently `NOT VALID` FKs if validation succeeds, and commit only if all assertions pass.

Current constraint state: 2,030 public constraints; 3 foreign keys are `NOT VALID`, 0 user triggers are disabled. The three are `production_requirements_sales_order_fk`, `purchase_indents_source_production_requirement_fk`, and `supplier_invoices_receipt_fk`. Read-only orphan checks found 0 orphan rows for each. These constraints will not be disabled; validation is required for the requested post-reset verification.

## Important execution blockers and safeguards

- The existing `scripts/reset-business-data.js` does not pass `node --check` (`masterIds ? .[type]` is invalid syntax) and its hard-coded expected database is `vyavashta_test`, while the configured target is `pragmatics1_test_db`. It was not run or modified.
- A fresh backup and fresh row-count/FK preflight are required immediately before any approved execution because the DB is actively receiving writes.
- Any newly observed or unclassified records/files must be retained and reported; if the approved row counts, schema, constraints, or dependency checks differ, abort without deleting.
- No deletion has been executed. This report was approved, but the execution preflight below found a non-bypassable blocker before any DML.

## Post-approval execution preflight — stopped

- Fresh approved-execution backup: `pragmatics1_test_db_pre_reset_approved_2026-12-16T05-02-58-942Z.backup` (49,928,099 bytes; SHA-256 `54515749c7d90ebb91eae138edb5237212c815aca2ca80af1e1ba38237d7708b`; `pg_restore --list` succeeded).
- Repeatable-read preflight at `2026-12-16T05:03:37.656Z` matched the approved plan: 757 rows across the 67 proposed tables, 575 targeted audit rows, protected-master counts, and all listed dependencies/counts were unchanged.
- The preflight then found enabled `BEFORE DELETE OR UPDATE` triggers on `vendor_quotation_revision_events` and `vendor_quotation_revisions`. Both call `prevent_vendor_quotation_revision_mutation()`, which unconditionally raises `Vendor Quotation revision history is append-only`.
- Those tables contain 12 and 6 rows respectively and are part of the approved scope. Their rows cannot be removed through ordinary `DELETE`; deleting the related vendor quotations is also blocked by their restrictive FK.
- Per the no-force/no-schema-change requirements, neither trigger nor constraint was disabled, altered, bypassed, or dropped. Execution stopped before the first `DELETE`/`UPDATE`; no transactional rows, master rows, files, counters, or schema objects were changed.
- A complete reset cannot safely proceed under the current constraints. It requires an application-supported reset/retention procedure or a separately approved change to the append-only policy and schema; neither was attempted.

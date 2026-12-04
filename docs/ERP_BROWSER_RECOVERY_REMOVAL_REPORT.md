# ERP Browser-Data Recovery Removal Report

## Scope and authority

Removed the legacy browser-data recovery/import concept from the ERP frontend and backend. PostgreSQL is the only authority for business data. Customer drawing attachments, Attachment Checksum Review, and unrelated business workflows were preserved.

The browser-facing runtime database is `vyavastha_test`, selected by the running backend through `ERP_TEST_MODE=1` / `ERP_TEST_DATABASE_URL`. `pragmatics1_test_db` remained out of scope. The running backend was not restarted and no settings, credentials, `.env`, or connection configuration were changed.

LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.

## Frontend removals

- Removed all recovery/import panels, previews, import buttons, eligible/existing/conflict/deleted/blocked counts, warnings, status indicators, archive/restore controls, and equivalent browser-recovery utilities from `src/`.
- Removed the exact section `Existing browser enquiries need review` from `src/pages/ProjectRequestPage.jsx`.
- `src/pages/ProjectRequestPage.jsx` now loads Customer Enquiries through `listEnquiries()` and derives quoted project IDs from PostgreSQL `listQuotations()`; no `localStorage` access remains in that page.
- Deleted:
  - `src/utils/backupManager.js`
  - `src/components/ProcurementMigrationReview.jsx`
  - `src/components/PurchaseRequestMigrationReview.jsx`
  - `src/components/MaterialReceiptMigrationReview.jsx`
- Removed legacy browser CRUD, numbering, migration-mode, and preview/import helpers from `src/utils/exportInvoiceService.js` while retaining the active `getExportProfile` / `saveExportProfile` user preference helpers.
- Removed legacy snapshot compatibility flags and read-only historical-record handling from `src/pages/EmployeeMasterPage.jsx`; its department/role catalog now uses only the PostgreSQL-backed organization catalogs.
- Removed create-only attachment import support (`ifAbsent`) from the client file API.
- Preserved `src/services/erpStateSync.js`, `src/services/recordsSync.js`, and `src/components/SyncStatusBar.jsx` as generic PostgreSQL synchronization/status mechanisms, not recovery/import utilities.

## Backend removals

- Removed migration-preview, import-missing/import-selected, legacy preview/import, audit branches, `ifAbsent`, and enquiry-sequence browser-snapshot fallbacks across 20 route files.
- Removed all active `erp_state` business-record reads, fallbacks, numbering sources, and dependency scans outside the generic `server/erpStateRoutes.js` synchronization route. This includes customer invoices, export invoices, purchase requests, procurement intake, material receipts, debit notes, employee authentication/reference data, enquiry references, file references, master references, module-record inventory checks, sales orders, customer purchase orders, and delivery challans.
- Replaced deleted-record dependency guards with checks against PostgreSQL domain tables and `module_records` only. Examples:
  - Sales Orders check `delivery_challans`, `customer_invoices`, `export_invoices`, and `job_cards`.
  - Customer POs check `sales_orders`, `delivery_challans`, `customer_invoices`, and `job_cards`.
  - Delivery Challans check `customer_invoices` and `export_invoices`.
  - Purchase Orders check `material_receipts`, receipt inspections, `stock_ledger_entries`, and `module_records`.
  - Master deletion checks use `module_records` plus the existing dedicated PostgreSQL table checks.
- Removed legacy-only compatibility surfaces from `server/erpStateRoutes.js`:
  - `GET` / `PUT /state/rolePermissions/:departmentId/:roleId`
  - `DELETE /state/customerDirectory/:customerId`
  - catalog mutation guards for `/state/departmentCatalog` and `/state/roleCatalog`
  - `DELETE /state/departmentCatalog/:id`
  - `POST /state/departmentCatalog/:id/deactivate`
  - `DELETE /state/roleCatalog/:id`
  - the dead `validateReferencedMasterRemovals` helper
- Removed the now-unused client helper `deleteCustomerDirectoryRecord`.
- Removed legacy snapshot merging, import blocking, compatibility flags, and `"must be imported"` validation from `server/departmentRoleCatalogStore.js` and `server/departmentRoleCatalogRoutes.js`.
- Removed the legacy employee snapshot fallback from `server/employeeStore.js`; login and master references now use `employees` only.
- Removed the dead `legacyRows` helper from `server/productionSupport.js`.
- Generic PostgreSQL authority mechanisms remain: `server/erpStateRoutes.js`, `src/services/erpStateSync.js`, `src/services/recordsSync.js`, `server/moduleRecordsRoutes.js`, and `server/departmentRoleCatalogRoutes.js`.

No server-side `/api/state/status`, `/api/records/status`, `/api/conflicts`, `/api/recover`, or browser-restore endpoint remains.

## Attachments and checksum review

Preserved drawing files, database records, upload/view/download routes, enquiry references, checksum verification, and Attachment Checksum Review:

- `src/utils/drawingStorage.js` writes to and reads back from PostgreSQL file storage with identity, checksum, PDF, and content verification; no browser/IndexedDB drawing copy remains.
- `server/fileRoutes.js` retains `GET /integrity/checksum-review/inventory`, `GET /integrity/checksum-review/:id`, `POST /integrity/checksum-review/:id/verify`, `GET /:id/content`, and file metadata/read/download routes backed by `file_blobs` / `checksum_sha256`.
- `src/components/FileChecksumReviewPanel.jsx` remains mounted on `src/pages/ProjectRequestPage.jsx`.
- No attachment was deleted, and no uncertain attachment was automatically approved.

## PostgreSQL authority verification

A read-only audit of the authoritative runtime database returned:

- `current_database()`: `vyavastha_test`
- `erp_state` keys now contain only generic-sync bookkeeping and small non-document collections: `companySettings`, `erp_record_delete_reasons`, `erp_state_action_reasons`, `notifications` (1 entry), `termsAndConditionsTemplates` (3 entries), `undefined`, plus empty legacy catalog/workflow keys (`departmentCatalog`, `roleCatalog`, `rolePermissions`, `htOutsourceRequests`, `masterUomCache`, `materialRequests`, `materialReturnHistory`, `storeIssueHistory`). No business document snapshots are active sources.
- Domain table counts: enquiries (`module_records` / `projectRequests`) 1, quotations 1, file blobs 1, employees 5, material receipts 0, customer invoices 0, sales orders 0.
- `GET /api/health` on the existing backend process returned `ready: true`, PostgreSQL `connected: true`, and migrations applied through `056_inventory_categories`.

No backup, `pg_dump`, `pg_restore`, client/production database access, database write, destructive test, LAN check, or browser-storage read/modification/clear was performed in this phase. No commits were made.

## Verification results

- `npm run test:browser-recovery-removal`: passed across 265 source files.
- `npm run test:exportinvoice`: 37 passed, 0 failed.
- `npm run test:master-data-page-removal`: 7 passed.
- `npm run test:stage4-storage`: 39 checks passed.
- `npm run test:role-permissions`: passed.
- `npm run test:records-sync`: 20 passed, 0 failed.
- `node tests/backup-export-postgres-sources.test.mjs`: passed.
- `node tests/storage-quota.test.mjs`: 23 passed, 0 failed.
- `npm run build`: succeeded; only pre-existing dynamic-import and chunk-size warnings were emitted.
- `node --check`: passed for all 46 `server/*.js` files and the touched test files.
- `git diff --check`: no whitespace errors; only existing LF/CRLF normalization warnings were reported.

`tests/role-permission-integration.test.mjs` was updated to expect removal of the legacy scoped-permission endpoint (404), but was not executed because it writes PostgreSQL fixtures. Other historical test files that still mention removed legacy endpoints were left untouched as pre-existing work and were not run against the cleaned database.

## Remaining references and why they remain

- `erp_state` appears in `server/erpStateRoutes.js` only as the generic versioned synchronization table. Keys owned by dedicated PostgreSQL modules remain excluded; no business fallback reads remain.
- `erp_state_versions`, `erp_state_conflict_archive`, `__erp_state_last_snapshot__`, and record-sync conflict events remain as client-side generic synchronization bookkeeping in `src/services/erpStateSync.js`, `src/services/recordsSync.js`, and `shared/stateAccess.js`. They are not recovery/import UI and do not restore business records.
- `legacyId` / `sourceKey` in `server/masterRoutes.js` are provenance columns on already-persisted master rows; they provide no recovery behavior and were retained to preserve existing identities.
- `legacyImport` in `server/procurementIntakeRoutes.js` is only excluded from a comparison hash for the PostgreSQL spreadsheet import path.
- `POST /api/customer-purchase-orders/import`, `POST /api/procurement/purchase-orders/import`, `POST /api/quality/import/ballooning/:projectId`, and `POST /api/quality/import/ballooning/:projectId/drawing-file` are PostgreSQL-domain spreadsheet/drawing imports, not browser-data recovery.
- `GET /api/database-backups/status` and `POST /api/database-backups/:id/restore` are PostgreSQL backup operations and remain unchanged in scope.
- Record/department/role restore endpoints in domain APIs are PostgreSQL soft-delete reversals, not browser archive restores.
- `PurchaseOrderPage.jsx` has a comment listing historical status labels for display compatibility only.
- Remaining `Step 4` matches in DrawingWorkspace/ProductionPage are unrelated heat-treatment/production steps; the previously removed enquiry Step 4 flow was not recreated.
- Generic storage-quota "recovery" wording in `tests/storage-quota.test.mjs` concerns localStorage quota handling, not browser-data recovery/import.

Final source grep of `src` and `server` found no active recovery/import endpoints, migration previews, legacy import helpers, browser archive utilities, legacy snapshot flags, "must be imported" wording, or the exact removed enquiry review section.

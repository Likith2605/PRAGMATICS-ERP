# ERP Quality, Sales Legacy UI, and Storage Review

## Scope and outcome

This review covered the legacy Sales Order material-check section, the Purchase Indent / Material Receipt quality workflow, Debit Note PostgreSQL authority, and the enquiry attachment checksum review.

No database records were deleted and no database/migration settings were changed.

## Task 1 - Legacy Sales Order material checks

### Root cause
`StoreItemRequirementsPage.jsx` rendered a separate read-only section that loaded legacy `soMaterialAvailabilityChecks` data. It was a historical UI surface no longer used by Production Item Requirements.

### Files inspected
- `src/pages/StoreItemRequirementsPage.jsx`
- `src/utils/workflowService.js`
- `src/services/productionApi.js`

### Files changed
- `src/pages/StoreItemRequirementsPage.jsx`

### Frontend changes
Removed the complete "Legacy - Sales Order material checks (read-only)" container, heading, description, table, empty state, and legacy data loading. The Production Item Requirements list and actions remain unchanged.

### Backend changes
None. Shared legacy tables/APIs were not removed.

### Database storage findings
Historical availability-check records remain in PostgreSQL; no historical record deletion was performed.

### Records preserved
All existing Sales Order availability-check records and Production Item Requirements remain unchanged.

### Automated tests
Production Item Requirements endpoint regression: **29 passed**.

### Build result
`npm run build`: **passed**.

### Manual verification status
Source/UI verification completed. Browser manual verification was not performed in this turn.

### Remaining issues
None identified for this UI removal.

## Task 2 - Quality Checks workflow

### Root cause
The Quality Checks screen and several services/dashboards treated Purchase Indents as independent inspection sources. The intended flow is instead receipt-based: Store records the actual received material, then Quality inspects that receipt.

The two existing tabs have two lifecycle views of receipt-based inspections:
- **Awaiting Inspection**: Material Receipts that have not been inspected.
- **Inspections**: receipt-linked Quality Check records already created and available for review/posting.

The `Inspections (1)` source is the Material Receipt Quality Check loaded from PostgreSQL, or a receipt-linked normalized Quality Check. It is not evidence that the Purchase Indent itself should be inspected.

### Files inspected
- `src/pages/QualityCheckPage.jsx`
- `src/pages/PurchaseIndentsPage.jsx`
- `src/pages/MaterialReceiptsPage.jsx`
- `src/pages/WorkflowDashboardPage.jsx`
- `src/pages/reports/TrackAReportPage.jsx`
- `src/utils/workflowService.js`
- `src/services/procurementIntakeApi.js`
- `src/services/materialReceiptApi.js`
- `server/procurementIntakeRoutes.js`
- `server/materialReceiptRoutes.js`
- `server/purchaseOrderReconciliation.js`
- `migrations/025_purchase_indent_quality_checks.sql`
- `migrations/028_material_receipts.sql`
- `migrations/030_receipt_quality_inspections.sql`
- `migrations/031_receipt_stock_postings.sql`

### Files changed
- `src/pages/QualityCheckPage.jsx`
- `src/pages/PurchaseIndentsPage.jsx`
- `src/pages/WorkflowDashboardPage.jsx`
- `src/pages/reports/TrackAReportPage.jsx`
- `src/utils/workflowService.js`
- `src/services/procurementIntakeApi.js`
- `server/procurementIntakeRoutes.js`

### Frontend changes
- Removed the Purchase Indent inspection section and actions from the Quality Checks screen.
- Limited active inspection creation and the inspection list to receipt-linked records.
- Removed Purchase Indent send/start-inspection actions from the Purchase Indents page.
- Removed Purchase Indent counts from the Store dashboard pending-quality data.
- Removed Purchase Indent Quality Checks from the dashboard/report aggregate where no longer part of active processing.
- Preserved receipt queue, PASS/FAIL/PARTIAL PASS status handling, rejection reports, inventory posting, and receipt/replacement navigation.

### Backend changes
- Receipt-based Material Receipt Quality Check APIs remain active.
- Purchase Indent Quality Check create and stock-post routes now return HTTP 410 and explicitly require receipt-based inspection.
- Historical Purchase Indent Quality Check tables and records are preserved and may still be read for traceability.

### Database storage findings
- Material Receipts: `material_receipts`, `material_receipt_items`.
- Receipt Quality Checks: `material_receipt_inspections`, `material_receipt_inspection_items`, `material_receipt_inspection_audit`.
- Receipt stock postings: `receipt_stock_postings`.
- Legacy/historical indent checks: `purchase_indent_quality_checks`, `purchase_indent_quality_audit`.

The active APIs use PostgreSQL as authority:
- `GET /api/material-receipt-quality-checks`
- `PUT /api/material-receipts/:id/quality-check`
- `POST /api/material-receipt-quality-checks/:qcNumber/post-stock`

### Records preserved
Existing Material Receipt inspections and all existing Purchase Indent historical Quality Check records remain untouched.

### Automated tests
- Receipt-linked record integration: **9 passed, 0 failed**.
- Production Item Requirements: **29 passed**.

### Build result
`npm run build`: **passed**.

### Manual verification status
Source/UI verification completed. Browser manual verification was not performed in this turn.

### Remaining issues
- The obsolete POST routes remain visible as retained compatibility endpoints and now fail with HTTP 410 rather than being dropped, preserving historical safety.
- Manual browser confirmation of permissions and replacement-receipt flows remains recommended.

## Task 3 - Debit Notes data storage

### Root cause
Debit Notes already have a PostgreSQL-backed API and normalized tables. The active page loads and mutates them through `/api/debit-notes`; browser state is not the durable authority. The page also synchronized returned records into an in-memory cache for legacy consumers, which is not browser persistence.

### Files inspected
- `src/pages/DebitNotesPage.jsx`
- `src/services/debitNoteApi.js`
- `src/utils/workflowService.js`
- `server/debitNoteRoutes.js`
- `server/debitNoteSource.js`
- `migrations/034_debit_notes.sql`
- `migrations/043_recycle_bin.sql`

### Files changed
- `src/pages/DebitNotesPage.jsx`

### Frontend changes
Removed the page's update of `setDebitNoteAuthorityCache`; the active Debit Notes list, candidate, context, create, edit and transition flows continue to use the PostgreSQL API directly.

No LocalStorage or IndexedDB reads/writes remain in `DebitNotesPage.jsx`.

### Backend changes
No schema or route changes were required. Existing Debit Note routes validate and lock PostgreSQL records and quantity claims.

### Database storage findings

Authoritative sources:
1. Rejection reports: `module_records` rows with `storage_key = 'rejectionReports'`, resolved in PostgreSQL by `debitNoteSource.js`.
2. Rejected quantities: the rejection report's line data in `module_records`, with source QC/receipt quantities linked from receipt/QC records.
3. Debit Note records: `debit_notes`.
4. Debited quantities: `debit_note_items.debit_qty`.
5. Available rejection balance: computed by `server/debitNoteSource.js` from rejection quantities minus active committed Debit Note quantities. Active committed statuses exclude cancelled/rejected notes.
6. PO and QC references: `purchase_orders`, `material_receipts`, `material_receipt_inspections`, rejection report fields, and stamped context in `debit_notes`.

API endpoints:
- `GET /api/debit-notes`
- `GET /api/debit-notes/candidates`
- `GET /api/debit-notes/context/:rejectionNumber`
- `POST /api/debit-notes`
- `PUT /api/debit-notes/:number`
- Transition, approve, reject, cancel, delete and restore endpoints under `/api/debit-notes`.

### Records preserved
No rejection reports or Debit Notes were deleted or recreated. Existing normalized rows and audit rows remain intact.

### Automated tests
The Debit Notes API test was run. It stopped after 1 check because the isolated fixture's Create response did not satisfy the existing expected version-1 draft assertion. This is a remaining test failure, not evidence that records were deleted.

The receipt-linked PostgreSQL integration test passed 9/9, including source audit behavior.

### Build result
`npm run build`: **passed**.

### Manual verification status
Source/API verification completed. Browser manual quantity/balance verification was not performed in this turn.

### Remaining issues
- Investigate the isolated Debit Notes test fixture/create response so the test suite can pass in a clean run.
- Browser manual verification should confirm RRN rows and balances against PostgreSQL after the server environment is available.
- The eight RRN records should remain preserved unless the existing data is specifically identified and approved for deletion; no such deletion was performed.

## Task 4 - Attachment checksum review

### Root cause
`ProjectRequestPage.jsx` rendered `FileChecksumReviewPanel`, which exposed the missing-checksum inventory and verification workflow.

### Files inspected
- `src/pages/ProjectRequestPage.jsx`
- `src/components/FileChecksumReviewPanel.jsx`
- `src/services/fileApi.js`
- `server/fileRoutes.js`

### Files changed
- `src/pages/ProjectRequestPage.jsx`

### Frontend changes
Removed the `FileChecksumReviewPanel` import and render. Customer drawing upload, preview, viewing and download code remains in the enquiry pages/services.

Frontend-only checksum review state and handlers were contained in `FileChecksumReviewPanel` and are no longer mounted. The component file remains unused so backend/protected review code is not altered.

### Backend changes
None. File checksum storage, verification and download security remain unchanged.

### Database storage findings
Drawing and attachment metadata/content remain PostgreSQL-backed through the existing file APIs. The removal does not delete attachment records or files.

### Records preserved
All customer drawing attachment records and files remain untouched.

### Automated tests
No dedicated checksum-review test was modified or run. Existing file/drawing APIs were not changed.

### Build result
`npm run build`: **passed**.

### Manual verification status
Source/UI verification confirms the panel is no longer mounted. Browser manual upload/preview/download verification was not performed in this turn.

### Remaining issues
- The standalone `FileChecksumReviewPanel` component still exists but is not mounted. It can be retained for backend/admin tooling or removed in a separate approved cleanup.

## Global verification

- PostgreSQL authority: active Debit Notes and receipt Quality Checks are PostgreSQL-backed.
- Browser-side business fallback: no LocalStorage or IndexedDB fallback was added or used by the changed active paths.
- Historical database records: preserved.
- Authorization: existing route permissions and frontend permission guards were preserved for active receipt and document workflows.

**LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.**

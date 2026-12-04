# Inspection Project — Sales Order Project ID Suggestions and Manual Entry Fix

## Requirement

On Production & QC → New Inspection Project (`/ballooning/new`), the Project ID field must support both methods independently:

1. Select a suggestion from Project IDs linked to existing PostgreSQL-backed Sales Orders.
2. Type a Project ID manually, including one that is not present in the Sales Order suggestions.

Inspection Project creation remains optional and independent. It is not a compulsory step in the Sales Order, Production, Job Card or any other ERP workflow.

## Investigation: complete Project ID data flow

### Previous flow

- `src/pages/ballooning/NewProject.jsx` rendered a required `<select>` for Project ID.
- The page called `getAllProjectsSummary()` from `src/utils/projectTracker.js` on mount.
- On selection, the page called `getFullProjectData(projectId)`.
- Drawing Numbers were read from `fullData.items` or `summary.items`.
- Customer, PO, part name and material were read from the same project-tracker records.
- Drawing PDF lookup used `src/utils/drawingLookup.js` with the selected Project ID and Drawing Number.

### Exact old source of `PE-2021-0001` and similar IDs

`getAllProjectsSummary()` in `src/utils/projectTracker.js` starts from Customer Enquiries and other lifecycle records, correlates quotations, customer POs, Sales Orders, job cards, delivery challans and invoices, then ingests `src/constants/legacyPOData.json` as “Legacy Historical POs”.

`src/constants/legacyPOData.json` contains hardcoded records with `isLegacy: true`, `dataSource: "pre_erp_migration"`, and Project IDs such as:

- `PE-2021-0001`
- `PE-2021-0002`
- `PE-2021-0003`
- `PE-2021-0004`

`getAllProjectsSummary()` inserts those IDs when no matching authoritative record is present, which is why they remained in the New Inspection Project dropdown even though they are absent from the current Customer Enquiries list. `getFullProjectData()` could also fall back to the same hardcoded POs for items, customer and PO details.

### Other sources checked

- `src/components/ProjectIdAutocomplete.jsx` also uses `getAllProjectsSummary()`/`getFullProjectData()`, but it is not used by `/ballooning/new`; it was left unchanged for other ERP screens.
- `src/pages/SalesOrderPage.jsx` converts a Customer PO into a Sales Order through `applyCustomerPOSource()` and stores the Project ID in `payload.soDetails.projectId`; it does not create an Inspection Project.
- Sales Orders are persisted by `POST /api/sales-orders` into the PostgreSQL `sales_orders` table with related rows in `sales_order_items`.
- `GET /api/sales-orders` in `server/salesOrderRoutes.js` reads `sales_orders WHERE deleted_at IS NULL` and returns normalized records with `payload.soDetails.projectId` and `payload.items[].drawingNo`.
- Inspection Projects are stored separately in `ballooning_projects`; the JSON data column contains the user-entered `projectId`.
- No LocalStorage, IndexedDB or browser-side business-data fallback supplies this field. No Project ID generation fallback was found or added for this dropdown.

`src/utils/projectTracker.js` and `src/constants/legacyPOData.json` were intentionally left unchanged because other ERP screens still consume them.

## Implementation

### Files changed

- `src/pages/ballooning/NewProject.jsx`
  - Removed all `getAllProjectsSummary()`, `getFullProjectData()` and `projectTracker` usage from this page.
  - Loads eligible Sales Orders through `listSalesOrders()` from `src/services/salesOrderApi.js`.
  - Renders Sales Order Project IDs in an editable text input with a `<datalist>`, so users can select a suggestion or type any Project ID.
  - Uses manual-safe helpers for Project ID and Drawing Number changes.
  - Shows `No Sales Order Project IDs available` when there are no eligible Sales Order suggestions.
  - Checks `GET /api/ballooning/projects` before saving so an existing Inspection Project with the same Project ID is not accidentally duplicated.
  - Keeps manual creation available through `POST /api/ballooning/projects`; there is no requirement for a linked Sales Order.
- `src/utils/salesOrderProjectOptions.js` (new)
  - `buildSalesOrderProjectOptions()` derives one option per distinct Project ID from active Sales Orders.
  - Excludes deleted orders and cancelled/voided statuses; existing non-cancelled statuses such as `Closed` remain eligible.
  - Excludes Sales Orders with blank/missing Project IDs.
  - Deduplicates Project IDs and Drawing Numbers case-insensitively while preserving the first-seen ID text.
  - `applySalesOrderProjectSelection()` preserves manual text and manually entered details, auto-fills only exact Sales Order matches, and clears stale auto-filled details when leaving a matched Sales Order.
  - `applySalesOrderDrawingSelection()` resolves related item details only for a matched Sales Order; manual Drawing Numbers are allowed without fabricated details.
  - `hasInspectionProjectForProjectId()` performs a case-insensitive duplicate check.
  - Contains no Customer Enquiry, legacy snapshot, LocalStorage, IndexedDB, hardcoded Project ID or generated ID access.
- `tests/inspection-project-sales-order-project-ids.test.mjs` (new)
  - Pure-helper plus source-guard coverage for all 12 requested verification points.
- `docs/INSPECTION_PROJECT_SALES_ORDER_PROJECT_ID_FIX.md`
  - This report.

### API and database source

- Client: `src/services/salesOrderApi.js` → `listSalesOrders()` → `GET /api/sales-orders`.
- Server: `server/salesOrderRoutes.js` → `SELECT * FROM sales_orders WHERE deleted_at IS NULL ...`.
- Project ID: `payload.soDetails.projectId` (with existing top-level fallback fields already handled by the API view).
- Drawing Numbers: `payload.items[].drawingNo` / `drawingNumber` from only the linked Sales Orders.
- Customer: `payload.customerDetails.companyName` / `customerName` from the linked Sales Order.
- Customer PO: `payload.soDetails.customerPoNumber` from the linked Sales Order.
- Deleted Sales Orders are excluded by PostgreSQL; the helper also defensively checks `deletedAt`, `deleted_at` and `isDeleted`.
- Cancelled/voided Sales Orders are excluded when the status appears in `status`, `payload.status`, `payload.orderStatus`, `payload.soDetails.status` or `payload.soDetails.orderStatus`.

No new Project ID is generated. No browser-side business-data fallback was introduced. No `.env`, credential, connection, migration or database setting was changed. No backup or production/client database access was performed.

## Manual-entry behavior

- The Project ID field is a required, editable `type="text"` input with `list="sales-order-project-ids"`.
- The datalist contains only eligible PostgreSQL Sales Order Project IDs.
- A user can type any Project ID, including an ID not present in the datalist.
- Typed text is preserved exactly; it is not replaced by a generated ID or an automatic selection.
- Submitting does not require the typed ID to match a Sales Order.
- An unmatched manual ID receives no Sales Order customer, PO, drawing, part or material data. Those fields remain editable for manual entry.
- Selecting an exact Sales Order suggestion fills related Drawing Number options, part, material, customer and PO from that Sales Order only.
- If a user changes a matched ID to an unmatched manual ID, stale Sales Order details are cleared instead of being attributed to the new ID.
- The only save-time validation added is a case-insensitive duplicate Inspection Project check against `GET /api/ballooning/projects`; no new Sales Order dependency was introduced.

## Verification

Passed:

- `node tests/inspection-project-sales-order-project-ids.test.mjs` — 71 checks passed.
- `npm run test:ballooning` — 16 passed, 0 failed.
- `npm run test:stage4-storage` — 39 checks passed.
- `npm run build` — succeeded; only pre-existing dynamic-import and chunk-size warnings were emitted.
- `node --check src/utils/salesOrderProjectOptions.js` — passed.

The focused test covers:

1. Project ID suggestions are fetched from eligible Sales Orders.
2. Legacy Project IDs are excluded unless actually linked to eligible Sales Orders.
3. Duplicate Project ID suggestions appear only once.
4. Cancelled, voided and deleted Sales Orders are excluded; existing non-cancelled statuses remain eligible.
5. Sales Orders without Project IDs are excluded.
6. Users can manually enter a Project ID not present in the suggestions.
7. Manually entered Project IDs and manually entered field values are not overwritten by automatic selection logic.
8. Selecting a Sales Order Project ID loads its related drawings, customer and PO information.
9. Manually entered unmatched Project IDs do not receive fabricated Sales Order details.
10. The exact `No Sales Order Project IDs available` empty state is present.
11. Inspection Project creation remains optional and independent; duplicate projects are guarded, and Sales Order creation does not create Inspection Projects.
12. The page and helper contain no LocalStorage, IndexedDB, Customer Enquiry, legacy snapshot or generated-ID fallback.

Pre-existing unrelated failure:

- `npm run test:browser-recovery-removal` still fails at the assertion `Attachment Checksum Review panel must remain on Customer Enquiries` because `FileChecksumReviewPanel` is already absent from the working-copy `src/pages/ProjectRequestPage.jsx`. Neither that page nor that test was changed in this task, and the failure is unrelated to the Project ID fix.

Manual browser verification: NOT PERFORMED. No browser storage was read, modified or cleared.

LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.

## Workflow preservation

- Inspection Project creation remains optional and independent.
- Users can still create an Inspection Project from `/ballooning/new`, including with a manually typed Project ID.
- No Inspection Project is automatically created when a Sales Order is created.
- Inspection Project creation is not a prerequisite for Sales Orders, Production, Job Cards or other ERP workflows.
- No Sales Order creation or Project ID generation rule was changed.
- No Customer Enquiry or Quotation workflow was changed.
- No drawing upload, ballooning or QualityApp functionality was changed.
- No removed Step 4 workflow was recreated.
- No commits were made; unrelated uncommitted work was preserved.

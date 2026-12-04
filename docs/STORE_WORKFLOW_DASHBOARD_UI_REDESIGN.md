# Store Workflow Dashboard UI Redesign

## Objective

Redesign the Store branch of the `/workflow` dashboard into a simple, clean, table-based view with plain-text counts. No charts, graphs, gauges, progress widgets, or decorative metric graphics were added.

## Files changed

| File | Change |
| --- | --- |
| `src/pages/WorkflowDashboardPage.jsx` | Replaced the Store-only metric-card layout and icon panels with a plain-text summary and seven table sections. Trimmed Store-only icon imports and updated the Store render call to pass existing requirement/indent data. |
| `src/pages/store-dashboard.css` | Removed all `store-metric*` card styles, panel-icon styles, and the two-column widget layout. Added minimal summary, section, subheading, and plain-table styles. |
| `tests/store-workflow-dashboard-ui.test.mjs` | New focused source test asserting no KPI cards/graphical widgets, required summary labels and section headings, preserved data sources/counts/actions, and untouched Purchase/Production branches. |
| `package.json` | Added `test:store-workflow-dashboard` script for the new focused test. Other existing scripts and dependencies were preserved. |
| `docs/STORE_WORKFLOW_DASHBOARD_UI_REDESIGN.md` | This report. |

No backend service, schema, migration, PostgreSQL source, permission rule, or unrelated working-copy change was modified. No commits, resets, reverts, or discards were performed.

## Summary area

The former nine-card KPI grid was removed. It is replaced by one compact plain-text block with these labels:

- `Pending Item Requirements: 0`
- `Pending Purchase Indents: 0`
- `Material Receipts: 0`
- `Pending Quality Inspection: 0`
- `Inventory Posting Pending: 0`
- `Rejected Materials: 0`

Counts continue to come from the existing authoritative calculations:

| Label | Existing source |
| --- | --- |
| Pending Item Requirements | `getRequirementsAwaitingStoreReview(sourceData.requirements).length` |
| Pending Purchase Indents | `dash.store.indentsSubmitted` (Submitted / Awaiting Production / Under Review) |
| Material Receipts | `dash.store.receipts` |
| Pending Quality Inspection | `dash.store.pendingQC` |
| Inventory Posting Pending | `dash.store.acceptedAwaitingPosting` |
| Rejected Materials | `dash.store.rejectedMaterials` |

## Table sections redesigned

| Section | Contents | Existing action preserved |
| --- | --- | --- |
| A. Item Requirements | Requirements awaiting Store review: requirement, project, production job, customer, date, item count, status. | `/store/item-requirements` with `state.requirementNumber` |
| B. Purchase Indents | All PostgreSQL-backed indents: indent, date, SO, project, customer, material count, status, PO. | `/purchase-indents` with `state.openIndent` |
| C. Material Receipts | All receipts sorted by date: receipt, date, PO, project, supplier, received quantity, QC/posting status. | `/material-receipts` with `state.openReceipt` |
| D. Quality Inspection | Incoming receipts awaiting inspection: source, receipt, PO, project, supplier, quantity, status. | `/quality-checks?receipt=…` for receipt inspections; `/quality-checks` otherwise |
| E. Inventory Posting | Quality-approved material awaiting stock posting: QC, PO, project, accepted quantity, status. | `/quality-checks` with `state.qcNumber` |
| F. Rejected Materials and Replacements | Rejection reports and replacement indents in one table with type, reference, PO, project, supplier, quantity, status. | `/material-receipts` with `state.rejectionNumber`; `/purchase-indents` with `state.openIndent` |
| G. Store Operations | Material issues, posted inventory movements, and inventory items with current quantity / reorder level / unit cost. | `/store/issues` with `state.viewIssue`; inventory rows are read-only |

The old “Supplier and receipt summary” aggregate panel was removed. Supplier information remains visible in the Material Receipts table, and no chart or visual analytics widget replaced it.

## KPI cards removed

The following Store metric cards were deleted, not replaced with graphics:

1. Material records
2. Materials in stock
3. At or below reorder level
4. Inventory value
5. Pending MRN / receipt QC
6. Pending quality inspection
7. Approved, awaiting stock posting
8. Material receipts
9. Material issues

Also removed: `.store-metric` card styling, icon-led `StorePanel` headings, `store-metric-grid`, `store-metric-section`, and `store-dashboard-columns`.

## Preserved functionality

- Existing `/workflow` route, Store department detection, `store.module` authorization, navigation link, page title, notifications, and refresh behavior are unchanged.
- Existing PostgreSQL loaders and guarded error reporting remain intact: purchase indents, purchase orders, material receipts, receipt quality checks, module records, availability checks, sales orders, inventory items, stock ledger, Store issues, and production requirements.
- Existing workflow calculations from `getWorkflowDashboard()`, `getRequirementSummary()`, and `getRequirementsAwaitingStoreReview()` are reused; no new aggregation service was introduced.
- All action buttons reuse existing routes and deep-link state keys listed above. No workflow transition was changed.
- Purchase, Production, and Administrator dashboard branches were intentionally left untouched.
- No schema change, duplicate data source, LocalStorage/IndexedDB business fallback, credential change, `.env` change, or database setting change was made.

## Verification

### Automated tests

| Command | Result |
| --- | --- |
| `npm run test:store-workflow-dashboard` | Passed — plain-table summary/sections, no KPI cards or graphical widgets, preserved sources/actions. |
| `npm run test:workflow-dashboard` | Passed — Purchase/executive rendering and PostgreSQL loading checks. Existing React SSR `useLayoutEffect` warnings remain. |
| `npm run test:inventory-store-sections` | Passed. |
| `node tests/inspection-project-sales-order-project-ids.test.mjs` | Passed — 71 checks (confirms the earlier Inspection Project fix still passes). |
| `npm run test:ballooning` | Passed — 16 passed, 0 failed (confirms earlier work still passes). |
| `npm run build` | Passed — existing pre-existing warnings about dynamic imports in `salesOrderApi.js` / `qualityApi.js` and large chunks remain. |
| `npm run test:workflow` | Failed on pre-existing obsolete assertions expecting the removed Purchase Indent quality-inspection flow (`sendIndentToQualityCheck` now rejects it as obsolete). These assertions are unrelated to this Store dashboard presentation change and were not modified. |

### Graphical-widget verification

The focused source test explicitly rejects, within the Store render block and Store CSS, `chart`, `graph`, `gauge`, `donut`, `progress`, `canvas`, `recharts`, `sparkline`, `<svg`, and bar/pie/line chart phrases. It also rejects the former `StoreMetric`, `store-metric`, `StorePanel`, `store-panel`, and two-column widget markers.

### Manual browser verification

Manual browser verification: NOT PERFORMED.

LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.

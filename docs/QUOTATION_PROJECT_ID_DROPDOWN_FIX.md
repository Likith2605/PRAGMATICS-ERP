# Quotation Project ID Dropdown Fix

## Root cause

The Quotation Entry Form used `ProjectIdAutocomplete`, which took a one-time,
synchronous snapshot from `getAllProjectsSummary()`. That cross-module summary
starts with PostgreSQL-backed enquiries and only correlates Sales Orders to
Project IDs already present in that enquiry-derived map. It also appends legacy
PO snapshots. Consequently, a valid Project ID present only on a Sales Order
could be missing. The component did not reload after asynchronous project
authority hydration, which could also leave the directory empty.

## Previous and corrected data sources

Previously, the dropdown read the project lifecycle summary in
`src/utils/projectTracker.js`.

The quotation dropdown now uses `listSalesOrders()` from
`src/services/salesOrderApi.js`, which calls the authenticated
`GET /api/sales-orders` endpoint. The endpoint is mounted behind the existing
`sales_order.view` permission (no authorization was changed) and queries
PostgreSQL:

```sql
SELECT *
FROM sales_orders
WHERE deleted_at IS NULL
ORDER BY so_date DESC, so_number DESC
```

The Sales Order response maps the relational `sales_orders.project_id` value
into `payload.soDetails.projectId`. The quotation lookup derives suggestions
only from those response records, removes blank, deleted, and cancelled
records, and deduplicates Project IDs case-insensitively. Customer details for
a selected option come from that option's Sales Order record, not from enquiry
or unrelated project data.

## Behavior

- The quotation form fetches project suggestions asynchronously from PostgreSQL.
- Search matches Project IDs; free-text/manual Project ID entry remains enabled.
- The empty state is `No Sales Order Project IDs available`.
- Loading and API failures have visible status/error messages.
- Selecting an option supplies its Sales Order customer/company details.
- Existing project lifecycle lookup behavior for other forms is unchanged.
- Quotation numbering, creation, and save handlers were not changed.

## Files changed

- `src/components/ProjectIdAutocomplete.jsx`
- `src/components/QuotationForm.jsx`
- `src/utils/salesOrderProjectOptions.js`
- `tests/quotation-project-id-dropdown.test.mjs`
- `docs/QUOTATION_PROJECT_ID_DROPDOWN_FIX.md`

## Verification

- `node tests/quotation-project-id-dropdown.test.mjs` — passed; exercises API
  client behavior with a mocked Sales Order response, distinct/cancelled/deleted
  IDs, customer details, search, API errors, and source/query wiring.
- `node tests/quotation-prefill-source.test.mjs` — passed.
- `node tests/inspection-project-sales-order-project-ids.test.mjs` — passed
  (71 checks); the shared Sales Order project helper's existing behavior is
  preserved.
- `npm run build` — passed. Vite reported existing mixed-import/chunk-size
  warnings.
- The database-writing Quotation API integration test was not run: no isolated
  test database was verified with `ERP_TEST_DATABASE_URL` and
  `SELECT current_database()`.
- Manual browser verification was not performed.

# Customer Invoice Feature Removal Report

## Summary

Removed the Sales Report, Accounts Receivable, and Advances Received views from the Customer Invoice page. The page now presents the invoice history directly when in list mode. Invoice creation, numbering, editing, invoice details, payment data, and PDF actions were left intact.

## Frontend changes

- Removed the three tab buttons, tab state, report panels, and their report-only calculations from `src/pages/CustomerInvoicePage.jsx`.
- Removed that page's imports of the shared `ReportRegister` and `AdvanceRegister` components. Both components remain in the project because other modules still use them.
- Updated `tests/customer-invoice-history.test.mjs` to assert that the removed views are absent and invoice creation, save, and PDF functionality remain present.
- No navigation entry or permission was dedicated to these tabs; the Customer Invoice navigation remains unchanged.

## Backend and API dependency analysis

- Sales Report and Accounts Receivable were rendered and filtered in the browser from the existing Customer Invoice list. No dedicated report endpoints, controllers, or service functions were found.
- The Customer Invoice API remains responsible for invoice listing, invoice-number reservation, create, read, update, and soft-delete. It was not changed.
- The Advances Received panel used the generic `AdvanceRegister` component and `/api/advances/:kind` API. Those are shared: Customer Master reads customer advances; Supplier Invoice uses the register for supplier advances; supplier summaries use the same service; and advance adjustments participate in invoice settlement. The shared component, API client, and routes were therefore preserved.
- No feature-specific server route was found that needed disabling. There is no separate Sales Report or Accounts Receivable endpoint left available for direct requests. The customer advance API remains reachable by design because it is shared with Customer Master and settlement workflows, rather than being exclusive to this tab.

## Database dependency analysis

No database objects or records were removed, and no migration was added or executed.

- Customer invoice records, items, audit history, and invoice-number sequences remain untouched.
- Invoice payment and balance fields remain part of the invoice record and settlement logic.
- `customer_advances`, `customer_advance_adjustments`, `customer_advance_audit`, and the supplier advance tables remain because the advance API and invoice settlement workflows use them.
- The existing `customer_invoices_receivables_idx` index and prior migrations remain unchanged. Migration 020 defines the index for active-invoice due-date/payment-status lookup; no dedicated Accounts Receivable API query was found. The index is non-data schema on the shared invoice table, and no drop migration was authored without a verified isolated database.
- `ERP_TEST_DATABASE_URL` was not configured. Per the database safety requirements, no database-writing tests, database identity checks, DDL, or data deletion were attempted. Existing invoice records were not accessed or modified by this task.

## Files changed

- `src/pages/CustomerInvoicePage.jsx`
- `tests/customer-invoice-history.test.mjs`
- `docs/CUSTOMER_INVOICE_FEATURE_REMOVAL_REPORT.md`

## Verification

- `node tests/customer-invoice-history.test.mjs` — passed.
- `node tests/customer-master-summary-source.test.mjs` — passed; shared customer invoice and advance summary dependencies remain.
- `node tests/export-invoice-customer-invoice-integration.test.mjs` — passed (57 checks).
- `npm run build` — passed. Vite reported existing dynamic-import/chunk-size warnings; no missing imports or asset errors.
- Customer Invoice database API tests were not run because the required isolated test database URL was unavailable.
- Manual browser verification was not performed. The available browser page was unauthenticated at `/login`; no test credentials or isolated test database were available.

LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.

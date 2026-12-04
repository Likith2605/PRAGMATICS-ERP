# Machine Master Excel Import

## Summary

Machine Master now provides an Excel template download and an administrator-only import flow with a row preview, validation totals, explicit confirmation, and a per-row result summary. Imports use the existing authenticated Machine Master API; no new API route, database table, migration, or browser-side business-data store was added.

## Template

The downloaded `machine-master-import-template.xlsx` contains:

- A `Machines` worksheet with exactly these nine columns, in order: Machine ID, Machine Name, Machine Type, Work Center, Department, Location, Capacity, Status, Remarks.
- One example machine row, marked in Remarks to remove or replace it before importing.
- A separate `Instructions` worksheet.
- Explicit column widths and no extra data columns.

Blank Machine IDs use the same generator as Add Machine (`newMasterToken('MC').slice(0, 28).toUpperCase()`). No alternate ID format was introduced.

## Import and validation

The Import Excel dialog accepts `.xlsx` and `.xls` extensions. It reads the workbook locally in the browser, then fetches the authoritative machine list including soft-deleted rows and the current department references before showing a preview. If either API read fails, the preview is not offered.

The preview shows every non-empty data row, its spreadsheet row number, total/valid/invalid counts, duplicate count, and all validation messages. Every row sharing a repeated ID is marked duplicate. The administrator must confirm before writes begin. Invalid rows are excluded; the remaining rows are submitted together through the existing `POST /api/masters/machines` endpoint. The server validates the batch again and inserts it in one PostgreSQL transaction. Any server validation or persistence conflict rolls back the entire valid subset; the result marks those rows as failed rather than reporting partial success. If the batch commits, the Machine Master list is refreshed. Results include total, imported, skipped, failed, duplicates, and row-specific reasons.

Import checks include:

- Required Machine Name and backend-compatible Machine ID characters.
- Duplicate IDs in the workbook and IDs already in PostgreSQL, including soft-deleted IDs.
- Department membership in the built-in or active department references returned by the ERP.
- Capacity blank or a non-negative number.
- Status blank (defaults to Active), Active, or Inactive.
- Machine Type and other text fields remain free text, matching the current form.

The current Add/Edit form accepts Capacity as text and the normal single-record server validator does not impose a numeric rule. The batch import applies the requested non-negative numeric constraint on both preview and server validation; existing Add/Edit behavior is unchanged. Department and status are also revalidated by the batch handler against the active catalog and supported values.

## API and database

- `GET /api/masters/machines?includeDeleted=1` — admin preflight lookup to prevent reuse of existing or soft-deleted IDs.
- `GET /api/masters/references` — current built-in and active custom department references.
- `POST /api/masters/machines` with an array in `data` — atomic batch import through the existing authenticated, administrator-write-protected endpoint. Existing object-shaped POST requests used by Add Machine retain their original behavior.
- PostgreSQL table: `machines` (`machine_id` primary key, `name`, `category`, `location`, `status`, `hourly_rate`, `payload` JSONB, timestamps, and soft-delete metadata). Machine Type, Work Center, Department, Capacity, and Remarks are mapped in the existing JSONB payload.

The batch handler reuses the master API mapping, required-name validation, idempotency table, audit writer, and PostgreSQL insert logic. Per-record idempotency tokens are derived from the batch token. Existing and soft-deleted IDs are checked inside the transaction; primary-key conflicts caused by concurrent requests also abort the whole transaction. PostgreSQL remains the source of truth. No direct frontend database access or LocalStorage/IndexedDB business-data persistence is used by this feature.

## Files changed

- `src/pages/MachineMasterPage.jsx` — administrator controls, template download, file selection, preflight, preview, confirmation, result summary, and refresh.
- `src/utils/machineExcelImport.js` — workbook template, Excel parsing and validation, file-extension validation, and atomic-batch result handling.
- `src/services/masterApi.js` — batch call using the existing Machine Master POST endpoint.
- `server/masterRoutes.js` — transaction-safe array request handling within the existing machine create route; single-record behavior and other master routes are unchanged.
- `tests/machine-excel-import.test.mjs` — template, parser, validation, duplicate, extension, and partial-validation checks.
- `tests/machine-master-batch-transaction.test.mjs` — mocked transaction commit, rollback, idempotent retry, and server-side validation checks.
- `docs/MACHINE_MASTER_EXCEL_IMPORT.md` — this implementation and verification report.

No database schema or dependency manifest changes were made. The existing `xlsx` package was reused.

## Verification

- `node tests/machine-excel-import.test.mjs` — passed.
- `node tests/machine-master-batch-transaction.test.mjs` — passed. Uses a mock PostgreSQL client to verify commit/rollback and idempotent retry; it is not a live PostgreSQL integration test.
- `npm run build` — passed. Vite emitted existing warnings about mixed static/dynamic imports and large chunks; no build errors.
- The guarded PostgreSQL integration test was not run because `ERP_TEST_DATABASE_URL` is not configured. No database was accessed. Live PostgreSQL persistence, race-time conflicts, page refresh, and runtime permission enforcement remain unverified.
- Manual browser verification — not performed.
- `LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.`

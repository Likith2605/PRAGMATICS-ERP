# Debit Note Permission Correction

## Stage 1: traced workflow and root cause

### Create path

1. The Debit Notes candidate table's **Create Debit Note** button selects a Rejection Report and opens the `DebitNoteForm`.
2. The page fetches `GET /api/debit-notes/context/:rejectionNumber` through `getDebitNoteContext()` in `src/services/debitNoteApi.js`.
3. Form submission calls `createDebitNote()` in `src/services/debitNoteApi.js`, which sends `POST /api/debit-notes` with the Debit Note payload and idempotency token.
4. `server/debitNoteRoutes.js` requires the existing `debitnote.create` permission for the create operation. It locks the rejection source, checks duplicate/claimed quantities, calls `validateAndBuildDebitNote()`, then inserts the Debit Note, its line items, and audit history in one transaction.
5. `server/debitNoteSource.js` reads the persisted Rejection Report, linked Material Receipt/Arrival, Quality Inspection details, Purchase Order pricing, and existing Debit Note claims. It rejects quantities above the remaining eligible rejected amount.

### Quality Check access

- The Debit Note context reads Quality Inspection data for traceability. The create path does not call a Quality Check update/approval API and does not write `qualityChecks` or `material_receipt_inspections`.
- No Debit Note route, form handler, or create service checks `production.qc.manage`. Purchase Debit Note creation is authorized by `debitnote.create`; the existing Purchase role permission is sufficient.
- The exact message `Requires permission: production.qc.manage to approve or change Quality Check results.` is produced by the client-side permission guard in `src/services/recordsSync.js` when a pending `qualityChecks` diff is not allowed. That guard reports a synthetic 403 before sending the request.
- The separate shared-record sync endpoint is `PUT /api/records/qualityChecks`. Its server guard is `requireRecordPermission()` in `server/moduleRecordsRoutes.js`, followed by `assertPendingQualityCheckWrite()` for roles without QC approval permission. Neither check is part of the Debit Note request.
- `SyncStatusBar` displays record-sync denials globally. Therefore a Quality Check sync message can be visible while the user is on Debit Notes, but it is not the Debit Note `POST /api/debit-notes` response or a Debit Note permission dependency.
- The form's Quality Check field is read-only source information; it is not an inspection action.

### Existing safeguards preserved

- Debit Note quantities are revalidated and priced from the persisted rejection report and Purchase Order.
- Create tokens prevent duplicate retries; committed quantity fingerprints prevent a second Debit Note from claiming the same rejected quantity.
- The transaction writes existing Debit Note item rows and audit history. Debit Note create does not modify the source Rejection Report, Material Receipt, Quality Inspection, or inventory.
- Admin remains privileged; Store, Quality, and Purchase role permissions are not broadened by this correction.

## Stage 2/3 outcome

- No permission was added or removed: the active PostgreSQL Debit Note workflow already authorizes creation with `debitnote.create` and does not require `production.qc.manage`.
- The Debit Note form now explicitly describes Quality Inspection as read-only source data and states that Debit Note creation does not change inspection results.
- The global sync alert now identifies a matching `qualityChecks` permission failure as Quality Check synchronization, so it is not presented as a Debit Note operation failure.
- The isolated API regression test now creates a Purchase Manager and checks that Purchase can create a note, Sales and Production receive 403, the source Quality Inspection remains unchanged, and the existing idempotency, over-claim, audit, and Admin behavior remains covered.

## Verification

Passed:

- `node tests/debitnote-rbac.test.mjs`
- `npm run test:role-permissions`
- `npm run test:material-receipts` (46 checks)
- `node tests/debitnote.test.mjs` (107 checks)
- `npm run build` (with existing chunk-size and mixed dynamic/static import warnings)
- `node --check tests/debit-notes-api.test.mjs`

Not completed:

- `npm run test:debit-notes` and `npm run test:role-permission-integration` require the isolated `vyavashta_test` database. The `ERP_TEST_DATABASE_URL` preflight did not identify that database, so no connection or database write was attempted. Re-run after configuring and verifying the isolated test URL and confirming `SELECT current_database()` is exactly `vyavashta_test`.
- `npm run test:workflow` has unrelated failures in its existing inventory fixture expectations and obsolete Purchase Indent Quality Check assertions. Material Receipt and Debit Note workflow tests passed separately.
- LAN verification was excluded and not performed.

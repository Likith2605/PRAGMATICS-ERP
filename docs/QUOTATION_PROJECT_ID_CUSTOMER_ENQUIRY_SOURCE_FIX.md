# Quotation Project ID Customer Enquiry Source Fix

## Root cause

The quotation dropdown was sourcing Project IDs from PostgreSQL Sales Orders. Customer Enquiries receive their Project IDs before a Sales Order exists, so enquiries without a Sales Order were missing from the quotation lookup.

## Correct source

The quotation form now calls the existing authenticated `GET /api/enquiries` client (`listEnquiries()` in `src/services/enquiryApi.js`). The endpoint reads active records from `module_records` with `storage_key = 'projectRequests'`; the response maps each row's `record_id` to `projectId`. Deleted enquiries are absent from this active list, and cancelled records are excluded by the quotation option mapper.

The form deduplicates Project IDs case-insensitively and searches by Project ID. Selecting an option passes that same enquiry's customer details and item/drawing metadata into the quotation form. The quotation lookup does not use Sales Orders, project snapshots, LocalStorage, IndexedDB, generated IDs, or a hardcoded Project ID list. Manual Project ID typing remains available.

## Files changed

- `src/components/ProjectIdAutocomplete.jsx`
- `src/components/QuotationForm.jsx`
- `src/pages/QuotationPage.jsx`
- `src/utils/enquiryProjectOptions.js`
- `tests/quotation-project-id-dropdown.test.mjs`
- `tests/quotation-prefill-source.test.mjs`
- `docs/QUOTATION_PROJECT_ID_CUSTOMER_ENQUIRY_SOURCE_FIX.md`

## Tests and build

- `node tests/quotation-project-id-dropdown.test.mjs` — passed.
- `node tests/quotation-prefill-source.test.mjs` — passed.
- `node tests/quotation-api.test.mjs` — passed: 27 assertions against the guarded `vyavashta_test` database.
- `npm run build` — passed. Vite reported existing dynamic/static import and large-chunk warnings.
- Standalone runtime validation — build passed. The broad guarded PostgreSQL sequence exited 1, but the runtime tool truncated its output before the individual failing assertion could be identified. The separate Purchase Request integration check failed at `Admin preview identifies eligible preserved legacy records`. The generic test check exited 0, although its parser reported unknown/zero test totals. The sequence failure remains unclassified.

## Manual browser verification

Not performed.

LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.

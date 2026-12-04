# Export Invoice ↔ Customer Invoice Integration (Project ID)

## Root cause

`/export-invoice` was a standalone USD-only document:

- It had no currency selector, exchange-rate field, or Customer Invoice lookup.
- It always reserved a fresh Export Invoice number from `export_invoice_sequences` (`GST/YY-YY/###`).
- The Sales Order → Export Invoice handoff copied buyer/order/item descriptions but left prices blank and carried no source-invoice relationship.
- There was no server-side rule linking an Export Invoice to a Customer Invoice, so the same Customer Invoice could be used to create multiple Export Invoices.
- The PDF and list hard-coded `USD`.

## Implementation approach

The Store/PostgreSQL authority model was preserved. A pure helper now performs lookup, mapping, and conversion; the page only presents it, and the server enforces number reuse and duplicate prevention. Nothing was copied into LocalStorage/IndexedDB as business data (the existing export *profile preference* remains unchanged).

### Project ID data source

- `listSalesOrders()` → `GET /api/sales-orders` (PostgreSQL `sales_orders` / `sales_order_items`).
- `buildSalesOrderProjectOptions()` from `src/utils/salesOrderProjectOptions.js` is reused to expose each valid Project ID once and exclude cancelled/voided/deleted Sales Orders.
- The Create Export Invoice page now has a labelled **Project ID** select near Invoice Details. An empty state is shown when no eligible Project ID exists.

### Customer Invoice data source

- `listCustomerInvoices()` → `GET /api/customer-invoices` (PostgreSQL `customer_invoices` / `customer_invoice_items`).
- `findCustomerInvoicesForProject()` matches `payload.invoiceDetails.projectId` and also falls back to the Sales Order references of the selected Project ID. Deleted invoices are excluded.
- When one invoice matches, its details are loaded automatically. When several match, a separate **Customer Invoice** selector is shown and nothing is chosen arbitrarily. When none match, a clear “No Customer Invoice found for Project ID …” message is shown.
- The page never calls Customer Invoice create/update/delete APIs.

### Fields populated

Invoice number, invoice date, customer name/address/GSTIN, bill-to and ship-to addresses, customer PO number/date, Sales Order number, Delivery Challan number, Project ID, quotation reference, exporter reference (only if present on the source), item code, item description, drawing/lot number, HSN/SAC, quantity, unit, tax rate/tax amount, unit price, line amount, subtotal, discount, taxable amount, CGST/SGST/IGST/total GST, other charges, and grand total. Missing source values stay blank/`null`; nothing is invented.

Buyer’s Order Number/Date, customer/consignee details, exporter reference, and export item details are populated from the corresponding Customer Invoice fields. Existing export-only fields (IEC/LUT/SWIFT profile, logistics, countries, terms, weights, declaration) remain independently editable.

### Invoice number reuse

- The selected Customer Invoice’s exact `invoiceNumber` (the PostgreSQL `invoice_number`, e.g. `INV-2627-0007`; the same rule applies to a `GST/26-27/008`-style value) is written into `form.invoiceNumber` and saved as the Export Invoice number.
- The field is read-only while linked, and the normal number-reservation effect is skipped because the number is already populated.
- The Customer Invoice record, its number, and its sequence are never modified; no new Customer Invoice is created.
- `server/exportInvoiceRoutes.js` now accepts the Customer Invoice number format **only** when `payload.source.customerInvoiceId` is present and `payload.source.customerInvoiceNumber` matches exactly. All other Export Invoices keep the existing `GST/YY-YY/###` validation, reservation, and sequence update. The sequence update is explicitly skipped for a reused Customer Invoice number so a non-GST number cannot corrupt `export_invoice_sequences`.

### Currency conversion mechanism and exchange-rate source

- There is no external FX provider, API key, env setting, or rate table in this ERP. The approved mechanism is **manual entry of `1 <currency> = X INR`** on documents (Quotation, Sales Order, Customer PO, Delivery Challan, Customer Invoice, advances), with rates propagated from prior documents. This implementation follows that mechanism on the Export Invoice page: currency select, exchange-rate input (`step=0.0001`), and conversion date.
- Conversion is `converted = round(INR / rate, 2)`, applied with **one rate** to unit prices, line amounts, tax amounts, subtotal, discount, taxable amount, CGST/SGST/IGST/total GST, other charges, and grand total. Precision is two decimals, matching `src/utils/currency.js` (`money`, `moneyPlain`, `convertToINR`) and the existing export service.
- `getCurrency()`/`isForeignCurrency()` from `src/utils/currency.js` resolve the selected code (INR, USD, EUR, GBP, AED, AUD, SGD). INR needs no rate; a foreign currency with a missing, zero, or non-positive rate produces a clear error and no converted values. Saving is blocked until the rate is entered and **Apply / Re-apply Conversion** is used. No 1:1 fallback is assumed.
- Conversion always restarts from an immutable INR snapshot stored in `payload.customerInvoiceSource`. Editing totals or refreshing/opening the saved invoice reads the stored converted values as-is; re-applying divides the original INR snapshot again, so repeated conversion is impossible. The rate, conversion date, target currency, and original/converted values are stored with the Export Invoice.

### Database relationships

No schema change or new table was introduced. PostgreSQL remains the source of truth:

- `export_invoices.payload.source` now includes `customerInvoiceId`, `customerInvoiceNumber`, `customerInvoiceVersion`, `salesOrderId`, `soNumber`, `quotationRef`, and `projectId`.
- `export_invoices.payload.customerInvoiceSource` holds the INR snapshot, converted amounts, exchange rate, conversion date, and target currency.
- `export_invoices.source_sales_order` continues to store the SO number using the existing column.
- `export_invoices.payload.totals` stores the converted totals (plus `amountUSD` as the existing numeric slot used by the PDF) and `amountInWords`.
- Create locks `pg_advisory_xact_lock(hashtext('export-invoice-customer:' || id))` and rejects an active, non-cancelled Export Invoice already linked to the same Customer Invoice. The frontend also checks the loaded list. Editing cannot relink a Customer Invoice. Existing invoice-number uniqueness, optimistic versioning, idempotency tokens, and admin cancellation are unchanged.

## Files changed

| File | Change |
| --- | --- |
| `src/utils/exportInvoiceCustomerInvoice.js` | New pure helper: Project ID options, invoice lookup/choices, INR snapshot, one-rate conversion, duplicate detection, and re-apply-from-snapshot. No browser business storage. |
| `src/pages/ExportInvoicePage.jsx` | Project ID / Customer Invoice / currency / exchange-rate / conversion-date UI; automatic single-invoice population; explicit invoice selection for multiple matches; conversion messages; exact invoice number locked; currency-aware list/form/view/PDF/Excel labels; totals and relationship persisted in the saved payload. |
| `src/utils/exportInvoiceService.js` | Currency-aware Excel row mapping for Export Invoice records; updated module comment. |
| `src/services/pdfGenerator.js` | Export Invoice PDF uses stored currency for RATE/AMOUNT headers, amount-in-words prefix, and total label/value; prints the applied exchange rate and conversion date when present; legacy USD payloads are unchanged. |
| `server/exportInvoiceRoutes.js` | Exact Customer Invoice number reuse for linked invoices, duplicate-link lock/conflict, relink guard, and sequence update restricted to GST-format numbers. |
| `tests/export-invoice-customer-invoice-integration.test.mjs` | New 57-check focused test for all integration requirements. |
| `package.json` | Added `test:export-invoice-integration`. Existing scripts and dependencies preserved. |
| `docs/EXPORT_INVOICE_CUSTOMER_INVOICE_INTEGRATION.md` | This report. |

There was no active Export Invoice XLSX generator before this change: Backup Export’s “Export Invoices (.xlsx)” exports Customer Invoices and is untouched. A page-level **Download Excel** action was added with the existing `downloadBackupWorkbook()` utility so the stored currency, rate, conversion date, source Customer Invoice, and converted totals are visible in Excel; no new report API or table was introduced.

No migration, `.env` change, credential change, backup, `pg_dump`/`pg_restore`, production/client database access, schema change, commit, reset, revert, or discard of unrelated working-copy changes was performed.

## Tests and build results

| Command | Result |
| --- | --- |
| `npm run test:export-invoice-integration` | Passed — 57 checks covering Project ID sourcing/dedup, invoice lookup and multiple selection, field population, exact number reuse, one-rate conversion of every monetary field, unchanged non-monetary fields and original invoice, no double conversion, duplicate prevention, missing-rate/re-apply guard, PDF/Excel currency and rate display, and untouched Customer Invoice API. |
| `npm run test:exportinvoice` | Passed — 37 passed, 0 failed. |
| `npm run test:currency` | Passed — 57 passed, 0 failed. |
| `npm run test:stage4-storage` | Passed — 39 checks, including Export Invoice PostgreSQL-only authority. |
| `npm run build` | Passed — pre-existing dynamic-import warnings (`salesOrderApi.js`, `qualityApi.js`) and large-chunk warnings remain. |
| `node tests/exportinvoice-pdf.mjs` | Failed in this environment (0 passed, 28 failed), including unrelated Purchase Order and sidebar assertions. The harness seeds obsolete LocalStorage documents (`supplierPOHistory`, `exportInvoiceHistory`) that the active PostgreSQL-only app no longer reads. This is a pre-existing stale fixture issue, not a regression from this change. |
| `npm run test:export-invoices` / `npm run test:customer-invoices` | Not run: `ERP_TEST_DATABASE_URL` and test admin credentials are not configured. No database was contacted and no production data was accessed. |

## Manual browser verification

Manual browser verification: NOT PERFORMED.

LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.

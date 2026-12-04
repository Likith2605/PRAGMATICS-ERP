# Vendor Supplier Record: PostgreSQL Storage Trace

## Stage 1 findings (before implementation changes)

### Save workflow

1. `VendorSupplierRecordPage` renders the shared `ReceiptForm` in `vendorRecord` mode only for a fully received Purchase Order.
2. The form validates the 10-digit contact number and calls `createVendorDeliveryRecordApi(data, createToken)`.
3. `materialReceiptApi.js` sends `POST /api/vendor-delivery-records` with the form fields, uploaded-document metadata, and an idempotency token.
4. `materialReceiptRoutes.js` authorizes `receipt.create`, validates required fields and file references, locks the Purchase Order in a PostgreSQL transaction, re-measures progress, and rejects POs that are not fully received.
5. On success, the route stores the record in `purchase_orders.payload.vendorDeliveryRecords`, increments the PO version, records `purchase_order_audit`, commits, and returns the saved record.
6. The page appends that confirmed response to its in-memory PO list and triggers a refresh through the PostgreSQL PO and Material Receipt APIs.
7. Vendor Delivery Record numbers are assigned server-side as `VDR-<UUID>`; the form does not reserve or advance the Material Receipt sequence.

### Storage and browser state

- Vendor Delivery Record fields and file references are stored in the `payload` JSONB column of the existing `purchase_orders` table. There is no separate Vendor Delivery Record table, and the current data model does not require a new migration.
- The PO write also creates an audit row in `purchase_order_audit`.
- Uploaded bytes are stored in the existing PostgreSQL `file_blobs` table with `scope='workflow'`; the PO payload stores metadata/references only.
- `listPurchaseOrders()` writes a compatibility snapshot of server-confirmed POs to `localStorage` key `supplierPOHistory`. `VendorSupplierRecordPage` does not read that key to display records; it uses the PO API response. The page’s storage/ERP-state listeners only trigger a fresh API read.
- `materialReceiptApi.js` maintains a compatibility cache for ordinary Material Receipts, but the Vendor Delivery Record endpoint does not write a VDR into that cache.
- `supplierPOHistory` is explicitly excluded from generic ERP-state synchronization in `erpStateSync.js`. The compatibility snapshot is not the active Vendor Delivery Record write path or list authority; the page reads the PostgreSQL PO API and does not import browser-only VDR rows.
- `workflowFiles.js` writes each document to PostgreSQL first and only then attempts an IndexedDB cache write. Its current open helper checks IndexedDB before requesting the PostgreSQL copy; this is a cache-read ordering issue, not the persistence authority.
- No automatic import of browser-stored Vendor Delivery Records is performed by this flow.

### Listing and opening

- PO list and detail data come from `GET /api/procurement/purchase-orders` and `GET /api/procurement/purchase-orders/:id`.
- Material Receipt rows are separately read from `GET /api/material-receipts`; those rows contain Receipt Number, receipt date, quantities, QC status, and receipt documents.
- The list route spreads the PO JSONB payload into each top-level API record. Before the fix, the page looked for `vendorDeliveryRecords` only under nested `payload` properties; its in-memory append could make a save appear successful, while a fresh list response could fail to display the persisted record.
- Material Receipt rows have an Open action that navigates to the receipt detail page. Vendor Delivery Record rows currently show their metadata and individual document buttons but have no record-level Open action.
- Opening an attachment uses its stored file ID. A fresh browser with no IndexedDB entry fetches the file from PostgreSQL; an existing IndexedDB entry currently takes precedence.

### Gaps identified for Stage 2/3

- The form generates a new create token on every submit and does not synchronously guard repeated submits. Thus rapid double-clicks can produce distinct tokens and duplicate VDR rows despite the backend’s same-token retry handling.
- The backend currently returns an existing row for a repeated token without checking that the retry payload matches.
- The record-list API shape and page lookup disagree, which can hide the PostgreSQL record after a refresh.
- Vendor Delivery Record rows need a record-level Open action that re-fetches the PO from PostgreSQL and displays that exact record with its associated files.
- For authoritative document opening, the PostgreSQL file API should be checked before using the IndexedDB cache; a PostgreSQL failure must not make a local file appear authoritative.

## Existing structures (no duplicate storage proposed)

- `migrations/024_purchase_orders.sql`: `purchase_orders` and `purchase_order_audit`.
- `migrations/004_file_blobs.sql`: PostgreSQL binary file storage.
- `migrations/028_material_receipts.sql`: separate Material Receipt records and audit history.
- Existing routes and APIs are sufficient; no new table, migration, or parallel API is indicated by the trace.

## Stage 2/3 implementation outcome

- The page now reads Vendor Delivery Records from the top-level PO API record (while retaining nested-shape compatibility), matching the backend PO view shape. A successful response is shown immediately; the page then refreshes from PostgreSQL.
- The form uses one idempotency token per pending save, blocks concurrent submits, and rotates the token only after a confirmed save. The server verifies retry payload identity and rejects conflicting reuse or a duplicate invoice instead of creating another record.
- Vendor Delivery Record Open now re-fetches its PO through the PostgreSQL detail API and displays the selected record with its receipt fields and document references. When the invoice matches a Material Receipt, the server snapshots its receipt number, date, received quantity, and QC status into the record without modifying that receipt. Attachments are retrieved from the PostgreSQL file API before the IndexedDB cache is refreshed; PostgreSQL read/write failures do not fall back to browser data.
- The existing Material Receipt quantity, QC, inventory, and numbering workflows are unchanged. No database structure or existing record was migrated or deleted.

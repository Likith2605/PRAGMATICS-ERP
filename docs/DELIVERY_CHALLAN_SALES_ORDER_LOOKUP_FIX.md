# Delivery Challan Sales Order Lookup Fix

## Root cause and data flow

The Delivery Challan page loads its PostgreSQL-backed challans and Sales Orders together. Because they shared one `Promise.all`, a failure to load either resource prevented both lists from updating, and the error was reported as a Delivery Challan load failure. The page also displayed every returned Sales Order without filtering it against the selected Project ID, while project metadata could prefill a Sales Order reference that was not verified against the Sales Order list.

The lookup now loads Delivery Challans and Sales Orders independently. Sales Orders are retrieved through `salesOrderApi.listSalesOrders()` from authenticated `GET /api/sales-orders`; there is no browser-storage fallback. The route requires `sales_order.view`. Its PostgreSQL query reads active rows from `sales_orders` (`deleted_at IS NULL`, ordered by `so_date` and `so_number`) and loads line items from `sales_order_items`. The API exposes the linked Project ID in `payload.soDetails.projectId`.

## Changes

- `src/pages/DeliveryChallanPage.jsx` independently loads each list, displays Sales Order loading/error/empty states, filters options by the selected Project ID, clears an incompatible selected order when the Project ID changes, and fills the form from the selected PostgreSQL Sales Order.
- `src/utils/deliveryChallanSalesOrders.js` centralizes reference extraction, project matching, cancelled/deleted-record exclusion, and selected-order form mapping. With no Project ID selected, all otherwise eligible active orders remain available.
- `server.js` publishes a Sales Orders route capability, and `scripts/dev.js` requires that capability so an old backend process is detected instead of silently returning a missing route.
- `tests/delivery-challan-sales-order-lookup.test.mjs` covers project filtering, cancelled/deleted exclusion, empty-project behavior, and form autofill. `tests/sales-orders-api.test.mjs` verifies PostgreSQL list responses include the linked Project ID and exclude soft-deleted orders.

## Verification

- Verified `ERP_TEST_DATABASE_URL` and `SELECT current_database()` resolved to the isolated `vyavastha_test` database before integration tests.
- `npm run test:sales-orders` — passed, 22 assertions.
- `npm run test:delivery-challans` — passed, 14 lookup assertions and 18 PostgreSQL integration assertions.
- `npm run build` — passed. Vite reported existing dynamic-import/chunk-size warnings.
- **Manual browser verification:** Not performed.
- **LAN verification:** Excluded from scope; not performed.

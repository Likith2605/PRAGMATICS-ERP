# Sales Department Consolidated Dashboard

## Implemented

The existing `/sales-dashboard` page now presents the six requested summary counts, globally filtered and paginated tables for Customer Enquiries, Sales Quotations, Customer Purchase Orders, Sales Orders, Delivery Challans, Customer Invoices, Recent Sales Activities, Pending Actions, and permission-filtered Quick Actions. Each table shows 10 rows per page.

Search covers project ID, customer/company, and document reference. The date range and status filters apply to the records displayed and the derived summaries/actions. Values and statuses are mapped from the existing PostgreSQL-backed service responses; no browser storage is used for business data.

Pending actions use existing workflow states:

- Quotations with `Pending` status.
- Customer POs with `Received` status.
- Sales Orders with `Ready for Dispatch` status.
- Dispatched Delivery Challans without a Customer Invoice explicitly referencing the challan in `invoiceDetails.dcRef`.

The Enquiry source exposes the generated `projectId` as its record identifier, rather than a separate enquiry-number field. The dashboard displays that existing identifier in both the Enquiry Number and Project ID columns; it does not generate another number.

## Files changed

- `src/pages/SalesDashboardPage.jsx` — consolidated dashboard, filters, source loading, table sections, action links, and permissions.
- `src/pages/sales-dashboard.css` — responsive compact tables and text-only summary layout.
- `src/utils/salesDashboard.js` — record mapping, filtering, summary, status, activity, and pending-action helpers.
- `tests/sales-dashboard-data.test.mjs` — focused mapping/filter/count/action tests and source checks.
- `docs/SALES_DEPARTMENT_CONSOLIDATED_DASHBOARD.md` — implementation and verification report.

## Navigation and permissions

- Sales Department already lands on `/sales-dashboard` through the existing role navigation. The route and other department dashboards were not changed.
- Quick Actions are shown only when the current user has the corresponding permission: `sales.enquiry`, `sales.quotation`, `sales.customer_order`, `sales_order.view`, `delivery.view`, or `invoice.view`.
- Each data source is requested only when the user has its corresponding view permission. The existing authenticated API endpoints and their server-side authorization remain in force; no new API or permission bypass was added.
- The routing test confirms that Sales Department users retain the Sales landing page and that other department dashboard routing remains unchanged.

## Backend APIs and PostgreSQL sources

No backend API, migration, table, or business workflow was changed. The dashboard reuses these authenticated list endpoints:

| Data | API | PostgreSQL source |
|---|---|---|
| Customer Enquiries | `GET /api/enquiries` | `module_records` (`storage_key = 'projectRequests'`) |
| Sales Quotations | `GET /api/quotations` | `quotations` |
| Customer Purchase Orders | `GET /api/customer-purchase-orders` | `customer_purchase_orders` and associated items |
| Sales Orders | `GET /api/sales-orders` | `sales_orders` and `sales_order_items` |
| Delivery Challans | `GET /api/delivery-challans` | `delivery_challans` and associated items |
| Customer Invoices | `GET /api/customer-invoices` | `customer_invoices` |

Financial values and document relationships are taken from the service responses and their stored payloads; the dashboard does not recalculate document totals.

## Verification

- `node tests/sales-dashboard-data.test.mjs` — passed; record mapping, project/customer/document search, inclusive date filters, status filtering, summary counts, pending action derivation, and quick-action/source checks.
- `node tests/dashboard-routing.test.mjs` — passed; Sales landing and role-specific dashboard navigation.
- `npm run build` — passed. Vite reported existing mixed dynamic/static import and large-chunk warnings; no build errors.
- Database-writing tests were not run; this dashboard change does not write database records.
- Manual browser verification: not completed. The local page opened to the ERP sign-in screen; the app returned HTTP 401 because an authenticated Sales session is required. No test records were created. LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.

## Remaining limitation

The existing list endpoints return their authorized record collections; dashboard filtering and 10-row table pagination are performed in the browser. If record volumes grow enough to make loading all records expensive, server-side filtered pagination and summary aggregation should be added to the existing APIs or a dedicated dashboard read endpoint.

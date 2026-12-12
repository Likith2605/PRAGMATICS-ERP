import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { hasAnyPermission } from '../utils/permissions.js';
import { listEnquiries } from '../services/enquiryApi.js';
import { listQuotations } from '../services/quotationApi.js';
import { getCustomerPurchaseOrders } from '../services/customerPurchaseOrderApi.js';
import { listSalesOrders } from '../services/salesOrderApi.js';
import { listDeliveryChallans } from '../services/deliveryChallanApi.js';
import { listCustomerInvoices } from '../services/customerInvoiceApi.js';
import {
  buildSalesDashboardRecords,
  filterSalesDashboardRecords,
  getSalesDashboardActivities,
  getSalesDashboardPendingActions,
  getSalesDashboardStatuses,
  getSalesDashboardSummary
} from '../utils/salesDashboard.js';
import './sales-dashboard.css';

const PAGE_SIZE = 10;

const TableSection = ({ title, columns, rows, emptyMessage, error }) => {
  const [page, setPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const visibleRows = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  useEffect(() => setPage(0), [rows]);

  return (
    <section className="content-block sales-dashboard-section">
      <h2>{title}</h2>
      {error && <p className="sales-dashboard-error" role="alert">{error}</p>}
      <div className="history-table-wrapper">
        <table className="history-table sales-table">
          <thead><tr>{columns.map((column) => <th key={column.label}>{column.label}</th>)}</tr></thead>
          <tbody>
            {visibleRows.length ? visibleRows.map((row, index) => (
              <tr key={`${row.kind || title}-${row.reference || row.activity || index}`}>
                {columns.map((column) => (
                  <td key={column.label}>{column.render ? column.render(row) : (row[column.key] || '—')}</td>
                ))}
              </tr>
            )) : <tr><td colSpan={columns.length} className="no-history-row">{error ? 'Data could not be loaded.' : emptyMessage}</td></tr>}
          </tbody>
        </table>
      </div>
      {rows.length > PAGE_SIZE && (
        <div className="sales-pagination">
          <span>Showing {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, rows.length)} of {rows.length}</span>
          <div>
            <button type="button" className="button-small button-secondary" disabled={page === 0} onClick={() => setPage((current) => current - 1)}>Previous</button>
            <button type="button" className="button-small button-secondary" disabled={page + 1 >= pageCount} onClick={() => setPage((current) => current + 1)}>Next</button>
          </div>
        </div>
      )}
    </section>
  );
};

const displayStatus = (status) => status
  ? <span className={`status-badge st-${String(status).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`}>{status}</span>
  : '—';

const SalesDashboardPage = () => {
  const navigate = useNavigate();
  const [refreshKey, setRefreshKey] = useState(0);
  const [data, setData] = useState({
    enquiries: [], quotations: [], customerPOs: [], salesOrders: [], deliveryChallans: [], customerInvoices: []
  });
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({ search: '', from: '', to: '', status: '' });

  useEffect(() => {
    let active = true;
    const sources = [
      { key: 'enquiries', permission: 'sales.enquiry', load: listEnquiries },
      { key: 'quotations', permission: 'sales.quotation', load: listQuotations },
      { key: 'customerPOs', permission: 'sales.customer_order', load: getCustomerPurchaseOrders },
      { key: 'salesOrders', permission: 'sales_order.view', load: listSalesOrders },
      { key: 'deliveryChallans', permission: 'delivery.view', load: listDeliveryChallans },
      { key: 'customerInvoices', permission: 'invoice.view', load: listCustomerInvoices }
    ];

    setLoading(true);
    Promise.all(sources.map(async ({ key, permission, load }) => {
      if (!hasAnyPermission(permission)) return { key, denied: true };
      try {
        return { key, records: await load() };
      } catch (error) {
        return { key, error: error.message || 'Unable to load records from PostgreSQL.' };
      }
    })).then((results) => {
      if (!active) return;
      const nextData = {
        enquiries: [], quotations: [], customerPOs: [], salesOrders: [], deliveryChallans: [], customerInvoices: []
      };
      const nextErrors = {};
      results.forEach((result) => {
        if (result.records) nextData[result.key] = Array.isArray(result.records) ? result.records : [];
        if (result.denied) nextErrors[result.key] = 'You do not have permission to view these records.';
        if (result.error) nextErrors[result.key] = `Could not load PostgreSQL records: ${result.error}`;
      });
      setData(nextData);
      setErrors(nextErrors);
    }).finally(() => {
      if (active) setLoading(false);
    });

    return () => { active = false; };
  }, [refreshKey]);

  const dashboardRecords = useMemo(() => buildSalesDashboardRecords(data), [data]);
  const filteredRecords = useMemo(() => Object.fromEntries(
    Object.entries(dashboardRecords).map(([key, records]) => [key, filterSalesDashboardRecords(records, filters)])
  ), [dashboardRecords, filters]);
  const summary = useMemo(() => getSalesDashboardSummary(filteredRecords), [filteredRecords]);
  const activities = useMemo(() => getSalesDashboardActivities(filteredRecords), [filteredRecords]);
  const pendingActions = useMemo(() => getSalesDashboardPendingActions(filteredRecords), [filteredRecords]);
  const statuses = useMemo(() => getSalesDashboardStatuses(dashboardRecords), [dashboardRecords]);

  const openRecord = (record) => navigate(record.path, { state: record.state });
  const setFilter = (key, value) => setFilters((current) => ({ ...current, [key]: value }));

  const quickActions = [
    { label: 'Create Customer Enquiry', path: '/project-request/new', permission: 'sales.enquiry' },
    { label: 'Create Quotation', path: '/quotation', permission: 'sales.quotation' },
    { label: 'Customer Purchase Order', path: '/customer-purchase-order', permission: 'sales.customer_order' },
    { label: 'Create Sales Order', path: '/sales-order', permission: 'sales_order.view' },
    { label: 'Create Delivery Challan', path: '/delivery-challan', permission: 'delivery.view' },
    { label: 'Create Customer Invoice', path: '/customer-invoice', permission: 'invoice.view' }
  ].filter((action) => hasAnyPermission(action.permission));

  const actionColumn = { label: 'Action', render: (row) => (
    <button type="button" className="button-small button-secondary" onClick={() => openRecord(row)}>Open</button>
  ) };

  const activityColumns = [
    { label: 'Activity', key: 'kind' },
    { label: 'Reference Number', key: 'reference' },
    { label: 'Project ID', key: 'projectId' },
    { label: 'Customer', key: 'customer' },
    { label: 'Date', key: 'date' },
    { label: 'Current Status', render: (row) => displayStatus(row.status) },
    actionColumn
  ];

  const pendingColumns = [
    { label: 'Activity', key: 'kind' },
    { label: 'Reference Number', key: 'reference' },
    { label: 'Project ID', key: 'projectId' },
    { label: 'Customer', key: 'customer' },
    { label: 'Date', key: 'date' },
    { label: 'Current Status', render: (row) => displayStatus(row.status) },
    { label: 'Action', render: (row) => (
      <button type="button" className="button-small button-secondary" onClick={() => openRecord(row)}>{row.actionLabel}</button>
    ) }
  ];

  const summaryItems = [
    ['Total Customer Enquiries', summary.enquiries],
    ['Pending Quotations', summary.pendingQuotations],
    ['Customer POs Received', summary.customerPOs],
    ['Total Sales Orders', summary.salesOrders],
    ['Pending Dispatch', summary.pendingDispatch],
    ['Pending Invoices', summary.pendingInvoices]
  ];

  return (
    <div className="page-section sales-dashboard">
      <div className="page-header sales-dashboard-header">
        <div><h1>Sales Dashboard</h1><p className="page-description">Monitor the complete Sales workflow from enquiry through customer invoice.</p></div>
        <button type="button" className="button-secondary sales-refresh" onClick={() => setRefreshKey((key) => key + 1)}>Refresh</button>
      </div>

      <section className="content-block sales-dashboard-filters" aria-label="Dashboard filters">
        <label>Search by project, customer or document
          <input type="search" value={filters.search} onChange={(event) => setFilter('search', event.target.value)} placeholder="Project ID, customer, reference..." />
        </label>
        <label>From date
          <input type="date" value={filters.from} onChange={(event) => setFilter('from', event.target.value)} />
        </label>
        <label>To date
          <input type="date" value={filters.to} onChange={(event) => setFilter('to', event.target.value)} />
        </label>
        <label>Status
          <select value={filters.status} onChange={(event) => setFilter('status', event.target.value)}>
            <option value="">All statuses</option>
            {statuses.map((status) => <option key={status} value={status}>{status}</option>)}
          </select>
        </label>
      </section>

      {loading && <div role="status" className="content-block">Loading dashboard data from PostgreSQL...</div>}

      <section className="content-block sales-dashboard-summary" aria-labelledby="sales-dashboard-summary">
        <h2 id="sales-dashboard-summary">Sales Summary</h2>
        <div className="sales-summary-grid">
          {summaryItems.map(([label, count]) => <div className="sales-summary-item" key={label}><span>{label}</span><strong>{count.toLocaleString('en-IN')}</strong></div>)}
        </div>
      </section>

      <TableSection title="Customer Enquiries" columns={[
        { label: 'Enquiry Number', key: 'reference' },
        { label: 'Project ID', key: 'projectId' },
        { label: 'Customer / Company', key: 'customer' },
        { label: 'Enquiry Date', key: 'date' },
        { label: 'Status', render: (row) => displayStatus(row.status) },
        actionColumn
      ]} rows={filteredRecords.enquiries} emptyMessage="No customer enquiries found." error={errors.enquiries} />

      <TableSection title="Sales Quotations" columns={[
        { label: 'Quotation Reference', key: 'reference' },
        { label: 'Project ID', key: 'projectId' },
        { label: 'Customer / Company', key: 'customer' },
        { label: 'Quotation Date', key: 'date' },
        { label: 'Quotation Value', key: 'amount' },
        { label: 'Status', render: (row) => displayStatus(row.status) },
        actionColumn
      ]} rows={filteredRecords.quotations} emptyMessage="No sales quotations found." error={errors.quotations} />

      <TableSection title="Customer Purchase Orders" columns={[
        { label: 'Customer PO Number', key: 'reference' },
        { label: 'Project ID', key: 'projectId' },
        { label: 'Customer / Company', key: 'customer' },
        { label: 'PO Date', key: 'date' },
        { label: 'PO Value', key: 'amount' },
        { label: 'Status', render: (row) => displayStatus(row.status) },
        actionColumn
      ]} rows={filteredRecords.customerPOs} emptyMessage="No customer purchase orders found." error={errors.customerPOs} />

      <TableSection title="Sales Orders" columns={[
        { label: 'Sales Order Number', key: 'reference' },
        { label: 'Project ID', key: 'projectId' },
        { label: 'Customer / Company', key: 'customer' },
        { label: 'Customer PO Number', render: (row) => row.payload.soDetails?.customerPoNumber || '—' },
        { label: 'Quotation Reference', render: (row) => row.payload.soDetails?.quotationRef || '—' },
        { label: 'Order Date', key: 'date' },
        { label: 'Order Value', key: 'amount' },
        { label: 'Status', render: (row) => displayStatus(row.status) },
        actionColumn
      ]} rows={filteredRecords.salesOrders} emptyMessage="No sales orders found." error={errors.salesOrders} />

      <TableSection title="Delivery Challans" columns={[
        { label: 'Delivery Challan Number', key: 'reference' },
        { label: 'Project ID', key: 'projectId' },
        { label: 'Customer / Company', key: 'customer' },
        { label: 'Dispatch Date', key: 'date' },
        { label: 'Status', render: (row) => displayStatus(row.status) },
        actionColumn
      ]} rows={filteredRecords.deliveryChallans} emptyMessage="No delivery challans found." error={errors.deliveryChallans} />

      <TableSection title="Customer Invoices" columns={[
        { label: 'Invoice Number', key: 'reference' },
        { label: 'Project ID', key: 'projectId' },
        { label: 'Customer / Company', key: 'customer' },
        { label: 'Invoice Date', key: 'date' },
        { label: 'Total Value', key: 'amount' },
        { label: 'Status', render: (row) => displayStatus(row.status) },
        actionColumn
      ]} rows={filteredRecords.customerInvoices} emptyMessage="No customer invoices found." error={errors.customerInvoices} />

      <TableSection title="Recent Sales Activities" columns={activityColumns} rows={activities} emptyMessage="No sales activities found." />
      <TableSection title="Pending Actions" columns={pendingColumns} rows={pendingActions} emptyMessage="No pending Sales actions." />

      {quickActions.length > 0 && (
        <section className="content-block sales-dashboard-quick-actions">
          <h2>Quick Actions</h2>
          <div className="sales-quick-action-list">
            {quickActions.map((action) => <button key={action.label} type="button" className="button-secondary" onClick={() => navigate(action.path)}>{action.label}</button>)}
          </div>
        </section>
      )}
    </div>
  );
};

export default SalesDashboardPage;

import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ClipboardCheck,
  FilePlus2,
  FileText,
  ReceiptText,
  Truck
} from 'lucide-react';
import { hasAnyPermission } from '../utils/permissions.js';
import { listEnquiries } from '../services/enquiryApi.js';
import { listQuotations } from '../services/quotationApi.js';
import { getCustomerPurchaseOrders } from '../services/customerPurchaseOrderApi.js';
import { listSalesOrders } from '../services/salesOrderApi.js';
import { listDeliveryChallanReferences } from '../services/deliveryChallanApi.js';
import { listCustomerInvoices } from '../services/customerInvoiceApi.js';
import {
  buildSalesDashboardRecords,
  getSalesDashboardActivities,
  getSalesDashboardPendingActions
} from '../utils/salesDashboard.js';
import './sales-dashboard.css';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';

const displayStatus = (status) => status
  ? <span className={`status-badge st-${String(status).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`}>{status}</span>
  : '—';

const formatDate = (value) => {
  const text = String(value || '').trim();
  if (!text) return '—';
  const day = text.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? `${day.slice(8, 10)}-${day.slice(5, 7)}-${day.slice(0, 4)}` : text;
};

const KPI_STAGES = [
  { key: 'enquiries', label: 'Customer Enquiries', path: '/project-request', icon: FilePlus2 },
  { key: 'quotations', label: 'Sales Quotations', path: '/quotation', icon: FileText },
  { key: 'customerPOs', label: 'Customer Purchase Orders', path: '/customer-purchase-order', icon: ReceiptText },
  { key: 'salesOrders', label: 'Sales Orders', path: '/sales-order', icon: ClipboardCheck },
  { key: 'deliveryChallans', label: 'Delivery Challans', path: '/store/regular/delivery-challans', icon: Truck },
  { key: 'customerInvoices', label: 'Customer Invoices', path: '/customer-invoice', icon: ReceiptText }
];

const SalesDashboardPage = () => {
  const navigate = useNavigate();
  const [refreshKey, setRefreshKey] = useState(0);
  const [data, setData] = useState({
    enquiries: [], quotations: [], customerPOs: [], salesOrders: [], deliveryChallans: [], customerInvoices: []
  });
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const sources = [
      { key: 'enquiries', permission: 'sales.enquiry', load: listEnquiries },
      { key: 'quotations', permission: 'sales.quotation', load: listQuotations },
      { key: 'customerPOs', permission: 'sales.customer_order', load: getCustomerPurchaseOrders },
      { key: 'salesOrders', permission: 'sales_order.view', load: listSalesOrders },
      { key: 'deliveryChallans', permission: 'delivery.status.view', load: listDeliveryChallanReferences },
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

  useEffect(() => {
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') setRefreshKey((key) => key + 1);
    };
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, []);

  const dashboardRecords = useMemo(() => buildSalesDashboardRecords(data), [data]);
  const activities = useMemo(() => getSalesDashboardActivities(dashboardRecords).slice(0, 5), [dashboardRecords]);
  const pendingActions = useMemo(() => getSalesDashboardPendingActions(dashboardRecords).slice(0, 4), [dashboardRecords]);
  const errorMessages = Object.values(errors);

  const openRecord = (record) => {
    if (record?.path) navigate(record.path, { state: record.state });
  };

  return (
    <div className="page-section sales-dashboard">
      <div className="page-header sales-dashboard-header">
        <div>
          <h1>Sales Dashboard</h1>
          <p className="page-description">Live Sales workflow from customer enquiry through customer invoice.</p>
        </div>
        <button type="button" className="button-secondary sales-refresh" disabled={loading} onClick={() => setRefreshKey((key) => key + 1)}>
          {(loading) && <ButtonLoader dark />}{loading ? 'Refreshing' : 'Refresh'}
        </button>
      </div>

      {errorMessages.length > 0 && (
        <div className="sales-dashboard-notice" role="alert">
          <strong>Some Sales data could not be loaded.</strong>
          <span>{errorMessages.join(' ')}</span>
        </div>
      )}

      <section className="sales-summary-grid sales-kpi-grid" aria-label="Sales workflow stages">
        {KPI_STAGES.map((stage, index) => {
          const Icon = stage.icon;
          const count = dashboardRecords[stage.key]?.length || 0;
          return (
            <Link
              key={stage.key}
              to={stage.path}
              className={`sales-summary-item sales-kpi-card sales-kpi-card-${index + 1}`}
              title={`Open ${stage.label}`}
            >
              <span className="sales-kpi-icon" aria-hidden="true"><Icon size={17} strokeWidth={1.9} /></span>
              <span className="sales-kpi-copy">
                <span className="sales-kpi-label">{stage.label}</span>
                <strong>{loading ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : count.toLocaleString('en-IN')}</strong>
              </span>
            </Link>
          );
        })}
      </section>

      <div className="sales-dashboard-columns">
        <section className="content-block sales-dashboard-panel" aria-labelledby="sales-pending-actions">
          <div className="sales-panel-head">
            <div>
              <h2 id="sales-pending-actions">Pending Actions</h2>
              <p>Records that need a follow-up, approval, dispatch or invoice.</p>
            </div>
            <span className="sales-panel-count">{pendingActions.length}</span>
          </div>
          {pendingActions.length === 0 ? (
            <p className="sales-panel-empty">{loading ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : 'No pending Sales actions.'}</p>
          ) : (
            <div className="history-table-wrapper sales-compact-table">
              <table className="history-table sales-table">
                <thead>
                  <tr><th>Reference</th><th>Customer</th><th>Status</th><th>Action</th></tr>
                </thead>
                <tbody>
                  {pendingActions.map((row, index) => (
                    <tr key={`${row.kind}-${row.reference}-${index}`}>
                      <td>
                        <strong>{row.reference || '—'}</strong>
                        <span className="sales-row-meta">{row.kind}</span>
                      </td>
                      <td>{row.customer || '—'}</td>
                      <td>{displayStatus(row.status)}</td>
                      <td>
                        <button type="button" className="button-small button-secondary" onClick={() => openRecord(row)}>
                          {row.actionLabel || 'Open'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="content-block sales-dashboard-panel" aria-labelledby="sales-recent-activity">
          <div className="sales-panel-head">
            <div>
              <h2 id="sales-recent-activity">Recent Sales Activity</h2>
              <p>Latest five Sales records across all workflow stages.</p>
            </div>
            <Link className="sales-view-all" to="/project-request">View All</Link>
          </div>
          {activities.length === 0 ? (
            <p className="sales-panel-empty">{loading ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : 'No Sales activity found.'}</p>
          ) : (
            <div className="history-table-wrapper sales-compact-table">
              <table className="history-table sales-table">
                <thead>
                  <tr><th>Activity</th><th>Reference</th><th>Customer</th><th>Date</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {activities.map((row, index) => (
                    <tr key={`${row.kind}-${row.reference}-${index}`}>
                      <td>{row.kind || '—'}</td>
                      <td><strong>{row.reference || '—'}</strong></td>
                      <td>{row.customer || '—'}</td>
                      <td>{formatDate(row.date)}</td>
                      <td>{displayStatus(row.status)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};

export default SalesDashboardPage;

import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity, ArrowLeftRight, Boxes, ClipboardCheck,
  FileText, ReceiptText, ShoppingCart, Truck, Trash2
} from 'lucide-react';
import { getCurrentDepartment, hasPermission, isAdmin } from '../utils/permissions.js';
import DashboardSkeleton from '../components/loading/DashboardSkeleton.jsx';
import TableSkeleton from '../components/loading/TableSkeleton.jsx';
import { INDENT_STATUS } from '../utils/workflowService.js';
import { convertToINR } from '../utils/currency.js';
import { invReceivableINR } from '../utils/invoiceValues.js';
import { deleteProcurementRecord, listProcurementRecords, listSupplierInvoicesApi } from '../services/procurementIntakeApi.js';
import { listQuotations } from '../services/quotationApi.js';
import { getCustomerPurchaseOrders } from '../services/customerPurchaseOrderApi.js';
import { listSalesOrders } from '../services/salesOrderApi.js';
import { listDeliveryChallans } from '../services/deliveryChallanApi.js';
import { listCustomerInvoices } from '../services/customerInvoiceApi.js';
import { listInventoryItems } from '../services/inventoryApi.js';
import { listDebitNotesAwaitingAdminApproval } from '../services/debitNoteApi.js';
import './dashboard.css';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const payloadINR = (payload) => {
  const grandTotal = Number(payload?.totals?.grandTotal) || 0;
  const stored = Number(payload?.amountINR);
  if (Number.isFinite(stored) && stored > 0) return stored;
  const currency = payload?.invoiceDetails?.currency || payload?.quotationDetails?.currency || payload?.soDetails?.currency || payload?.poDetails?.currency || 'INR';
  if (currency === 'INR') return grandTotal;
  const rate = payload?.invoiceDetails?.exchangeRate ?? payload?.quotationDetails?.exchangeRate ?? payload?.soDetails?.exchangeRate ?? payload?.poDetails?.exchangeRate;
  return convertToINR(grandTotal, currency, rate);
};

const formatINR = (amount) => `\u20B9 ${Number(amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const formatINRAmount = (amount) => `\u20B9${Number(amount).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const vendorQuotationAmount = (quotation) => {
  const q = quotation || {};
  const candidates = [q.totalWithTax, q.grandTotal, q.totals?.grandTotal];
  for (const value of candidates) {
    if (value === '' || value == null) continue;
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  const totalAmount = Number(q.totalAmount);
  const taxAmount = Number(q.taxAmount);
  if (Number.isFinite(totalAmount) && Number.isFinite(taxAmount) && q.totalAmount != null && q.taxAmount != null) {
    return totalAmount + taxAmount;
  }
  if (Number.isFinite(totalAmount) && q.totalAmount != null && q.totalWithTax == null && q.taxAmount == null && q.grandTotal == null) {
    // Older/incomplete records: only show pre-tax total when no tax-inclusive total exists.
    return totalAmount;
  }
  return null;
};
const debitNoteApprovalSummary = (note) => {
  const items = Array.isArray(note?.items) ? note.items : [];
  return {
    materials: items.map((item) => {
      const name = item.materialName || item.materialCode || 'Material';
      const quantity = Number(item.debitQty) || 0;
      return `${name} (${quantity.toLocaleString('en-IN')})`;
    }).join(', ') || '—',
    quantity: items.reduce((total, item) => total + (Number(item.debitQty) || 0), 0)
  };
};

const DashboardMetric = ({ icon: Icon, label, value, note, tone = 'default', onClick }) => {
  const handleKeyDown = (event) => {
    if (!onClick || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    onClick();
  };
  return (
    <div className={`dashboard-metric dashboard-metric--${tone}${onClick ? ' is-clickable' : ''}`} role={onClick ? 'button' : undefined} tabIndex={onClick ? 0 : undefined} onClick={onClick} onKeyDown={handleKeyDown}>
      <div className="dashboard-metric-top"><span className="dashboard-metric-label">{label}</span><Icon size={17} strokeWidth={1.75} aria-hidden="true" /></div>
      <div className="dashboard-metric-value">{value}</div>
      <div className="dashboard-metric-note">{note}</div>
    </div>
  );
};

const InvoiceMonthlySummary = ({ invoices }) => {
  const now = new Date();
  const months = Array.from({ length: 6 }, (_, index) => new Date(now.getFullYear(), now.getMonth() - 5 + index, 1));
  const values = new Map(months.map((month) => [`${month.getFullYear()}-${month.getMonth()}`, { amount: 0, count: 0 }]));
  invoices.forEach((invoice) => {
    const rawDate = invoice.date || invoice.payload?.invoiceDetails?.invoiceDate;
    if (!rawDate) return;
    const date = new Date(`${rawDate}T00:00:00`);
    if (!Number.isFinite(date.getTime())) return;
    const key = `${date.getFullYear()}-${date.getMonth()}`;
    const month = values.get(key);
    if (month) {
      month.amount += payloadINR(invoice.payload);
      month.count += 1;
    }
  });
  const data = months.map((month) => ({
    label: month.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }),
    amount: values.get(`${month.getFullYear()}-${month.getMonth()}`).amount,
    count: values.get(`${month.getFullYear()}-${month.getMonth()}`).count
  }));
  const hasData = data.some((item) => item.count > 0);

  return (
    <section className="content-block dashboard-monthly-summary" aria-labelledby="dashboard-monthly-summary-title">
      <div className="block-header dashboard-monthly-header">
        <div><h2 id="dashboard-monthly-summary-title">Invoiced sales by month</h2><p>Recorded invoices for the last six months</p></div>
      </div>
      {hasData ? (
        <div className="history-table-wrapper"><table className="history-table dashboard-monthly-table">
          <thead><tr><th>Month</th><th>Invoices</th><th>Total invoiced</th></tr></thead>
          <tbody>{data.map((month) => <tr key={month.label}><td>{month.label}</td><td>{month.count}</td><td>{formatINR(month.amount)}</td></tr>)}</tbody>
        </table></div>
      ) : <p className="dashboard-monthly-empty">No invoice records in this period</p>}
    </section>
  );
};

/* The Inventory API returns normalized PostgreSQL rows; map them to the field
 * names used by the existing dashboard calculations. */
const mapInventoryItem = (row) => ({
  id: row.item_code,
  itemCode: row.item_code,
  itemName: row.material_name,
  materialName: row.material_name,
  currentQty: Number(row.current_qty) || 0,
  unitCost: Number(row.unit_price) || 0,
  minReorderLevel: Number(row.reorder_level) || 0,
  category: row.category,
  unit: row.unit
});

const DashboardPage = () => {
  const navigate = useNavigate();
  const [showActiveQuotations, setShowActiveQuotations] = useState(false);

  const [quotations, setQuotations] = useState([]);
  const [customerPOs, setCustomerPOs] = useState([]);
  const [salesOrders, setSalesOrders] = useState([]);
  const [inventoryItems, setInventoryItems] = useState([]);
  const [supplierInvoices, setSupplierInvoices] = useState([]);
  const [deliveryChallans, setDeliveryChallans] = useState([]);
  const [customerInvoices, setCustomerInvoices] = useState([]);
  const [purchaseIndents, setPurchaseIndents] = useState([]);
  const [pendingVendorQuotations, setPendingVendorQuotations] = useState([]);
  const [pendingVendorQuotationsLoading, setPendingVendorQuotationsLoading] = useState(true);
  const [pendingVendorQuotationsError, setPendingVendorQuotationsError] = useState('');
  const [pendingDebitNotes, setPendingDebitNotes] = useState([]);
  const [pendingDebitNotesLoading, setPendingDebitNotesLoading] = useState(true);
  const [pendingDebitNotesError, setPendingDebitNotesError] = useState('');
  const [dashboardError, setDashboardError] = useState('');
  const [dashboardLoading, setDashboardLoading] = useState(true);
  const canApproveVendorQuotations = isAdmin();
  const canApproveDebitNotes = getCurrentDepartment() === 'Admin' && hasPermission('debitnote.admin_approve');

  useEffect(() => {
    if (!canApproveVendorQuotations) return undefined;
    let active = true;
    const refresh = async () => {
      try {
        const rows = await listProcurementRecords('vendorQuotation');
        if (active) {
          setPendingVendorQuotations(rows.filter((quotation) => quotation.status === 'Received'));
          setPendingVendorQuotationsError('');
        }
      } catch (error) {
        if (active) setPendingVendorQuotationsError(error?.message || 'Vendor Quotation approvals could not be loaded from PostgreSQL.');
      } finally {
        if (active) setPendingVendorQuotationsLoading(false);
      }
    };
    void refresh();
    const interval = window.setInterval(() => { void refresh(); }, 30000);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [canApproveVendorQuotations]);

  useEffect(() => {
    if (!canApproveDebitNotes) return undefined;
    let active = true;
    const refresh = async () => {
      try {
        const rows = await listDebitNotesAwaitingAdminApproval();
        if (active) {
          setPendingDebitNotes(rows);
          setPendingDebitNotesError('');
        }
      } catch (error) {
        if (active) setPendingDebitNotesError(error?.message || 'Debit Note approvals could not be loaded from PostgreSQL.');
      } finally {
        if (active) setPendingDebitNotesLoading(false);
      }
    };
    void refresh();
    const interval = window.setInterval(() => { void refresh(); }, 30000);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [canApproveDebitNotes]);

  // Keep the dashboard hidden until every authoritative source has loaded.
  useEffect(() => {
    let active = true;
    const load = async () => {
      setDashboardLoading(true);
      setDashboardError('');
      try {
        const [
          qList, poList, soList, dcList, invList, invRows,
          indents, supplierInvoices
        ] = await Promise.all([
          listQuotations(),
          getCustomerPurchaseOrders(),
          listSalesOrders(),
          listDeliveryChallans(),
          listCustomerInvoices(),
          listInventoryItems(),
          listProcurementRecords('purchaseIndent'),
          listSupplierInvoicesApi()
        ]);
        if (!active) return;
        setQuotations(qList);
        setCustomerPOs(poList);
        setSalesOrders(soList);
        setDeliveryChallans(dcList);
        setCustomerInvoices(invList);
        setInventoryItems(invRows.map(mapInventoryItem));
        setPurchaseIndents(indents);
        setSupplierInvoices(supplierInvoices);
      } catch (error) {
        if (active) setDashboardError(error?.message || 'Dashboard data could not be loaded from PostgreSQL.');
      } finally {
        if (active) setDashboardLoading(false);
      }
    };
    load();
    return () => { active = false; };
  }, []);

  // Aggregated Financial & Operational KPIs
  const kpis = useMemo(() => {
    // 1. Sales & Invoicing
    let totalInvoicedRevenue = 0;
    let customerPendingDues = 0;
    customerInvoices.forEach((inv) => {
      const total = payloadINR(inv.payload);
      totalInvoicedRevenue += total;
      customerPendingDues += invReceivableINR(inv);
    });

    // 2. Active Quotations Value
    let activeQuotationValue = 0;
    quotations.forEach((q) => {
      activeQuotationValue += payloadINR(q.payload);
    });

    // 3. Sales Orders in Progress
    const inProgressOrders = salesOrders.filter((s) => s.status !== 'Closed').length;

    // 4. Inventory Assets & Reorder alerts
    let totalInventoryValue = 0;
    let lowStockCount = 0;
    inventoryItems.forEach((it) => {
      const cur = Number(it.currentQty) || 0;
      const cost = Number(it.unitCost) || 0;
      const minLvl = Number(it.minReorderLevel) || 0;
      totalInventoryValue += cur * cost;
      if (cur <= minLvl) lowStockCount++;
    });

    // 5. Procurement & Accounts Payable
    let totalPurchases = 0;
    let accountsPayable = 0;
    supplierInvoices.forEach((sinv) => {
      const total = Number(sinv.payload?.totals?.grandTotal) || 0;
      const paid = Number(sinv.payload?.invoiceDetails?.amountPaid) || (sinv.status === 'Paid' ? total : 0);
      totalPurchases += total;
      if (sinv.status !== 'Paid') {
        accountsPayable += Math.max(0, total - paid);
      }
    });

    return {
      totalInvoicedRevenue,
      customerPendingDues,
      activeQuotationValue,
      totalQuotations: quotations.length,
      inProgressOrders,
      totalSalesOrders: salesOrders.length,
      totalInventoryValue,
      lowStockCount,
      totalPurchases,
      accountsPayable,
      totalDispatches: deliveryChallans.length
    };
  }, [quotations, customerInvoices, salesOrders, inventoryItems, supplierInvoices, deliveryChallans]);

  // Recent Activity Pipeline (Latest 5 quotations / orders)
  const recentOrders = useMemo(() => {
    const list = [];
    salesOrders.forEach((so) => {
      list.push({
        type: 'Sales Order',
        reference: so.reference,
        party: so.company,
        date: so.date,
        amount: so.total,
        status: so.status,
        path: '/sales-order'
      });
    });
    quotations.forEach((q) => {
      list.push({
        type: 'Quotation',
        reference: q.reference,
        party: q.company,
        date: q.date,
        amount: q.total,
        status: q.balanceStatus || 'Active',
        path: '/quotation'
      });
    });
    return list.slice(0, 6);
  }, [salesOrders, quotations]);

  // Purchase Indents shared by Store that still need the Admin's approval.
  const canApproveIndent = hasPermission('indent.admin_approve');
  const canDeleteIndent = hasPermission('*');
  const indentsAwaitingApproval = useMemo(() => {
    const list = Array.isArray(purchaseIndents) ? purchaseIndents : [];
    return list.filter(
      (i) =>
        i.sourceType !== 'storeDirect' &&
        !i.adminApprovedAt &&
        [
          INDENT_STATUS.SUBMITTED,
          INDENT_STATUS.UNDER_REVIEW,
          INDENT_STATUS.AWAITING_PRODUCTION,
          INDENT_STATUS.PENDING_PURCHASE_ENQUIRY
        ].includes(i.status)
    );
  }, [purchaseIndents]);

  return (
    <div className="page-section dashboard-page">
      <div className="page-header dashboard-page-header"><div><h1>Executive Dashboard</h1></div></div>
      {dashboardLoading ? <DashboardSkeleton kpis={8} columns={6} rows={5} tables={2} />
        : dashboardError ? <div role="alert" className="form-error">Dashboard data could not be loaded from PostgreSQL: {dashboardError}</div>
          : <>
      <section className="dashboard-metric-section" aria-labelledby="dashboard-financial-title">
        <div className="dashboard-section-heading"><div><h2 id="dashboard-financial-title">Financial and order position</h2><p>Current totals across recorded transactions</p></div></div>
        <div className="dashboard-metric-grid">
          <DashboardMetric icon={ReceiptText} label="Invoiced sales" value={formatINR(kpis.totalInvoicedRevenue)} note={`${customerInvoices.length} tax invoices billed`} tone="sales-blue" />
          <DashboardMetric icon={ArrowLeftRight} label="Accounts receivable" value={formatINR(kpis.customerPendingDues)} note="Unsettled customer payments" tone="receivable-amber" />
          <DashboardMetric icon={ClipboardCheck} label="Orders in progress" value={`${kpis.inProgressOrders} orders`} note={`${kpis.totalSalesOrders} total confirmed orders`} tone="orders-purple" />
          <DashboardMetric icon={Boxes} label="Inventory valuation" value={formatINR(kpis.totalInventoryValue)} note={`${inventoryItems.length} materials and assemblies`} tone="inventory-teal" />
          <DashboardMetric icon={FileText} label="Quotation pipeline" value={formatINR(kpis.activeQuotationValue)} note={`${kpis.totalQuotations} active quotations`} tone="quotation-violet" onClick={() => setShowActiveQuotations((value) => !value)} />
          <DashboardMetric icon={ShoppingCart} label="Accounts payable" value={formatINR(kpis.accountsPayable)} note="Due to material suppliers" tone="payable-rose" />
          <DashboardMetric icon={Activity} label="Low stock alerts" value={`${kpis.lowStockCount} items`} note="Below safety reorder level" tone="stock-orange" onClick={() => navigate('/inventory')} />
          <DashboardMetric icon={Truck} label="Completed dispatches" value={`${kpis.totalDispatches} shipments`} note="Delivery challans issued" tone="dispatch-green" />
        </div>
      </section>

      {canApproveIndent && <section className="content-block dashboard-approval" aria-labelledby="dashboard-approval-title">
        <div className="block-header dashboard-section-header"><div className="dashboard-section-title"><ClipboardCheck size={18} strokeWidth={1.75} aria-hidden="true" /><h2 id="dashboard-approval-title">Purchase indents awaiting approval</h2></div><span className="dashboard-count">{indentsAwaitingApproval.length} pending</span></div>
        {indentsAwaitingApproval.length === 0 ? <p className="dashboard-empty">No purchase indents are waiting for your approval.</p> : <div className="history-table-wrapper"><table className="history-table">
          <thead><tr><th>Indent no</th><th>Date</th><th>Sales order</th><th>Project ID</th><th>Customer</th><th>Materials</th><th>Shared by</th><th>Action</th></tr></thead>
          <tbody>{indentsAwaitingApproval.map((indent) => <tr key={indent.indentNumber}><td><strong>{indent.indentNumber}</strong></td><td>{indent.indentDate || '—'}</td><td>{indent.soNumber || '—'}</td><td>{indent.projectId || '—'}</td><td>{indent.customer || '—'}</td><td>{(indent.items || []).length}</td><td>{indent.createdBy || '—'}{indent.createdByDept ? ` (${indent.createdByDept})` : ''}</td><td><div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}><button className="button-primary button-small" onClick={() => navigate('/purchase-indents', { state: { openIndent: indent.indentNumber } })}>Open &amp; approve</button>{canDeleteIndent && <DeleteIconButton className="button-secondary button-small button-delete" onClick={async () => {
            if (!window.confirm(`Delete Purchase Indent ${indent.indentNumber}? This cannot be undone.`)) return;
            try {
              const reason = window.prompt(`Reason for deleting ${indent.indentNumber}?`);
              if (!reason?.trim()) return;
              await deleteProcurementRecord('purchaseIndent', indent.indentNumber, indent.version, reason);
              setPurchaseIndents((current) => current.filter((record) => String(record.indentNumber) !== String(indent.indentNumber)));
            } catch (error) {
              window.alert(error?.message || 'Unable to delete this Purchase Indent.');
            }
          }} />}</div></td></tr>)}</tbody>
        </table></div>}
      </section>}

      {canApproveVendorQuotations && <section className="content-block dashboard-approval" aria-labelledby="dashboard-vendor-quotation-approval-title">
        <div className="block-header dashboard-section-header"><div className="dashboard-section-title"><ClipboardCheck size={18} strokeWidth={1.75} aria-hidden="true" /><h2 id="dashboard-vendor-quotation-approval-title">Vendor Quotations Awaiting Approval</h2></div><span className="dashboard-count">{pendingVendorQuotations.length} pending</span></div>
        {pendingVendorQuotationsError ? <p className="form-error" role="alert">{pendingVendorQuotationsError}</p>
          : pendingVendorQuotationsLoading ? <TableSkeleton columns={9} rows={3} />
            : pendingVendorQuotations.length === 0 ? <p className="dashboard-empty">No vendor quotations are waiting for your approval.</p>
              : <div className="history-table-wrapper"><table className="history-table">
                <thead><tr><th>Vendor Quotation</th><th>Vendor</th><th style={{ textAlign: 'right' }}>Quotation Amount</th><th>Vendor Enquiry</th><th>Purchase Indent</th><th>Submission Date</th><th>Submitted By</th><th>Approval Status</th><th>Action</th></tr></thead>
                <tbody>{pendingVendorQuotations.map((quotation) => {
                  const amount = vendorQuotationAmount(quotation);
                  return <tr key={quotation.quotationNumber}>
                    <td><strong>{quotation.quotationNumber}</strong></td>
                    <td>{quotation.vendorName || '?'}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{amount == null ? '?' : formatINRAmount(amount)}</td>
                    <td>{quotation.enquiryNumber || '?'}</td>
                    <td>{quotation.indentNumber || '?'}</td>
                    <td>{String(quotation.submittedAt || quotation.createdAt || '').slice(0, 10) || '?'}</td>
                    <td>{quotation.createdBy || '?'}</td>
                    <td>Awaiting Admin approval</td>
                    <td><button className="button-primary button-small" onClick={() => navigate(`/vendor-quotations/review/${encodeURIComponent(quotation.quotationNumber)}`)}>View / Review</button></td>
                  </tr>;
                })}</tbody>
              </table></div>}
      </section>}

      {canApproveDebitNotes && <section className="content-block dashboard-approval" aria-labelledby="dashboard-debit-note-approval-title">
        <div className="block-header dashboard-section-header"><div className="dashboard-section-title"><ClipboardCheck size={18} strokeWidth={1.75} aria-hidden="true" /><h2 id="dashboard-debit-note-approval-title">Debit Notes Awaiting Approval</h2></div><span className="dashboard-count">{pendingDebitNotesLoading ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : pendingDebitNotesError ? 'Unavailable' : `${pendingDebitNotes.length} pending`}</span></div>
        {pendingDebitNotesError ? <p className="form-error" role="alert">{pendingDebitNotesError}</p>
          : pendingDebitNotesLoading ? <TableSkeleton columns={11} rows={3} />
            : pendingDebitNotes.length === 0 ? <p className="dashboard-empty">No Debit Notes are waiting for your approval.</p>
              : <div className="history-table-wrapper"><table className="history-table dashboard-debit-notes-table">
                <thead><tr><th>Debit Note</th><th>Date</th><th>Vendor</th><th>Supplier Invoice</th><th>Purchase Order</th><th>Quality Check</th><th>Rejected Material</th><th>Rejected Qty</th><th>Amount</th><th>Status</th><th>Action</th></tr></thead>
                <tbody>{pendingDebitNotes.map((note) => {
                  const summary = debitNoteApprovalSummary(note);
                  return <tr key={note.debitNoteNumber}>
                    <td><strong>{note.debitNoteNumber}</strong></td>
                    <td>{String(note.debitNoteDate || '').slice(0, 10) || '—'}</td>
                    <td>{note.vendor || note.vendorName || '—'}</td>
                    <td>{note.invoiceNumber || '—'}</td>
                    <td>{note.poNumber || '—'}</td>
                    <td>{note.qcNumber || '—'}</td>
                    <td>{summary.materials}</td>
                    <td>{summary.quantity.toLocaleString('en-IN')}</td>
                    <td>{formatINR(note.grandTotal)}</td>
                    <td><span className="status-badge st-admin-approval">{note.status}</span></td>
                    <td><button className="button-primary button-small" onClick={() => navigate('/debit-notes', { state: { openDebitNote: note.debitNoteNumber } })}>View Debit Note</button></td>
                  </tr>;
                })}</tbody>
              </table></div>}
      </section>}

      <InvoiceMonthlySummary invoices={customerInvoices} />

      {showActiveQuotations && <section className="content-block dashboard-active-quotations" aria-labelledby="dashboard-quotations-title">
        <div className="block-header dashboard-section-header"><div className="dashboard-section-title"><FileText size={18} strokeWidth={1.75} aria-hidden="true" /><h2 id="dashboard-quotations-title">Active quotations</h2></div></div>
        <div className="history-table-wrapper"><table className="history-table"><thead><tr><th>Type</th><th>Reference</th><th>Customer</th><th>Amount</th><th>Status</th></tr></thead>
          <tbody>{recentOrders.filter((order) => order.type === 'Quotation' && order.status === 'Pending').length > 0 ? recentOrders.filter((order) => order.type === 'Quotation' && order.status === 'Pending').map((order, index) => <tr key={`${order.reference}-${index}`} tabIndex={0} onClick={() => navigate(order.path)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); navigate(order.path); } }}><td><span className="dashboard-type-tag">{order.type}</span></td><td><strong>{order.reference}</strong></td><td>{order.party}</td><td>{order.amount}</td><td><span className="dashboard-pending-status">{order.status}</span></td></tr>) : <tr><td colSpan="5" className="dashboard-empty-cell">No active quotations found.</td></tr>}</tbody>
        </table></div>
      </section>}
          </>}
    </div>
  );
};

export default DashboardPage;

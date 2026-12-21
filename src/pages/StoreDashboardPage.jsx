import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  listInventoryItems,
  listStockLedger,
  normalizeStockLedgerRecord
} from '../services/inventoryApi.js';
import { listMaterialReceiptsApi, listMaterialReceiptQualityChecksApi } from '../services/materialReceiptApi.js';
import { listPurchaseOrders } from '../services/procurementIntakeApi.js';
import { getStoreIssues } from '../services/storeApi.js';
import { hasAnyPermission, hasPermission } from '../utils/permissions.js';

const initialSources = {
  inventory: null,
  purchaseOrders: null,
  receipts: null,
  inspections: null,
  issues: null,
  transactions: null
};

const pendingPurchaseOrder = (order) => {
  const progress = order.progress && typeof order.progress === 'object' ? order.progress : null;
  if (progress && Number(progress.ordered) > 0) return Number(progress.pending) > 0;
  return !['RECEIVED', 'FULLY RECEIVED', 'CLOSED', 'CANCELLED'].includes(String(order.status || '').toUpperCase());
};

const regularPurchaseOrder = (order) => {
  const type = String(
    order.purchaseType ||
    order.poDetails?.purchaseType ||
    order.payload?.poDetails?.purchaseType ||
    order.payload?.purchaseType ||
    ''
  ).trim().toUpperCase().replace(/[\s-]+/g, '_');
  return type !== 'CONSUMABLES' && !type.includes('PROJECT');
};

const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;

const StoreDashboardPage = () => {
  const [sources, setSources] = useState(initialSources);
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(true);

  const canRead = {
    inventory: hasPermission('inventory.view'),
    purchaseOrders: hasAnyPermission(['purchase.order.receipt.view', 'purchase.order', 'receipt.view']),
    receipts: hasPermission('receipt.view'),
    inspections: hasAnyPermission(['production.qc.view', 'receipt.view']),
    issues: hasPermission('material_issue.view'),
    transactions: hasPermission('inventory.transaction.view')
  };

  useEffect(() => {
    let active = true;
    const loaders = {
      inventory: listInventoryItems,
      purchaseOrders: listPurchaseOrders,
      receipts: listMaterialReceiptsApi,
      inspections: listMaterialReceiptQualityChecksApi,
      issues: getStoreIssues,
      transactions: listStockLedger
    };
    Promise.all(Object.entries(loaders).map(async ([key, load]) => {
      if (!canRead[key]) return;
      try {
        const result = await load();
        if (active) setSources((previous) => ({ ...previous, [key]: Array.isArray(result) ? result : [] }));
      } catch (error) {
        if (active) setErrors((previous) => ({ ...previous, [key]: error.message }));
      }
    })).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  const metrics = useMemo(() => {
    const items = sources.inventory || [];
    const orders = (sources.purchaseOrders || []).filter(regularPurchaseOrder);
    const receipts = sources.receipts || [];
    const inspections = sources.inspections || [];
    const inspectedReceipts = new Set(inspections.map((record) => record.receiptNumber).filter(Boolean));
    const pendingQc = receipts.filter((receipt) =>
      !inspectedReceipts.has(receipt.receiptNumber) &&
      !['Cancelled', 'Deleted'].includes(receipt.status)
    ).length;
    const openOrders = orders.filter(pendingPurchaseOrder).length;
    const currentStock = items.reduce((total, item) => total + numeric(item.currentQty ?? item.current_qty ?? item.quantity), 0);
    return {
      itemCount: sources.inventory === null ? null : items.length,
      currentStock: sources.inventory === null ? null : currentStock,
      pendingReceipts: sources.purchaseOrders === null ? null : openOrders,
      pendingQc: sources.receipts === null || sources.inspections === null ? null : pendingQc,
      issueCount: sources.issues === null ? null : sources.issues.length
    };
  }, [sources]);

  const recentTransactions = useMemo(() => {
    const names = new Map((sources.inventory || []).map((item) => [
      String(item.itemCode || item.item_code || ''),
      String(item.materialName || item.material_name || item.itemName || item.item_name || '')
    ]));
    return (sources.transactions || []).slice(0, 6).map((row) => normalizeStockLedgerRecord(row, names));
  }, [sources.inventory, sources.transactions]);

  const metricValue = (value) => loading && value === null ? 'Loading…' : value === null ? 'Unavailable' : value;

  return (
    <section className="page-section store-module-page">
      <div className="page-header">
        <div>
          <p className="page-eyebrow">Store · Regular Store</p>
          <h1>Regular Store Dashboard</h1>
          <p>Current inventory, receipts, QC, issues and stock activity from the existing Regular Store APIs.</p>
        </div>
        <Link className="secondary-button" to="/store/regular/stock-reports">Stock Reports</Link>
      </div>
      {Object.keys(errors).length > 0 && (
        <div className="form-error" role="alert">
          <strong>Some Regular Store data could not be loaded.</strong>
          <ul>{Object.entries(errors).map(([key, message]) => <li key={key}>{key}: {message}</li>)}</ul>
        </div>
      )}
      <div className="store-summary-grid">
        <article className="store-summary-card"><span>Inventory items</span><strong>{metricValue(metrics.itemCount)}</strong></article>
        <article className="store-summary-card"><span>Current stock units</span><strong>{metricValue(metrics.currentStock)}</strong></article>
        <article className="store-summary-card"><span>Purchase orders awaiting receipt</span><strong>{metricValue(metrics.pendingReceipts)}</strong></article>
        <article className="store-summary-card"><span>Receipts awaiting QC</span><strong>{metricValue(metrics.pendingQc)}</strong></article>
        <article className="store-summary-card"><span>Store issues</span><strong>{metricValue(metrics.issueCount)}</strong></article>
      </div>
      <section className="page-section store-dashboard-detail">
        <div className="page-header"><h2>Recent Stock Transactions</h2><Link to="/store/regular/transactions">View transactions</Link></div>
        {errors.transactions
          ? <p role="status">Transactions are unavailable because their API request failed.</p>
          : sources.transactions === null
            ? <p role="status">{loading ? 'Loading stock transactions…' : 'Stock transactions are not available to this role.'}</p>
            : recentTransactions.length === 0
              ? <p>No stock transactions are recorded.</p>
              : <div className="table-responsive"><table><thead><tr><th>Date</th><th>Item</th><th>Movement</th><th>Quantity</th><th>Balance</th><th>Reference</th></tr></thead><tbody>
                {recentTransactions.map((transaction) => <tr key={transaction.id}>
                  <td>{transaction.date || '—'}</td>
                  <td>{transaction.itemName} ({transaction.itemCode})</td>
                  <td>{transaction.movementType || transaction.type}</td>
                  <td>{transaction.quantity} {transaction.unit}</td>
                  <td>{transaction.balanceAfter}</td>
                  <td>{transaction.reference || '—'}</td>
                </tr>)}
              </tbody></table></div>}
      </section>
      <section className="page-section store-dashboard-detail">
        <div className="page-header"><h2>Recent Store Issues</h2><Link to="/store/regular/issues">View issues</Link></div>
        {errors.issues
          ? <p role="status">Store issues are unavailable because their API request failed.</p>
          : sources.issues === null
            ? <p role="status">{loading ? 'Loading store issues…' : 'Store issues are not available to this role.'}</p>
            : sources.issues.length === 0
              ? <p>No store issues are recorded.</p>
              : <div className="table-responsive"><table><thead><tr><th>Issue</th><th>Date</th><th>Issued to</th><th>Status</th></tr></thead><tbody>
                {sources.issues.slice(0, 6).map((issue) => <tr key={issue.issueNumber || issue.id}>
                  <td>{issue.issueNumber || issue.id}</td>
                  <td>{issue.issueDate || issue.createdAt || '—'}</td>
                  <td>{issue.receiver?.name || issue.issuedTo || issue.employeeName || '—'}</td>
                  <td>{issue.status || '—'}</td>
                </tr>)}
              </tbody></table></div>}
      </section>
    </section>
  );
};

export default StoreDashboardPage;

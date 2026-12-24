import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Archive, Boxes, CircleAlert, ClipboardList, FileStack,
  PackageCheck, PackageOpen, RotateCcw, ShoppingCart, TriangleAlert
} from 'lucide-react';
import {
  listAllStockLedger,
  listInventoryItems
} from '../services/inventoryApi.js';
import { listMaterialReceiptsApi, listMaterialReceiptQualityChecksApi } from '../services/materialReceiptApi.js';
import { listPurchaseOrders } from '../services/procurementIntakeApi.js';
import { getMaterialRequests, getStoreIssues } from '../services/storeApi.js';
import { hasAnyPermission, hasPermission } from '../utils/permissions.js';
import './regular-store-dashboard.css';

const initialSources = {
  inventory: null,
  ledger: null,
  purchaseOrders: null,
  receipts: null,
  inspections: null,
  requests: null,
  issues: null
};

const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const isCancelled = (record) => /cancel|deleted/i.test(String(record?.status || ''));

const regularPurchaseOrder = (order) => {
  const payload = order?.payload && typeof order.payload === 'object' ? order.payload : {};
  const details = order?.poDetails || payload.poDetails || {};
  const type = String(
    order?.purchaseType ||
    details.purchaseType ||
    payload.purchaseType ||
    ''
  ).trim().toUpperCase().replace(/[\s-]+/g, '_');
  const destination = String(order?.storeDestination || details.storeDestination || payload.storeDestination || '')
    .trim().toUpperCase().replace(/[\s-]+/g, '_');
  const sourceType = String(order?.sourceType || payload.sourceType || details.sourceType || '');
  return type !== 'CONSUMABLES' && !type.includes('PROJECT') &&
    destination !== 'CONSUMABLES_STORE' && !destination.includes('PROJECT') &&
    sourceType !== 'productionProjectRequirement' && !isCancelled(order);
};

const orderProgress = (order) => {
  const progress = order?.progress && typeof order.progress === 'object' ? order.progress : {};
  const ordered = numeric(progress.ordered);
  const received = numeric(progress.received);
  const pending = Number.isFinite(Number(progress.pending))
    ? Number(progress.pending)
    : Math.max(0, ordered - received);
  return { ordered, received, pending };
};

const rowCount = (rows) => (Array.isArray(rows) ? rows.length : 0);

const StoreMetric = ({ icon: Icon, label, value }) => (
  <article className="regular-store-metric">
    <div className="regular-store-metric-heading">
      <span>{label}</span>
      <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
    </div>
    <strong className="regular-store-metric-value">
      {value === null ? '—' : typeof value === 'number' ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : value}
    </strong>
  </article>
);

const StoreDashboardPage = () => {
  const [sources, setSources] = useState(initialSources);
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);

  const canRead = {
    inventory: hasPermission('inventory.view'),
    ledger: hasPermission('inventory.transaction.view'),
    purchaseOrders: hasAnyPermission(['purchase.order.receipt.view', 'purchase.order', 'receipt.view']),
    receipts: hasPermission('receipt.view'),
    inspections: hasAnyPermission(['production.qc.view', 'receipt.view']),
    requests: hasPermission('material_issue.view'),
    issues: hasPermission('material_issue.view')
  };

  const reload = useCallback(() => setRefreshTick((tick) => tick + 1), []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrors({});
    const loaders = {
      inventory: listInventoryItems,
      ledger: listAllStockLedger,
      purchaseOrders: listPurchaseOrders,
      receipts: listMaterialReceiptsApi,
      inspections: listMaterialReceiptQualityChecksApi,
      requests: getMaterialRequests,
      issues: getStoreIssues
    };

    Promise.all(Object.entries(loaders).map(async ([key, load]) => {
      if (!canRead[key]) return;
      try {
        const result = await load();
        if (active) setSources((current) => ({ ...current, [key]: Array.isArray(result) ? result : [] }));
      } catch (error) {
        if (active) {
          setSources((current) => ({ ...current, [key]: null }));
          setErrors((current) => ({ ...current, [key]: error?.message || 'Request failed.' }));
        }
      }
    })).finally(() => { if (active) setLoading(false); });

    return () => { active = false; };
  }, [refreshTick]);

  useEffect(() => {
    const refreshOnFocus = () => reload();
    window.addEventListener('focus', refreshOnFocus);
    return () => window.removeEventListener('focus', refreshOnFocus);
  }, [reload]);

  const metrics = useMemo(() => {
    const items = Array.isArray(sources.inventory) ? sources.inventory : [];
    const ledger = Array.isArray(sources.ledger) ? sources.ledger : [];
    const orders = (Array.isArray(sources.purchaseOrders) ? sources.purchaseOrders : []).filter(regularPurchaseOrder);
    const receipts = (Array.isArray(sources.receipts) ? sources.receipts : []).filter((receipt) => !isCancelled(receipt));
    const inspections = Array.isArray(sources.inspections) ? sources.inspections : [];
    const requests = Array.isArray(sources.requests) ? sources.requests : [];
    const issues = (Array.isArray(sources.issues) ? sources.issues : []).filter((issue) => !isCancelled(issue));

    // The ledger endpoint is ordered newest first. Use only the latest balance
    // for each item, so transactions are not summed or double-counted.
    const latestBalanceByItem = new Map();
    ledger.forEach((entry) => {
      const code = String(entry?.item_code || entry?.itemCode || '').trim();
      if (!code || latestBalanceByItem.has(code)) return;
      const balance = entry?.balance_after ?? entry?.balanceAfter;
      if (Number.isFinite(Number(balance))) latestBalanceByItem.set(code, Number(balance));
    });
    const stockFromLedger = Array.from(latestBalanceByItem.values()).reduce((sum, balance) => sum + balance, 0);

    const orderCounts = orders.reduce((counts, order) => {
      const progress = orderProgress(order);
      if (progress.ordered <= 0) return counts;
      if (progress.pending > 0) {
        counts.awaiting += 1;
        if (progress.received > 0) counts.partial += 1;
      } else {
        counts.full += 1;
      }
      return counts;
    }, { awaiting: 0, partial: 0, full: 0 });

    const inspectionByReceipt = new Map();
    inspections.forEach((inspection) => {
      const receiptNumber = String(inspection?.receiptNumber || '').trim();
      if (receiptNumber && !inspectionByReceipt.has(receiptNumber)) inspectionByReceipt.set(receiptNumber, inspection);
    });
    const awaitingQc = receipts.filter((receipt) => {
      const inspection = inspectionByReceipt.get(String(receipt?.receiptNumber || '').trim());
      if (!inspection) return true;
      return String(inspection.status || '') === 'Pending Quality Check';
    }).length;

    const acceptedAwaitingPosting = inspections.filter((inspection) => {
      const eligible = ['Approved', 'Partially Approved'].includes(String(inspection?.status || ''));
      const acceptedQty = (Array.isArray(inspection?.items) ? inspection.items : [])
        .reduce((sum, item) => sum + numeric(item?.acceptedQty), 0);
      return eligible && !inspection?.postedToInventory && acceptedQty > 0;
    }).length;
    const rejectedMaterials = inspections.filter((inspection) => {
      const items = Array.isArray(inspection?.items) ? inspection.items : [];
      return items.some((item) => numeric(item?.rejectedQty) > 0) ||
        (items.length === 0 && String(inspection?.status || '') === 'Rejected');
    }).length;
    const pendingIssueStatuses = new Set(['Submitted', 'Approved', 'Pending Store', 'Partially Issued']);
    const pendingIssues = requests.filter((request) => pendingIssueStatuses.has(String(request?.status || ''))).length;

    return [
      { label: 'Inventory Items', icon: Boxes, value: sources.inventory === null ? null : rowCount(items) },
      { label: 'Current Stock Units', icon: PackageOpen, value: sources.ledger === null ? null : stockFromLedger },
      { label: 'Low Stock Items', icon: TriangleAlert, value: sources.inventory === null ? null : items.filter((item) => {
        const quantity = numeric(item?.currentQty ?? item?.current_qty ?? item?.quantity);
        const reorder = numeric(item?.minReorderLevel ?? item?.reorderLevel ?? item?.reorder_level);
        return quantity > 0 && reorder > 0 && quantity <= reorder;
      }).length },
      { label: 'Out of Stock Items', icon: CircleAlert, value: sources.inventory === null ? null : items.filter((item) => numeric(item?.currentQty ?? item?.current_qty ?? item?.quantity) <= 0).length },
      { label: 'Purchase Orders Awaiting Receipt', icon: ShoppingCart, value: sources.purchaseOrders === null ? null : orderCounts.awaiting },
      { label: 'Partially Received Purchase Orders', icon: PackageOpen, value: sources.purchaseOrders === null ? null : orderCounts.partial },
      { label: 'Fully Received Purchase Orders', icon: PackageCheck, value: sources.purchaseOrders === null ? null : orderCounts.full },
      { label: 'Receipts Awaiting Quality Check', icon: ClipboardList, value: sources.receipts === null || sources.inspections === null ? null : awaitingQc },
      { label: 'Accepted Material Awaiting Inventory Posting', icon: Archive, value: sources.inspections === null ? null : acceptedAwaitingPosting },
      { label: 'Rejected Materials', icon: CircleAlert, value: sources.inspections === null ? null : rejectedMaterials },
      { label: 'Pending Store Issues', icon: RotateCcw, value: sources.requests === null ? null : pendingIssues },
      { label: 'Total Store Issues', icon: FileStack, value: sources.issues === null ? null : issues.length }
    ];
  }, [sources]);

  return (
    <section className="page-section store-module-page regular-store-dashboard-page">
      <div className="page-header regular-store-dashboard-header">
        <div>
          <p className="page-eyebrow">Store · Regular Store</p>
          <h1>Regular Store Dashboard</h1>
        </div>
        <div className="regular-store-dashboard-actions">
          <button type="button" className="secondary-button regular-store-refresh" onClick={reload} disabled={loading}>
            <RotateCcw size={15} aria-hidden="true" />Refresh
          </button>
          <Link className="secondary-button" to="/store/regular/stock-reports">Stock Reports</Link>
        </div>
      </div>
      {Object.keys(errors).length > 0 && (
        <div className="form-error regular-store-dashboard-error" role="alert">
          <strong>Some Regular Store counts could not be loaded from PostgreSQL.</strong>
          <ul>{Object.entries(errors).map(([key, message]) => <li key={key}>{key}: {message}</li>)}</ul>
        </div>
      )}
      <div className="regular-store-metric-grid" aria-label="Regular Store counts" aria-busy={loading}>
        {metrics.map((metric) => (
          <StoreMetric key={metric.label} {...metric} value={loading && metric.value === null ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : metric.value} />
        ))}
      </div>
    </section>
  );
};

export default StoreDashboardPage;

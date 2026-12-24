import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Boxes, CircleAlert, ClipboardList, FileClock, PackageCheck,
  PackageOpen, RefreshCw, TrendingDown, Truck
} from 'lucide-react';
import {
  countConsumablesMovementsToday,
  listConsumablesInwardPurchaseRequests,
  listConsumablesOutwardDocuments,
  listConsumablesRequests,
  listConsumablesStock
} from '../services/consumablesApi.js';
import './consumables-store-dashboard.css';

const initialSources = {
  stock: null,
  requests: null,
  approvedRequests: null,
  movementsToday: null,
  outwards: null
};

const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;

const ConsumablesMetric = ({ icon: Icon, label, value }) => (
  <article className="consumables-dashboard-metric">
    <div className="consumables-dashboard-metric-heading">
      <span>{label}</span>
      <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
    </div>
    <strong className="consumables-dashboard-metric-value">
      {value === null ? '—' : typeof value === 'number' ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : value}
    </strong>
  </article>
);

const ConsumablesStoreDashboardPage = () => {
  const [sources, setSources] = useState(initialSources);
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(() => setRefreshTick((tick) => tick + 1), []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrors({});
    const loaders = {
      stock: listConsumablesStock,
      requests: listConsumablesRequests,
      approvedRequests: listConsumablesInwardPurchaseRequests,
      movementsToday: countConsumablesMovementsToday,
      outwards: listConsumablesOutwardDocuments
    };
    Promise.all(Object.entries(loaders).map(async ([key, load]) => {
      try {
        const value = await load();
        if (active) setSources((current) => ({
          ...current,
          [key]: key === 'movementsToday'
            ? numeric(value)
            : Array.isArray(value) ? value : []
        }));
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
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);

  const metrics = useMemo(() => {
    const stock = Array.isArray(sources.stock) ? sources.stock : [];
    const requests = Array.isArray(sources.requests) ? sources.requests : [];
    const approvedRequests = Array.isArray(sources.approvedRequests) ? sources.approvedRequests : [];
    const outwards = Array.isArray(sources.outwards) ? sources.outwards : [];
    const needsApproval = (request) =>
      String(request?.status || '') === 'Pending Approval' ||
      (Array.isArray(request?.items) && request.items.some((item) =>
        String(item?.status || item?.approvalStatus || 'Pending Approval') === 'Pending Approval'
      ));
    const hasOutstandingInward = (request) =>
      Array.isArray(request?.items) && request.items.some((item) => {
        const status = String(item?.status || 'Approved');
        if (!['Approved', 'Partially Approved'].includes(status)) return false;
        const approved = numeric(item?.approvedQty ?? item?.quantity ?? item?.qty);
        const received = numeric(item?.receivedQty ?? item?.quantityReceived);
        return approved - received > 0.00005;
      });
    const available = (item) => numeric(item?.available_qty ?? item?.availableQty ?? item?.quantity);
    const alertLevel = (item) => Math.max(numeric(item?.minimum_quantity ?? item?.minimumQuantity), numeric(item?.reorder_level ?? item?.effective_reorder_level));

    return [
      { label: 'Consumable Items', icon: Boxes, value: sources.stock === null ? null : stock.length },
      { label: 'Available Stock Units', icon: PackageOpen, value: sources.stock === null ? null : stock.reduce((sum, item) => sum + available(item), 0) },
      { label: 'Low Stock Items', icon: TrendingDown, value: sources.stock === null ? null : stock.filter((item) => alertLevel(item) > 0 && available(item) > 0 && available(item) <= alertLevel(item)).length },
      { label: 'Out of Stock Items', icon: CircleAlert, value: sources.stock === null ? null : stock.filter((item) => available(item) <= 0).length },
      { label: 'Pending Purchase Requests', icon: FileClock, value: sources.requests === null ? null : requests.filter(needsApproval).length },
      { label: 'Approved Requests Awaiting Inward', icon: PackageCheck, value: sources.approvedRequests === null ? null : approvedRequests.filter(hasOutstandingInward).length },
      { label: 'Pending Outward Acknowledgements', icon: ClipboardList, value: sources.outwards === null ? null : outwards.filter((document) => String(document?.acknowledgement_status || '').toUpperCase() === 'PENDING').length },
      { label: 'Stock Movements Today', icon: Truck, value: sources.movementsToday }
    ];
  }, [sources]);

  const replenishmentItems = useMemo(() => {
    const stock = Array.isArray(sources.stock) ? sources.stock : [];
    const availableOf = (item) => numeric(item?.available_qty ?? item?.availableQty ?? item?.quantity);
    const levelOf = (item) => Math.max(numeric(item?.minimum_quantity), numeric(item?.reorder_level ?? item?.effective_reorder_level));
    return stock
      .filter((item) => levelOf(item) > 0 && availableOf(item) <= levelOf(item))
      .sort((a, b) => {
        const shortage = (item) => levelOf(item) - availableOf(item);
        return shortage(b) - shortage(a);
      });
  }, [sources.stock]);

  return (
    <section className="page-section store-module-page consumables-store-page consumables-dashboard-page">
      <div className="page-header consumables-dashboard-header">
        <div>
          <p className="page-eyebrow">Store · Consumables Store</p>
          <h1>Consumables Store Dashboard</h1>
        </div>
        <div className="consumables-dashboard-actions">
          <Link className="secondary-button" to="/store/consumables/requests">Requests</Link>
          <Link className="secondary-button" to="/store/consumables/reorder-alerts">Reorder Alerts</Link>
          <Link className="secondary-button" to="/store/consumables/movements">Movements</Link>
          <button type="button" className="secondary-button consumables-dashboard-refresh" onClick={refresh} disabled={loading}>
            <RefreshCw size={15} aria-hidden="true" />Refresh
          </button>
        </div>
      </div>
      {Object.keys(errors).length > 0 && (
        <div className="form-error consumables-dashboard-error" role="alert">
          <strong>Some Consumables Store counts could not be loaded from PostgreSQL.</strong>
          <ul>{Object.entries(errors).map(([key, message]) => <li key={key}>{key}: {message}</li>)}</ul>
        </div>
      )}
      <div className="consumables-dashboard-metric-grid" aria-label="Consumables Store counts" aria-busy={loading}>
        {metrics.map((metric) => (
          <ConsumablesMetric key={metric.label} {...metric} value={loading && metric.value === null ? <span className="erp-skeleton erp-skeleton-inline" aria-hidden="true" /> : metric.value} />
        ))}
      </div>
      <section className="consumables-dashboard-panel" aria-label="Items requiring replenishment">
        <div className="consumables-dashboard-panel-head">
          <div>
            <h2>Items Requiring Replenishment</h2>
            <p>Consumables at or below their configured reorder level.</p>
          </div>
          <Link className="secondary-button" to="/store/consumables/inventory?lowStock=1">View Low Stock Items</Link>
        </div>
        {sources.stock === null ? (
          <p className="consumables-dashboard-panel-empty">Stock counts could not be loaded.</p>
        ) : replenishmentItems.length === 0 ? (
          <p className="consumables-dashboard-panel-empty">No consumables items are at or below their reorder level.</p>
        ) : (
          <div className="table-responsive consumables-dashboard-table">
            <table className="history-table">
              <thead><tr><th>Item</th><th>Part Number</th><th>Available Qty</th><th>Reorder Level</th><th>Shortage Qty</th><th>Status</th></tr></thead>
              <tbody>
                {replenishmentItems.map((item) => {
                  const qty = numeric(item?.available_qty ?? item?.availableQty ?? item?.quantity);
                  const level = Math.max(numeric(item?.minimum_quantity), numeric(item?.reorder_level));
                  return (
                    <tr key={item.item_code}>
                      <td><strong>{item.material || item.material_name || item.item_code}</strong></td>
                      <td>{item.part_number || '—'}</td>
                      <td>{qty.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                      <td>{level.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                      <td>{Math.max(0, level - qty).toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
                      <td><span className={`inventory-stock-pill ${qty <= 0 ? 'is-out' : 'is-low'}`}>{qty <= 0 ? 'Out of Stock' : 'Low Stock'}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
};

export default ConsumablesStoreDashboardPage;

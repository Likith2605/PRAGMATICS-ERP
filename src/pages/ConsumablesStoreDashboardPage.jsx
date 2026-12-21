import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  getConsumablesPurchaseOrderLines,
  listConsumablesMovements,
  listConsumablesOutwardDocuments,
  listConsumablesPurchaseOrders,
  listConsumablesReorderAlerts,
  listConsumablesRequests,
  listConsumablesStock
} from '../services/consumablesApi.js';
import './consumables-store.css';

const statusClass = (status) => `status-badge st-${String(status || 'draft')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;

const sourceLoaders = {
  stock: listConsumablesStock,
  requests: listConsumablesRequests,
  reorder: listConsumablesReorderAlerts,
  movements: listConsumablesMovements,
  outwards: listConsumablesOutwardDocuments,
  purchaseOrders: listConsumablesPurchaseOrders
};

const ConsumablesStoreDashboardPage = () => {
  const [sources, setSources] = useState({});
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    Promise.all(Object.entries(sourceLoaders).map(async ([key, load]) => {
      try {
        const value = await load();
        if (active) setSources((previous) => ({ ...previous, [key]: value }));
      } catch (error) {
        if (active) setErrors((previous) => ({ ...previous, [key]: error.message }));
      }
    })).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const orders = sources.purchaseOrders;
    if (!orders) return undefined;
    let active = true;
    Promise.all(orders.map(async (order) => {
      try {
        const record = await getConsumablesPurchaseOrderLines(order.poNumber);
        return (record.items || []).some((line) => Number(line.outstanding) > 0);
      } catch (error) {
        if (active) setErrors((previous) => ({ ...previous, purchaseOrderLines: error.message }));
        return null;
      }
    })).then((pending) => {
      if (active) setSources((previous) => ({
        ...previous,
        pendingInwards: pending.filter((value) => value === true).length
      }));
    });
    return () => { active = false; };
  }, [sources.purchaseOrders]);

  const metrics = useMemo(() => {
    const stock = sources.stock || [];
    const requests = sources.requests || [];
    const reorder = sources.reorder || [];
    const outwards = sources.outwards || [];
    const movements = sources.movements || [];
    const numeric = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
    return {
      itemCount: sources.stock ? stock.length : null,
      available: sources.stock ? stock.reduce((total, item) => total + numeric(item.quantity), 0) : null,
      lowStock: sources.reorder ? reorder.length : null,
      pendingRequests: sources.requests ? requests.filter((request) =>
        !['COMPLETED', 'REJECTED', 'CANCELLED'].includes(String(request.status || '').toUpperCase())
      ).length : null,
      pendingInwards: sources.pendingInwards ?? null,
      pendingOutwards: sources.outwards ? outwards.filter((document) =>
        String(document.acknowledgement_status || '').toUpperCase() === 'PENDING'
      ).length : null,
      recentMovements: movements.slice(0, 6),
      lowStockRows: reorder.slice(0, 6),
      pendingRequestRows: requests.filter((request) =>
        !['COMPLETED', 'REJECTED', 'CANCELLED'].includes(String(request.status || '').toUpperCase())
      ).slice(0, 6)
    };
  }, [sources]);

  const value = (metric) => metric === null
    ? (loading ? 'Loading…' : 'Unavailable')
    : metric;

  return (
    <section className="page-section store-module-page consumables-store-page">
      <div className="page-header">
        <div>
          <p className="page-eyebrow">Store · Consumables Store</p>
          <h1>Consumables Store Dashboard</h1>
          <p>Live stock, purchase requests, inward/outward activity and movements from Consumables APIs.</p>
        </div>
      </div>
      {Object.keys(errors).length > 0 && (
        <div className="form-error" role="alert">
          <strong>Some Consumables Store data could not be loaded.</strong>
          <ul>{Object.entries(errors).map(([key, message]) => <li key={key}>{key}: {message}</li>)}</ul>
        </div>
      )}
      <div className="store-summary-grid">
        <article className="store-summary-card"><span>Consumable items</span><strong>{value(metrics.itemCount)}</strong></article>
        <article className="store-summary-card"><span>Available stock units</span><strong>{value(metrics.available)}</strong></article>
        <article className="store-summary-card"><span>Low-stock items</span><strong>{value(metrics.lowStock)}</strong></article>
        <article className="store-summary-card"><span>Pending purchase requests</span><strong>{value(metrics.pendingRequests)}</strong></article>
        <article className="store-summary-card"><span>Purchase orders with outstanding inward</span><strong>{value(metrics.pendingInwards)}</strong></article>
        <article className="store-summary-card"><span>Pending outward acknowledgements</span><strong>{value(metrics.pendingOutwards)}</strong></article>
      </div>
      <section className="consumables-section">
        <div className="page-header"><h2>Recent Stock Movements</h2><Link to="/store/consumables/movements">View movement history</Link></div>
        {errors.movements
          ? <p role="status">Stock movements are unavailable because their API request failed.</p>
          : !sources.movements
            ? <p role="status">{loading ? 'Loading stock movements…' : 'No stock movements are available.'}</p>
            : metrics.recentMovements.length === 0
              ? <p>No Consumables stock movements are recorded.</p>
              : <div className="table-responsive"><table><thead><tr><th>Date</th><th>Movement</th><th>Item</th><th>Quantity</th><th>Balance</th><th>Reference</th></tr></thead><tbody>
                {metrics.recentMovements.map((movement) => <tr key={movement.id}>
                  <td>{movement.created_at || '—'}</td>
                  <td>{movement.movement_type}</td>
                  <td>{movement.item_code}</td>
                  <td>{movement.quantity}</td>
                  <td>{movement.balance_after}</td>
                  <td>{movement.reference || '—'}</td>
                </tr>)}
              </tbody></table></div>}
      </section>
      <div className="consumables-dashboard-grid">
        <section className="consumables-section">
          <div className="consumables-section-header">
            <div><h2>Low Stock Items</h2><p>Current reorder alerts from the Consumables API.</p></div>
            <Link className="button-secondary button-small" to="/store/consumables/reorder-alerts">View alerts</Link>
          </div>
          {errors.reorder
            ? <p role="status">Low-stock items are unavailable.</p>
            : !sources.reorder
              ? <p role="status">{loading ? 'Loading low-stock items…' : 'Low-stock items are unavailable.'}</p>
              : metrics.lowStockRows.length === 0
                ? <p>No active low-stock items.</p>
                : <div className="table-responsive"><table><thead><tr><th>Item</th><th>Available</th><th>Minimum</th><th>Suggested</th></tr></thead><tbody>
                  {metrics.lowStockRows.map((row) => <tr key={row.item_code}>
                    <td><strong>{row.material_name}</strong><span className="consumables-cell-meta">{row.item_code}</span></td>
                    <td>{row.available}</td><td>{row.minimum}</td><td>{row.suggested}</td>
                  </tr>)}
                </tbody></table></div>}
        </section>
        <section className="consumables-section">
          <div className="consumables-section-header">
            <div><h2>Pending Purchase Requests</h2><p>Open Consumables requisitions.</p></div>
            <Link className="button-secondary button-small" to="/store/consumables/requests">View requests</Link>
          </div>
          {errors.requests
            ? <p role="status">Purchase requests are unavailable.</p>
            : !sources.requests
              ? <p role="status">{loading ? 'Loading purchase requests…' : 'Purchase requests are unavailable.'}</p>
              : metrics.pendingRequestRows.length === 0
                ? <p>No pending purchase requests.</p>
                : <div className="table-responsive"><table><thead><tr><th>Request</th><th>Department</th><th>Status</th><th>Requested By</th></tr></thead><tbody>
                  {metrics.pendingRequestRows.map((request) => <tr key={request.id}>
                    <td><strong>{request.request_number}</strong></td><td>{request.department || '—'}</td>
                    <td><span className={statusClass(request.status)}>{request.status}</span></td>
                    <td>{request.requested_by || '—'}</td>
                  </tr>)}
                </tbody></table></div>}
        </section>
      </div>
    </section>
  );
};

export default ConsumablesStoreDashboardPage;

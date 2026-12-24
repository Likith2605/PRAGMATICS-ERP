import { useEffect, useState } from 'react';
import {
  getConsumablesInwardReport,
  getConsumablesOutwardDateReport,
  listConsumablesMovements,
  listConsumablesStock
} from '../services/consumablesApi.js';
import './consumables-store.css';

const ConsumablesStoreReportsPage = () => {
  const [inwards, setInwards] = useState(null);
  const [outwards, setOutwards] = useState(null);
  const [stock, setStock] = useState(null);
  const [movements, setMovements] = useState(null);
  const [errors, setErrors] = useState([]);

  useEffect(() => {
    let active = true;
    Promise.all([
      getConsumablesInwardReport().then((rows) => { if (active) setInwards(rows); })
        .catch((error) => {
          if (active) {
            setInwards([]);
            setErrors((previous) => [...previous, `Inward report: ${error.message}`]);
          }
        }),
      listConsumablesStock().then((rows) => { if (active) setStock(rows); })
        .catch((error) => {
          if (active) {
            setStock([]);
            setErrors((previous) => [...previous, `Stock position: ${error.message}`]);
          }
        }),
      listConsumablesMovements().then((rows) => { if (active) setMovements(rows); })
        .catch((error) => {
          if (active) {
            setMovements([]);
            setErrors((previous) => [...previous, `Stock movement: ${error.message}`]);
          }
        }),
      getConsumablesOutwardDateReport().then((rows) => { if (active) setOutwards(rows); })
        .catch((error) => {
          if (active) {
            setOutwards([]);
            setErrors((previous) => [...previous, `Outward report: ${error.message}`]);
          }
        })
    ]);
    return () => { active = false; };
  }, []);

  return (
    <section className="page-section store-module-page consumables-store-page">
      <div className="page-header">
        <div><p className="page-eyebrow">Store · Consumables Store</p><h1>Consumables Reports</h1></div>
      </div>
      {errors.length > 0 && <div className="form-error" role="alert"><ul>{errors.map((error) => <li key={error}>{error}</li>)}</ul></div>}
      <section className="consumables-section">
        <h2>Material Inward Register</h2>
        {inwards === null
          ? <p role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p>
          : errors.some((error) => error.startsWith('Inward report:'))
            ? <p role="status">The inward report could not be loaded.</p>
          : inwards.length === 0
            ? <p>No posted Consumables inward records are available.</p>
            : <div className="table-responsive"><table><thead><tr><th>Date</th><th>Inward</th><th>PO</th><th>Vendor</th><th>Item</th><th>Quantity</th></tr></thead><tbody>
              {inwards.map((row) => <tr key={`${row.id}-${row.item_code}`}>
                <td>{row.created_at || '—'}</td><td>{row.inward_number}</td><td>{row.po_number}</td>
                <td>{row.vendor_name}</td><td>{row.item_code}</td><td>{row.received_qty} {row.unit}</td>
              </tr>)}
            </tbody></table></div>}
      </section>
      <section className="consumables-section">
        <h2>Stock Position Report</h2>
        {stock === null
          ? <p role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p>
          : errors.some((error) => error.startsWith('Stock position:'))
            ? <p role="status">The stock position report could not be loaded.</p>
          : stock.length === 0
            ? <p>No Consumables stock records are available.</p>
            : <div className="table-responsive"><table><thead><tr><th>Item</th><th>Category</th><th>Available</th><th>Minimum</th><th>Unit</th></tr></thead><tbody>
              {stock.map((row) => <tr key={row.item_code}>
                <td>{row.material_name} ({row.item_code})</td><td>{row.category || '—'}</td>
                <td>{row.quantity}</td><td>{row.minimum_quantity}</td><td>{row.unit}</td>
              </tr>)}
            </tbody></table></div>}
      </section>
      <section className="consumables-section">
        <h2>Stock Movement Report</h2>
        {movements === null
          ? <p role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p>
          : errors.some((error) => error.startsWith('Stock movement:'))
            ? <p role="status">The stock movement report could not be loaded.</p>
          : movements.length === 0
            ? <p>No Consumables stock movements are available.</p>
            : <div className="table-responsive"><table><thead><tr><th>Date</th><th>Type</th><th>Item</th><th>Quantity</th><th>Balance</th><th>Reference</th></tr></thead><tbody>
              {movements.map((row) => <tr key={row.id}>
                <td>{row.created_at || '—'}</td><td>{row.movement_type}</td><td>{row.item_code}</td>
                <td>{row.quantity}</td><td>{row.balance_after}</td><td>{row.reference || '—'}</td>
              </tr>)}
            </tbody></table></div>}
      </section>
      <section className="consumables-section">
        <h2>Material Outward Summary</h2>
        {outwards === null
          ? <p role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></p>
          : errors.some((error) => error.startsWith('Outward report:'))
            ? <p role="status">The outward report could not be loaded.</p>
          : outwards.length === 0
            ? <p>No Consumables outward records are available.</p>
            : <div className="table-responsive"><table><thead><tr><th>Date</th><th>Documents</th><th>Quantity</th></tr></thead><tbody>
              {outwards.map((row) => <tr key={row.issue_date}>
                <td>{row.issue_date}</td><td>{row.documents}</td><td>{row.quantity}</td>
              </tr>)}
            </tbody></table></div>}
      </section>
    </section>
  );
};

export default ConsumablesStoreReportsPage;

import React, { useMemo, useState } from 'react';
import SearchableSelect from './SearchableSelect.jsx';
import { validateQuantityTiers } from '../utils/quotationPricing.js';
import ButtonLoader from './loading/ButtonLoader.jsx';

const QuantityPricingEntryTable = ({
  items,
  config,
  currencyCode,
  errors = [],
  inventoryOptions = [],
  inventoryLoading = false,
  canManageTiers = false,
  onItemChange,
  onAddItem,
  onRemoveItem,
  onSelectInventoryItem,
  onAddTier,
  onRemoveTier,
  onUpdateTier
}) => {
  const [addingTier, setAddingTier] = useState(false);
  const [threshold, setThreshold] = useState('');
  const [label, setLabel] = useState('');
  const [tierError, setTierError] = useState('');
  const [savingTier, setSavingTier] = useState(false);
  const [editingTier, setEditingTier] = useState(null);
  const tiers = config.quantityTiers || [];
  const units = config.units?.length ? config.units : ['Nos'];
  const partColumn = config.columns.find((column) => column.id === 'partNumber');
  const descriptionColumn = config.columns.find((column) => column.id === 'itemName');
  const unitColumn = config.columns.find((column) => column.id === 'unit');
  const gstColumn = config.columns.find((column) => column.id === 'gst');
  const defaultTierThresholds = new Set([500, 1000, 2000]);
  const emptyRow = useMemo(() => ({ partNumber: '', itemName: '', unit: units[0], quantity: '', gst: String(config.tax?.defaultGst ?? 18), tierPrices: {} }), [config.tax?.defaultGst, units]);
  const renderTierHeader = (tier) => (
    <th key={`header-${tier.id}`}>
      <div>{tier.label}</div>
      {canManageTiers && !defaultTierThresholds.has(Number(tier.threshold)) && <div className="quantity-tier-actions">
        <button type="button" className="quantity-tier-edit" onClick={() => openTierEditor(tier)}>Edit</button>
        <button type="button" className="quantity-tier-remove" onClick={() => removeConfiguredTier(tier)} aria-label={`Remove ${tier.label} tier`}>Remove</button>
      </div>}
    </th>
  );
  const renderTierPrice = (item, index, tier) => (
    <td key={`price-${tier.id}`}>
      <input
        type="number"
        min="0"
        step="0.0001"
        aria-label={`${tier.label} unit price for item ${index + 1}`}
        value={item.tierPrices?.[tier.id] ?? ''}
        onChange={(event) => updateTierPrice(index, tier.id, event.target.value)}
      />
    </td>
  );

  const saveTier = async (event) => {
    event.preventDefault();
    const newThreshold = Number(threshold);
    if (!Number.isSafeInteger(newThreshold) || newThreshold <= 0) {
      setTierError('Enter a positive whole-number quantity threshold.');
      return;
    }
    if (tiers.some((tier) => Number(tier.threshold) === newThreshold)) {
      setTierError('That quantity threshold already exists.');
      return;
    }
    const newTier = {
      id: `tier-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      threshold: newThreshold,
      label: label.trim() || `${newThreshold.toLocaleString('en-US')} pcs`
    };
    const updatedTiers = [...tiers, newTier].sort((left, right) => Number(left.threshold) - Number(right.threshold));
    const validation = validateQuantityTiers(updatedTiers);
    if (validation) {
      setTierError(validation);
      return;
    }
    setSavingTier(true);
    setTierError('');
    try {
      await onAddTier(updatedTiers);
      setAddingTier(false);
      setThreshold('');
      setLabel('');
    } catch (error) {
      setTierError(error.message || 'Quantity tier could not be saved.');
    } finally {
      setSavingTier(false);
    }
  };

  const removeConfiguredTier = async (tier) => {
    const hasPrices = items.some((item) => String(item.tierPrices?.[tier.id] ?? '').trim() !== '');
    if (hasPrices && !window.confirm(`Prices are entered for "${tier.label}". Remove this tier and its prices from every item?`)) return;
    const updatedTiers = tiers.filter((candidate) => candidate.id !== tier.id);
    const validation = validateQuantityTiers(updatedTiers);
    if (validation) {
      setTierError(validation);
      return;
    }
    try {
      await onRemoveTier(tier, updatedTiers);
    } catch (error) {
      setTierError(error.message || 'Quantity tier could not be removed.');
    }
  };

  const openTierEditor = (tier) => {
    setEditingTier(tier);
    setThreshold(String(tier.threshold));
    setLabel(tier.label);
    setTierError('');
  };

  const saveTierEdit = async (event) => {
    event.preventDefault();
    if (!editingTier) return;
    const newThreshold = Number(threshold);
    if (!Number.isSafeInteger(newThreshold) || newThreshold <= 0) {
      setTierError('Enter a positive whole-number quantity threshold.');
      return;
    }
    if (tiers.some((tier) => tier.id !== editingTier.id && Number(tier.threshold) === newThreshold)) {
      setTierError('That quantity threshold already exists.');
      return;
    }
    const updatedTier = {
      ...editingTier,
      threshold: newThreshold,
      label: label.trim() || `${newThreshold.toLocaleString('en-US')} pcs`
    };
    const updatedTiers = tiers
      .map((tier) => tier.id === editingTier.id ? updatedTier : tier)
      .sort((left, right) => Number(left.threshold) - Number(right.threshold));
    const validation = validateQuantityTiers(updatedTiers);
    if (validation) {
      setTierError(validation);
      return;
    }
    setSavingTier(true);
    try {
      await onUpdateTier(updatedTier, updatedTiers);
      setEditingTier(null);
      setThreshold('');
      setLabel('');
    } catch (error) {
      setTierError(error.message || 'Quantity tier could not be updated.');
    } finally {
      setSavingTier(false);
    }
  };

  const updateTierPrice = (index, tierId, value) => {
    const row = items[index] || {};
    onItemChange(index, 'tierPrices', { ...(row.tierPrices || {}), [tierId]: value });
  };

  return (
    <div className="quantity-pricing-entry">
      <div className="quantity-tier-toolbar">
        <div>
          <strong>Quantity-based pricing</strong>
          <span> · Currency: {currencyCode}</span>
        </div>
        {canManageTiers && (
          <button type="button" className="button-secondary button-small" onClick={() => { setAddingTier(true); setTierError(''); }}>
            + Add PCS
          </button>
        )}
      </div>
      {tierError && <div role="alert" className="field-hint error">{tierError}</div>}
      <div className="item-table-wrapper quantity-pricing-table-wrapper">
        <table className="item-table quantity-pricing-entry-table">
          <thead>
            <tr>
              <th>Sl. No.</th>
              <th>{partColumn?.label || 'Item / Part No.'}{partColumn?.required && ' *'}</th>
              <th>{descriptionColumn?.label || 'Description'}</th>
              <th>{unitColumn?.label || 'Unit'}</th>
              {tiers.map(renderTierHeader)}
              <th>{gstColumn?.label || 'GST%'}</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => {
              const rowError = errors[index] || {};
              return (
                <tr key={index}>
                  <td className="text-center">{index + 1}</td>
                  <td className="quantity-pricing-part-cell">
                    <SearchableSelect
                      value={item.partNumber || ''}
                      options={inventoryOptions}
                      onChange={(code) => onSelectInventoryItem(index, code)}
                      placeholder="Select inventory item (optional)"
                      label="Inventory item search"
                      disabled={inventoryLoading}
                      allowFreeText={true}
                    />
                    {inventoryLoading && <small><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></small>}
                    {rowError.partNumber && <div className="field-hint error">{rowError.partNumber}</div>}
                  </td>
                  <td>
                    <input
                      aria-label={`${descriptionColumn?.label || 'Description'} ${index + 1}`}
                      type="text"
                      value={item.itemName ?? ''}
                      onChange={(event) => onItemChange(index, 'itemName', event.target.value)}
                    />
                    {rowError.itemName && <div className="field-hint error">{rowError.itemName}</div>}
                  </td>
                  <td>
                    <select
                      aria-label={`${unitColumn?.label || 'Unit'} ${index + 1}`}
                      value={item.unit || units[0]}
                      onChange={(event) => onItemChange(index, 'unit', event.target.value)}
                    >
                      {units.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                    </select>
                  </td>
                  {tiers.map((tier) => renderTierPrice(item, index, tier))}
                  <td>
                    <input
                      aria-label={`${gstColumn?.label || 'GST%'} ${index + 1}`}
                      type="number"
                      min="0"
                      max="100"
                      value={item.gst ?? config.tax?.defaultGst ?? 18}
                      onChange={(event) => onItemChange(index, 'gst', event.target.value)}
                    />
                    {rowError.gst && <div className="field-hint error">{rowError.gst}</div>}
                  </td>
                  <td><button type="button" className="button-secondary button-small button-delete" onClick={() => onRemoveItem(index)}>Remove</button></td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr><td colSpan={5 + tiers.length + 1}><button type="button" className="button-secondary button-small" onClick={() => onAddItem({ ...emptyRow, tierPrices: {} })}>+ Add Item</button></td></tr>
          </tfoot>
        </table>
      </div>

      {addingTier && (
        <div className="template-modal-backdrop" role="presentation">
          <div className="template-modal quantity-tier-modal" role="dialog" aria-modal="true" aria-labelledby="add-quotation-tier-title">
            <div className="template-modal-header">
              <div><h3 id="add-quotation-tier-title">Add PCS Quantity</h3><p>Add a custom PCS limit to this quotation.</p></div>
              <button type="button" className="template-modal-close" onClick={() => setAddingTier(false)} aria-label="Close">×</button>
            </div>
            <label className="field-group">Quantity threshold (pcs) *
              <input autoFocus type="number" min="1" step="1" value={threshold} onChange={(event) => setThreshold(event.target.value)} />
            </label>
            {tierError && <div role="alert" className="form-error">{tierError}</div>}
            <div className="template-modal-actions">
              <button type="button" className="button-secondary" onClick={() => setAddingTier(false)}>Cancel</button>
              <button type="button" className="button-primary" onClick={saveTier} disabled={savingTier}>{(savingTier) && <ButtonLoader />}{savingTier ? 'Adding' : 'Add PCS'}</button>
            </div>
          </div>
        </div>
      )}

      {editingTier && (
        <div className="template-modal-backdrop" role="presentation">
          <div className="template-modal quantity-tier-modal" role="dialog" aria-modal="true" aria-labelledby="edit-quotation-tier-title">
            <div className="template-modal-header">
              <div><h3 id="edit-quotation-tier-title">Edit Quantity Tier</h3><p>Update the quantity threshold and column label.</p></div>
              <button type="button" className="template-modal-close" onClick={() => setEditingTier(null)} aria-label="Close">×</button>
            </div>
            <label className="field-group">Quantity threshold (pcs) *
              <input autoFocus type="number" min="1" step="1" value={threshold} onChange={(event) => setThreshold(event.target.value)} />
            </label>
            <label className="field-group">Column label
              <input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="e.g. 10,000 pcs" />
            </label>
            {tierError && <div role="alert" className="form-error">{tierError}</div>}
            <div className="template-modal-actions">
              <button type="button" className="button-secondary" onClick={() => setEditingTier(null)}>Cancel</button>
              <button type="button" className="button-primary" onClick={saveTierEdit} disabled={savingTier}>{(savingTier) && <ButtonLoader />}{(savingTier) && <ButtonLoader />}{savingTier ? 'Saving' : 'Update Quantity Tier'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export const QuantityPricingDocumentTable = ({ items = [], config = {}, currencyCode = 'INR', taxMode = 'intra' }) => {
  const tiers = config.quantityTiers || [];
  const showMoney = (value) => {
    const n = Number(value || 0);
    return Number.isFinite(n) ? n.toFixed(2) : '0.00';
  };
  return (
    <div className="quantity-pricing-document-wrapper">
      <div className="quantity-pricing-currency-heading">Quantity unit prices are quoted in {currencyCode}</div>
      <table className="doc-items-table quantity-pricing-document-table">
        <thead>
          <tr>
            <th>Sl. No.</th>
            <th>{config.columns?.find((column) => column.id === 'partNumber')?.label || 'Item / Part No.'}</th>
            <th>Description</th>
            <th>Unit</th>
            {tiers.map((tier) => <th key={`header-${tier.id}`}>{tier.label}</th>)}
            <th>GST%</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <tr key={`${item.partNumber || 'item'}-${index}`}>
              <td className="text-center">{index + 1}</td>
              <td>{item.partNumber || '-'}</td>
              <td>{item.itemName || '-'}</td>
              <td className="text-center">{item.unit || '-'}</td>
              {tiers.map((tier) => {
                const price = item.tierPrices?.[tier.id];
                return <td key={`price-${tier.id}`} className="text-right">{price === '' || price == null ? '—' : showMoney(price)}</td>;
              })}
              <td className="text-right">{item.gst != null && item.gst !== '' ? `${item.gst}%` : '0%'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

export default QuantityPricingEntryTable;

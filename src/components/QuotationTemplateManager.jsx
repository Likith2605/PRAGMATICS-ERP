import React, { useMemo, useState } from 'react';
import {
  createQuotationTemplate,
  duplicateQuotationTemplate,
  setQuotationTemplateActive,
  updateQuotationTemplate
} from '../services/quotationApi.js';
import { isAdmin } from '../utils/auth.js';
import ButtonLoader from './loading/ButtonLoader.jsx';

const clone = (value) => JSON.parse(JSON.stringify(value));
const fieldTypes = ['text', 'textarea', 'number', 'select', 'readonly'];
const requiredColumns = new Set(['itemName', 'quantity', 'unitPrice', 'amount', 'partNumber', 'unit']);

const asDefinition = (template, config = template.config) => ({
  name: template.name || template.label,
  description: template.description || '',
  templateType: template.templateType || config.templateType || 'standard',
  config: clone(config)
});

const TemplatePreview = ({ definition }) => {
  const config = definition.config;
  const tiers = config.quantityTiers || [];
  return (
    <div className="quotation-template-preview" style={{ overflowX: 'auto', border: '1px solid #cbd5e1', padding: 16, borderRadius: 8 }}>
      <h3>{config.header?.title || 'Quotation'}</h3>
      {config.header?.text && <p>{config.header.text}</p>}
      {config.display?.currency !== false && <p>Prices shown in selected quotation currency</p>}
      <table className="item-table">
        <thead>
          <tr>
            <th>SL.No</th>
            {(config.columns || []).filter((column) => !['selectedTier', 'unitPrice'].includes(column.id)).map((column) => (
              <th key={column.id}>{column.label}{column.required ? ' *' : ''}</th>
            ))}
            {config.templateType === 'quantity_based' && tiers.map((tier) => <th key={tier.id}>{tier.label || 'Quantity tier'}</th>)}
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>1</td>
            {(config.columns || []).filter((column) => !['selectedTier', 'unitPrice'].includes(column.id)).map((column) => (
              <td key={column.id}>{column.id === 'amount' ? 'Calculated' : column.label}</td>
            ))}
            {config.templateType === 'quantity_based' && tiers.map((tier) => <td key={tier.id}>Unit price</td>)}
          </tr>
        </tbody>
      </table>
      {config.display?.tax !== false && <p>Subtotal · Tax · Grand Total</p>}
      {config.display?.terms !== false && <p>{config.termsAndConditions || 'Terms and conditions'}</p>}
      {config.footer && <p>{config.footer}</p>}
    </div>
  );
};

const QuotationTemplateManager = ({ templates, onClose, onSaved }) => {
  const [editing, setEditing] = useState(null);
  const [definition, setDefinition] = useState(null);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const columnsLocked = Boolean(editing?.builtIn && editing.id !== 'quantity_based_pricing');

  const seedConfig = useMemo(() => ({
    standard: templates.find((template) => template.templateType === 'standard')?.config,
    quantity_based: templates.find((template) => template.templateType === 'quantity_based')?.config
  }), [templates]);

  const startNew = () => {
    const config = seedConfig.standard;
    if (!config) {
      setError('Standard template configuration is not available from PostgreSQL.');
      return;
    }
    setEditing(null);
    setDefinition({ name: '', description: '', templateType: 'standard', config: clone(config) });
    setError('');
  };

  const startEdit = (template) => {
    setEditing(template);
    setDefinition(asDefinition(template));
    setError('');
  };

  const changeType = (type) => {
    const config = seedConfig[type];
    if (!config) {
      setError(`No ${type} template configuration is available.`);
      return;
    }
    setDefinition((current) => ({ ...current, templateType: type, config: clone(config) }));
  };

  const updateConfig = (key, value) => {
    setDefinition((current) => ({ ...current, config: { ...current.config, [key]: value } }));
  };

  const updateColumn = (index, key, value) => {
    const columns = [...definition.config.columns];
    columns[index] = { ...columns[index], [key]: value };
    updateConfig('columns', columns);
  };

  const moveColumn = (index, direction) => {
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= definition.config.columns.length) return;
    const columns = [...definition.config.columns];
    [columns[index], columns[nextIndex]] = [columns[nextIndex], columns[index]];
    updateConfig('columns', columns);
  };

  const addColumn = () => {
    const id = `custom_${Date.now().toString(36)}`;
    updateConfig('columns', [...definition.config.columns, { id, label: 'New Field', type: 'text', required: false }]);
  };

  const removeColumn = (index) => {
    const column = definition.config.columns[index];
    if (requiredColumns.has(column.id)) {
      setError(`${column.label} is used by quotation calculations and cannot be removed.`);
      return;
    }
    updateConfig('columns', definition.config.columns.filter((_, columnIndex) => columnIndex !== index));
  };

  const addTier = () => {
    const tier = { id: `tier-${Date.now().toString(36)}`, threshold: '', label: '' };
    updateConfig('quantityTiers', [...(definition.config.quantityTiers || []), tier]);
  };

  const updateTier = (index, key, value) => {
    const tiers = [...(definition.config.quantityTiers || [])];
    tiers[index] = { ...tiers[index], [key]: key === 'threshold' ? value : value };
    updateConfig('quantityTiers', tiers);
  };

  const removeTier = (index) => {
    updateConfig('quantityTiers', (definition.config.quantityTiers || []).filter((_, tierIndex) => tierIndex !== index));
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const saved = editing
        ? await updateQuotationTemplate(editing.id, definition, editing.version)
        : await createQuotationTemplate(definition);
      onSaved(saved);
      setDefinition(null);
    } catch (saveError) {
      setError(saveError.message || 'Template could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  const duplicate = async (template) => {
    setError('');
    try {
      const copied = await duplicateQuotationTemplate(template.id, `${template.name} Copy`);
      onSaved(copied);
      startEdit(copied);
    } catch (duplicateError) {
      setError(duplicateError.message || 'Template could not be duplicated.');
    }
  };

  const toggleActive = async (template) => {
    setError('');
    try {
      const updated = await setQuotationTemplateActive(template.id, !template.active, template.version);
      onSaved(updated);
    } catch (statusError) {
      setError(statusError.message || 'Template status could not be updated.');
    }
  };

  if (!isAdmin()) {
    return <div role="alert" className="template-modal-backdrop"><div className="template-modal">Administrator access is required.</div></div>;
  }

  return (
    <div className="template-modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="template-modal quotation-template-manager" role="dialog" aria-modal="true" aria-labelledby="quotation-template-manager-title" onMouseDown={(event) => event.stopPropagation()}>
        <div className="template-modal-header">
          <div>
            <h3 id="quotation-template-manager-title">Quotation Templates</h3>
            <p>Create, configure, preview, duplicate, and manage active quotation formats.</p>
          </div>
          <button type="button" className="template-modal-close" onClick={onClose} aria-label="Close">×</button>
        </div>

        {error && <div role="alert" className="form-error">{error}</div>}
        {!definition ? (
          <>
            <div className="quotation-template-manager-list">
              {templates.map((template) => (
                <div key={template.id} className="quotation-template-manager-row">
                  <div>
                    <strong>{template.name}</strong> <span>v{template.version}{template.builtIn ? ' · Built-in' : ''}{template.active ? '' : ' · Inactive'}</span>
                    <div className="field-hint">{template.description || template.templateType}</div>
                  </div>
                  <div className="quotation-template-manager-actions">
                    <button type="button" className="button-secondary button-small" onClick={() => { setDefinition(asDefinition(template)); setEditing(template); setPreview(true); }}>Preview</button>
                    <button type="button" className="button-secondary button-small" onClick={() => duplicate(template)}>Duplicate</button>
                    <button type="button" className="button-secondary button-small" onClick={() => startEdit(template)}>Edit</button>
                    <button type="button" className="button-secondary button-small" disabled={template.id === 'standard_part'} onClick={() => toggleActive(template)}>
                      {template.active ? 'Deactivate' : 'Activate'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="template-modal-actions">
              <button type="button" className="button-secondary" onClick={onClose}>Close</button>
              <button type="button" className="button-primary" onClick={startNew}>+ Add New Template</button>
            </div>
          </>
        ) : preview ? (
          <>
            <TemplatePreview definition={definition} />
            <div className="template-modal-actions">
              <button type="button" className="button-secondary" onClick={() => setPreview(false)}>Back to Editor</button>
            </div>
          </>
        ) : (
          <div className="quotation-template-editor">
            <div className="section-grid">
              <label className="field-group">Template Name *
                <input value={definition.name} onChange={(event) => setDefinition((current) => ({ ...current, name: event.target.value }))} maxLength={100} />
              </label>
              <label className="field-group">Template Type
                <select value={definition.templateType} disabled={Boolean(editing)} onChange={(event) => changeType(event.target.value)}>
                  <option value="standard">Standard quotation</option>
                  <option value="quantity_based">Quantity-based pricing</option>
                </select>
              </label>
              <label className="field-group full-width">Description
                <textarea value={definition.description} onChange={(event) => setDefinition((current) => ({ ...current, description: event.target.value }))} maxLength={1000} />
              </label>
            </div>

            <h4>Columns and required fields</h4>
            <div className="quotation-template-columns">
              {definition.config.columns.map((column, index) => (
                <div key={column.id} className="quotation-template-column">
                  <input aria-label={`Column name ${index + 1}`} value={column.label} disabled={columnsLocked} onChange={(event) => updateColumn(index, 'label', event.target.value)} />
                  <select aria-label={`Column type ${index + 1}`} value={column.type} disabled={columnsLocked} onChange={(event) => updateColumn(index, 'type', event.target.value)}>
                    {fieldTypes.map((type) => <option key={type} value={type}>{type}</option>)}
                  </select>
                  <label><input type="checkbox" checked={Boolean(column.required)} disabled={columnsLocked} onChange={(event) => updateColumn(index, 'required', event.target.checked)} /> Required</label>
                  <button type="button" className="button-secondary button-small" disabled={columnsLocked} onClick={() => moveColumn(index, -1)} aria-label="Move column up">↑</button>
                  <button type="button" className="button-secondary button-small" disabled={columnsLocked} onClick={() => moveColumn(index, 1)} aria-label="Move column down">↓</button>
                  <button type="button" className="button-secondary button-small" disabled={columnsLocked} onClick={() => removeColumn(index)}>Remove</button>
                </div>
              ))}
              <button type="button" className="button-secondary button-small" disabled={columnsLocked} onClick={addColumn}>+ Add Column</button>
            </div>

            {definition.templateType === 'quantity_based' && (
              <>
                <h4>Quantity tiers</h4>
                <p className="field-hint">Thresholds must be unique, positive whole numbers, in ascending order. Range pricing uses the first tier whose threshold covers the order quantity.</p>
                <div className="quotation-template-tiers">
                  {(definition.config.quantityTiers || []).map((tier, index) => (
                    <div key={tier.id} className="quotation-template-tier">
                      <input type="number" min="1" step="1" aria-label={`Threshold ${index + 1}`} value={tier.threshold} onChange={(event) => updateTier(index, 'threshold', event.target.value)} placeholder="Threshold (pcs)" />
                      <input aria-label={`Tier label ${index + 1}`} value={tier.label} onChange={(event) => updateTier(index, 'label', event.target.value)} placeholder="e.g. Up to 500 pcs" />
                      <button type="button" className="button-secondary button-small" onClick={() => removeTier(index)}>Remove Tier</button>
                    </div>
                  ))}
                  <button type="button" className="button-secondary button-small" onClick={addTier}>+ Add Quantity Tier</button>
                </div>
                <label className="field-group">Quantity tier matching rule
                  <select value={definition.config.pricing?.tierRule || 'ranges'} onChange={(event) => updateConfig('pricing', { ...definition.config.pricing, tierRule: event.target.value })}>
                    <option value="ranges">Use the first configured tier covering the order quantity</option>
                    <option value="exact">Require the order quantity to exactly match a threshold</option>
                  </select>
                </label>
              </>
            )}

            <h4>Units, tax, currency and document layout</h4>
            <div className="section-grid">
              <label className="field-group full-width">Unit options (one per line)
                <textarea value={(definition.config.units || []).join('\n')} onChange={(event) => updateConfig('units', event.target.value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean))} />
              </label>
              <label className="field-group">Default GST %
                <input type="number" min="0" max="100" value={definition.config.tax?.defaultGst ?? 18} onChange={(event) => updateConfig('tax', { ...definition.config.tax, defaultGst: event.target.value })} />
              </label>
              <label className="field-group">Page size
                <select value={definition.config.layout?.pageSize || 'A4'} onChange={(event) => updateConfig('layout', { ...definition.config.layout, pageSize: event.target.value })}>
                  <option>A4</option><option>A3</option><option>Letter</option>
                </select>
              </label>
              <label className="field-group">Orientation
                <select value={definition.config.layout?.orientation || (definition.templateType === 'quantity_based' ? 'landscape' : 'portrait')} onChange={(event) => updateConfig('layout', { ...definition.config.layout, orientation: event.target.value })}>
                  <option value="portrait">Portrait</option><option value="landscape">Landscape</option>
                </select>
              </label>
              <label className="field-group full-width">Logo URL (HTTPS or image data URL)
                <input value={definition.config.branding?.logoUrl || ''} onChange={(event) => updateConfig('branding', { ...definition.config.branding, logoUrl: event.target.value })} />
              </label>
              <label className="field-group">Document title
                <input value={definition.config.header?.title || ''} onChange={(event) => updateConfig('header', { ...definition.config.header, title: event.target.value })} />
              </label>
              <label className="field-group">Header text
                <input value={definition.config.header?.text || ''} onChange={(event) => updateConfig('header', { ...definition.config.header, text: event.target.value })} />
              </label>
              <label className="field-group full-width">Default Terms and Conditions
                <textarea value={definition.config.termsAndConditions || ''} onChange={(event) => updateConfig('termsAndConditions', event.target.value)} />
              </label>
              <label className="field-group full-width">Footer
                <textarea value={definition.config.footer || ''} onChange={(event) => updateConfig('footer', event.target.value)} />
              </label>
            </div>
            <div className="quotation-template-display-options">
              {[
                ['currency', 'Display quotation currency'],
                ['tax', 'Calculate and display tax'],
                ['companyInfo', 'Show company information'],
                ['customerInfo', 'Show customer information'],
                ['terms', 'Show terms and conditions'],
                ['header', 'Show document header'],
                ['footer', 'Show document footer']
              ].map(([key, label]) => (
                <label key={key}>
                  <input type="checkbox" checked={definition.config.display?.[key] !== false} onChange={(event) => updateConfig('display', { ...definition.config.display, [key]: event.target.checked })} />
                  {label}
                </label>
              ))}
            </div>
            {error && <div role="alert" className="form-error">{error}</div>}
            <div className="template-modal-actions">
              <button type="button" className="button-secondary" onClick={() => { setDefinition(null); setEditing(null); }}>Cancel</button>
              <button type="button" className="button-secondary" onClick={() => setPreview(true)}>Preview</button>
              <button type="button" className="button-primary" onClick={save} disabled={saving}>{(saving) && <ButtonLoader />}{(saving) && <ButtonLoader />}{saving ? 'Saving' : 'Save Template'}</button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};

export default QuotationTemplateManager;

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { generateRegisterPDF } from '../services/pdfGenerator.js';
import { VENDOR_CATEGORIES } from '../utils/vendorMaster.js';
import { listMasters, createMaster, createVendorBatch, updateMaster, deleteMaster } from '../services/masterApi.js';
import { listProcurementRecords, listPurchaseOrders, listSupplierInvoicesApi } from '../services/procurementIntakeApi.js';
import { listAdvances } from '../services/advanceApi.js';
import { listPurchaseReturns } from '../services/commercialReturnsApi.js';
import { isAdmin } from '../utils/auth.js';
import * as XLSX from 'xlsx';
import {
  isVendorExcelFile,
  parseVendorImportWorkbook,
  submitVendorImport
} from '../utils/vendorExcelImport.js';
import ButtonLoader from '../components/loading/ButtonLoader.jsx';
import { TableSkeletonRows } from '../components/loading/TableSkeleton.jsx';
import DeleteIconButton from '../components/DeleteIconButton.jsx';

const EMPTY_FORM = { product: '', name: '', vendorCode: '', address: '', contactPerson: '', phone: '', email: '' };

const norm = (v) => String(v || '').trim().toLowerCase();

const VendorMasterPage = () => {
  const [vendors, setVendors] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [showModal, setShowModal] = useState(false);
  const [editSeq, setEditSeq] = useState(null);
  const [editVersion, setEditVersion] = useState(0);
  const [form, setForm] = useState(EMPTY_FORM);
  const [error, setError] = useState('');
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [importPreview, setImportPreview] = useState(null);
  const [importResult, setImportResult] = useState(null);
  const [importError, setImportError] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const importInputRef = useRef(null);

  const refresh = async () => {
    const records = await listMasters('vendors');
    setVendors(records);
    setLoadError('');
    return records;
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    listMasters('vendors')
      .then((records) => { if (active) { setVendors(records); setLoadError(''); } })
      .catch((err) => { if (active) setLoadError(err.message || 'Vendors could not be loaded from PostgreSQL.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const productOptions = useMemo(() => {
    const set = new Set(VENDOR_CATEGORIES.slice(1));
    vendors.forEach((vendor) => { if (vendor.product) set.add(vendor.product); });
    return [...set];
  }, [vendors]);

  /* Usage counts come from PostgreSQL-backed lists (Purchase Orders and
   * Supplier Invoices are owned by the API); the browser copies are caches of
   * those confirmed responses. */
  const [serverPOs, setServerPOs] = useState([]);
  const [serverInvoices, setServerInvoices] = useState([]);
  const [serverAdvances, setServerAdvances] = useState([]);
  const [serverReturns, setServerReturns] = useState([]);
  const [serverEnquiries, setServerEnquiries] = useState([]);
  const [serverQuotations, setServerQuotations] = useState([]);
  const [usageLoadError, setUsageLoadError] = useState('');
  useEffect(() => {
    let active = true;
    Promise.all([
      listPurchaseOrders(),
      listSupplierInvoicesApi(),
      listAdvances('supplier'),
      listPurchaseReturns(),
      listProcurementRecords('vendorEnquiry'),
      listProcurementRecords('vendorQuotation')
    ])
      .then(([orders, invoices, advances, returns, enquiries, quotations]) => {
        if (!active) return;
        setServerPOs(orders);
        setServerInvoices(invoices);
        setServerAdvances(advances);
        setServerReturns(returns);
        setServerEnquiries(enquiries);
        setServerQuotations(quotations);
        setUsageLoadError('');
      })
      .catch((error) => { if (active) setUsageLoadError(`Usage counts could not be loaded from PostgreSQL: ${error.message}`); });
    return () => { active = false; };
  }, []);

  const usageSources = useMemo(
    () => ({
      pos: serverPOs,
      bills: serverInvoices,
      advances: serverAdvances,
      returns: serverReturns,
      enquiries: serverEnquiries,
      quotations: serverQuotations
    }),
    [serverPOs, serverInvoices, serverAdvances, serverReturns, serverEnquiries, serverQuotations]
  );

  const usageFor = (name) => {
    const n = norm(name);
    const eq = (v) => norm(v) === n;
    const po = usageSources.pos.filter((r) => eq(r.vendor) || eq(r.vendorDetails?.companyName)).length;
    const bill = usageSources.bills.filter((r) => eq(r.vendor) || eq(r.vendorDetails?.companyName)).length;
    const adv = usageSources.advances.filter((r) => eq(r.party)).length;
    const ret = usageSources.returns.filter((r) => eq(r.returnedTo) || eq(r.supplier)).length;
    const enq = usageSources.enquiries.filter((r) => (r.vendors || []).some((v) => eq(v.name))).length;
    const vq = usageSources.quotations.filter((r) => eq(r.vendorName)).length;
    return { po, bill, adv, ret, enq, vq, total: po + bill + adv + ret + enq + vq };
  };

  const filtered = useMemo(() => {
    const q = norm(search);
    return vendors.filter((v) => {
      if (category && norm(v.product) !== norm(category)) return false;
      if (!q) return true;
      return (
        norm(v.name).includes(q) ||
        norm(v.product).includes(q) ||
        norm(v.address).includes(q) ||
        norm(v.contactPerson).includes(q) ||
        norm(v.phone).includes(q) ||
        norm(v.email).includes(q)
      );
    });
  }, [vendors, search, category]);

  const openAdd = () => {
    setEditSeq(null);
    setEditVersion(0);
    setForm(EMPTY_FORM);
    setError('');
    setShowModal(true);
  };

  const openEdit = (v) => {
    setEditSeq(v.seq);
    setEditVersion(Number(v.version) || 1);
    setForm({
      product: v.product || '',
      name: v.name || '',
      vendorCode: v.vendorCode || '',
      address: v.address || '',
      contactPerson: v.contactPerson || '',
      phone: v.phone || '',
      email: v.email || ''
    });
    setError('');
    setShowModal(true);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setError('');
    if (!form.name.trim()) return setError('Vendor name is required.');
    const payload = {
      product: form.product.trim() || 'Other',
      name: form.name.trim(),
      vendorCode: form.vendorCode.trim(),
      address: form.address.trim(),
      contactPerson: form.contactPerson.trim(),
      phone: form.phone.trim(),
      email: form.email.trim()
    };
    setBusy(true);
    try {
      if (editSeq != null) {
        const vendor = vendors.find((v) => String(v.seq) === String(editSeq));
        if (!vendor) throw new Error('Vendor record is no longer available. Refresh and try again.');
        await updateMaster('vendors', vendor.id, payload, editVersion);
      } else {
        await createMaster('vendors', payload);
      }
      await refresh();
      setShowModal(false);
    } catch (err) {
      if (err.status === 409) {
        setError(`${err.message} The PostgreSQL copy was kept. Refreshing the list.`);
        refresh().catch(() => {});
      } else setError(err.message || 'Vendor could not be saved. Please try again.');
    } finally { setBusy(false); }
  };

  const handleDelete = async (v) => {
    const u = usageFor(v.name);
    if (u.total > 0) { window.alert(`Supplier ${v.name} is referenced by ${u.total} business record(s) and cannot be deleted.`); return; }
    const warn = `Delete unused supplier "${v.name}" from the Vendor Master?`;
    if (!window.confirm(warn)) return;
    setBusy(true);
    try {
      await deleteMaster('vendors', v.id, Number(v.version) || 1, 'Deleted unused supplier from Vendor Master');
      await refresh();
    } catch (err) {
      window.alert(err.message || 'Vendor could not be deleted.');
      if (err.status === 409) refresh().catch(() => {});
    } finally { setBusy(false); }
  };

  const usageLabel = (u) => {
    const parts = [];
    if (u.po) parts.push(`PO ${u.po}`);
    if (u.bill) parts.push(`Bill ${u.bill}`);
    if (u.adv) parts.push(`Adv ${u.adv}`);
    if (u.ret) parts.push(`Ret ${u.ret}`);
    if (u.enq) parts.push(`Enq ${u.enq}`);
    if (u.vq) parts.push(`VQ ${u.vq}`);
    return parts.length ? parts.join(' · ') : '—';
  };

  const handlePDF = () => {
    const cols = [
      { header: 'Sl.No' },
      { header: 'Product / Service' },
      { header: 'Vendor Name' },
      { header: 'Address' },
      { header: 'Phone' },
      { header: 'Email' },
      { header: 'POs', align: 'right' },
      { header: 'Bills', align: 'right' },
      { header: 'Advances', align: 'right' },
      { header: 'Returns', align: 'right' },
      { header: 'Enquiries', align: 'right' },
      { header: 'Quotations', align: 'right' }
    ];
    generateRegisterPDF({
      title: 'Vendor Master',
      subTitle: `${filtered.length} vendor(s)`,
      period: `Filter: ${category || 'All Categories'}${search ? ` · Search: "${search}"` : ''}`,
      columns: cols,
      rows: filtered.map((v) => {
        const u = usageFor(v.name);
        return [
          String(v.seq),
          v.product || '',
          v.name,
          v.address || '-',
          v.phone || '-',
          v.email || '-',
          String(u.po),
          String(u.bill),
          String(u.adv),
          String(u.ret),
          String(u.enq),
          String(u.vq)
        ];
      }),
      footer: ['TOTAL', '', `${filtered.length} vendors`, '', '', '', '', '', '', '', '', ''],
      filename: `Vendor-Master-${new Date().toISOString().slice(0, 10)}`
    });
  };

  const downloadVendorTemplate = async () => {
    setImportBusy(true);
    try {
      const { buildVendorImportTemplateWorkbook } = await import('../utils/vendorExcelTemplate.js');
      const workbook = buildVendorImportTemplateWorkbook();
      const buffer = await workbook.xlsx.writeBuffer();
      const url = URL.createObjectURL(new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'vendor-master-import-template.xlsx';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (templateError) {
      setLoadError(templateError.message || 'The Vendor Master Excel template could not be downloaded.');
    } finally {
      setImportBusy(false);
    }
  };

  const openImportPicker = () => {
    setShowImportDialog(true);
    setImportPreview(null);
    setImportResult(null);
    setImportError('');
    importInputRef.current?.click();
  };

  const handleImportFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportPreview(null);
    setImportResult(null);
    setImportError('');
    if (!isVendorExcelFile(file.name)) {
      setImportError('Choose an .xlsx workbook.');
      return;
    }

    setImportBusy(true);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false, formula: false });
      const existingVendors = await listMasters('vendors', { includeDeleted: true });
      const parsed = parseVendorImportWorkbook(workbook, { existingVendors });
      if (parsed.fileError) {
        setImportError(parsed.fileError);
        return;
      }
      setImportPreview({ fileName: file.name, ...parsed });
    } catch (readError) {
      setImportError(readError.message || 'The selected file could not be read as a Vendor Master workbook.');
    } finally {
      setImportBusy(false);
    }
  };

  const confirmVendorImport = async () => {
    if (!importPreview || importBusy) return;
    setImportBusy(true);
    try {
      const summary = await submitVendorImport(
        importPreview.rows,
        (records) => createVendorBatch(records)
      );
      if (summary.imported) {
        try {
          await refresh();
        } catch (refreshError) {
          setLoadError(refreshError.message || 'Vendors were imported, but the list could not be refreshed.');
        }
      }
      setImportResult(summary);
    } finally {
      setImportBusy(false);
    }
  };

  return (
    <section className="page-section">
      {usageLoadError && <div role="alert" className="form-error" style={{ marginBottom: 12 }}>{usageLoadError}</div>}
      {loadError && <div role="alert" className="form-error" style={{ marginBottom: 12 }}>{loadError} <button type="button" className="button-secondary button-small" onClick={() => refresh().catch((err) => setLoadError(err.message))}>Retry</button></div>}
      <div className="page-header">
        <div>
          <h1 className="page-title">Vendor Master</h1>
        </div>
        <div className="header-actions">
          <button type="button" className="button-primary" onClick={openAdd} disabled={loading || busy || importBusy}>
            + Add Vendor
          </button>
          <button type="button" className="button-secondary" onClick={openImportPicker} disabled={loading || busy || importBusy}>
            Import Excel
          </button>
          <button type="button" className="button-secondary" onClick={downloadVendorTemplate} disabled={importBusy}>
            Download Excel Template
          </button>
          <input
            ref={importInputRef}
            hidden
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={handleImportFile}
            aria-label="Select Vendor Master Excel file"
          />
        </div>
      </div>

      <div className="content-block report-register">
        <div className="block-header">
          <h3 className="block-title">Vendors</h3>
          <span className="muted-text">
            {filtered.length} shown / {vendors.length} total
          </span>
        </div>

        <div className="report-filter-bar">
          <input
            type="text"
            className="action-select form-input search-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name / product / address / phone / email..."
          />
          <select className="action-select" value={category} onChange={(e) => setCategory(e.target.value === 'All Categories' ? '' : e.target.value)}>
            <option value="">All Categories</option>
            {productOptions.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <button type="button" className="button-secondary button-small" onClick={handlePDF} disabled={loading}>
            Download PDF
          </button>
          <button type="button" className="button-secondary button-small" onClick={() => window.print()} disabled={loading}>
            Print
          </button>
        </div>

        <div className="history-table-wrapper">
          <table className="history-table report-table">
            <thead>
              <tr>
                <th>SL.No</th>
                <th>Product / Service</th>
                <th>Vendor Name</th>
                <th>Address</th>
                <th>Contact Details</th>
                <th>Used In</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <TableSkeletonRows columns={7} rows={6} />
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="no-history-row">
                    {vendors.length === 0 ? 'No vendors on record. Add the first vendor.' : 'No vendors match the search / category.'}
                  </td>
                </tr>
              ) : (
                filtered.map((v) => {
                  const u = usageFor(v.name);
                  return (
                    <tr key={v.id}>
                      <td>{v.seq}</td>
                      <td>{v.product || '-'}</td>
                      <td>
                        <strong>{v.name}</strong>
                      </td>
                      <td>{v.address || '-'}</td>
                      <td>
                        {v.contactPerson || v.phone || v.email ? (
                          <>
                            {v.contactPerson && <div>{v.contactPerson}</div>}
                            {v.phone && <div>{v.phone}</div>}
                            {v.email && <div>{v.email}</div>}
                          </>
                        ) : (
                          '-'
                        )}
                      </td>
                      <td className="vendor-usage-cell">{usageLabel(u)}</td>
                      <td>
                        <button type="button" className="button-secondary button-small" onClick={() => openEdit(v)} disabled={busy || importBusy}>
                          Edit
                        </button>{' '}
                        {isAdmin() && u.total === 0 && <DeleteIconButton type="button" className="button-secondary button-small danger" onClick={() => handleDelete(v)} disabled={busy || importBusy} />}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showModal && (
        <div className="template-modal-backdrop" onClick={() => setShowModal(false)}>
          <div className="template-modal" onClick={(e) => e.stopPropagation()}>
            <div className="template-modal-header">
              <h3>{editSeq != null ? `Edit Vendor #${editSeq}` : 'Add Vendor'}</h3>
              <button type="button" className="template-modal-close" onClick={() => setShowModal(false)} aria-label="Close">
                &times;
              </button>
            </div>

            <form className="form-grid" onSubmit={handleSave}>
              <div className="form-field">
                <label>Product / Service</label>
                <input
                  type="text"
                  className="action-select form-input"
                  list="vendor-master-products"
                  value={form.product}
                  onChange={(e) => setForm({ ...form, product: e.target.value })}
                  placeholder="e.g. Machining, Hardware"
                />
                <datalist id="vendor-master-products">
                  {productOptions.map((p) => (
                    <option key={p} value={p} />
                  ))}
                </datalist>
              </div>
              <div className="form-field">
                <label>Vendor Name *</label>
                <input
                  type="text"
                  className="action-select form-input"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="Company name"
                />
              </div>
              <div className="form-field">
                <label>Vendor Code</label>
                <input
                  type="text"
                  className="action-select form-input"
                  value={form.vendorCode}
                  onChange={(e) => setForm({ ...form, vendorCode: e.target.value })}
                  placeholder="Preserved from the vendor master"
                />
              </div>
              <div className="form-field">
                <label>Contact Person</label>
                <input
                  type="text"
                  className="action-select form-input"
                  value={form.contactPerson}
                  onChange={(e) => setForm({ ...form, contactPerson: e.target.value })}
                  placeholder="Contact person"
                />
              </div>
              <div className="form-field" style={{ gridColumn: '1 / -1' }}>
                <label>Address</label>
                <input
                  type="text"
                  className="action-select form-input"
                  value={form.address}
                  onChange={(e) => setForm({ ...form, address: e.target.value })}
                  placeholder="Street, area, city - PIN"
                />
              </div>
              <div className="form-field">
                <label>Phone (WhatsApp)</label>
                <input
                  type="tel"
                  className="action-select form-input"
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                  placeholder="e.g. +91 9876543210"
                />
              </div>
              <div className="form-field">
                <label>Email</label>
                <input
                  type="email"
                  className="action-select form-input"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  placeholder="purchase@vendor.com"
                />
              </div>

              {error && (
                <div className="form-field" style={{ gridColumn: '1 / -1' }}>
                  <div className="form-error">{error}</div>
                </div>
              )}

              <div className="form-field" style={{ gridColumn: '1 / -1', display: 'flex', gap: '10px' }}>
                <button type="submit" className="button-primary" disabled={busy}>
                  {(busy) && <ButtonLoader />}{busy ? 'Saving' : editSeq != null ? 'Save Changes' : '+ Add Vendor'}
                </button>
                <button type="button" className="button-secondary" onClick={() => setShowModal(false)} disabled={busy}>
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showImportDialog && (
        <div className="template-modal-backdrop" onClick={() => !importBusy && setShowImportDialog(false)}>
          <div className="template-modal" style={{ width: 'min(1120px, 100%)' }} onClick={(event) => event.stopPropagation()}>
            <div className="template-modal-header">
              <div>
                <h3>Import Vendors from Excel</h3>
                <p>{importPreview?.fileName || 'Choose a Vendor Master .xlsx workbook to preview its records.'}</p>
              </div>
              <button
                type="button"
                className="template-modal-close"
                onClick={() => !importBusy && setShowImportDialog(false)}
                aria-label="Close import preview"
                disabled={importBusy}
              >
                &times;
              </button>
            </div>

            {importBusy && <p role="status">Reading or saving vendor records…</p>}
            {importError && <div role="alert" className="form-error">{importError}</div>}

            {importPreview && !importResult && (
              <>
                <div className="report-filter-bar" aria-live="polite">
                  <strong>Total rows: {importPreview.total}</strong>
                  <strong>Valid: {importPreview.valid}</strong>
                  <strong>Invalid: {importPreview.total - importPreview.valid}</strong>
                  <strong>Duplicate: {importPreview.duplicates}</strong>
                </div>
                <div className="history-table-wrapper" style={{ maxHeight: '52vh', overflow: 'auto' }}>
                  <table className="history-table report-table">
                    <thead>
                      <tr>
                        <th>Excel Row</th>
                        <th>Vendor Name</th>
                        <th>Vendor Code</th>
                        <th>Product / Service</th>
                        <th>Contact Person</th>
                        <th>Address</th>
                        <th>Phone</th>
                        <th>Email</th>
                        <th>GSTIN</th>
                        <th>PAN</th>
                        <th>Status</th>
                        <th>Validation</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importPreview.rows.map((row) => (
                        <tr key={row.rowNumber}>
                          <td>{row.rowNumber}</td>
                          <td>{row.data.name || '—'}</td>
                          <td>{row.data.vendorCode || '—'}</td>
                          <td>{row.data.product || '—'}</td>
                          <td>{row.data.contactPerson || '—'}</td>
                          <td>{row.data.address || '—'}</td>
                          <td>{row.data.phone || '—'}</td>
                          <td>{row.data.email || '—'}</td>
                          <td>{row.data.gstin || '—'}</td>
                          <td>{row.data.pan || '—'}</td>
                          <td>{row.data.status}</td>
                          <td>
                            {row.errors.length
                              ? <span className="form-error">{row.errors.join(' ')}</span>
                              : <span>Ready to import</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="template-modal-actions">
                  <button type="button" className="button-secondary" onClick={() => setShowImportDialog(false)} disabled={importBusy}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="button-primary"
                    onClick={confirmVendorImport}
                    disabled={importBusy || importPreview.valid === 0}
                  >
                    {(importBusy) && <ButtonLoader />}{importBusy ? 'Importing' : `Import ${importPreview.valid} Valid Vendor(s)`}
                  </button>
                </div>
              </>
            )}

            {importResult && (
              <div>
                <div role="status" className="report-filter-bar">
                  <strong>Total rows: {importResult.total}</strong>
                  <strong>Imported: {importResult.imported}</strong>
                  <strong>Rejected: {importResult.rejected}</strong>
                  <strong>Database failures: {importResult.failed}</strong>
                  <strong>Duplicates: {importResult.duplicates}</strong>
                </div>
                {importResult.issues.length > 0 && (
                  <div className="history-table-wrapper" style={{ maxHeight: '42vh', overflow: 'auto' }}>
                    <table className="history-table report-table">
                      <thead><tr><th>Excel Row</th><th>Result</th><th>Reason</th></tr></thead>
                      <tbody>
                        {importResult.issues.map((issue) => (
                          <tr key={`${issue.rowNumber}-${issue.status}`}>
                            <td>{issue.rowNumber}</td>
                            <td>{issue.status}</td>
                            <td>{issue.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="template-modal-actions">
                  <button type="button" className="button-primary" onClick={() => setShowImportDialog(false)}>
                    Done
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};

export default VendorMasterPage;

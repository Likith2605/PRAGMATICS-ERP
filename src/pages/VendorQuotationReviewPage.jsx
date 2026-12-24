import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { isAdmin } from '../utils/permissions.js';
import {
  getProcurementRecord,
  getVendorQuotationRevisionHistory
} from '../services/procurementIntakeApi.js';
import { listMasters } from '../services/masterApi.js';
import { approveVendorQuotation, rejectVendorQuotation } from '../services/vendorQuotationApproval.js';
import { listProcurementDocuments, openProcurementDocument } from '../services/procurementDocumentApi.js';
import './vendor-quotation.css';

const formatDate = (value) => String(value || '').slice(0, 10) || '—';
const formatAmount = (value) => `₹ ${Number(value || 0).toLocaleString('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})}`;
const showValue = (value) => value === undefined || value === null || value === '' ? '—' : value;
const revisionActivityLabel = (event) => {
  if (event.type === 'REJECTED' && event.revisionNumber === 0) return 'Original quotation rejected';
  return ({
    REQUESTED: 'Revision request marked as sent',
    SUBMITTED: 'Revised quotation recorded',
    REJECTED: 'Revision rejected',
    APPROVED: 'Revision approved'
  })[event.type] || event.type.replaceAll('_', ' ');
};
const revisionActivityStatus = (event) => ({
  REQUESTED: 'Revision Requested',
  SUBMITTED: 'Pending Admin Approval',
  REJECTED: 'Rejected',
  APPROVED: 'Approved'
})[event.type] || event.type;
const findEnquiryVendor = (enquiry, quotation) => {
  const expectedId = String(quotation.vendorId || '').trim();
  const expectedName = String(quotation.vendorName || '').trim().toLowerCase();
  return (enquiry?.vendors || []).find((vendor) => {
    const ids = [vendor.vendorId, vendor.vendorMasterId, vendor.vendorSeq, vendor.seq]
      .map((id) => String(id || '').trim())
      .filter(Boolean);
    const name = String(vendor.name || vendor.vendorName || '').trim().toLowerCase();
    return (expectedId && ids.includes(expectedId)) || (expectedName && name === expectedName);
  }) || {};
};
const findMasterVendor = (vendors, quotation) => {
  const expectedId = String(quotation.vendorId || '').trim();
  const expectedName = String(quotation.vendorName || '').trim().toLowerCase();
  return (vendors || []).find((vendor) => {
    const ids = [vendor.id, vendor.seq, vendor.vendorCode, vendor.vendor_code]
      .map((id) => String(id || '').trim())
      .filter(Boolean);
    return (expectedId && ids.includes(expectedId)) ||
      String(vendor.name || '').trim().toLowerCase() === expectedName;
  }) || {};
};

const Detail = ({ label, value }) => (
  <div className="vq-review-detail">
    <span>{label}</span>
    <strong>{showValue(value)}</strong>
  </div>
);

const VendorQuotationReviewPage = () => {
  const { quotationNumber = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const canApprove = isAdmin();
  const [quotation, setQuotation] = useState(null);
  const [revisionHistory, setRevisionHistory] = useState({ revisions: [], followupEnquiries: [], activeRevisionNumber: 0 });
  const [documents, setDocuments] = useState([]);
  const [documentError, setDocumentError] = useState('');
  const [vendorDetails, setVendorDetails] = useState({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [detailsWarning, setDetailsWarning] = useState('');

  useEffect(() => {
    let active = true;
    const load = async () => {
      setLoading(true);
      setError('');
      setDetailsWarning('');
      setDocumentError('');
      try {
        const record = await getProcurementRecord('vendorQuotation', quotationNumber);
        if (!active) return;
        const [enquiryResult, vendorsResult, historyResult, documentsResult] = await Promise.allSettled([
          getProcurementRecord('vendorEnquiry', record.enquiryNumber),
          listMasters('vendors'),
          getVendorQuotationRevisionHistory(record.quotationNumber),
          listProcurementDocuments({ quotationNumber: record.quotationNumber })
        ]);
        if (!active) return;
        const warnings = [];
        const enquiry = enquiryResult.status === 'fulfilled' ? enquiryResult.value : null;
        const vendors = vendorsResult.status === 'fulfilled' ? vendorsResult.value : [];
        const history = historyResult.status === 'fulfilled' ? historyResult.value : { revisions: [], followupEnquiries: [], activeRevisionNumber: Number(record.activeRevisionNumber || 0) };
        const documentRows = documentsResult.status === 'fulfilled' ? documentsResult.value : [];
        if (enquiryResult.status === 'rejected') warnings.push(`Vendor Enquiry contact details could not be loaded: ${enquiryResult.reason.message}`);
        if (vendorsResult.status === 'rejected') warnings.push(`Vendor Master details could not be loaded: ${vendorsResult.reason.message}`);
        if (historyResult.status === 'rejected') warnings.push(`Quotation revision history could not be loaded: ${historyResult.reason.message}`);
        if (documentsResult.status === 'rejected') setDocumentError(`Procurement documents could not be loaded: ${documentsResult.reason.message}`);
        const enquiryVendor = findEnquiryVendor(enquiry, record);
        const masterVendor = findMasterVendor(vendors, record);
        setVendorDetails({
          contact: record.vendorContact || enquiryVendor.contact || enquiryVendor.contactPerson || masterVendor.contactPerson || '',
          email: record.vendorEmail || enquiryVendor.email || masterVendor.email || '',
          phone: record.vendorPhone || record.phone || enquiryVendor.phone || masterVendor.phone || '',
          gstin: record.vendorGstin || record.gstin || enquiryVendor.gstin || masterVendor.gstin || ''
        });
        const sourceItems = enquiry?.items || [];
        const items = (record.items || []).map((item, index) => {
          const sourceLine = Number(item.sourceLineNumber || item.indentLineNumber || 0);
          const source = sourceItems.find((candidate, sourceIndex) =>
            sourceLine > 0 &&
            Number(candidate.sourceLineNumber || candidate.indentLineNumber || sourceIndex + 1) === sourceLine
          ) || sourceItems[index] || {};
          return {
            ...source,
            ...item,
            materialName: item.materialName || source.materialName || source.partName || '',
            description: item.description || source.description || '',
            specification: item.specification || item.specifications || source.specification || source.specifications || '',
            requiredQty: item.requiredQty ?? source.enquiryQty ?? source.allocatedQty ?? source.requiredQty ?? source.shortageQty,
            quotedQty: item.quotedQty ?? item.quantity ?? item.requiredQty ?? source.enquiryQty ?? source.allocatedQty ?? source.requiredQty
          };
        });
        setQuotation({
          ...record,
          indentNumber: record.indentNumber || enquiry?.indentNumber || '',
          items
        });
        setRevisionHistory(history);
        setDocuments(documentRows);
        setDetailsWarning(warnings.join(' '));
      } catch (loadError) {
        if (active) setError(`Vendor Quotation could not be loaded: ${loadError.message}`);
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [quotationNumber]);

  const requestedRevisionNumber = Number(searchParams.get('revision'));
  const activeRevisionNumber = Number(revisionHistory.activeRevisionNumber || quotation?.activeRevisionNumber || 0);
  const activeRevision = revisionHistory.revisions.find((revision) => revision.revisionNumber === activeRevisionNumber);
  const activeRevisionEvent = activeRevision?.events?.[activeRevision.events.length - 1]?.type || '';
  const canDecideActiveRevision = quotation?.status === 'Received' &&
    activeRevisionEvent === 'SUBMITTED' &&
    (!requestedRevisionNumber || requestedRevisionNumber === activeRevisionNumber);
  const revisionPairs = useMemo(() => revisionHistory.revisions
    .slice()
    .sort((left, right) => left.revisionNumber - right.revisionNumber)
    .map((revision, index, revisions) => ({
      revision,
      previous: index > 0 ? revisions[index - 1] : null
    })), [revisionHistory.revisions]);

  const handleApprove = async () => {
    if (!canApprove || !quotation || !canDecideActiveRevision) return;
    if (!window.confirm(`Approve Vendor Quotation ${quotation.quotationNumber}?`)) return;
    try {
      setBusy(true);
      await approveVendorQuotation(quotation);
      window.alert(`Vendor Quotation ${quotation.quotationNumber} approved.`);
      navigate('/dashboard');
    } catch (actionError) {
      window.alert(actionError.message || 'Vendor Quotation approval failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async () => {
    if (!canApprove || !quotation || !canDecideActiveRevision) return;
    if (!window.confirm(`Reject Vendor Quotation ${quotation.quotationNumber}?`)) return;
    const rejectionReason = window.prompt(`Enter a reason for rejecting ${quotation.quotationNumber}:`);
    if (!rejectionReason?.trim()) return;
    try {
      setBusy(true);
      await rejectVendorQuotation(quotation, rejectionReason);
      window.alert(`Vendor Quotation ${quotation.quotationNumber} rejected.`);
      navigate('/dashboard');
    } catch (actionError) {
      window.alert(actionError.message || 'Vendor Quotation rejection failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page-section vq-review-page">
      <div className="page-header vq-review-header">
        <div>
          <h1>Vendor Quotation Review</h1>
          <p>Review the submitted quotation and its Purchase Indent reference.</p>
        </div>
        {quotation && <span className={`status-badge vq-review-status vq-review-status--${String(quotation.status).toLowerCase().replace(/\s+/g, '-')}`}>{quotation.status}</span>}
      </div>

      {loading ? <div className="content-block" role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></div>
        : error ? <div className="content-block form-error" role="alert">{error}</div>
          : quotation && <>
            {detailsWarning && <div className="content-block vq-review-warning" role="status">{detailsWarning}</div>}
            <section className="content-block" aria-labelledby="vq-review-quotation-title">
              <div className="block-header"><h2 id="vq-review-quotation-title">Quotation Details</h2></div>
              <div className="vq-review-detail-grid">
                <Detail label="Vendor Quotation Number" value={quotation.quotationNumber} />
                <Detail label="Vendor Name" value={quotation.vendorName} />
                <Detail label="Vendor Enquiry Number" value={quotation.enquiryNumber} />
                <Detail label="Purchase Indent Number" value={quotation.indentNumber} />
                <Detail label="Quotation Date" value={formatDate(quotation.quotationDate || quotation.createdAt)} />
                <Detail label="Valid Until" value={quotation.validity} />
                <Detail label="Submitted By" value={quotation.createdBy} />
                <Detail label="Submission Date" value={formatDate(quotation.submittedAt || quotation.createdAt)} />
                <Detail label="Current Approval Status" value={quotation.status} />
              </div>
            </section>

            <section className="content-block" aria-labelledby="vq-review-vendor-title">
              <div className="block-header"><h2 id="vq-review-vendor-title">Vendor Details</h2></div>
              <div className="vq-review-detail-grid">
                <Detail label="Vendor Name" value={quotation.vendorName} />
                <Detail label="Contact Person" value={vendorDetails.contact} />
                <Detail label="Email" value={vendorDetails.email} />
                <Detail label="Phone" value={vendorDetails.phone} />
                <Detail label="GSTIN" value={vendorDetails.gstin} />
              </div>
            </section>

            <section className="content-block" aria-labelledby="vq-review-material-title">
              <div className="block-header"><h2 id="vq-review-material-title">Material Details</h2></div>
              <div className="history-table-wrapper vq-review-table-wrapper">
                <table className="history-table">
                  <thead><tr>
                    <th>Material Name</th><th>Description</th><th>Specification</th><th>Unit</th>
                    <th>Required Quantity</th><th>Quoted Quantity</th><th>Unit Rate</th>
                    <th>Tax</th><th>Discount</th><th>Total Amount</th>
                  </tr></thead>
                  <tbody>{(quotation.items || []).map((item, index) => (
                    <tr key={`${item.materialCode || item.materialId || item.materialName || 'line'}-${index}`}>
                      <td>{showValue(item.materialName || item.materialId || item.materialCode)}</td>
                      <td>{showValue(item.description)}</td>
                      <td>{showValue(item.specification || item.specifications)}</td>
                      <td>{showValue(item.unit)}</td>
                      <td>{showValue(item.requiredQty)}</td>
                      <td>{showValue(item.quotedQty)}</td>
                      <td>{formatAmount(item.unitPrice)}</td>
                      <td>{Number(item.taxPct ?? item.tax) || 0}% · {formatAmount(item.taxAmount)}</td>
                      <td>{Number(item.discount) || 0}% · {formatAmount(item.discountAmount)}</td>
                      <td>{formatAmount(item.totalPrice)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <div className="vq-review-totals">
                <Detail label="Subtotal" value={formatAmount(quotation.subtotal)} />
                <Detail label="Discount" value={formatAmount(quotation.discountAmount)} />
                <Detail label="Taxable Amount" value={formatAmount(quotation.totalAmount)} />
                <Detail label="Tax" value={formatAmount(quotation.taxAmount)} />
                <Detail label="Total Amount" value={formatAmount(quotation.totalWithTax ?? quotation.totalAmount)} />
              </div>
            </section>

            <section className="content-block" aria-labelledby="vq-review-revisions-title">
              <div className="block-header">
                <h2 id="vq-review-revisions-title">Revision History and Comparison</h2>
                <span className="count-badge">Active: Revision {String(activeRevisionNumber).padStart(2, '0')}</span>
              </div>
              {revisionPairs.length === 0 ? <p>No saved revision history is available.</p> : (
                <div className="vq-review-revision-list">
                  {revisionPairs.map(({ revision, previous }) => {
                    const snapshot = revision.snapshot || {};
                    const previousSnapshot = previous?.snapshot || {};
                    const status = revision.events?.[revision.events.length - 1]?.type || 'Saved';
                    return (
                      <article key={revision.revisionNumber} className="vq-review-revision-card">
                        <div className="block-header">
                          <h3>Revision {String(revision.revisionNumber).padStart(2, '0')} {revision.revisionNumber === activeRevisionNumber ? '(Active)' : ''}</h3>
                          <span>{status} · {formatDate(revision.submittedAt)} · {revision.submittedBy || '—'}</span>
                        </div>
                        {revision.events?.filter((event) => ['REJECTED', 'REQUESTED'].includes(event.type)).map((event, index) => (
                          <p key={`${event.type}-${index}`} className={event.type === 'REJECTED' ? 'form-error' : ''}>
                            {event.type === 'REJECTED' ? 'Rejected' : 'Revision requested'} by {event.actorName || event.actorEmail || '—'}
                            {event.actorDepartment ? ` (${event.actorDepartment})` : ''}
                            {event.reason ? `: ${event.reason}` : ''} · {formatDate(event.at)}
                          </p>
                        ))}
                        <div className="history-table-wrapper vq-review-table-wrapper">
                          <table className="history-table">
                            <thead><tr>
                              <th>Material</th><th>Quantity</th><th>Unit Rate</th><th>Tax</th><th>Discount</th><th>Total</th>
                              {previous && <><th>Previous Rate</th><th>Previous Total</th></>}
                            </tr></thead>
                            <tbody>
                              {(snapshot.items || []).map((item, index) => {
                                const oldItem = (previousSnapshot.items || []).find((candidate) =>
                                  String(candidate.sourceLineNumber || candidate.materialCode || candidate.materialName) ===
                                  String(item.sourceLineNumber || item.materialCode || item.materialName)
                                ) || (previousSnapshot.items || [])[index];
                                return (
                                  <tr key={`${revision.revisionNumber}-${index}`}>
                                    <td>{item.materialName || item.materialCode || '—'}</td>
                                    <td>{showValue(item.quotedQty || item.requiredQty)}</td>
                                    <td>{formatAmount(item.unitPrice)}</td>
                                    <td>{Number(item.taxPct || 0)}%</td>
                                    <td>{Number(item.discount || 0)}%</td>
                                    <td>{formatAmount(item.totalPrice)}</td>
                                    {previous && <><td>{formatAmount(oldItem?.unitPrice)}</td><td>{formatAmount(oldItem?.totalPrice)}</td></>}
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        <p>Delivery: {showValue(snapshot.deliveryDays)} days · Payment: {showValue(snapshot.paymentTerms)} · Terms: {showValue(snapshot.otherTerms)}</p>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="content-block" aria-labelledby="vq-review-followups-title">
              <div className="block-header"><h2 id="vq-review-followups-title">Follow-up Enquiries</h2></div>
              {revisionHistory.followupEnquiries?.length ? (
                <ul>
                  {revisionHistory.followupEnquiries.map((followup) => (
                    <li key={followup.enquiryNumber}>
                      {followup.enquiryNumber} · {followup.vendorName} · {followup.status} · {followup.reason}
                    </li>
                  ))}
                </ul>
              ) : <p>No follow-up enquiries have been created.</p>}
            </section>

            <section className="content-block" aria-labelledby="vq-review-activity-title">
              <div className="block-header"><h2 id="vq-review-activity-title">Revision Activity History</h2></div>
              {revisionHistory.activity?.length ? (
                <ul>
                  {revisionHistory.activity.map((event, index) => (
                    <li key={`${event.type}-${event.revisionNumber}-${event.at}-${index}`}>
                      {revisionActivityLabel(event)} · {event.revisionNumber === 0 ? 'Original' : `Revision ${String(event.revisionNumber).padStart(2, '0')}`}
                      {' · Status: '}{revisionActivityStatus(event)}
                      {' '}· {event.actorName || event.actorEmail || '—'}
                      {event.actorDepartment ? ` · ${event.actorDepartment}` : ''}
                      {event.actorRole ? ` (${event.actorRole})` : ''}
                      {event.at ? ` · ${new Date(event.at).toLocaleString()}` : ''}
                      {event.rejectionReason ? ` · Rejection reason: ${event.rejectionReason}` : ''}
                      {event.purchaseRemarks ? ` · Purchase remarks: ${event.purchaseRemarks}` : ''}
                      {!event.purchaseRemarks && event.reason ? ` · ${event.reason}` : ''}
                    </li>
                  ))}
                </ul>
              ) : <p>No revision activity has been recorded.</p>}
            </section>

            <section className="content-block" aria-labelledby="vq-review-documents-title">
              <div className="block-header"><h2 id="vq-review-documents-title">Procurement Documents</h2></div>
              {documentError && <p className="form-error" role="alert">{documentError}</p>}
              {documents.length ? (
                <ul>
                  {documents.map((document) => (
                    <li key={document.id}>
                      <button type="button" className="button-secondary button-small" onClick={() => openProcurementDocument(document.id).catch((error) => window.alert(error.message))}>
                        {document.fileName}
                      </button>
                      {' '}· {document.category.replaceAll('_', ' ')} · Revision {document.revisionNumber ?? '—'} · {formatDate(document.uploadedAt)} · {document.uploadedBy}
                    </li>
                  ))}
                </ul>
              ) : !documentError ? <p>No attachments uploaded.</p> : null}
            </section>
          </>}

      <div className="vq-review-actions">
        {canApprove && canDecideActiveRevision && <>
          <button type="button" className="button-primary" onClick={handleApprove} disabled={busy || loading}>Approve Quotation</button>
          <button type="button" className="button-secondary button-delete" onClick={handleReject} disabled={busy || loading}>Reject Quotation</button>
        </>}
        <button type="button" className="button-secondary" onClick={() => navigate('/dashboard')} disabled={busy}>Back to Dashboard</button>
      </div>
    </div>
  );
};

export default VendorQuotationReviewPage;

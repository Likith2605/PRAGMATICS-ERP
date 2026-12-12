import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../src/pages/DashboardPage.jsx', import.meta.url), 'utf8');
const quotationPage = readFileSync(new URL('../src/pages/VendorQuotationPage.jsx', import.meta.url), 'utf8');
const reviewPage = readFileSync(new URL('../src/pages/VendorQuotationReviewPage.jsx', import.meta.url), 'utf8');
const approvalService = readFileSync(new URL('../src/services/vendorQuotationApproval.js', import.meta.url), 'utf8');
const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
const notificationRoutes = readFileSync(new URL('../server/notificationRoutes.js', import.meta.url), 'utf8');
const procurementRoutes = readFileSync(new URL('../server/procurementIntakeRoutes.js', import.meta.url), 'utf8');
const procurementApi = readFileSync(new URL('../src/services/procurementIntakeApi.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const dev = readFileSync(new URL('../scripts/dev.js', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../migrations/063_vendor_quotation_approval_notifications.sql', import.meta.url), 'utf8');
const reviewMigration = readFileSync(new URL('../migrations/064_vendor_quotation_review_links.sql', import.meta.url), 'utf8');
const revisionsMigration = readFileSync(new URL('../migrations/065_vendor_quotation_revisions.sql', import.meta.url), 'utf8');
const followupMigration = readFileSync(new URL('../migrations/066_vendor_enquiry_followup_transfers.sql', import.meta.url), 'utf8');
const documentsMigration = readFileSync(new URL('../migrations/067_procurement_documents_and_permissions.sql', import.meta.url), 'utf8');
const revisionPermissionsMigration = readFileSync(new URL('../migrations/068_vendor_quotation_revision_permissions.sql', import.meta.url), 'utf8');
const followupPermissionsMigration = readFileSync(new URL('../migrations/069_vendor_quotation_followup_permissions.sql', import.meta.url), 'utf8');
const revisionRequestDepartmentMigration = readFileSync(new URL('../migrations/070_vendor_quotation_revision_request_department.sql', import.meta.url), 'utf8');
const procurementEmailMigration = readFileSync(new URL('../migrations/071_procurement_email_history.sql', import.meta.url), 'utf8');
const revisionActivityMigration = readFileSync(new URL('../migrations/072_vendor_quotation_revision_activity.sql', import.meta.url), 'utf8');
const quotationPreview = readFileSync(new URL('../src/pages/VendorQuotationPreviewPage.jsx', import.meta.url), 'utf8');
const fileRoutes = readFileSync(new URL('../server/fileRoutes.js', import.meta.url), 'utf8');

assert.ok(dashboard.includes('Vendor Quotations Awaiting Approval'), 'Admin dashboard has the pending Vendor Quotation section');
assert.ok(dashboard.includes('No vendor quotations are waiting for your approval.'), 'dashboard shows the empty pending-approval message');
assert.ok(dashboard.includes("rows.filter((quotation) => quotation.status === 'Received')"), 'dashboard only lists quotations awaiting approval');
assert.ok(dashboard.includes('setInterval(() => { void refresh(); }, 30000)'), 'dashboard refreshes pending quotations automatically');
assert.ok(dashboard.includes('View / Review'), 'dashboard exposes a View / Review action');
assert.ok(dashboard.includes('encodeURIComponent(quotation.quotationNumber)'), 'dashboard review action links to the selected quotation');
assert.ok(dashboard.includes('/vendor-quotations/review/'), 'dashboard navigates directly to the quotation review screen');
assert.ok(quotationPage.includes('setViewDetail(wanted)'), 'quotation review deep link opens the selected quotation details');
assert.ok(quotationPage.includes('Reject Quotation'), 'quotation review details expose the existing Admin rejection action');
assert.ok(quotationPage.includes('Enter a reason for rejecting'), 'Admin rejection captures a reason');
assert.ok(app.includes('/vendor-quotations/review/:quotationNumber'), 'dedicated quotation review route is registered');
assert.ok(reviewPage.includes("getProcurementRecord('vendorQuotation', quotationNumber)"), 'review screen loads the selected quotation by its ID');
for (const label of ['Quotation Details', 'Vendor Details', 'Material Details', 'Submitted By', 'Specification', 'GSTIN', 'Required Quantity', 'Quoted Quantity', 'Unit Rate', 'Reject Quotation', 'Back to Dashboard']) {
  assert.ok(reviewPage.includes(label), `dedicated review screen displays ${label}`);
}
assert.ok(approvalService.includes("status: 'Approved'"), 'shared approval API operation persists the Approved status');
assert.ok(approvalService.includes("status: 'Rejected'"), 'shared rejection API operation persists the Rejected status');
assert.ok(quotationPage.includes('approveVendorQuotation(selected)'), 'listing approval reuses the shared approval operation');
assert.ok(quotationPage.includes('rejectVendorQuotation(selected, rejectionReason)'), 'listing rejection reuses the shared rejection operation');
assert.ok(notificationRoutes.includes("requirePermissions(req, 'purchase_request.view')"), 'Purchase notification reads remain permission-scoped');
assert.ok(procurementRoutes.includes('vendor-quotation-${event}:${quotation.quotationNumber}:${revisionNumber}'), 'approval notifications have a revision-scoped deduplicated event key');
assert.ok(procurementRoutes.includes('merged.approvedBy = actor'), 'approval identity is persisted by the backend');
assert.ok(procurementRoutes.includes('merged.rejectedBy = actor'), 'rejection identity is persisted by the backend');
assert.ok(procurementRoutes.includes('A rejection reason is required.'), 'backend requires a rejection reason');
assert.ok(migration.includes('DROP CONSTRAINT IF EXISTS erp_notifications_reference_id_fkey'), 'notification references support Vendor Quotation IDs');
assert.ok(migration.includes("AND status = 'Received'"), 'migration backfills existing pending Vendor Quotations');
assert.ok(reviewMigration.includes("'/vendor-quotations/review/'"), 'existing approval notifications use the direct review route');
assert.ok(quotationPage.includes('Rejected Vendor Quotations'), 'Purchase has a dedicated rejected quotation view');
assert.ok(quotationPage.includes('Mark as Sent'), 'Purchase can manually record a revision request sent to the vendor');
assert.ok(quotationPage.includes('Record Revised Quotation'), 'Purchase can record a revised quotation after marking it sent');
assert.ok(quotationPage.includes('Choose Another Vendor'), 'Purchase can start an alternate-vendor follow-up');
assert.ok(reviewPage.includes('Revision History and Comparison'), 'Admin review compares immutable quotation revisions');
assert.ok(reviewPage.includes('Follow-up Enquiries'), 'Admin review displays linked follow-up enquiries');
assert.ok(quotationPreview.includes('Revision History'), 'Quotation preview displays revision history');
assert.ok(quotationPreview.includes('Procurement Documents'), 'Quotation preview manages procurement attachments');
assert.ok(procurementRoutes.includes('Only the latest submitted Vendor Quotation revision can be approved or rejected.'), 'Admin decisions apply only to the active submitted revision');
assert.ok(procurementRoutes.includes('CREATE_FOLLOWUP'), 'follow-up enquiry creation records procurement audit history');
assert.ok(procurementRoutes.includes('vendor_enquiry_allocation_transfers'), 'follow-up allocations transfer existing reservations');
assert.ok(revisionsMigration.includes('prevent_vendor_quotation_revision_mutation'), 'revision snapshots are protected by database immutability triggers');
assert.ok(followupMigration.includes('vendor_enquiry_allocation_transfers'), 'follow-up allocation transfers are persisted in PostgreSQL');
assert.ok(!followupMigration.includes('DROP INDEX'), 'follow-up support preserves the existing non-unique allocation strategy');
assert.ok(documentsMigration.includes('CREATE TABLE IF NOT EXISTS procurement_documents'), 'procurement document metadata is relationally stored');
assert.ok(fileRoutes.includes("router.post('/procurement'"), 'procurement documents use a dedicated create-only upload endpoint');
assert.ok(fileRoutes.includes('Procurement documents are immutable; upload a new document instead.'), 'existing procurement attachments cannot be overwritten');
assert.ok(revisionPermissionsMigration.includes('vendor_quotation.revision'), 'Purchase revision permissions are added through migration');
for (const permission of [
  'vendor_quotation.revision.request',
  'vendor_quotation.revision.submit',
  'vendor_enquiry.followup.create',
  'vendor_enquiry.create',
  'indent.view',
  'procurement.document.view',
  'procurement.document.upload'
]) {
  assert.ok(followupPermissionsMigration.includes(permission), `Purchase follow-up migration grants ${permission}`);
}
assert.ok(followupPermissionsMigration.includes("lower(role.role_key) IN ('purchase_manager', 'purchase_employee')"), 'follow-up permissions are scoped to both Purchase roles');
assert.ok(followupPermissionsMigration.includes('permission.permissions ||'), 'follow-up migration preserves existing role permissions');
assert.ok(quotationPage.includes('searchRecords={searchVendorEnquiryVendors}'), 'follow-up vendor picker uses the procurement-scoped Vendor Master search');
assert.ok(procurementRoutes.includes("const permissions = ['vendor_quotation.revision.request', 'vendor_quotation.revision']"), 'revision request permission tokens remain scoped with legacy compatibility');
assert.ok(procurementRoutes.includes('Only Purchase users can mark a revision request as sent.'), 'manual revision tracking is restricted to Purchase roles');
assert.ok(procurementRoutes.includes("router.post('/vendor-quotations/:number/revision-requests'"), 'revision request endpoint matches the service path');
assert.ok(server.includes("app.use('/api/procurement', procurementIntakeRouter)"), 'procurement router is mounted under /api/procurement');
assert.ok(server.includes("hasPostRoute(procurementIntakeRouter, '/vendor-quotations/:number/revision-requests')"), 'health endpoint publishes revision request route capability');
assert.ok(server.includes('procurementEmailHistory'), 'health endpoint publishes procurement email route capability');
assert.ok(dev.includes("'vendorQuotationRevisionRequests'"), 'dev startup detects an API process missing revision request routes');
assert.ok(dev.includes("'procurementEmailHistory'"), 'dev startup detects an API process missing procurement email routes');
assert.ok(procurementApi.includes('/revision-requests'), 'frontend service calls the revision request endpoint');
assert.ok(quotationPage.includes("Have you contacted the vendor and sent the quotation revision request?"), 'Mark as Sent requires explicit confirmation');
assert.ok(quotationPage.includes("result?.status !== 'Revision Requested'"), 'the UI reports success only after the backend confirms manual tracking');
assert.ok(quotationPage.includes('disabled={revisionRequestBusy}'), 'the request button prevents duplicate clicks while processing');
assert.ok(!procurementRoutes.includes("router.get('/vendor-quotations/:number/emails'"), 'revision email history API is removed');
assert.ok(!quotationPage.includes('Vendor Email History'), 'revision email history UI is removed');
assert.ok(procurementRoutes.includes("router.post('/vendor-enquiries/:number/emails'"), 'follow-up enquiry emails use the procurement API');
assert.ok(procurementRoutes.includes("recordEmailDelivery('FAILED'"), 'failed SMTP deliveries are retained in email history');
assert.ok(quotationPage.includes('handleSendFollowupEmail'), 'the follow-up enquiry action supports authored vendor emails');
assert.ok(reviewPage.includes('Revision Activity History'), 'Admin review displays manual revision activity');
assert.ok(procurementEmailMigration.includes('CREATE TABLE IF NOT EXISTS procurement_email_history'), 'email history is persisted in PostgreSQL');
assert.ok(procurementEmailMigration.includes('CREATE TABLE IF NOT EXISTS procurement_email_attachments'), 'email attachments reference stored procurement documents');
assert.ok(revisionRequestDepartmentMigration.includes('actor_department'), 'revision request events persist selected department');
assert.ok(revisionActivityMigration.includes('actor_role'), 'revision activity stores the selected role');
assert.ok(revisionActivityMigration.includes('purchase_remarks'), 'revision activity stores Purchase remarks');
assert.ok(procurementRoutes.includes("authorize(req, ['vendor_quotation.revision.submit', 'vendor_quotation.revision'])"), 'revision submissions enforce the scoped token with legacy compatibility');
assert.ok(procurementRoutes.includes("authorize(req, ['vendor_enquiry.followup.create', 'vendor_quotation.revision'])"), 'follow-up creation enforces the scoped token with legacy compatibility');
assert.ok(procurementRoutes.includes('Only an Admin can approve or reject a Vendor Quotation.'), 'Vendor Quotation status changes remain Admin-only');

console.log('PASS Vendor Quotation approval dashboard and notification wiring');

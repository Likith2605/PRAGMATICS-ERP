import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { hasPermissionForRole } from '../server/departmentAccess.js';
import { ROLE_PERMISSIONS } from '../src/utils/permissions.js';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') {
  throw new Error('Refusing Vendor Quotation revision tests outside vyavastha_test.');
}
const pg = (await import('pg')).default;
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing database writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_TEST_VQ_REVISION_PORT || 3346);
const base = `http://127.0.0.1:${port}`;
const stamp = Date.now();
let server;
let token = '';
let purchaseToken = '';
let checks = 0;
const check = (condition, message) => {
  assert.ok(condition, message);
  checks += 1;
  console.log(`PASS ${message}`);
};
const callAs = async (authToken, path, options = {}, department = 'Admin') => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(authToken ? { Authorization: `Bearer ${authToken}`, 'X-ERP-Department': department } : {}),
      ...(options.headers || {})
    }
  });
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json')
    ? await response.json().catch(() => ({}))
    : await response.text();
  return { status: response.status, body, headers: response.headers };
};
const call = (path, options = {}) => callAs(token, path, options);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const createToken = (prefix) => `${prefix}:${stamp}:${Math.random().toString(36).slice(2, 8)}`;
const createIndentAndEnquiry = async ({ suffix, vendor, qty = 5 }) => {
  const indentNumber = `IND-VQR-${suffix}-${stamp}`;
  const enquiryNumber = `VE-VQR-${suffix}-${stamp}`;
  const itemCode = `VQR-${suffix}-${stamp}`;
  const indent = await call('/api/procurement/purchaseIndent', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        indentNumber,
        status: 'Under Purchase Review',
        adminApprovedAt: new Date().toISOString(),
        projectId: `VQR-${suffix}`,
        items: [{ materialCode: itemCode, materialName: `Revision Material ${suffix}`, unit: 'kg', purchaseQty: qty }]
      },
      createToken: createToken(`indent-${suffix}`)
    })
  });
  assert.equal(indent.status, 201, indent.body.error);
  const enquiry = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        indentNumber,
        groups: [{
          vendor: {
            vendorId: vendor.id,
            name: vendor.name,
            contact: vendor.contactPerson,
            email: vendor.email,
            phone: vendor.phone
          },
          allocations: [{ sourceLineNumber: 1, allocatedQty: qty }],
          termsAndConditions: `Vendor-specific ${suffix} terms`,
          remarks: `${suffix} remarks`
        }]
      },
      createToken: createToken(`enquiry-${suffix}`)
    })
  });
  assert.equal(enquiry.status, 201, enquiry.body.error);
  return { indentNumber, enquiryNumber: enquiry.body.records[0].enquiryNumber, itemCode, qty };
};
const createQuotation = async ({ quotationNumber, enquiryNumber, indentNumber, itemCode, vendor, qty, status = 'Received' }) => {
  const result = await call('/api/procurement/vendorQuotation', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        quotationNumber,
        enquiryNumber,
        indentNumber,
        vendorId: String(vendor.id),
        vendorName: vendor.name,
        vendorContact: vendor.contactPerson,
        vendorEmail: vendor.email,
        quotationDate: '2026-04-04',
        validity: '30 days',
        deliveryDays: 12,
        paymentTerms: 'Net 30',
        otherTerms: 'Submitted terms',
        remarks: 'Submitted remarks',
        status,
        items: [{
          sourceLineNumber: 1,
          materialCode: itemCode,
          materialName: 'Revision Material',
          unit: 'kg',
          requiredQty: qty,
          quotedQty: qty,
          unitPrice: 20,
          taxPct: 18,
          taxAmount: qty * 3.6,
          discount: 0,
          discountAmount: 0,
          totalPrice: qty * 20,
          deliveryDays: 12
        }],
        subtotal: qty * 20,
        totalAmount: qty * 20,
        taxAmount: qty * 3.6,
        totalWithTax: qty * 23.6
      },
      createToken: createToken(`quotation-${quotationNumber}`)
    })
  });
  assert.equal(result.status, 201, result.body.error);
  return result.body.record;
};

try {
  const alreadyRunning = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1200) })
    .then(() => true).catch(() => false);
  if (alreadyRunning) throw new Error(`Port ${port} is already serving an ERP server; refusing a foreign process.`);
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete childEnv.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: 'ignore' });
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '068_vendor_quotation_revision_permissions')) {
        ready = true;
        break;
      }
    } catch { /* isolated server is starting */ }
    await wait(200);
  }
  check(ready, 'isolated PostgreSQL server applies revision and follow-up migrations');

  const adminLogin = await callAs('', '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: process.env.ERP_ADMIN_EMAIL,
      password: process.env.ERP_ADMIN_PASSWORD,
      portal: 'admin'
    })
  });
  assert.equal(adminLogin.status, 200, 'Admin test login');
  token = adminLogin.body.token;

  const purchaseUser = {
    id: `vq-revision-purchase-${stamp}`,
    employeeId: `VQR-PURCHASE-${stamp}`,
    name: `Quotation Revision Purchase ${stamp}`,
    email: `vq-revision-${stamp}@example.invalid`,
    password: `VqRevision-${stamp}!2`,
    active: true,
    department: 'Purchase Department',
    role: 'Purchase Employee',
    roleKey: 'purchase_employee',
    departmentAssignments: [{
      department: 'Purchase Department',
      role: 'Purchase Employee',
      roleKey: 'purchase_employee'
    }]
  };
  const createdUser = await call('/api/employees', {
    method: 'POST',
    body: JSON.stringify({ data: purchaseUser, createToken: createToken('vq-revision-user') })
  });
  assert.equal(createdUser.status, 201, createdUser.body.error);
  const purchaseLogin = await callAs('', '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: purchaseUser.email, password: purchaseUser.password, portal: 'employee' })
  });
  assert.equal(purchaseLogin.status, 200, purchaseLogin.body.error);
  purchaseToken = purchaseLogin.body.token;
  check(purchaseLogin.body.user.roleKey === 'purchase_employee', 'Purchase Employee role can sign in with revision permissions');
  check(
    hasPermissionForRole('purchase_employee', 'vendor_quotation.revision') &&
    ROLE_PERMISSIONS.purchase_employee.includes('vendor_quotation.revision') &&
    !hasPermissionForRole('store_employee', 'vendor_quotation.revision') &&
    !hasPermissionForRole('production_employee', 'vendor_quotation.revision'),
    'revision and follow-up permissions are granted to Purchase but not Store or Production'
  );

  const vendors = [];
  for (const suffix of ['A', 'B']) {
    const vendor = {
      id: `vendor-vqr-${suffix}-${stamp}`,
      vendorCode: `VQR-${suffix}-${stamp}`,
      name: `Vendor Quotation Revision ${suffix} ${stamp}`,
      contactPerson: `Contact ${suffix}`,
      phone: `555010100${suffix === 'A' ? '1' : '2'}`,
      email: `vendor-vqr-${suffix}-${stamp}@example.invalid`
    };
    const created = await call('/api/masters/vendors', {
      method: 'POST',
      body: JSON.stringify({ data: vendor, createToken: createToken(`vendor-${suffix}`) })
    });
    assert.equal(created.status, 201, created.body.error);
    vendors.push(vendor);
  }

  const draftFixture = await createIndentAndEnquiry({ suffix: 'DRAFT', vendor: vendors[0] });
  const draftQuotationNumber = `VQ-VQR-DRAFT-${stamp}`;
  await createQuotation({
    quotationNumber: draftQuotationNumber,
    enquiryNumber: draftFixture.enquiryNumber,
    indentNumber: draftFixture.indentNumber,
    itemCode: draftFixture.itemCode,
    vendor: vendors[0],
    qty: draftFixture.qty,
    status: 'Draft'
  });
  const draftSubmissionAttempt = await callAs(purchaseToken, `/api/procurement/vendorQuotation/${draftQuotationNumber}`, {
    method: 'PUT',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ version: 1, data: { status: 'Received' } })
  }, 'Purchase Department');
  check(draftSubmissionAttempt.status === 409, 'draft quotations cannot bypass immutable revision submission');

  const revisionFixture = await createIndentAndEnquiry({ suffix: 'REVISION', vendor: vendors[0] });
  const revisionQuotationNumber = `VQ-VQR-REV-${stamp}`;
  const quotation = await createQuotation({
    quotationNumber: revisionQuotationNumber,
    enquiryNumber: revisionFixture.enquiryNumber,
    indentNumber: revisionFixture.indentNumber,
    itemCode: revisionFixture.itemCode,
    vendor: vendors[0],
    qty: revisionFixture.qty
  });
  check(quotation.activeRevisionNumber === 0, 'original submitted Vendor Quotation starts at revision 00');
  const history0 = await call(`/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`);
  check(history0.status === 200 && history0.body.revisions.length === 1 && Number(history0.body.revisions[0].snapshot.items[0].unitPrice) === 20, 'original quotation submission is retained as an immutable snapshot');
  const purchaseSubmittedNotification = await pool.query(
    `SELECT count(*)::int AS total FROM erp_notifications
     WHERE target_department='Purchase Department'
       AND event_key=$1`,
    [`vendor-quotation-purchase_received:${revisionQuotationNumber}:0`]
  );
  check(purchaseSubmittedNotification.rows[0]?.total === 1, 'new Vendor Quotation receipt creates a persistent Purchase notification');
  const purchaseEditSubmittedQuote = await callAs(purchaseToken, `/api/procurement/vendorQuotation/${revisionQuotationNumber}`, {
    method: 'PUT',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ version: 1, data: { remarks: 'Attempt to alter submitted snapshot' } })
  }, 'Purchase Department');
  check(purchaseEditSubmittedQuote.status === 409, 'submitted quotation details cannot be overwritten outside the revision flow');

  const rejectOriginal = await call(`/api/procurement/vendorQuotation/${revisionQuotationNumber}`, {
    method: 'PUT',
    body: JSON.stringify({ version: 1, data: { status: 'Rejected', rejectionReason: 'Please reduce price and confirm delivery.' } })
  });
  check(rejectOriginal.status === 200 && rejectOriginal.body.record.rejectedBy && rejectOriginal.body.record.rejectedAt, 'Admin rejection records actor and timestamp');
  const purchaseApprovalAttempt = await callAs(purchaseToken, `/api/procurement/vendorQuotation/${revisionQuotationNumber}`, {
    method: 'PUT',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ version: 2, data: { status: 'Approved' } })
  }, 'Purchase Department');
  check(purchaseApprovalAttempt.status === 403, 'Purchase cannot approve or reject Vendor Quotations');
  const rejectedPOAttempt = await callAs(purchaseToken, '/api/procurement/purchase-orders/from-quotation', {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({
      createToken: createToken('rejected-quotation-po'),
      data: { payload: { poDetails: { quotationRef: revisionQuotationNumber } } }
    })
  }, 'Purchase Department');
  check(rejectedPOAttempt.status === 409, 'Rejected Vendor Quotation cannot proceed to Purchase Order creation');
  const purchaseNotifications = await pool.query(
    `SELECT message,navigation_path FROM erp_notifications
     WHERE target_department='Purchase Department' AND reference_id=$1
       AND notification_type='vendor_quotation_rejected'`,
    [revisionQuotationNumber]
  );
  check(purchaseNotifications.rowCount === 1 && purchaseNotifications.rows[0].message.includes('Please reduce price'), 'rejection creates one Purchase notification with the reason');

  const revisionRequest1 = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revision-requests`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ reason: 'Reduce the rate and confirm the revised delivery date.' })
  }, 'Purchase Department');
  check(revisionRequest1.status === 200 && revisionRequest1.body.requested, 'Purchase requests Revision 01 after rejection');
  const revision1Data = {
    ...quotation,
    items: quotation.items.map((item) => ({ ...item, unitPrice: 18, totalPrice: 90, taxAmount: 16.2 })),
    subtotal: 90,
    totalAmount: 90,
    taxAmount: 16.2,
    totalWithTax: 106.2,
    deliveryDays: 10,
    paymentTerms: 'Net 45',
    remarks: 'Revision 01 submitted'
  };
  const revision1Token = createToken('vq-revision-01');
  const submittedRevision1 = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ data: revision1Data, version: 2, submissionToken: revision1Token })
  }, 'Purchase Department');
  check(submittedRevision1.status === 201 && submittedRevision1.body.revisionNumber === 1, 'Purchase submits Revision 01 without changing the original quotation number');
  const retryRevision1 = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ data: revision1Data, version: 2, submissionToken: revision1Token })
  }, 'Purchase Department');
  check(retryRevision1.status === 200 && retryRevision1.body.duplicate, 'duplicate revision submission is idempotent');
  const revision1Notification = await pool.query(
    `SELECT count(*)::int AS total FROM erp_notifications
     WHERE target_department='Admin'
       AND event_key=$1`,
    [`vendor-quotation-revision_submitted:${revisionQuotationNumber}:1`]
  );
  check(revision1Notification.rows[0]?.total === 1, 'Admin receives one notification for Revision 01');

  const rejectRevision1 = await call(`/api/procurement/vendorQuotation/${revisionQuotationNumber}`, {
    method: 'PUT',
    body: JSON.stringify({ version: 3, data: { status: 'Rejected', rejectionReason: 'Please confirm the tax calculation.' } })
  });
  check(rejectRevision1.status === 200, 'Admin can reject the active submitted revision');
  const revisionRequest2 = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revision-requests`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ reason: 'Corrected tax calculation.' })
  }, 'Purchase Department');
  check(revisionRequest2.status === 200, 'Purchase can request Revision 02 after Revision 01 is rejected');
  const revision2Data = {
    ...revision1Data,
    items: revision1Data.items.map((item) => ({ ...item, unitPrice: 17, totalPrice: 85, taxAmount: 15.3 })),
    subtotal: 85,
    totalAmount: 85,
    taxAmount: 15.3,
    totalWithTax: 100.3,
    remarks: 'Revision 02 submitted'
  };
  const submittedRevision2 = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ data: revision2Data, version: 4, submissionToken: createToken('vq-revision-02') })
  }, 'Purchase Department');
  check(submittedRevision2.status === 201 && submittedRevision2.body.revisionNumber === 2, 'Purchase submits Revision 02 after Revision 01 rejection');
  const approvedRevision2 = await call(`/api/procurement/vendorQuotation/${revisionQuotationNumber}`, {
    method: 'PUT',
    body: JSON.stringify({ version: 5, data: { status: 'Approved' } })
  });
  check(approvedRevision2.status === 200 && approvedRevision2.body.record.status === 'Approved', 'Admin can approve only the latest submitted revision');
  const historyAfterApproval = await call(`/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`);
  check(
    historyAfterApproval.body.activeRevisionNumber === 2 &&
    historyAfterApproval.body.revisions.length === 3 &&
    historyAfterApproval.body.revisions.find((revision) => revision.revisionNumber === 0).snapshot.items[0].unitPrice === 20 &&
    historyAfterApproval.body.revisions.find((revision) => revision.revisionNumber === 1).snapshot.items[0].unitPrice === 18,
    'all original and revised price snapshots remain unchanged after approval'
  );
  let immutable = false;
  try {
    await pool.query(
      `UPDATE vendor_quotation_revisions SET snapshot='{}'::jsonb
       WHERE quotation_number=$1 AND revision_number=0`,
      [revisionQuotationNumber]
    );
  } catch (error) {
    immutable = String(error.message).includes('append-only');
  }
  check(immutable, 'database trigger prevents mutation of saved revision snapshots');

  const followupFixture = await createIndentAndEnquiry({ suffix: 'FOLLOWUP', vendor: vendors[0] });
  const rejectedFollowupQuoteNumber = `VQ-VQR-FU-${stamp}`;
  await createQuotation({
    quotationNumber: rejectedFollowupQuoteNumber,
    enquiryNumber: followupFixture.enquiryNumber,
    indentNumber: followupFixture.indentNumber,
    itemCode: followupFixture.itemCode,
    vendor: vendors[0],
    qty: followupFixture.qty
  });
  const rejectFollowupSource = await call(`/api/procurement/vendorQuotation/${rejectedFollowupQuoteNumber}`, {
    method: 'PUT',
    body: JSON.stringify({ version: 1, data: { status: 'Rejected', rejectionReason: 'Vendor cannot meet our delivery date.' } })
  });
  assert.equal(rejectFollowupSource.status, 200, rejectFollowupSource.body.error);
  const followupRequest = {
    sourceQuotationNumber: rejectedFollowupQuoteNumber,
    reason: 'Original vendor cannot meet the delivery requirement.',
    vendorId: vendors[1].id,
    allocations: [{ sourceLineNumber: 1, quantity: 2 }]
  };
  const followupToken = createToken('vendor-followup');
  const followup = await callAs(purchaseToken, `/api/procurement/vendor-enquiries/${followupFixture.enquiryNumber}/follow-ups`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ ...followupRequest, createToken: followupToken })
  }, 'Purchase Department');
  check(
    followup.status === 201 &&
    followup.body.record.parentEnquiryNumber === followupFixture.enquiryNumber &&
    followup.body.record.sourceQuotationNumber === rejectedFollowupQuoteNumber &&
    followup.body.record.vendorId === vendors[1].id &&
    followup.body.record.items[0].allocatedQty === 2,
    'creates an alternate-vendor follow-up enquiry for selected materials and quantity'
  );
  const duplicateFollowup = await callAs(purchaseToken, `/api/procurement/vendor-enquiries/${followupFixture.enquiryNumber}/follow-ups`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ ...followupRequest, createToken: followupToken })
  }, 'Purchase Department');
  check(duplicateFollowup.status === 200 && duplicateFollowup.body.duplicate, 'follow-up enquiry creation is idempotent');
  const allocationState = await pool.query(
    `SELECT parent.allocated_qty-parent_transfer.total AS parent_net,
            child.allocated_qty AS followup_qty,
            parent.allocated_qty-parent_transfer.total+child.allocated_qty AS net_total
     FROM vendor_enquiry_items parent
     JOIN vendor_enquiry_items child
       ON child.enquiry_number=$2 AND child.source_line_number=parent.source_line_number
     JOIN LATERAL (
       SELECT COALESCE(SUM(transferred_qty),0)::numeric AS total
       FROM vendor_enquiry_allocation_transfers
       WHERE source_enquiry_number=parent.enquiry_number
         AND source_line_number=parent.source_line_number
     ) parent_transfer ON true
     WHERE parent.enquiry_number=$1 AND parent.source_line_number=1`,
    [followupFixture.enquiryNumber, followup.body.record.enquiryNumber]
  );
  check(
    Number(allocationState.rows[0]?.parent_net) === 3 &&
    Number(allocationState.rows[0]?.followup_qty) === 2 &&
    Number(allocationState.rows[0]?.net_total) === 5,
    'transferred quantities remain reserved exactly once across original and follow-up enquiries'
  );
  const cannotAllocateTwice = await callAs(purchaseToken, '/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({
      data: {
        indentNumber: followupFixture.indentNumber,
        groups: [{
          vendor: { vendorId: vendors[1].id, name: vendors[1].name },
          allocations: [{ sourceLineNumber: 1, allocatedQty: 1 }]
        }]
      },
      createToken: createToken('allocation-after-followup')
    })
  }, 'Purchase Department');
  check(cannotAllocateTwice.status === 409, 'transferred reservation prevents allocating the indent quantity twice');

  const followupQuotationNumber = `VQ-VQR-NEW-${stamp}`;
  const followupQuotation = await createQuotation({
    quotationNumber: followupQuotationNumber,
    enquiryNumber: followup.body.record.enquiryNumber,
    indentNumber: followupFixture.indentNumber,
    itemCode: followupFixture.itemCode,
    vendor: vendors[1],
    qty: 2
  });
  check(followupQuotation.status === 'Received', 'alternate vendor can submit a fresh quotation against the follow-up enquiry');

  const documentContent = Buffer.from(`Vendor communication ${stamp}`, 'utf8');
  const upload = await callAs(purchaseToken, '/api/files/procurement', {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({
      fileName: `vendor-communication-${stamp}.txt`,
      mimeType: 'text/plain',
      contentBase64: documentContent.toString('base64'),
      category: 'vendor_communication',
      enquiryNumber: followup.body.record.enquiryNumber,
      quotationNumber: followupQuotationNumber,
      revisionNumber: 0
    })
  }, 'Purchase Department');
  check(upload.status === 201 && upload.body.document.uploadedBy, 'Purchase Employee uploads a new linked PostgreSQL procurement document');
  const listedDocuments = await callAs(purchaseToken, `/api/files/procurement?quotationNumber=${followupQuotationNumber}`, {}, 'Purchase Department');
  check(listedDocuments.status === 200 && listedDocuments.body.documents.some((document) => document.id === upload.body.document.id), 'procurement document listing returns metadata linked to the quotation');
  const documentRead = await callAs(purchaseToken, `/api/files/procurement/${upload.body.document.id}/content`, {}, 'Purchase Department');
  check(documentRead.status === 200 && documentRead.body === documentContent.toString('utf8'), 'authorized users can retrieve the exact stored document bytes');
  const overwriteAttempt = await callAs(purchaseToken, `/api/files/${upload.body.document.id}`, {
    method: 'PUT',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({
      fileName: 'replacement.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('overwrite').toString('base64'),
      scope: 'generic'
    })
  }, 'Purchase Department');
  check(overwriteAttempt.status === 403, 'generic file upsert cannot overwrite immutable procurement documents');

  console.log(`PASS ${checks} Vendor Quotation revision, follow-up, allocation, and document assertions`);
} finally {
  if (server?.pid) {
    try { server.kill(); } catch { /* process may already be stopped */ }
  }
  await pool.end();
}

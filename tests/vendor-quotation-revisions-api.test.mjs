import 'dotenv/config';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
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
let purchaseManagerToken = '';
let smtpServer;
const smtpMessages = [];
let checks = 0;
const startSmtpServer = async () => {
  smtpServer = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('220 test-mail.local ESMTP ready\r\n');
    let buffer = '';
    let authState = '';
    let collectingMessage = false;
    let messageLines = [];
    let recipient = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      while (buffer.includes('\r\n')) {
        const separator = buffer.indexOf('\r\n');
        const line = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        if (collectingMessage) {
          if (line === '.') {
            collectingMessage = false;
            smtpMessages.push({ recipient, message: messageLines.join('\n') });
            messageLines = [];
            socket.write('250 2.0.0 Message accepted\r\n');
          } else {
            messageLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
          continue;
        }
        if (authState === 'username') {
          authState = 'password';
          socket.write('334 UGFzc3dvcmQ6\r\n');
        } else if (authState === 'password') {
          authState = '';
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (/^EHLO\b|^HELO\b/i.test(line)) {
          socket.write('250-test-mail.local\r\n250 AUTH LOGIN PLAIN\r\n');
        } else if (/^AUTH LOGIN/i.test(line)) {
          authState = 'username';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (/^AUTH PLAIN/i.test(line)) {
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (/^MAIL FROM:/i.test(line)) {
          socket.write('250 2.1.0 Sender accepted\r\n');
        } else if (/^RCPT TO:/i.test(line)) {
          recipient = line.match(/<([^>]+)>/)?.[1] || '';
          socket.write(recipient.endsWith('@reject.test')
            ? '550 5.1.1 Test recipient rejected\r\n'
            : '250 2.1.5 Recipient accepted\r\n');
        } else if (/^DATA$/i.test(line)) {
          collectingMessage = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (/^RSET$/i.test(line)) {
          socket.write('250 2.0.0 Reset\r\n');
        } else if (/^QUIT$/i.test(line)) {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 2.0.0 OK\r\n');
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    smtpServer.once('error', reject);
    smtpServer.listen(0, '127.0.0.1', resolve);
  });
  return smtpServer.address().port;
};
const followupPermissions = [
  'purchase_request.view',
  'vendor_enquiry.create',
  'indent.view',
  'vendor_quotation.revision',
  'vendor_quotation.revision.request',
  'vendor_quotation.revision.submit',
  'vendor_enquiry.followup.create',
  'procurement.document.view',
  'procurement.document.upload'
];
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
const createIndentAndEnquiry = async ({ suffix, vendor, vendors = [vendor], qty = 5 }) => {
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
        groups: vendors.map((entry) => ({
          vendor: {
            vendorId: entry.id,
            name: entry.name,
            contact: entry.contactPerson,
            email: entry.email,
            phone: entry.phone
          },
          allocations: [{ sourceLineNumber: 1, enquiryQty: qty }],
          termsAndConditions: `Vendor-specific ${suffix} terms`,
          remarks: `${suffix} remarks`
        }))
      },
      createToken: createToken(`enquiry-${suffix}`)
    })
  });
  assert.equal(enquiry.status, 201, enquiry.body.error);
  return { indentNumber, enquiryNumber: enquiry.body.records[0].enquiryNumber, enquiryNumbers: enquiry.body.records.map((record) => record.enquiryNumber), itemCode, qty };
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
const revisedPdfPayload = (quotationNumber, revisionNumber) => ({
  fileName: `${quotationNumber}-revision-${revisionNumber}.pdf`,
  mimeType: 'application/pdf',
  contentBase64: Buffer.from(`%PDF-1.4\nVendor Quotation revision ${revisionNumber}\n%%EOF`, 'utf8').toString('base64')
});

try {
  const alreadyRunning = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1200) })
    .then(() => true).catch(() => false);
  if (alreadyRunning) throw new Error(`Port ${port} is already serving an ERP server; refusing a foreign process.`);
  const smtpPort = await startSmtpServer();
  const childEnv = {
    ...process.env,
    ERP_TEST_MODE: '1',
    ERP_TEST_DATABASE_URL: databaseUrl,
    PORT: String(port),
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtpPort),
    SMTP_USER: 'erp-test',
    SMTP_PASS: 'erp-test-password',
    SMTP_FROM: 'erp-test@example.invalid'
  };
  delete childEnv.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: 'ignore' });
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready &&
          health.capabilities?.vendorQuotationRevisionRequests === true &&
          health.capabilities?.procurementEmailHistory === true &&
          health.database?.migrations?.some((migration) => migration.version === '071_procurement_email_history')) {
        ready = true;
        break;
      }
    } catch { /* isolated server is starting */ }
    await wait(200);
  }
  check(ready, 'isolated PostgreSQL server applies revision and follow-up migrations');
  const departmentColumn = await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name='vendor_quotation_revision_events' AND column_name='actor_department'`
  );
  check(departmentColumn.rowCount === 1, 'revision request events persist the selected department');
  const permissionMigration = readFileSync(
    new URL('../migrations/069_vendor_quotation_followup_permissions.sql', import.meta.url),
    'utf8'
  );
  const rolePermissionFixtures = [
    { department: 'Purchase Department', roleKey: 'purchase_manager' },
    { department: 'Purchase Department', roleKey: 'purchase_employee' },
    { department: 'Sales Department', roleKey: 'sales_manager' }
  ].map((role) => ({
    ...role,
    departmentId: `vq-permission-dept-${role.roleKey}-${stamp}`,
    roleId: `vq-permission-role-${role.roleKey}-${stamp}`,
    existingPermission: `test.preserve.${role.roleKey}`
  }));
  try {
    for (const role of rolePermissionFixtures) {
      await pool.query(
        `INSERT INTO role_catalog(id,department_id,department,name,role_key,created_by,updated_by)
         VALUES($1,$2,$3,$4,$5,'test','test')`,
        [role.roleId, role.departmentId, role.department, role.roleKey, role.roleKey]
      );
      await pool.query(
        `INSERT INTO role_permission_catalog(department_id,role_id,department,role_key,permissions,version,updated_by)
         VALUES($1,$2,$3,$4,$5::jsonb,7,'test')`,
        [role.departmentId, role.roleId, role.department, role.roleKey, JSON.stringify([role.existingPermission])]
      );
    }
    await pool.query(permissionMigration);
    for (const role of rolePermissionFixtures.filter((item) => item.department === 'Purchase Department')) {
      const saved = await pool.query(
        'SELECT permissions,version FROM role_permission_catalog WHERE department_id=$1 AND role_id=$2',
        [role.departmentId, role.roleId]
      );
      const permissions = saved.rows[0]?.permissions || [];
      check(permissions.includes(role.existingPermission), `${role.roleKey} migration preserves unrelated permissions`);
      check(followupPermissions.every((permission) => permissions.includes(permission)), `${role.roleKey} catalog includes all follow-up permissions`);
      check(!permissions.includes('*'), `${role.roleKey} migration does not add wildcard permission`);
    }
    const salesPermissionBeforeRetry = await pool.query(
      'SELECT permissions,version FROM role_permission_catalog WHERE department_id=$1 AND role_id=$2',
      [rolePermissionFixtures[2].departmentId, rolePermissionFixtures[2].roleId]
    );
    await pool.query(permissionMigration);
    const purchaseAfterRetry = await pool.query(
      'SELECT permissions,version FROM role_permission_catalog WHERE department_id=$1 AND role_id=$2',
      [rolePermissionFixtures[0].departmentId, rolePermissionFixtures[0].roleId]
    );
    const salesAfterRetry = await pool.query(
      'SELECT permissions,version FROM role_permission_catalog WHERE department_id=$1 AND role_id=$2',
      [rolePermissionFixtures[2].departmentId, rolePermissionFixtures[2].roleId]
    );
    check(purchaseAfterRetry.rows[0].version === 8, 'permission migration is idempotent after adding missing tokens');
    check(JSON.stringify(salesAfterRetry.rows[0]) === JSON.stringify(salesPermissionBeforeRetry.rows[0]), 'permission migration leaves non-Purchase role assignments unchanged');
  } finally {
    for (const role of rolePermissionFixtures) {
      await pool.query('DELETE FROM role_permission_catalog WHERE department_id=$1 AND role_id=$2', [role.departmentId, role.roleId]);
      await pool.query('DELETE FROM role_catalog WHERE id=$1', [role.roleId]);
    }
  }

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
  const purchaseManager = {
    id: `vq-revision-manager-${stamp}`,
    employeeId: `VQR-MANAGER-${stamp}`,
    name: `Quotation Revision Manager ${stamp}`,
    email: `vq-revision-manager-${stamp}@example.invalid`,
    password: `VqRevisionManager-${stamp}!2`,
    active: true,
    department: 'Purchase Department',
    role: 'Purchase Manager',
    roleKey: 'purchase_manager',
    departmentAssignments: [
      { department: 'Sales Department', role: 'Sales Employee', roleKey: 'sales_employee' },
      { department: 'Purchase Department', role: 'Purchase Manager', roleKey: 'purchase_manager' }
    ]
  };
  const createdManager = await call('/api/employees', {
    method: 'POST',
    body: JSON.stringify({ data: purchaseManager, createToken: createToken('vq-revision-manager') })
  });
  assert.equal(createdManager.status, 201, createdManager.body.error);
  const managerLogin = await callAs('', '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: purchaseManager.email, password: purchaseManager.password, portal: 'employee' })
  });
  assert.equal(managerLogin.status, 200, managerLogin.body.error);
  purchaseManagerToken = managerLogin.body.token;
  for (const roleKey of ['purchase_manager', 'purchase_employee']) {
    for (const permission of followupPermissions) {
      check(
        hasPermissionForRole(roleKey, permission) && ROLE_PERMISSIONS[roleKey].includes(permission),
        `${roleKey} has ${permission} in backend and frontend defaults`
      );
    }
    check(!hasPermissionForRole(roleKey, 'vendor_quotation.approve'), `${roleKey} has no Vendor Quotation approval permission`);
  }
  check(managerLogin.body.user.roleKey === 'sales_employee', 'multi-department manager starts in the first assigned department');
  const selectedPurchaseRole = await callAs(purchaseManagerToken, '/api/auth/me', {}, 'Purchase Department');
  check(selectedPurchaseRole.status === 200 && selectedPurchaseRole.body.user.roleKey === 'purchase_manager', 'server resolves the selected Purchase Manager assignment');
  const otherDepartmentDenied = await callAs(purchaseManagerToken, '/api/procurement/vendorQuotation', {}, 'Sales Department');
  check(otherDepartmentDenied.status === 403, 'Sales assignment cannot borrow Purchase Vendor Quotation permissions');

  const vendors = [];
  for (const suffix of ['A', 'B', 'C']) {
    const vendor = {
      id: `vendor-vqr-${suffix}-${stamp}`,
      vendorCode: `VQR-${suffix}-${stamp}`,
      name: `Vendor Quotation Revision ${suffix} ${stamp}`,
      contactPerson: `Contact ${suffix}`,
      phone: `555010100${suffix === 'A' ? '1' : '2'}`,
      email: suffix === 'C'
        ? `vendor-vqr-${suffix}-${stamp}@reject.test`
        : `vendor-vqr-${suffix}-${stamp}@example.invalid`
    };
    const created = await call('/api/masters/vendors', {
      method: 'POST',
      body: JSON.stringify({ data: vendor, createToken: createToken(`vendor-${suffix}`) })
    });
    assert.equal(created.status, 201, created.body.error);
    vendors.push(vendor);
  }
  for (const [role, authToken] of [['Purchase Employee', purchaseToken], ['Purchase Manager', purchaseManagerToken]]) {
    const vendorLookup = await callAs(
      authToken,
      `/api/procurement/vendor-enquiries/vendors?search=${encodeURIComponent(vendors[0].name)}`,
      {},
      'Purchase Department'
    );
    check(
      vendorLookup.status === 200 && vendorLookup.body.records.some((vendor) => vendor.id === vendors[0].id),
      `${role} can search Vendor Master through the procurement-scoped lookup`
    );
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
  for (const [role, authToken] of [['Purchase Employee', purchaseToken], ['Purchase Manager', purchaseManagerToken]]) {
    for (const [status, patch] of [
      ['Approved', { status: 'Approved' }],
      ['Rejected', { status: 'Rejected', rejectionReason: 'Test rejection attempt' }]
    ]) {
      const attempt = await callAs(authToken, `/api/procurement/vendorQuotation/${revisionQuotationNumber}`, {
        method: 'PUT',
        headers: { 'X-ERP-Department': 'Purchase Department' },
        body: JSON.stringify({ version: 1, data: patch })
      }, 'Purchase Department');
      check(attempt.status === 403, `${role} cannot set Vendor Quotation status to ${status}`);
    }
  }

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
  const decisionFixture = await createIndentAndEnquiry({ suffix: 'DECISIONS', vendors: vendors.slice(0, 2) });
  const acceptedByAdminNumber = `VQ-VQR-DECISIONS-A-${stamp}`;
  const pendingAlternativeNumber = `VQ-VQR-DECISIONS-B-${stamp}`;
  await createQuotation({ quotationNumber: acceptedByAdminNumber, enquiryNumber: decisionFixture.enquiryNumber, indentNumber: decisionFixture.indentNumber, itemCode: decisionFixture.itemCode, vendor: vendors[0], qty: decisionFixture.qty });
  await createQuotation({ quotationNumber: pendingAlternativeNumber, enquiryNumber: decisionFixture.enquiryNumbers[1], indentNumber: decisionFixture.indentNumber, itemCode: decisionFixture.itemCode, vendor: vendors[1], qty: decisionFixture.qty });
  const acceptOne = await call(`/api/procurement/vendorQuotation/${acceptedByAdminNumber}`, {
    method: 'PUT', body: JSON.stringify({ version: 1, data: { status: 'Accepted' } })
  });
  const untouchedAlternative = await call(`/api/procurement/vendorQuotation/${pendingAlternativeNumber}`);
  check(acceptOne.status === 200 && untouchedAlternative.status === 200 && untouchedAlternative.body.record.status === 'Received',
    'accepting one quotation leaves unreviewed vendor alternatives pending');
  const purchaseNotifications = await pool.query(
    `SELECT message,navigation_path FROM erp_notifications
     WHERE target_department='Purchase Department' AND reference_id=$1
       AND notification_type='vendor_quotation_rejected'`,
    [revisionQuotationNumber]
  );
  check(purchaseNotifications.rowCount === 1 && purchaseNotifications.rows[0].message.includes('Please reduce price'), 'rejection creates one Purchase notification with the reason');

  const markAsSent = await callAs(purchaseManagerToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revision-requests`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ purchaseRemarks: 'Asked vendor to reduce price and confirm delivery.' })
  }, 'Purchase Department');
  check(markAsSent.status === 201 && markAsSent.body.status === 'Revision Requested', `Purchase marks the revision request as sent without sending email: ${JSON.stringify(markAsSent.body)}`);
  check(smtpMessages.length === 0, 'manual revision tracking does not send an SMTP message');
  const adminMarkAsSent = await call(`/api/procurement/vendor-quotations/${revisionQuotationNumber}/revision-requests`, {
    method: 'POST',
    body: JSON.stringify({ purchaseRemarks: 'Admin must not perform Purchase follow-up.' })
  });
  check(adminMarkAsSent.status === 403, 'Admin cannot perform the Purchase-only Mark as Sent action');
  const duplicateMarkAsSent = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revision-requests`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ purchaseRemarks: 'Employee confirmed the request was sent.' })
  }, 'Purchase Department');
  check(duplicateMarkAsSent.status === 200 && duplicateMarkAsSent.body.duplicate, 'repeated Mark as Sent does not create a duplicate activity event');
  const revisionRequestHistory = await call(`/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`);
  const requestedEvent = revisionRequestHistory.body.activity?.find((event) =>
    event.type === 'REQUESTED' && event.revisionNumber === 0
  );
  check(requestedEvent?.actorDepartment === 'Purchase Department', 'revision activity records the selected Purchase department');
  check(requestedEvent?.actorRole === 'Purchase Manager', 'revision activity records the selected Purchase role');
  check(requestedEvent?.rejectionReason === 'Please reduce price and confirm delivery.', 'revision activity preserves the associated Admin rejection reason');
  check(requestedEvent?.purchaseRemarks === 'Asked vendor to reduce price and confirm delivery.', 'revision activity preserves Purchase remarks');
  const emailRowsForRevision = await pool.query(
    `SELECT count(*)::int AS total FROM procurement_email_history WHERE quotation_number=$1`,
    [revisionQuotationNumber]
  );
  check(emailRowsForRevision.rows[0]?.total === 0, 'manual revision requests do not create email history records');
  const revisionWithoutPdf = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({
      data: { ...quotation, items: quotation.items.map((item) => ({ ...item, unitPrice: 18 })) },
      version: 2,
      submissionToken: createToken('revision-without-pdf')
    })
  }, 'Purchase Department');
  check(revisionWithoutPdf.status === 400, 'revised quotation cannot be submitted without its revision-specific PDF');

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
  const revision1Pdf = revisedPdfPayload(revisionQuotationNumber, 1);
  const revision1Token = createToken('vq-revision-01');
  const submittedRevision1 = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ data: revision1Data, version: 2, submissionToken: revision1Token, revisedPdf: revision1Pdf })
  }, 'Purchase Department');
  check(submittedRevision1.status === 201 && submittedRevision1.body.revisionNumber === 1, 'Purchase submits Revision 01 without changing the original quotation number');
  const retryRevision1 = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ data: revision1Data, version: 2, submissionToken: revision1Token, revisedPdf: revision1Pdf })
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
    body: JSON.stringify({ purchaseRemarks: 'Asked vendor to correct tax calculation.' })
  }, 'Purchase Department');
  check(revisionRequest2.status === 201 && revisionRequest2.body.status === 'Revision Requested', 'Purchase can mark a follow-up revision request as sent after Revision 01 is rejected');
  const secondRequestHistory = await callAs(purchaseToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {}, 'Purchase Department');
  const secondRequestedEvent = secondRequestHistory.body.activity?.find((event) =>
    event.type === 'REQUESTED' && event.revisionNumber === 1
  );
  check(
    secondRequestedEvent?.actorRole === 'Purchase Employee' &&
    secondRequestedEvent?.rejectionReason === 'Please confirm the tax calculation.',
    'Purchase Employee activity records its selected role and the matching rejection reason'
  );
  const revision2Data = {
    ...revision1Data,
    items: revision1Data.items.map((item) => ({ ...item, unitPrice: 17, totalPrice: 85, taxAmount: 15.3 })),
    subtotal: 85,
    totalAmount: 85,
    taxAmount: 15.3,
    totalWithTax: 100.3,
    remarks: 'Revision 02 submitted'
  };
  const revision2Pdf = revisedPdfPayload(revisionQuotationNumber, 2);
  const submittedRevision2 = await callAs(purchaseManagerToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({
      data: revision2Data,
      version: 4,
      submissionToken: createToken('vq-revision-02'),
      revisedPdf: revision2Pdf
    })
  }, 'Purchase Department');
  check(submittedRevision2.status === 201 && submittedRevision2.body.revisionNumber === 2, 'Purchase submits Revision 02 after Revision 01 rejection');
  const revisionPdfs = await callAs(purchaseToken, `/api/files/procurement?quotationNumber=${encodeURIComponent(revisionQuotationNumber)}`, {}, 'Purchase Department');
  check(
    revisionPdfs.status === 200 &&
    revisionPdfs.body.documents.some((document) => document.revisionNumber === 1 && document.fileName === revision1Pdf.fileName) &&
    revisionPdfs.body.documents.some((document) => document.revisionNumber === 2 && document.fileName === revision2Pdf.fileName),
    'each immutable revision stores its own revised quotation PDF'
  );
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
  const managerQuotationView = await callAs(purchaseManagerToken, `/api/procurement/vendorQuotation/${revisionQuotationNumber}`, {}, 'Purchase Department');
  const managerRevisionHistory = await callAs(purchaseManagerToken, `/api/procurement/vendor-quotations/${revisionQuotationNumber}/revisions`, {}, 'Purchase Department');
  const managerRejection = managerRevisionHistory.body.revisions
    ?.flatMap((revision) => revision.events || [])
    .find((event) => event.type === 'REJECTED' && event.reason === 'Please reduce price and confirm delivery.');
  check(managerQuotationView.status === 200 && managerQuotationView.body.record.quotationNumber === revisionQuotationNumber, 'Purchase Manager can view Vendor Quotation details');
  check(managerRejection, 'Purchase Manager can view the preserved rejection reason in revision history');
  check(managerRevisionHistory.status === 200 && managerRevisionHistory.body.revisions.length === 3, 'Purchase Manager can view immutable quotation revision history');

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
  const managerDocuments = await callAs(purchaseManagerToken, `/api/files/procurement?quotationNumber=${encodeURIComponent(followupQuotationNumber)}`, {}, 'Purchase Department');
  check(managerDocuments.status === 200 && managerDocuments.body.documents.some((document) => document.id === upload.body.document.id), 'Purchase Manager can list authorized quotation attachments');
  const managerDocumentRead = await callAs(purchaseManagerToken, `/api/files/procurement/${upload.body.document.id}/content`, {}, 'Purchase Department');
  check(managerDocumentRead.status === 200 && managerDocumentRead.body === documentContent.toString('utf8'), 'Purchase Manager can read authorized quotation attachment bytes');
  const followupEmailPayload = {
    subject: `Follow-up Vendor Enquiry ${followup.body.record.enquiryNumber}`,
    body: 'Please submit your quotation for the selected materials.',
    documentIds: [upload.body.document.id],
    idempotencyKey: createToken('followup-email')
  };
  const followupEmail = await callAs(purchaseToken, `/api/procurement/vendor-enquiries/${followup.body.record.enquiryNumber}/emails`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify(followupEmailPayload)
  }, 'Purchase Department');
  check(followupEmail.status === 201 && followupEmail.body.email?.status === 'SENT', 'Purchase can send a follow-up enquiry email to the selected alternate vendor');
  const followupEmailHistory = await callAs(purchaseToken, `/api/procurement/vendor-enquiries/${followup.body.record.enquiryNumber}/emails`, {}, 'Purchase Department');
  check(
    followupEmailHistory.status === 200 &&
    followupEmailHistory.body.records?.some((email) =>
      email.id === followupEmail.body.email.id &&
      email.body === followupEmailPayload.body &&
      email.attachments?.some((attachment) => attachment.id === upload.body.document.id)
    ),
    'follow-up enquiry email history retains its body and attachment references'
  );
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
  const managerFollowup = await callAs(purchaseManagerToken, `/api/procurement/vendor-enquiries/${followupFixture.enquiryNumber}/follow-ups`, {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({
      sourceQuotationNumber: rejectedFollowupQuoteNumber,
      reason: 'Manager-approved alternate sourcing test.',
      vendorId: vendors[1].id,
      allocations: [{ sourceLineNumber: 1, quantity: 1 }],
      createToken: createToken('manager-vendor-followup')
    })
  }, 'Purchase Department');
  check(managerFollowup.status === 201, 'Purchase Manager can create a selected-material alternate-vendor follow-up');

  console.log(`PASS ${checks} Vendor Quotation revision, follow-up, allocation, and document assertions`);
} finally {
  if (server?.pid) {
    try { server.kill(); } catch { /* process may already be stopped */ }
  }
  if (smtpServer?.listening) await new Promise((resolve) => smtpServer.close(resolve));
  await pool.end();
}

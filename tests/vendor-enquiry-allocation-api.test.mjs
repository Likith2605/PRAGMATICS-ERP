import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { ROLE_PERMISSIONS as clientRolePermissions } from '../src/utils/permissions.js';
import { hasPermissionForRole } from '../server/departmentAccess.js';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, '')) !== 'vyavastha_test') throw new Error('Refusing Vendor Enquiry allocation tests outside vyavastha_test.');
const pg = (await import('pg')).default;
const pool = new pg.Pool({ connectionString: databaseUrl });
const identity = await pool.query('SELECT current_database() AS name');
if (identity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing database writes: current_database() is not exactly vyavastha_test.');
}

const port = Number(process.env.ERP_TEST_ALLOCATION_PORT || 3343);
const base = process.env.ERP_TEST_BASE_URL || `http://127.0.0.1:${port}`;
const stamp = Date.now();
const indentNumber = `IND-ALLOC-${stamp}`;
const fullQuantityIndentNumber = `IND-ALLOC-FULL-${stamp}`;
const rbacIndentNumber = `IND-ALLOC-RBAC-${stamp}`;
const rbacVendorIds = [`vendor-alloc-rbac-a-${stamp}`, `vendor-alloc-rbac-b-${stamp}`];
const rbacVendorNames = [`Allocation RBAC ${stamp} Vendor A`, `Allocation RBAC ${stamp} Vendor B`];
const rbacVendorTokens = [`allocation-rbac-vendor-a:${stamp}`, `allocation-rbac-vendor-b:${stamp}`];
const poNumbers = [];
const rbacUsers = [];
const rbacIdempotencyTokens = [];
let server;
let token = '';
let checks = 0;
const check = (condition, message) => {
  assert.ok(condition, message);
  checks += 1;
  console.log(`PASS ${message}`);
};
const callAs = async (requestToken, path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(requestToken ? { Authorization: `Bearer ${requestToken}`, 'X-ERP-Department': 'Admin' } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const call = (path, options = {}) => callAs(token, path, options);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const vendor = (vendorId, name) => ({ vendorId, name, contact: `${name} contact`, email: `${vendorId.toLowerCase()}@example.test`, phone: '5550100' });
const allocations = (sourceLineNumber, allocatedQty) => [{ sourceLineNumber, allocatedQty }];

try {
  const foreign = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) }).then(() => true).catch(() => false);
  if (foreign) throw new Error(`Port ${port} is already serving an ERP server; refusing to verify against a foreign process.`);
  const childEnv = { ...process.env, ERP_TEST_MODE: '1', ERP_TEST_DATABASE_URL: databaseUrl, PORT: String(port) };
  delete childEnv.DATABASE_URL;
  server = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: 'ignore' });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (health.ready && health.database?.migrations?.some((migration) => migration.version === '064_vendor_quotation_review_links')) {
        ready = true;
        break;
      }
    } catch { /* isolated server is starting */ }
    await wait(200);
  }
  check(ready, 'test database applied vendor allocation migration and server became ready');
  check(
    hasPermissionForRole('purchase_manager', 'vendor_enquiry.create') &&
    hasPermissionForRole('purchase_employee', 'vendor_enquiry.create'),
    'backend defaults grant Vendor Enquiry creation to both Purchase roles'
  );
  check(
    clientRolePermissions.purchase_manager.includes('vendor_enquiry.create') &&
    clientRolePermissions.purchase_employee.includes('vendor_enquiry.create'),
    'frontend defaults expose Vendor Enquiry creation to both Purchase roles'
  );
  check(
    !hasPermissionForRole('store_employee', 'vendor_enquiry.create') &&
    !hasPermissionForRole('production_employee', 'vendor_enquiry.create'),
    'Store and Production defaults do not grant Vendor Enquiry creation'
  );

  const login = await call('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.ERP_ADMIN_EMAIL, password: process.env.ERP_ADMIN_PASSWORD, portal: 'admin' })
  });
  assert.equal(login.status, 200, 'Admin test login');
  token = login.body.token;

  const createRoleUser = async (department, role, roleKey, tag) => {
    const user = {
      id: `allocation-${tag}-${stamp}`,
      employeeId: `ALLOC-${tag}-${stamp}`.toUpperCase(),
      name: `Allocation ${role} ${stamp}`,
      email: `allocation-${tag}-${stamp}@example.invalid`,
      password: `Allocation-${tag}-${stamp}!2`,
      active: true,
      department,
      role,
      roleKey,
      departmentAssignments: [{ department, role, roleKey }]
    };
    const createToken = `allocation-user:${tag}:${stamp}`;
    rbacUsers.push(user);
    rbacIdempotencyTokens.push(createToken);
    const created = await call('/api/employees', {
      method: 'POST',
      body: JSON.stringify({ data: user, createToken })
    });
    check(created.status === 201, `creates a ${role} authorization fixture`);
    const signedIn = await callAs('', '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: user.password, portal: 'employee' })
    });
    check(signedIn.status === 200, `${role} authorization fixture can log in`);
    return signedIn.body.token;
  };
  const purchaseToken = await createRoleUser('Purchase Department', 'Purchase Employee', 'purchase_employee', 'purchase');
  const storeToken = await createRoleUser('Store Department', 'Store Employee', 'store_employee', 'store');
  const productionToken = await createRoleUser('Production Department', 'Production Employee', 'production_employee', 'production');

  for (let index = 0; index < rbacVendorIds.length; index += 1) {
    rbacIdempotencyTokens.push(rbacVendorTokens[index]);
    const createdVendor = await call('/api/masters/vendors', {
      method: 'POST',
      body: JSON.stringify({
        data: {
          id: rbacVendorIds[index],
          vendorCode: `V-ALLOC-RBAC-${stamp}-${index + 1}`,
          name: rbacVendorNames[index],
          contactPerson: `RBAC Contact ${index + 1}`,
          phone: `555010000${index + 1}`,
          email: `allocation-rbac-vendor-${index + 1}-${stamp}@example.invalid`
        },
        createToken: rbacVendorTokens[index]
      })
    });
    check(createdVendor.status === 201, `creates a Vendor Master fixture for allocation authorization`);
  }
  const vendorSearch = encodeURIComponent(`Allocation RBAC ${stamp}`);
  const storeVendorLookup = await callAs(storeToken, `/api/procurement/vendor-enquiries/vendors?search=${vendorSearch}`, {
    headers: { 'X-ERP-Department': 'Store Department' }
  });
  check(storeVendorLookup.status === 403, 'Store Employee cannot use the Vendor Enquiry-scoped Vendor Master lookup');
  const purchaseVendorLookup = await callAs(purchaseToken, `/api/procurement/vendor-enquiries/vendors?search=${vendorSearch}`, {
    headers: { 'X-ERP-Department': 'Purchase Department' }
  });
  check(
    purchaseVendorLookup.status === 200 &&
    purchaseVendorLookup.body.records?.length === 2 &&
    purchaseVendorLookup.body.records.every((record, index) =>
      record.id === rbacVendorIds[index] && record.name === rbacVendorNames[index] &&
      record.contactPerson && record.phone && record.email
    ),
    'Purchase Employee can search and retrieve Vendor Master contact details for enquiries'
  );
  const storeMasterRead = await callAs(storeToken, '/api/masters/vendors', {
    headers: { 'X-ERP-Department': 'Store Department' }
  });
  check(
    storeMasterRead.status === 403 &&
    storeMasterRead.body.error === 'Your selected department role does not allow this operation.',
    'Vendor Master permissions remain unchanged for Store'
  );

  const rbacIndent = await call('/api/procurement/purchaseIndent', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        indentNumber: rbacIndentNumber,
        status: 'Under Purchase Review',
        adminApprovedAt: new Date().toISOString(),
        items: [{ materialCode: 'ALLOC-RBAC', materialName: 'RBAC Material', unit: 'Kg', purchaseQty: 5 }]
      },
      createToken: `allocation-rbac-indent:${stamp}`
    })
  });
  check(rbacIndent.status === 201, 'creates the Purchase-role authorization fixture Indent');
  const rbacBatch = {
    indentNumber: rbacIndentNumber,
    groups: [
      {
        vendor: {
          vendorId: purchaseVendorLookup.body.records[0].seq,
          name: purchaseVendorLookup.body.records[0].name,
          contact: purchaseVendorLookup.body.records[0].contactPerson,
          phone: purchaseVendorLookup.body.records[0].phone,
          email: purchaseVendorLookup.body.records[0].email
        },
      },
      {
        vendor: {
          vendorId: purchaseVendorLookup.body.records[1].seq,
          name: purchaseVendorLookup.body.records[1].name,
          contact: purchaseVendorLookup.body.records[1].contactPerson,
          phone: purchaseVendorLookup.body.records[1].phone,
          email: purchaseVendorLookup.body.records[1].email
        },
      }
    ]
  };
  const storeDenied = await callAs(storeToken, '/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Store Department' },
    body: JSON.stringify({ data: rbacBatch, createToken: `allocation-rbac-store:${stamp}` })
  });
  check(
    storeDenied.status === 403 && String(storeDenied.body.error).includes('vendor_enquiry.create'),
    'Store Employee is denied Vendor Enquiry creation by the backend'
  );
  const productionDenied = await callAs(productionToken, '/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Production Department' },
    body: JSON.stringify({ data: rbacBatch, createToken: `allocation-rbac-production:${stamp}` })
  });
  check(
    productionDenied.status === 403 && String(productionDenied.body.error).includes('vendor_enquiry.create'),
    'Production Employee is denied Vendor Enquiry creation by the backend'
  );
  const purchaseEnquiries = await callAs(purchaseToken, '/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ data: rbacBatch, createToken: `allocation-rbac-purchase:${stamp}` })
  });
  check(
    purchaseEnquiries.status === 201 && purchaseEnquiries.body.records?.length === 2,
    'Purchase Employee creates separate Vendor Enquiries for the same full Indent quantity'
  );
  const purchaseListing = await callAs(purchaseToken, '/api/procurement/vendorEnquiry', {
    headers: { 'X-ERP-Department': 'Purchase Department' }
  });
  check(
    purchaseListing.status === 200 &&
    purchaseEnquiries.body.records.every((record) => purchaseListing.body.records.some((listed) => listed.enquiryNumber === record.enquiryNumber)),
    'Purchase Employee can view the saved Vendor Enquiries'
  );
  check(purchaseEnquiries.body.records.every((record) =>
    purchaseListing.body.records.find((listed) => listed.enquiryNumber === record.enquiryNumber)?.enquiryBatchToken === `allocation-rbac-purchase:${stamp}`
  ), 'Vendor Enquiry list retains its batch scope for material-level quotation decisions');
  const purchaseEnquiryNumber = purchaseEnquiries.body.records[0].enquiryNumber;
  const storeUpdateDenied = await callAs(storeToken, `/api/procurement/vendorEnquiry/${encodeURIComponent(purchaseEnquiryNumber)}`, {
    method: 'PUT',
    headers: { 'X-ERP-Department': 'Store Department' },
    body: JSON.stringify({ version: 1, data: { status: 'Sent', sentAt: new Date().toISOString() } })
  });
  check(storeUpdateDenied.status === 403, 'Store Employee cannot submit or manage a Vendor Enquiry');
  const purchaseUpdate = await callAs(purchaseToken, `/api/procurement/vendorEnquiry/${encodeURIComponent(purchaseEnquiryNumber)}`, {
    method: 'PUT',
    headers: { 'X-ERP-Department': 'Purchase Department' },
    body: JSON.stringify({ version: 1, data: { status: 'Sent', sentAt: new Date().toISOString() } })
  });
  check(
    purchaseUpdate.status === 200 && purchaseUpdate.body.record.status === 'Sent',
    'Purchase Employee can submit a Vendor Enquiry'
  );
  const persistedRbac = await pool.query(
    `SELECT enquiry.enquiry_number,enquiry.created_by,item.allocated_qty
     FROM vendor_enquiries enquiry
     JOIN vendor_enquiry_items item ON item.enquiry_number=enquiry.enquiry_number
     WHERE enquiry.indent_number=$1 ORDER BY item.allocated_qty`,
    [rbacIndentNumber]
  );
  check(
    persistedRbac.rowCount === 2 &&
    persistedRbac.rows.every((row) => row.created_by === rbacUsers[0].email) &&
    persistedRbac.rows.map((row) => Number(row.allocated_qty)).join(',') === '5,5',
    'each Purchase-created Vendor Enquiry stores the full source quantity in PostgreSQL'
  );

  const sourceItems = [
    { materialCode: 'ALLOC-EL', materialName: 'Welding Electrode', unit: 'Kg', purchaseQty: 12, shortageQty: 12, specification: '3.15mm' },
    { materialCode: 'ALLOC-GW', materialName: 'Grinding Wheel', unit: 'Nos', purchaseQty: 12, shortageQty: 12, specification: '7in' },
    { materialCode: 'ALLOC-BR', materialName: 'Brass Hex Rod', unit: 'Kg', purchaseQty: 12, shortageQty: 12, specification: '20mm' },
    { materialCode: 'ALLOC-DB', materialName: 'HSS Drill Bit', unit: 'Nos', purchaseQty: 12, shortageQty: 12, specification: '10mm' },
    { materialCode: 'ALLOC-MS', materialName: 'Mild Steel Plate', unit: 'Kg', purchaseQty: 12, shortageQty: 12, specification: '5mm' }
  ];
  const indent = {
    indentNumber,
    status: 'Under Purchase Review',
    adminApprovedAt: new Date().toISOString(),
    soNumber: `SO-ALLOC-${stamp}`,
    projectId: `PROJECT-ALLOC-${stamp}`,
    items: sourceItems
  };
  const createdIndent = await call('/api/procurement/purchaseIndent', {
    method: 'POST',
    body: JSON.stringify({ data: indent, createToken: `allocation-indent:${stamp}` })
  });
  check(createdIndent.status === 201, 'creates the approved Purchase Indent fixture');

  const genericCreate = await call('/api/procurement/vendorEnquiry', {
    method: 'POST',
    body: JSON.stringify({ data: {
      enquiryNumber: `VE-GENERIC-${stamp}`,
      indentNumber,
      sourceType: 'Purchase Indent',
      vendorId: 'V-GENERIC',
      vendorName: 'Generic Path Vendor',
      vendors: [vendor('V-GENERIC', 'Generic Path Vendor')],
      items: [
        { ...sourceItems[0], sourceLineNumber: 1, enquiryQty: 2, requiredQty: 2 },
        { ...sourceItems[1], sourceLineNumber: 2, enquiryQuantity: 7, requiredQty: 7 }
      ],
      status: 'Draft'
    }, createToken: `allocation-generic-create:${stamp}` })
  });
  check(genericCreate.status === 201 && genericCreate.body.record.items.map((item) => Number(item.enquiryQty)).join(',') === '2,7' &&
    genericCreate.body.record.items.every((item) => Number(item.sourceRequiredQty) === 12),
  'generic Vendor Enquiry creation maps vendor quantities and retains original source quantities');
  const genericRows = await pool.query('SELECT allocated_qty::numeric AS original_qty,enquiry_qty::numeric AS enquiry_qty FROM vendor_enquiry_items WHERE enquiry_number=$1 ORDER BY source_line_number', [`VE-GENERIC-${stamp}`]);
  check(genericRows.rows.map((row) => `${Number(row.enquiry_qty)}:${Number(row.original_qty)}`).join(',') === '2:12,7:12',
    'generic Vendor Enquiry creation persists each vendor-material quantity in PostgreSQL');
  const cancelGeneric = await call(`/api/procurement/vendorEnquiry/${encodeURIComponent(`VE-GENERIC-${stamp}`)}`, {
    method: 'PUT',
    body: JSON.stringify({ version: genericCreate.body.record.version, data: { status: 'Cancelled' } })
  });
  const reopenedCancelledPair = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-GENERIC', 'Generic Path Vendor'), allocations: [{ sourceLineNumber: 1, enquiryQty: 2 }] }] }, createToken: `allocation-cancelled-reopen:${stamp}` })
  });
  check(cancelGeneric.status === 200 && reopenedCancelledPair.status === 201,
    'cancelling an enquiry reopens only its prior vendor/material combinations');

  const noAllocationPayload = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-EMPTY', 'Empty Vendor') }] }, createToken: `allocation-empty:${stamp}` })
  });
  check(
    noAllocationPayload.status === 201 &&
    noAllocationPayload.body.records?.[0]?.items.length === sourceItems.length,
    'a vendor enquiry defaults each selected line to its Purchase Indent quantity'
  );
  const missingVendor = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: { name: '' } }] }, createToken: `allocation-novendor:${stamp}` })
  });
  check(missingVendor.status === 400, 'rejects Vendor Enquiries without a named vendor');
  const overAllocation = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-OVER', 'Over Vendor'), allocations: allocations(1, 13) }] }, createToken: `allocation-over:${stamp}` })
  });
  check(
    overAllocation.status === 201 &&
    Number(overAllocation.body.records?.[0]?.items?.[0]?.enquiryQty) === 13 &&
    Number(overAllocation.body.records?.[0]?.items?.[0]?.sourceRequiredQty) === 12,
    'vendor-specific enquiry quantity may differ from the unchanged source quantity'
  );
  const repeatedVendorMaterial = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-OVER', 'Over Vendor'), allocations: [{ sourceLineNumber: 1, enquiryQty: 13 }] }] }, createToken: `allocation-duplicate-pair:${stamp}` })
  });
  check(repeatedVendorMaterial.status === 409, 'prevents a duplicate enquiry for the same indent, material and vendor');
  const additionalVendor = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-EXTRA', 'Additional Vendor'), allocations: [{ sourceLineNumber: 1, enquiryQty: 13 }] }] }, createToken: `allocation-additional-vendor:${stamp}` })
  });
  check(additionalVendor.status === 201 && Number(additionalVendor.body.records?.[0]?.items?.[0]?.enquiryQty) === 13,
    'allows the same material quantity to be independently enquired from another vendor');

  const batchToken = `allocation-batch:${stamp}`;
  const batchData = {
    indentNumber,
    validUntil: '2027-01-31',
    termsAndConditions: 'Default RFQ terms',
    remarks: 'Default vendor note',
    groups: [
      { vendor: vendor('V-A', 'Vendor A'), termsAndConditions: '1) Vendor A terms\n2) Vendor A delivery note' },
      { vendor: vendor('V-B', 'Vendor B'), termsAndConditions: 'Vendor B terms' },
      { vendor: vendor('V-C', 'Vendor C'), remarks: 'Vendor C remark' }
    ]
  };
  const batch = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: batchData, createToken: batchToken })
  });
  check(batch.status === 201 && batch.body.records?.length === 3, 'creates one Vendor Enquiry per vendor in one batch transaction');
  const records = batch.body.records;
  const recordLines = records.map((record) => ({
    vendor: record.vendorName,
    indent: record.indentNumber,
    itemCount: record.items.length,
    lines: record.items.map((item) => [item.sourceLineNumber, item.allocatedQty])
  }));
  check(
    recordLines.every((row) => row.indent === indentNumber && row.itemCount === sourceItems.length &&
      row.lines.every(([lineNumber, quantity]) => quantity === 12 && lineNumber > 0)),
    'each vendor receives every Purchase Indent item at its full required quantity'
  );
  check(recordLines[0].vendor === 'Vendor A' && recordLines[1].vendor === 'Vendor B' && recordLines[2].vendor === 'Vendor C', 'the batch keeps separate vendor enquiries linked to the original Indent');
  check(
    JSON.stringify(records.map((record) => record.termsAndConditions)) ===
    JSON.stringify(['1) Vendor A terms\n2) Vendor A delivery note', 'Vendor B terms', '']),
    'each generated enquiry preserves vendor-specific multiline terms'
  );
  check(records[2].remarks === 'Vendor C remark', 'vendor-specific remarks remain attached to their enquiry');
  const savedBatch = await call('/api/procurement/vendorEnquiry');
  check(
    savedBatch.status === 200 && records.every((record) =>
      savedBatch.body.records?.some((saved) =>
        saved.enquiryNumber === record.enquiryNumber && saved.termsAndConditions === record.termsAndConditions
      )
    ),
    'created vendor enquiries remain accessible with their saved vendor-specific terms'
  );
  const allocationRows = await pool.query(
    `SELECT source_line_number,sum(allocated_qty)::numeric AS quantity,count(*)::int AS enquiry_count
     FROM vendor_enquiry_items WHERE enquiry_number=ANY($1::text[]) GROUP BY source_line_number ORDER BY source_line_number`,
    [records.map((record) => record.enquiryNumber)]
  );
  check(
    allocationRows.rowCount === sourceItems.length &&
    allocationRows.rows.every((row) => Number(row.quantity) === 36 && Number(row.enquiry_count) === 3),
    'PostgreSQL stores the full source quantity independently for every vendor enquiry'
  );

  const enquiryAPath = `/api/procurement/vendorEnquiry/${encodeURIComponent(records[0].enquiryNumber)}`;
  const updatedAItems = records[0].items.map((item) => {
    const enquiryQty = item.sourceLineNumber === 1 ? 6 : Number(item.enquiryQty);
    return { ...item, enquiryQty, requiredQty: enquiryQty, shortageQty: enquiryQty };
  });
  const deniedEdit = await callAs(storeToken, enquiryAPath, {
    method: 'PUT',
    headers: { 'X-ERP-Department': 'Store Department' },
    body: JSON.stringify({ version: records[0].version, data: { items: updatedAItems } })
  });
  check(deniedEdit.status === 403, 'Store Employee cannot edit a Vendor Enquiry');
  const editA = await call(enquiryAPath, {
    method: 'PUT',
    body: JSON.stringify({
      version: records[0].version,
      data: {
        items: updatedAItems,
        termsAndConditions: 'Updated Vendor A terms',
        vendors: [{ ...records[0].vendors[0], contact: 'Updated Vendor A contact' }]
      }
    })
  });
  check(
    editA.status === 200 &&
    editA.body.record.enquiryNumber === records[0].enquiryNumber &&
    editA.body.record.termsAndConditions === 'Updated Vendor A terms' &&
    editA.body.record.vendors[0].contact === 'Updated Vendor A contact' &&
    Number(editA.body.record.items.find((item) => item.sourceLineNumber === 1)?.enquiryQty) === 6 &&
    Number(editA.body.record.items.find((item) => item.sourceLineNumber === 1)?.sourceRequiredQty) === 12,
    'editing Vendor A updates its requested quantity while preserving its original indent quantity and enquiry number'
  );
  const updatedRowsA = await pool.query(
    'SELECT source_line_number,enquiry_qty::numeric AS quantity FROM vendor_enquiry_items WHERE enquiry_number=$1 ORDER BY source_line_number',
    [records[0].enquiryNumber]
  );
  const unchangedRowsB = await pool.query(
    'SELECT source_line_number,enquiry_qty::numeric AS quantity FROM vendor_enquiry_items WHERE enquiry_number=$1 ORDER BY source_line_number',
    [records[1].enquiryNumber]
  );
  check(
    updatedRowsA.rowCount === sourceItems.length && Number(updatedRowsA.rows[0].quantity) === 6,
    'editing a Vendor Enquiry persists its vendor-specific enquiry quantities'
  );
  check(
    unchangedRowsB.rowCount === records[1].items.length &&
    unchangedRowsB.rows.every((row, index) =>
      Number(row.source_line_number) === Number(records[1].items[index].sourceLineNumber) &&
      Number(row.quantity) === Number(records[1].items[index].enquiryQty)
    ),
    'editing one Vendor Enquiry leaves the other vendor enquiry unchanged'
  );
  records[0] = editA.body.record;
  const overAllocatedAItems = records[0].items.map((item) => {
    const enquiryQty = item.sourceLineNumber === 1 ? 8 : Number(item.enquiryQty);
    return { ...item, enquiryQty, requiredQty: enquiryQty, shortageQty: enquiryQty };
  });
  const overAllocatedEdit = await call(enquiryAPath, {
    method: 'PUT',
    body: JSON.stringify({ version: records[0].version, data: { items: overAllocatedAItems } })
  });
  check(
    overAllocatedEdit.status === 200 &&
    overAllocatedEdit.body.record.items.every((item) => Number(item.sourceRequiredQty) === 12),
    'editing enquiry quantities does not change the Purchase Indent source quantity'
  );

  const retryBatch = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: batchData, createToken: batchToken })
  });
  check(retryBatch.status === 200 && retryBatch.body.duplicate && retryBatch.body.records.map((row) => row.enquiryNumber).join() === records.map((row) => row.enquiryNumber).join(), 'retries return the original batch without duplicate Vendor Enquiries');
  const changedRetry = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { ...batchData, remarks: 'different batch' }, createToken: batchToken })
  });
  check(changedRetry.status === 409, 'rejects reuse of a batch token with different enquiry data');

  const anotherFullAllocation = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-EXTRA', 'Extra Vendor'), allocations: allocations(5, 1) }] }, createToken: `allocation-extra:${stamp}` })
  });
  check(anotherFullAllocation.status === 201, 'another vendor may receive the full quantity after earlier vendors are invited');

  const partialIndent = {
    indentNumber: fullQuantityIndentNumber,
    status: 'Under Purchase Review',
    adminApprovedAt: new Date().toISOString(),
    items: [{ materialCode: 'BOX-MS', materialName: 'BOX MS', unit: 'Nos', purchaseQty: 100 }]
  };
  const partialCreate = await call('/api/procurement/purchaseIndent', {
    method: 'POST',
    body: JSON.stringify({ data: partialIndent, createToken: `allocation-full-indent:${stamp}` })
  });
  assert.equal(partialCreate.status, 201);
  const splitCase = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber: fullQuantityIndentNumber, groups: [
      { vendor: vendor('V-SPLIT-A', 'Split Vendor A'), allocations: [{ sourceLineNumber: 1, enquiryQty: 40 }] },
      { vendor: vendor('V-SPLIT-B', 'Split Vendor B'), allocations: [{ sourceLineNumber: 1, enquiryQty: 30 }] },
      { vendor: vendor('V-SPLIT-C', 'Split Vendor C'), allocations: [{ sourceLineNumber: 1, enquiryQty: 30 }] }
    ] }, createToken: `allocation-split-case:${stamp}` })
  });
  check(splitCase.status === 201 && splitCase.body.records.map((record) => Number(record.items[0].enquiryQty)).join(',') === '40,30,30' &&
    splitCase.body.records.every((record) => Number(record.items[0].sourceRequiredQty) === 100),
  'case A saves 40, 30, and 30 enquiries and preserves original quantity 100');
  const originalAfterSplit = await pool.query('SELECT required_qty::numeric AS quantity FROM purchase_indent_items WHERE indent_number=$1 AND line_number=1', [fullQuantityIndentNumber]);
  check(Number(originalAfterSplit.rows[0]?.quantity) === 100, 'split enquiries leave the original Purchase Indent line quantity unchanged');
  const requestedQuote = await call('/api/procurement/vendorQuotation', {
    method: 'POST',
    body: JSON.stringify({ data: {
      quotationNumber: `VQ-ALLOC-REQUESTED-${stamp}`,
      enquiryNumber: splitCase.body.records[0].enquiryNumber,
      indentNumber: fullQuantityIndentNumber,
      vendorId: splitCase.body.records[0].vendorId,
      vendorName: splitCase.body.records[0].vendorName,
      status: 'Received',
      items: [{ sourceLineNumber: 1, materialCode: 'BOX-MS', materialName: 'BOX MS', unit: 'Nos', requiredQty: 40, quotedQty: 40, unitPrice: 10, discount: 0, taxPct: 0 }]
    }, createToken: `allocation-requested-quote:${stamp}` })
  });
  check(requestedQuote.status === 201 && Number(requestedQuote.body.record.items[0].quotedQty) === 40,
    'Vendor A can submit its quotation at its requested quantity of 40');
  const singleUnitCase = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber: fullQuantityIndentNumber, groups: [
      { vendor: vendor('V-ONE-A', 'One Unit Vendor A'), allocations: [{ sourceLineNumber: 1, enquiryQty: 1 }] },
      { vendor: vendor('V-ONE-B', 'One Unit Vendor B'), allocations: [{ sourceLineNumber: 1, enquiryQty: 1 }] },
      { vendor: vendor('V-ONE-C', 'One Unit Vendor C'), allocations: [{ sourceLineNumber: 1, enquiryQty: 1 }] }
    ] }, createToken: `allocation-one-unit-case:${stamp}` })
  });
  check(singleUnitCase.status === 201 && singleUnitCase.body.records.length === 3 &&
    singleUnitCase.body.records.every((record) => Number(record.items[0].enquiryQty) === 1),
  'three vendors can each save an enquiry quantity of 1 Nos');
  const multiMaterialCase = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [
      { vendor: vendor('V-MULTI-A', 'Multi Material Vendor A'), allocations: [
        { sourceLineNumber: 1, enquiryQty: 4 }, { sourceLineNumber: 2, enquiryQty: 5 }
      ] },
      { vendor: vendor('V-MULTI-B', 'Multi Material Vendor B'), allocations: [
        { sourceLineNumber: 2, enquiryQty: 8 }, { sourceLineNumber: 3, enquiryQty: 3 }
      ] }
    ] }, createToken: `allocation-multi-material-case:${stamp}` })
  });
  check(multiMaterialCase.status === 201 &&
    multiMaterialCase.body.records.map((record) => record.items.map((item) => `${item.sourceLineNumber}:${item.enquiryQty}`).join(',')).join('|') === '1:4,2:5|2:8,3:3',
  'vendors save different quantities for different selected materials');
  const overlappingCase = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber: fullQuantityIndentNumber, groups: [
      { vendor: vendor('V-OVERLAP-A', 'Overlap Vendor A'), allocations: [{ sourceLineNumber: 1, enquiryQty: 100 }] },
      { vendor: vendor('V-OVERLAP-B', 'Overlap Vendor B'), allocations: [{ sourceLineNumber: 1, enquiryQty: 100 }] },
      { vendor: vendor('V-OVERLAP-C', 'Overlap Vendor C'), allocations: [{ sourceLineNumber: 1, enquiryQty: 50 }] }
    ] }, createToken: `allocation-overlap-case:${stamp}` })
  });
  check(overlappingCase.status === 201 && overlappingCase.body.records.map((record) => Number(record.items[0].enquiryQty)).join(',') === '100,100,50',
    'case B saves overlapping 100, 100, and 50 enquiries without combined quantity validation');
  const fullQuantityVendors = [
    vendor('V-BHARAT', 'Bharat Alloy Traders'),
    vendor('V-DECCAN', 'Deccan Fastener Supplies'),
    vendor('V-PIONEER', 'Pioneer Bearing Traders')
  ];
  const fullQuantityResults = [];
  for (const [index, supplier] of fullQuantityVendors.entries()) {
    const result = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
      body: JSON.stringify({
        data: { indentNumber: fullQuantityIndentNumber, groups: [{ vendor: supplier }] },
        createToken: `allocation-full-vendor-${index}:${stamp}`
      })
    });
    fullQuantityResults.push(result);
  }
  check(
    fullQuantityResults.every((result) => result.status === 201 &&
      Number(result.body.records?.[0]?.items?.[0]?.requiredQty) === 100 &&
      Number(result.body.records?.[0]?.items?.[0]?.enquiryQty) === 100),
    'Bharat Alloy Traders, Deccan Fastener Supplies, and Pioneer Bearing Traders each receive BOX MS – 100 Nos'
  );
  const fullQuantityRows = await pool.query(
    `SELECT enquiry.payload->>'vendorName' AS vendor_name,item.enquiry_qty::numeric AS quantity
     FROM vendor_enquiries enquiry
     JOIN vendor_enquiry_items item ON item.enquiry_number=enquiry.enquiry_number
     WHERE enquiry.indent_number=$1
     ORDER BY enquiry.payload->>'vendorName'`,
    [fullQuantityIndentNumber]
  );
  check(
    fullQuantityRows.rowCount === 12 && fullQuantityRows.rows.filter((row) => ['Bharat Alloy Traders', 'Deccan Fastener Supplies', 'Pioneer Bearing Traders'].includes(row.vendor_name)).length === 3 &&
    fullQuantityRows.rows.filter((row) => ['Bharat Alloy Traders', 'Deccan Fastener Supplies', 'Pioneer Bearing Traders'].includes(row.vendor_name)).every((row) => Number(row.quantity) === 100),
    'BOX MS vendor-specific enquiry quantities persist independently in PostgreSQL'
  );

  const quotes = [];
  for (const originalRecord of records) {
    const record = (await callAs(purchaseToken, `/api/procurement/vendorEnquiry/${encodeURIComponent(originalRecord.enquiryNumber)}`, {
      headers: { 'X-ERP-Department': 'Purchase Department' }
    })).body.record;
    const number = `VQ-ALLOC-${stamp}-${quotes.length + 1}`;
    const lines = record.items.map((item) => ({
      sourceLineNumber: item.sourceLineNumber,
      materialCode: item.materialCode,
      materialName: item.materialName,
      unit: item.unit,
      requiredQty: item.enquiryQty ?? item.allocatedQty,
      quotedQty: item.enquiryQty ?? item.allocatedQty,
      unitPrice: 10,
      discount: 0,
      taxPct: 0
    }));
    const quote = {
      quotationNumber: number,
      enquiryNumber: record.enquiryNumber,
      indentNumber,
      vendorId: record.vendorId,
      vendorName: record.vendorName,
      status: 'Received',
      items: lines
    };
    const createToken = `allocation-quote:${stamp}:${quotes.length + 1}`;
    const savedQuote = await callAs(purchaseToken, '/api/procurement/vendorQuotation', {
      method: 'POST',
      headers: { 'X-ERP-Department': 'Purchase Department' },
      body: JSON.stringify({ data: quote, createToken })
    });
    check(savedQuote.status === 201 && savedQuote.body.record.items.length === record.items.length, `${record.vendorName} can quote only the materials in its enquiry`);
    if (quotes.length === 0) {
      const adminNotifications = await call('/api/notifications');
      const submittedNotification = adminNotifications.body.records?.find((notification) =>
        notification.reference === number && notification.targetDept === 'Admin'
      );
      check(
        submittedNotification?.targetDept === 'Admin' &&
        submittedNotification.title === 'Vendor Quotation Awaiting Approval' &&
        submittedNotification.message.includes(record.vendorName) &&
        submittedNotification.message.includes(number) &&
        submittedNotification.message.includes('Admin approval is required') &&
        submittedNotification.link === `/vendor-quotations/review/${encodeURIComponent(number)}`,
        'Purchase submission creates a linked Admin approval notification'
      );
      const purchaseNotifications = await callAs(purchaseToken, '/api/notifications', {
        headers: { 'X-ERP-Department': 'Purchase Department' }
      });
      check(
        purchaseNotifications.status === 200 &&
        purchaseNotifications.body.records?.some((notification) =>
          notification.reference === number && notification.type === 'vendor_quotation_received'
        ) &&
        !purchaseNotifications.body.records?.some((notification) =>
          notification.reference === number && notification.targetDept === 'Admin'
        ),
        'Purchase users receive the quotation receipt notice without seeing Admin-targeted approval notifications'
      );
      const duplicateSubmission = await callAs(purchaseToken, '/api/procurement/vendorQuotation', {
        method: 'POST',
        headers: { 'X-ERP-Department': 'Purchase Department' },
        body: JSON.stringify({ data: quote, createToken })
      });
      const duplicateNotificationCount = await pool.query(
        'SELECT count(*)::int AS count FROM erp_notifications WHERE event_key=$1',
        [`vendor-quotation-submitted:${number}:0`]
      );
      check(
        duplicateSubmission.status === 200 && duplicateSubmission.body.duplicate &&
        duplicateNotificationCount.rows[0]?.count === 1,
        'idempotent quotation submission does not duplicate its approval notification'
      );
      const unauthorizedApproval = await callAs(purchaseToken, `/api/procurement/vendorQuotation/${encodeURIComponent(number)}`, {
        method: 'PUT',
        headers: { 'X-ERP-Department': 'Purchase Department' },
        body: JSON.stringify({ version: 1, data: { status: 'Accepted' } })
      });
      check(unauthorizedApproval.status === 403, 'Purchase users cannot approve Vendor Quotations');
    }
    const wrongQuote = { ...quote, quotationNumber: `${number}-OVER`, vendorName: record.vendorName, items: [{ ...lines[0], quotedQty: Number(lines[0].quotedQty) + 1 }] };
    const overQuote = await call('/api/procurement/vendorQuotation', {
      method: 'POST',
      body: JSON.stringify({ data: wrongQuote, createToken: `allocation-quote-over:${stamp}:${quotes.length + 1}` })
    });
    check(overQuote.status === 409, 'rejects a Vendor Quotation quantity different from the vendor-specific enquiry quantity');
    if (quotes.length < 2) {
      const accepted = await call(`/api/procurement/vendorQuotation/${encodeURIComponent(number)}`, {
        method: 'PUT',
        body: JSON.stringify({ version: 1, data: { status: 'Approved', acceptedBy: 'Untrusted Client Value' } })
      });
      check(
        accepted.status === 200 && accepted.body.record.status === 'Approved' &&
        accepted.body.record.acceptedBy !== 'Untrusted Client Value' &&
        accepted.body.record.approvedBy === accepted.body.record.acceptedBy &&
        accepted.body.record.approvedAt,
        'Admin approval records the server-authenticated approver and date'
      );
      const purchaseNotifications = await callAs(purchaseToken, '/api/notifications', {
        headers: { 'X-ERP-Department': 'Purchase Department' }
      });
      const decisionNotification = purchaseNotifications.body.records?.find((notification) =>
        notification.reference === number && notification.type === 'vendor_quotation_approved'
      );
      check(
        decisionNotification?.targetDept === 'Purchase Department' &&
        decisionNotification.title === 'Vendor Quotation Approved' &&
        decisionNotification.link === `/vendor-quotations?quotation=${encodeURIComponent(number)}` &&
        decisionNotification.read === false,
        'Purchase Department receives a persistent unread approval notification'
      );
    } else {
      const rejectionReason = 'Vendor delivery lead time is not acceptable.';
      const rejected = await call(`/api/procurement/vendorQuotation/${encodeURIComponent(number)}`, {
        method: 'PUT',
        body: JSON.stringify({ version: 1, data: { status: 'Rejected', rejectionReason } })
      });
      check(
        rejected.status === 200 && rejected.body.record.status === 'Rejected' &&
        rejected.body.record.rejectionReason === rejectionReason &&
        rejected.body.record.rejectedBy && rejected.body.record.rejectedAt,
        'Admin rejection records its reason, authenticated approver, and date'
      );
      const purchaseNotifications = await callAs(purchaseToken, '/api/notifications', {
        headers: { 'X-ERP-Department': 'Purchase Department' }
      });
      const decisionNotification = purchaseNotifications.body.records?.find((notification) =>
        notification.reference === number && notification.type === 'vendor_quotation_rejected'
      );
      check(
        decisionNotification?.targetDept === 'Purchase Department' &&
        decisionNotification.title === 'Vendor Quotation Rejected' &&
        decisionNotification.message.includes(rejectionReason) &&
        decisionNotification.link === `/vendor-quotations?quotation=${encodeURIComponent(number)}` &&
        decisionNotification.read === false,
        'Purchase Department receives a persistent unread rejection notification'
      );
      const markedRead = await callAs(purchaseToken, '/api/notifications/read', {
        method: 'POST',
        headers: { 'X-ERP-Department': 'Purchase Department' },
        body: JSON.stringify({ ids: [decisionNotification.id] })
      });
      const refreshedPurchaseNotifications = await callAs(purchaseToken, '/api/notifications', {
        headers: { 'X-ERP-Department': 'Purchase Department' }
      });
      check(
        markedRead.status === 200 &&
        refreshedPurchaseNotifications.body.records?.find((notification) => notification.id === decisionNotification.id)?.read === true,
        'Purchase notification read status persists after refresh'
      );
      const rejectedPO = await call('/api/procurement/purchase-orders/from-quotation', {
        method: 'POST',
        body: JSON.stringify({
          data: { payload: { poDetails: { quotationRef: number } } },
          createToken: `rejected-quote-po:${stamp}:token`
        })
      });
      check(rejectedPO.status === 409, 'Rejected Vendor Quotations cannot be converted to Purchase Orders');
      const reopenedRejectedPair = await call('/api/procurement/vendor-enquiries/from-indent', {
        method: 'POST',
        body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor(record.vendorId, record.vendorName), allocations: [{ sourceLineNumber: lines[0].sourceLineNumber, enquiryQty: lines[0].quotedQty }] }] }, createToken: `allocation-rejected-reopen:${stamp}` })
      });
      check(reopenedRejectedPair.status === 201,
        'an Admin-rejected quotation reopens its vendor/material pair for a replacement enquiry');
    }
    quotes.push({ number, record, items: lines });
  }

  for (const [index, quote] of quotes.slice(0, 2).entries()) {
    const poNumber = `PO-ALLOC-${stamp}-${index + 1}`;
    poNumbers.push(poNumber);
    const poItems = quote.items.map((item) => ({
      itemCode: item.materialCode,
      itemName: item.materialName,
      quantity: item.quotedQty,
      unitPrice: item.unitPrice,
      gst: item.taxPct
    }));
    const po = {
      date: '2027-01-01',
      reference: poNumber,
      vendor: quote.record.vendorName,
      indentRef: indentNumber,
      enquiryRef: quote.record.enquiryNumber,
      quotationRef: quote.number,
      payload: {
        poDetails: {
          poNumber,
          poDate: '2027-01-01',
          indentRef: indentNumber,
          prRef: '',
          enquiryRef: quote.record.enquiryNumber,
          quotationRef: quote.number,
          poStatus: 'Submitted'
        },
        vendorDetails: { vendorName: quote.record.vendorName },
        items: poItems
      }
    };
    const createdPO = await call('/api/procurement/purchase-orders/from-quotation', {
      method: 'POST',
      body: JSON.stringify({ data: po, createToken: `allocation-po:${stamp}:${index + 1}` })
    });
    check(createdPO.status === 201 && createdPO.body.record.payload.items.length === quote.items.length, `creates a separate Purchase Order from ${quote.record.vendorName}'s accepted quotation`);
  }
  const storedPoNumbers = await pool.query("SELECT payload->'poNumbers' AS po_numbers FROM purchase_indents WHERE indent_number=$1", [indentNumber]);
  check(Array.isArray(storedPoNumbers.rows[0]?.po_numbers) && storedPoNumbers.rows[0].po_numbers.length === 2, 'records multiple Purchase Orders against the same allocated Purchase Indent');
  console.log(`Vendor Enquiry allocation integration checks passed (${checks} assertions).`);
} finally {
  if (server) {
    server.kill();
    await wait(250);
  }
  if (token) {
    const allIndentNumbers = [indentNumber, fullQuantityIndentNumber, rbacIndentNumber];
    await pool.query('DELETE FROM purchase_orders WHERE indent_number = ANY($1::text[])', [allIndentNumbers]);
    await pool.query('DELETE FROM purchase_order_audit WHERE po_number = ANY($1::text[])', [poNumbers]).catch(() => {});
    // Keep immutable revision history and its linked procurement records intact.
    if (rbacUsers.length) {
      const emails = rbacUsers.map((user) => user.email);
      const ids = rbacUsers.map((user) => user.id);
      await pool.query('DELETE FROM erp_sessions WHERE lower(email)=ANY($1::text[])', [emails.map((email) => email.toLowerCase())]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='employees' AND record_id=ANY($1::text[])", [ids]);
      await pool.query('DELETE FROM employees WHERE id=ANY($1::text[])', [ids]);
    }
    if (rbacIdempotencyTokens.length) {
      await pool.query('DELETE FROM master_idempotency WHERE token=ANY($1::text[])', [rbacIdempotencyTokens]);
    }
    await pool.query("DELETE FROM erp_audit_log WHERE module='Master Data: Vendors' AND record_id=ANY($1::text[])", [rbacVendorIds]);
    await pool.query('DELETE FROM vendors WHERE id=ANY($1::text[])', [rbacVendorIds]);
  }
  await pool.end();
}

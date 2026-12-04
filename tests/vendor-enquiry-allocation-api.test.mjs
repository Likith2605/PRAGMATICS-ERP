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
const base = `http://127.0.0.1:${port}`;
const stamp = Date.now();
const indentNumber = `IND-ALLOC-${stamp}`;
const partialIndentNumber = `IND-ALLOC-PARTIAL-${stamp}`;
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
        allocations: allocations(1, 2)
      },
      {
        vendor: {
          vendorId: purchaseVendorLookup.body.records[1].seq,
          name: purchaseVendorLookup.body.records[1].name,
          contact: purchaseVendorLookup.body.records[1].contactPerson,
          phone: purchaseVendorLookup.body.records[1].phone,
          email: purchaseVendorLookup.body.records[1].email
        },
        allocations: allocations(1, 3)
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
    'Purchase Employee creates separate Vendor Enquiries from a split allocation'
  );
  const purchaseListing = await callAs(purchaseToken, '/api/procurement/vendorEnquiry', {
    headers: { 'X-ERP-Department': 'Purchase Department' }
  });
  check(
    purchaseListing.status === 200 &&
    purchaseEnquiries.body.records.every((record) => purchaseListing.body.records.some((listed) => listed.enquiryNumber === record.enquiryNumber)),
    'Purchase Employee can view the saved Vendor Enquiries'
  );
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
    persistedRbac.rows.map((row) => Number(row.allocated_qty)).join(',') === '2,3',
    'Purchase-created Vendor Enquiries and vendor allocations persist in PostgreSQL'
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

  const emptyAllocations = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-EMPTY', 'Empty Vendor'), allocations: [] }] }, createToken: `allocation-empty:${stamp}` })
  });
  check(emptyAllocations.status === 400, 'rejects vendor groups without allocated materials');
  const missingVendor = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: { name: '' }, allocations: allocations(1, 1) }] }, createToken: `allocation-novendor:${stamp}` })
  });
  check(missingVendor.status === 400, 'rejects positive allocations without a named vendor');
  const duplicateLine = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-DUP', 'Duplicate Vendor'), allocations: [{ sourceLineNumber: 1, allocatedQty: 2 }, { sourceLineNumber: 1, allocatedQty: 2 }] }] }, createToken: `allocation-dupline:${stamp}` })
  });
  check(duplicateLine.status === 400, 'rejects duplicate allocations for the same material and vendor');
  const overAllocation = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-OVER', 'Over Vendor'), allocations: allocations(1, 13) }] }, createToken: `allocation-over:${stamp}` })
  });
  check(overAllocation.status === 409, 'rejects allocations that exceed the Purchase Indent line quantity');

  const batchToken = `allocation-batch:${stamp}`;
  const batchData = {
    indentNumber,
    validUntil: '2027-01-31',
    termsAndConditions: 'Default RFQ terms',
    remarks: 'Default vendor note',
    groups: [
      { vendor: vendor('V-A', 'Vendor A'), allocations: [{ sourceLineNumber: 1, allocatedQty: 7 }, { sourceLineNumber: 2, allocatedQty: 12 }], termsAndConditions: '1) Vendor A terms\n2) Vendor A delivery note' },
      { vendor: vendor('V-B', 'Vendor B'), allocations: [{ sourceLineNumber: 1, allocatedQty: 5 }, { sourceLineNumber: 3, allocatedQty: 12 }, { sourceLineNumber: 4, allocatedQty: 12 }], termsAndConditions: 'Vendor B terms' },
      { vendor: vendor('V-C', 'Vendor C'), allocations: allocations(5, 12), remarks: 'Vendor C remark' }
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
  check(recordLines[0].vendor === 'Vendor A' && recordLines[0].indent === indentNumber && recordLines[0].lines.length === 2, 'Vendor A receives only its two allocated materials with the original Indent reference');
  check(recordLines[1].vendor === 'Vendor B' && recordLines[1].lines.length === 3 && recordLines[2].vendor === 'Vendor C' && recordLines[2].itemCount === 1, 'other vendors receive only their own allocated materials');
  check(
    JSON.stringify(records.map((record) => record.termsAndConditions)) ===
    JSON.stringify(['1) Vendor A terms\n2) Vendor A delivery note', 'Vendor B terms', '']),
    'each generated enquiry preserves its own multiline terms and leaves empty vendor terms blank'
  );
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
    `SELECT source_line_number,sum(allocated_qty)::numeric AS quantity,count(*)::int AS allocation_count
     FROM vendor_enquiry_items WHERE indent_number=$1 GROUP BY source_line_number ORDER BY source_line_number`,
    [indentNumber]
  );
  check(allocationRows.rowCount === 5 && allocationRows.rows.every((row) => Number(row.quantity) === 12), 'normalized allocation rows preserve the split and never exceed each source-line quantity');
  const splitRow = allocationRows.rows.find((row) => Number(row.source_line_number) === 1);
  check(Number(splitRow?.allocation_count) === 2, 'one Purchase Indent line can be split across two vendors');

  const enquiryAPath = `/api/procurement/vendorEnquiry/${encodeURIComponent(records[0].enquiryNumber)}`;
  const updatedAItems = records[0].items.map((item) => {
    const allocatedQty = item.sourceLineNumber === 1 ? 6 : Number(item.allocatedQty);
    return { ...item, allocatedQty, requiredQty: allocatedQty, shortageQty: allocatedQty };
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
    Number(editA.body.record.items.find((item) => item.sourceLineNumber === 1)?.allocatedQty) === 6,
    'editing Vendor A updates its existing enquiry and preserves its enquiry number'
  );
  const updatedRowsA = await pool.query(
    'SELECT source_line_number,allocated_qty::numeric AS quantity FROM vendor_enquiry_items WHERE enquiry_number=$1 ORDER BY source_line_number',
    [records[0].enquiryNumber]
  );
  const unchangedRowsB = await pool.query(
    'SELECT source_line_number,allocated_qty::numeric AS quantity FROM vendor_enquiry_items WHERE enquiry_number=$1 ORDER BY source_line_number',
    [records[1].enquiryNumber]
  );
  check(updatedRowsA.rowCount === 2 && Number(updatedRowsA.rows[0].quantity) === 6, 'Vendor A allocation rows are updated with the enquiry');
  check(
    unchangedRowsB.rowCount === records[1].items.length &&
    unchangedRowsB.rows.every((row, index) =>
      Number(row.source_line_number) === Number(records[1].items[index].sourceLineNumber) &&
      Number(row.quantity) === Number(records[1].items[index].allocatedQty)
    ),
    'editing Vendor A leaves Vendor B allocations unchanged'
  );
  records[0] = editA.body.record;
  const overAllocatedAItems = records[0].items.map((item) => {
    const allocatedQty = item.sourceLineNumber === 1 ? 8 : Number(item.allocatedQty);
    return { ...item, allocatedQty, requiredQty: allocatedQty, shortageQty: allocatedQty };
  });
  const overAllocatedEdit = await call(enquiryAPath, {
    method: 'PUT',
    body: JSON.stringify({ version: records[0].version, data: { items: overAllocatedAItems } })
  });
  check(overAllocatedEdit.status === 409, 'Vendor Enquiry edit cannot exceed the remaining Purchase Indent quantity');

  const retryBatch = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: batchData, createToken: batchToken })
  });
  check(retryBatch.status === 200 && retryBatch.body.duplicate && retryBatch.body.records.map((row) => row.enquiryNumber).join() === records.map((row) => row.enquiryNumber).join(), 'retries return the original batch without duplicate Vendor Enquiries');
  const changedRetry = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { ...batchData, remarks: 'different batch' }, createToken: batchToken })
  });
  check(changedRetry.status === 409, 'rejects reuse of a batch token with different allocation data');

  const anotherFullAllocation = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber, groups: [{ vendor: vendor('V-EXTRA', 'Extra Vendor'), allocations: allocations(5, 1) }] }, createToken: `allocation-extra:${stamp}` })
  });
  check(anotherFullAllocation.status === 409, 'rejects new allocations when the existing enquiries have exhausted the material quantity');

  const partialIndent = {
    indentNumber: partialIndentNumber,
    status: 'Under Purchase Review',
    adminApprovedAt: new Date().toISOString(),
    items: [{ materialCode: 'ALLOC-PART', materialName: 'Partial Material', unit: 'Kg', purchaseQty: 10 }]
  };
  const partialCreate = await call('/api/procurement/purchaseIndent', {
    method: 'POST',
    body: JSON.stringify({ data: partialIndent, createToken: `allocation-partial-indent:${stamp}` })
  });
  assert.equal(partialCreate.status, 201);
  const partialFirst = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber: partialIndentNumber, groups: [{ vendor: vendor('V-PART-A', 'Partial Vendor A'), allocations: allocations(1, 4) }] }, createToken: `allocation-partial-a:${stamp}` })
  });
  check(partialFirst.status === 201, 'allows a partial allocation and leaves the remaining quantity available');
  const partialSecond = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber: partialIndentNumber, groups: [{ vendor: vendor('V-PART-B', 'Partial Vendor B'), allocations: allocations(1, 6) }] }, createToken: `allocation-partial-b:${stamp}` })
  });
  check(partialSecond.status === 201, 'supports a later enquiry for exactly the remaining quantity');
  const partialExcess = await call('/api/procurement/vendor-enquiries/from-indent', {
    method: 'POST',
    body: JSON.stringify({ data: { indentNumber: partialIndentNumber, groups: [{ vendor: vendor('V-PART-C', 'Partial Vendor C'), allocations: allocations(1, 1) }] }, createToken: `allocation-partial-c:${stamp}` })
  });
  check(partialExcess.status === 409, 'rejects an allocation above the remaining quantity after partial enquiries');

  const quotes = [];
  for (const record of records) {
    const number = `VQ-ALLOC-${stamp}-${quotes.length + 1}`;
    const lines = record.items.map((item) => ({
      sourceLineNumber: item.sourceLineNumber,
      materialCode: item.materialCode,
      materialName: item.materialName,
      unit: item.unit,
      requiredQty: item.allocatedQty,
      quotedQty: item.allocatedQty,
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
    check(overQuote.status === 409, 'rejects a Vendor Quotation quantity above the allocated Vendor Enquiry quantity');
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
    const allIndentNumbers = [indentNumber, partialIndentNumber, rbacIndentNumber];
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

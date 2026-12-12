import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getPool, closeDatabase } from '../server/database.js';

const api = process.env.VY_TEST_API_BASE || 'http://127.0.0.1:3002/api';
const suffix = randomUUID().slice(0, 8).toUpperCase();
const employeeEmail = `machinery-${suffix.toLowerCase()}@example.test`;
const managerEmail = `machinery-manager-${suffix.toLowerCase()}@example.test`;
const employeeId = `MA-${suffix}`;
const managerId = `MM-${suffix}`;
const password = `Mach-${suffix}-Test1!`;
const categoryName = `Machinery Category ${suffix}`;
const typeName = `Machinery Type ${suffix}`;
const serialNumber = `SN-${suffix}`;
const unassignedSerialNumber = `SN-U-${suffix}`;
const assetIds = [];
const assetLabels = [];
const purchaseRequestIds = [];
const purchaseRequestNumbers = [];
const employeeRecordIds = [];
const employeeIds = [employeeId, managerId];
const fileIds = [];
let categoryId = '';
let typeId = '';

const parseResponse = async (response) => ({
  status: response.status,
  payload: await response.json().catch(() => ({}))
});

const login = async (email, userPassword, portal = 'employee') => {
  const { status, payload } = await parseResponse(await fetch(`${api}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: userPassword, portal })
  }));
  assert.equal(status, 200, JSON.stringify(payload));
  return payload.token;
};

const request = async (token, path, options = {}) => {
  const isFormData = options.body instanceof FormData;
  const response = await fetch(`${api}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(!isFormData && options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  return parseResponse(response);
};

const createEmployee = async (adminToken, { employeeId: id, email, role, roleKey, department }) => {
  const createToken = `machinery-${randomUUID()}`;
  const result = await request(adminToken, '/employees', {
    method: 'POST',
    headers: { 'Idempotency-Key': createToken },
    body: JSON.stringify({
      idempotencyToken: createToken,
      data: {
        id: `employee-${randomUUID()}`,
        employeeId: id,
        name: `Machinery Test ${id}`,
        email,
        password,
        active: true,
        department,
        role,
        roleKey,
        departmentAssignments: [{ department, role, roleKey }]
      }
    })
  });
  assert.ok([200, 201].includes(result.status), JSON.stringify(result.payload));
  employeeRecordIds.push(result.payload.record.id);
  return result.payload.record;
};

const assetPayload = ({ name, serial, employee = '' }) => ({
  name,
  serialNumber: serial,
  modelNumber: 'M-100',
  location: 'Test Cell',
  department: 'Production Department',
  employeeId: employee,
  machineTypeId: typeId,
  machineCategoryId: categoryId,
  machineMake: 'Test Manufacturer',
  purchaseCost: 12500.5,
  purchaseDate: '2025-03-04',
  warrantyPeriodDays: 365,
  maintenanceFrequencyDays: 30,
  nextMaintenanceDate: '2026-03-04',
  status: 'Active',
  description: 'Machinery integration test asset',
  customFields: [{ id: `field-${suffix}`, name: 'Test field', value: 'Persisted value' }]
});

const createAsset = async (adminToken, payload) => {
  const result = await request(adminToken, '/vyavastha/assets', {
    method: 'POST',
    body: JSON.stringify({ data: { ...payload, assetType: 'machinery' } })
  });
  assert.equal(result.status, 201, JSON.stringify(result.payload));
  assetIds.push(result.payload.record.id);
  assetLabels.push(result.payload.record.assetId);
  return result.payload.record;
};

let adminToken = '';
let employeeToken = '';
let managerToken = '';

try {
  adminToken = await login(process.env.ERP_ADMIN_EMAIL, process.env.ERP_ADMIN_PASSWORD, 'admin');

  const masterData = await request(adminToken, '/vyavastha/machinery-assets/master-data');
  assert.equal(masterData.status, 200, JSON.stringify(masterData.payload));
  assert.ok(masterData.payload.departments.some((department) => department.name === 'Production Department'));

  const type = await request(adminToken, '/vyavastha/machinery-assets/types', {
    method: 'POST',
    body: JSON.stringify({ name: typeName })
  });
  assert.equal(type.status, 201, JSON.stringify(type.payload));
  typeId = type.payload.record.id;

  const category = await request(adminToken, '/vyavastha/machinery-assets/categories', {
    method: 'POST',
    body: JSON.stringify({ name: categoryName })
  });
  assert.equal(category.status, 201, JSON.stringify(category.payload));
  categoryId = category.payload.record.id;

  const refreshedMasters = await request(adminToken, '/vyavastha/machinery-assets/master-data');
  assert.ok(refreshedMasters.payload.machineTypes.some((item) => item.id === typeId));
  assert.ok(refreshedMasters.payload.machineCategories.some((item) => item.id === categoryId));

  const employee = await createEmployee(adminToken, {
    employeeId, email: employeeEmail, role: 'Production Employee',
    roleKey: 'production_employee', department: 'Production Department'
  });
  employeeToken = await login(employeeEmail, password);
  const departmentReferences = await request(employeeToken, '/masters/references');
  assert.equal(departmentReferences.status, 200, JSON.stringify(departmentReferences.payload));
  const activeDepartments = departmentReferences.payload.departmentRecords || [];
  const productionDepartment = activeDepartments.find((department) => department.name === 'Production Department');
  assert.ok(productionDepartment?.id);
  assert.ok(activeDepartments.every((department) => department.active !== false));
  const purchaseMasters = await request(employeeToken, '/vyavastha/purchase-requests/master-data');
  assert.equal(purchaseMasters.status, 200, JSON.stringify(purchaseMasters.payload));
  const vendor = purchaseMasters.payload.vendors[0];
  assert.ok(vendor?.id, 'Purchase Request Vendor Master has an active vendor for the workflow test.');
  const createdPurchaseRequest = await request(employeeToken, '/vyavastha/purchase-requests', {
    method: 'POST',
    body: JSON.stringify({
      createToken: `department-test-${suffix}`,
      data: {
        vendorId: vendor.id,
        departmentId: productionDepartment.id,
        items: [{
          partNumber: `PART-${suffix}`,
          materialName: `Department mapping test ${suffix}`,
          description: 'Verifies department ID and name persistence.',
          quantity: 2,
          unitPrice: 12.5,
          remarks: ''
        }],
        customFields: []
      }
    })
  });
  assert.equal(createdPurchaseRequest.status, 201, JSON.stringify(createdPurchaseRequest.payload));
  const purchaseRequest = createdPurchaseRequest.payload.record;
  purchaseRequestIds.push(purchaseRequest.id);
  purchaseRequestNumbers.push(purchaseRequest.prNumber);
  assert.equal(purchaseRequest.departmentId, productionDepartment.id);
  assert.equal(purchaseRequest.department, 'Production Department');
  const savedDepartment = await getPool().query(
    'SELECT department_id,department FROM vyavastha_purchase_requests WHERE id=$1',
    [purchaseRequest.id]
  );
  assert.equal(savedDepartment.rows[0]?.department_id, productionDepartment.id);
  assert.equal(savedDepartment.rows[0]?.department, 'Production Department');
  const requestDetails = await request(employeeToken, `/vyavastha/purchase-requests/${encodeURIComponent(purchaseRequest.id)}`);
  assert.equal(requestDetails.status, 200);
  assert.equal(requestDetails.payload.record.departmentId, productionDepartment.id);
  assert.equal(requestDetails.payload.record.department, 'Production Department');
  const manager = await createEmployee(adminToken, {
    employeeId: managerId, email: managerEmail, role: 'Sales Manager',
    roleKey: 'sales_manager', department: 'Sales Department'
  });
  managerToken = await login(managerEmail, password);
  assert.equal((await request(managerToken, '/vyavastha/machinery-assets/categories', {
    method: 'POST', body: JSON.stringify({ name: `Unauthorized ${suffix}` })
  })).status, 403);

  const asset = await createAsset(adminToken, assetPayload({
    name: `Machinery Workflow ${suffix}`, serial: serialNumber, employee: employee.employeeId
  }));
  assert.equal(asset.serialNumber, serialNumber);
  assert.equal(asset.machineTypeId, typeId);
  assert.equal(asset.machineCategoryId, categoryId);
  assert.equal(asset.customFields[0].value, 'Persisted value');

  const unassignedAsset = await createAsset(adminToken, assetPayload({
    name: `Unassigned Machinery ${suffix}`, serial: unassignedSerialNumber
  }));

  const duplicateSerial = await request(adminToken, '/vyavastha/assets', {
    method: 'POST',
    body: JSON.stringify({ data: { ...assetPayload({ name: 'Duplicate Serial', serial: serialNumber }), assetType: 'machinery' } })
  });
  assert.equal(duplicateSerial.status, 409);

  const list = await request(adminToken, `/vyavastha/assets?assetType=machinery&search=${encodeURIComponent(serialNumber)}&status=Active&machineType=${encodeURIComponent(typeName)}&department=${encodeURIComponent('Production Department')}`);
  assert.equal(list.status, 200, JSON.stringify(list.payload));
  assert.ok(list.payload.records.some((record) => record.id === asset.id));
  assert.ok(!list.payload.records.some((record) => record.id === unassignedAsset.id));

  const detail = await request(adminToken, `/vyavastha/assets/${encodeURIComponent(asset.id)}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.payload.record.employeeId, employeeId);

  const updated = await request(adminToken, `/vyavastha/assets/${encodeURIComponent(asset.id)}`, {
    method: 'PUT',
    body: JSON.stringify({ data: {
      ...assetPayload({ name: `Machinery Updated ${suffix}`, serial: serialNumber, employee: employeeId }),
      customFields: [{ id: `field-${suffix}`, name: 'Test field', value: 'Updated value' }]
    } })
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.payload));
  assert.equal(updated.payload.record.customFields[0].value, 'Updated value');

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
  const formData = new FormData();
  formData.append('file', new Blob([png], { type: 'image/png' }), `machine-${suffix}.png`);
  const uploaded = await request(adminToken, `/vyavastha/machinery-assets/${encodeURIComponent(asset.id)}/attachments`, {
    method: 'POST',
    body: formData
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.payload));

  const csvFormData = new FormData();
  csvFormData.append('file', new Blob(['column,value\r\nitem,1\r\n'], { type: 'application/vnd.ms-excel' }), `machine-${suffix}.csv`);
  const csvUpload = await request(adminToken, `/vyavastha/machinery-assets/${encodeURIComponent(asset.id)}/attachments`, {
    method: 'POST',
    body: csvFormData
  });
  assert.equal(csvUpload.status, 201, JSON.stringify(csvUpload.payload));

  const invalidFile = new FormData();
  invalidFile.append('file', new Blob(['not an image'], { type: 'text/plain' }), `machine-${suffix}.txt`);
  const rejectedUpload = await request(adminToken, `/vyavastha/machinery-assets/${encodeURIComponent(asset.id)}/attachments`, {
    method: 'POST', body: invalidFile
  });
  assert.equal(rejectedUpload.status, 400);

  const attachmentList = await request(adminToken, `/vyavastha/machinery-assets/${encodeURIComponent(asset.id)}/attachments`);
  assert.equal(attachmentList.status, 200);
  assert.equal(attachmentList.payload.records.length, 2);
  attachmentList.payload.records.forEach((file) => fileIds.push(file.fileId));
  const attachment = attachmentList.payload.records.find((file) => file.mimeType === 'image/png');
  assert.ok(attachment);
  const content = await fetch(`${api}/vyavastha/machinery-assets/${encodeURIComponent(asset.id)}/attachments/${encodeURIComponent(attachment.id)}/content`, {
    headers: { Authorization: `Bearer ${adminToken}` }
  });
  assert.equal(content.status, 200);
  assert.equal(content.headers.get('content-type'), 'image/png');
  assert.equal((await content.arrayBuffer()).byteLength, png.byteLength);
  const genericFileRead = await request(adminToken, `/files/${encodeURIComponent(attachment.fileId)}`);
  assert.equal(genericFileRead.status, 404);

  const employeeList = await request(employeeToken, '/vyavastha/assets?assetType=machinery');
  assert.equal(employeeList.status, 200);
  assert.ok(employeeList.payload.records.some((record) => record.id === asset.id));
  assert.ok(!employeeList.payload.records.some((record) => record.id === unassignedAsset.id));
  assert.equal((await request(employeeToken, `/vyavastha/assets/${encodeURIComponent(asset.id)}`)).status, 200);
  assert.equal((await request(employeeToken, `/vyavastha/assets/${encodeURIComponent(unassignedAsset.id)}`)).status, 403);
  assert.equal((await request(employeeToken, `/vyavastha/assets/${encodeURIComponent(asset.id)}`, {
    method: 'PUT', body: JSON.stringify({ data: assetPayload({ name: 'Unauthorized', serial: serialNumber, employee: employeeId }) })
  })).status, 403);
  assert.equal((await request(employeeToken, `/vyavastha/assets/${encodeURIComponent(asset.id)}`, {
    method: 'DELETE', body: JSON.stringify({ reason: 'Must be denied' })
  })).status, 403);
  const employeeAttachment = await fetch(`${api}/vyavastha/machinery-assets/${encodeURIComponent(asset.id)}/attachments/${encodeURIComponent(attachment.id)}/content`, {
    headers: { Authorization: `Bearer ${employeeToken}` }
  });
  assert.equal(employeeAttachment.status, 200);

  assert.equal((await request(managerToken, `/vyavastha/assets/${encodeURIComponent(asset.id)}`)).status, 403);
  assert.equal((await request(managerToken, `/vyavastha/assets/${encodeURIComponent(asset.id)}`, {
    method: 'PUT', body: JSON.stringify({ data: assetPayload({ name: 'Wrong department update', serial: serialNumber, employee: employeeId }) })
  })).status, 403);

  for (const file of attachmentList.payload.records) {
    assert.equal((await request(adminToken, `/vyavastha/machinery-assets/${encodeURIComponent(asset.id)}/attachments/${encodeURIComponent(file.id)}`, {
      method: 'DELETE'
    })).status, 200);
  }
  assert.equal((await request(adminToken, `/vyavastha/machinery-assets/${encodeURIComponent(asset.id)}/attachments`)).payload.records.length, 0);

  const missingDeleteReason = await request(adminToken, `/vyavastha/assets/${encodeURIComponent(unassignedAsset.id)}`, {
    method: 'DELETE', body: JSON.stringify({ reason: '' })
  });
  assert.equal(missingDeleteReason.status, 400);
  const deleted = await request(adminToken, `/vyavastha/assets/${encodeURIComponent(unassignedAsset.id)}`, {
    method: 'DELETE', body: JSON.stringify({ reason: 'Integration test cleanup' })
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.payload));

  console.log('Machinery asset CRUD, filters, master data, attachments, custom fields, and RBAC integration passed.');
} finally {
  const pool = getPool();
  if (fileIds.length) await pool.query('DELETE FROM file_blobs WHERE id=ANY($1::text[])', [fileIds]);
  if (purchaseRequestIds.length) await pool.query('DELETE FROM vyavastha_purchase_requests WHERE id=ANY($1::text[])', [purchaseRequestIds]);
  if (purchaseRequestNumbers.length) await pool.query('DELETE FROM erp_notifications WHERE reference_id=ANY($1::text[])', [purchaseRequestNumbers]);
  if (assetIds.length) await pool.query('DELETE FROM vyavastha_assets WHERE id=ANY($1::text[])', [assetIds]);
  if (assetLabels.length) await pool.query('DELETE FROM erp_notifications WHERE reference_id=ANY($1::text[])', [assetLabels]);
  if (categoryId) await pool.query('DELETE FROM vyavastha_machinery_categories WHERE id=$1', [categoryId]);
  if (typeId) await pool.query('DELETE FROM vyavastha_machinery_types WHERE id=$1', [typeId]);
  if (employeeRecordIds.length) {
    await pool.query('DELETE FROM erp_sessions WHERE user_id=ANY($1::text[])', [employeeRecordIds]);
    await pool.query("DELETE FROM master_idempotency WHERE kind='employees' AND record_id=ANY($1::text[])", [employeeRecordIds]);
    await pool.query("DELETE FROM erp_audit_log WHERE module='employees' AND record_id=ANY($1::text[])", [employeeIds]);
    await pool.query('DELETE FROM employees WHERE id=ANY($1::text[])', [employeeRecordIds]);
  }
  await closeDatabase();
}

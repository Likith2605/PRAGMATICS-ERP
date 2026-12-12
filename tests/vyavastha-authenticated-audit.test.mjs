import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getPool, closeDatabase } from '../server/database.js';

const base = 'http://127.0.0.1:3001/api';
const login = async (email, password, portal = 'employee') => {
  const response = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, portal })
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `Login failed: ${response.status}`);
  return payload.token;
};
const request = async (token, path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
};

const suffix = randomUUID().slice(0, 8);
const employeeEmail = `vy-audit-${suffix}@gmail.com`;
const employeePassword = `Vy-${suffix}-Audit1!`;
const employeeId = `VYA-${suffix.toUpperCase()}`;
let employeeRecord = null;
let assetId = '';
let complaintId = '';
let prId = '';

try {
  const adminToken = await login(process.env.ERP_ADMIN_EMAIL, process.env.ERP_ADMIN_PASSWORD, 'admin');
  const createToken = `audit-${randomUUID()}`;
  const employeeCreate = await request(adminToken, '/employees', {
    method: 'POST',
    body: JSON.stringify({
      idempotencyToken: createToken,
      data: {
        id: `employee-${randomUUID()}`,
        employeeId,
        name: `Vyavastha Audit ${suffix}`,
        email: employeeEmail,
        password: employeePassword,
        active: true,
        department: 'Production Department',
        role: 'Production Employee',
        roleKey: 'production_employee',
        departmentAssignments: [{ department: 'Production Department', role: 'Production Employee', roleKey: 'production_employee' }]
      }
    }),
    headers: { 'Idempotency-Key': createToken }
  });
  assert.equal(createToken.length >= 8, true);
  assert.equal(createToken.length <= 120, true);
  assert.equal([200,201].includes(employeeCreate.status), true, JSON.stringify(employeeCreate.payload));
  employeeRecord = employeeCreate.payload.record;

  const employeeToken = await login(employeeEmail, employeePassword, 'employee');
  const employeeProfile = await request(employeeToken, '/employees/me/profile');
  assert.equal(employeeProfile.status, 200);
  assert.equal(employeeProfile.payload.record.employeeId, employeeId);

  const deniedAssetCreate = await request(employeeToken, '/vyavastha/assets', {
    method: 'POST',
    body: JSON.stringify({ data: { assetType: 'it', name: 'Employee forbidden asset' } })
  });
  assert.equal(deniedAssetCreate.status, 403);

  const adminAsset = await request(adminToken, '/vyavastha/assets', {
    method: 'POST',
    body: JSON.stringify({ data: { assetType: 'it', name: `Audit Asset ${suffix}`, department: 'Production Department', employeeId, status: 'Active', location: 'Audit Bench' } })
  });
  assert.equal([200,201].includes(adminAsset.status), true, JSON.stringify(adminAsset.payload));
  assetId = adminAsset.payload.record.id;

  const employeeAssets = await request(employeeToken, '/vyavastha/assets');
  if (employeeAssets.status !== 200) console.log('employee assets probe:', employeeAssets);
  assert.equal(employeeAssets.status, 200);
  assert.equal(employeeAssets.payload.records.some((record) => record.id === assetId), true);

  const forbiddenAssetDelete = await request(employeeToken, `/vyavastha/assets/${assetId}`, {
    method: 'DELETE',
    body: JSON.stringify({ reason: 'Forbidden employee deletion' })
  });
  assert.equal(forbiddenAssetDelete.status, 403);

  const complaintCreate = await request(employeeToken, '/vyavastha/complaints', {
    method: 'POST',
    body: JSON.stringify({ data: { customer: 'Audit Customer', partName: 'Audit Part', detailsOfComplaint: 'Audit complaint', department: 'Production Department', attachments: [] } })
  });
  assert.equal([200,201].includes(complaintCreate.status), true, JSON.stringify(complaintCreate.payload));
  complaintId = complaintCreate.payload.record.id;

  const commentCreate = await request(employeeToken, `/vyavastha/complaints/${complaintId}/comments`, {
    method: 'POST',
    body: JSON.stringify({ comment: 'Audit employee comment' })
  });
  assert.equal([200,201].includes(commentCreate.status), true);

  const purchaseCreate = await request(employeeToken, '/vyavastha/purchase-requests', {
    method: 'POST',
    body: JSON.stringify({ createToken: `pr-audit-${suffix}`, data: { department: 'Production Department', items: [{ materialName: 'Audit Material', requiredQty: 1, shortageQty: 1, unit: 'Nos' }], attachments: [] } })
  });
  assert.equal([200,201].includes(purchaseCreate.status), true, JSON.stringify(purchaseCreate.payload));
  prId = purchaseCreate.payload.record.id;

  const employeePurchaseList = await request(employeeToken, '/vyavastha/purchase-requests');
  assert.equal(employeePurchaseList.status, 200);
  assert.equal(employeePurchaseList.payload.records.every((record) => record.requestedByEmployeeId === employeeId), true);

  const employeeSkill = await request(employeeToken, `/vyavastha/skill-matrices/${employeeId}`);
  assert.equal(employeeSkill.status, 200);

  console.log('Authenticated Admin/Employee Vyavastha operations passed.');
} finally {
  const pool = getPool();
  if (assetId) await pool.query('DELETE FROM vyavastha_assets WHERE id=$1', [assetId]);
  if (complaintId) await pool.query('DELETE FROM vyavastha_complaints WHERE id=$1', [complaintId]);
  if (prId) await pool.query('DELETE FROM vyavastha_purchase_requests WHERE id=$1', [prId]);
  if (employeeRecord?.id) await pool.query('DELETE FROM employees WHERE id=$1', [employeeRecord.id]);
  await closeDatabase();
}

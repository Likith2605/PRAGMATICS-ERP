import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import pg from 'pg';

const databaseUrl = process.env.ERP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('ERP_TEST_DATABASE_URL is required; refusing DATABASE_URL.');
if (decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, '')) !== 'vyavastha_test') {
  throw new Error('Refusing Employee Profile tests outside vyavastha_test.');
}
if (!process.env.ERP_ADMIN_EMAIL || !process.env.ERP_ADMIN_PASSWORD) throw new Error('ERP Admin test credentials are required.');

const pool = new pg.Pool({ connectionString: databaseUrl });
const databaseIdentity = await pool.query('SELECT current_database() AS name');
if (databaseIdentity.rows[0]?.name !== 'vyavastha_test') {
  await pool.end();
  throw new Error('Refusing Employee Profile test writes: current_database() is not exactly vyavastha_test.');
}

const port = 3448;
const base = `http://127.0.0.1:${port}`;
const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
const employeeId = `EMP-HR-${suffix}`;
const recordId = `employee-profile-${suffix}`;
const email = `profile-${suffix}@example.test`;
const password = `Profile-${suffix}-One!`;
const createToken = `employee-profile-create-${suffix}`;
const childEnv = {
  ...process.env,
  ERP_TEST_MODE: '1',
  ERP_TEST_DATABASE_URL: databaseUrl,
  PORT: String(port),
  QC_PULL_ENABLED: '0',
  EMPLOYEE_PROFILE_ENCRYPTION_KEY: randomBytes(32).toString('base64')
};
delete childEnv.DATABASE_URL;

const server = spawn(process.execPath, ['server.js'], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let serverOutput = '';
server.stdout.on('data', (chunk) => { serverOutput += chunk.toString(); });
server.stderr.on('data', (chunk) => { serverOutput += chunk.toString(); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const request = async (path, { token, ...options } = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const json = (method, body) => ({ method, body: JSON.stringify(body) });

let adminToken = '';
let employeeCreated = false;
let serverRunning = true;

try {
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const health = await fetch(`${base}/api/health`);
      const body = await health.json();
      if (body.ready &&
          body.database?.migrations?.some((migration) => migration.version === '084_employee_profile_details') &&
          body.capabilities?.employeeProfiles === true) {
        ready = true;
        break;
      }
    } catch { /* wait for isolated server startup */ }
    await sleep(250);
  }
  assert.ok(ready, `isolated PostgreSQL server starts with migration 084 applied\n${serverOutput}`);

  const adminLogin = await request('/api/auth/login', json('POST', {
    email: process.env.ERP_ADMIN_EMAIL,
    password: process.env.ERP_ADMIN_PASSWORD,
    portal: 'admin'
  }));
  assert.equal(adminLogin.status, 200, adminLogin.body.error || 'Admin authentication succeeds');
  adminToken = adminLogin.body.token;

  const employeeData = {
    id: recordId,
    employeeId,
    name: 'Employee Profile Integration Test',
    email,
    password,
    mobile: '5550100',
    designation: 'Test Employee',
    active: true,
    department: 'Store Department',
    role: 'Store Employee',
    roleKey: 'store_employee',
    departmentAssignments: [{ department: 'Store Department', role: 'Store Employee', roleKey: 'store_employee' }]
  };
  const created = await request('/api/employees', {
    token: adminToken,
    ...json('POST', { data: employeeData, createToken })
  });
  assert.equal(created.status, 201, `${created.body.error || 'employee record created'}\n${serverOutput}`);
  employeeCreated = true;

  const profileIndexBefore = await request('/api/employees/profiles', { token: adminToken });
  assert.equal(profileIndexBefore.status, 200, profileIndexBefore.body.error || 'employee profile index route is registered');
  assert.equal(profileIndexBefore.body.records.find((row) => row.id === recordId)?.hasProfile, false, 'employees without profiles are returned as Profile Not Added');

  const before = await request(`/api/employees/profile/${encodeURIComponent(recordId)}`, { token: adminToken });
  assert.equal(before.status, 200, before.body.error || 'Admin can load an existing employee profile');
  const department = before.body.departments.find((item) => item.name === 'Store Department');
  assert.ok(department, 'HR profile department choices are sourced from the Department Master');

  const profileData = {
    version: null,
    name: 'HR Profile Must Not Rename ERP Identity',
    mobile: '5550199',
    gender: 'female',
    bloodGroup: 'A+',
    highestQualification: "Bachelor's",
    departmentId: department.id,
    dateOfBirth: '1995-02-14',
    personalEmail: 'personal@example.test',
    personalContact: '+15550124',
    currentAddress: 'Current profile address',
    permanentAddress: 'Permanent profile address',
    hobbies: 'Reading',
    emergencyContactPerson: 'Emergency Contact',
    emergencyRelationship: 'Sibling',
    emergencyContactNumber: '+15550123',
    emergencyAddress: 'Emergency address',
    employmentType: 'permanent',
    employmentStatus: 'active',
    workLocation: 'Office',
    aadhaarNumber: '123456789012',
    panNumber: 'ABCDE1234F',
    bankName: 'Test Bank',
    accountNumber: '1234567890',
    ifscCode: 'ABCD0123456',
    customFields: [{ id: `profile-field-${suffix}`, name: 'Shift Preference', value: 'Day' }],
    skillAssessments: [
      {
        year: new Date().getFullYear() - 1,
        category: 'Production',
        isoKnowledge: 'A (Excellent)',
        computerSkills: 'B (Good)',
        productKnowledge: 'C (Average)',
        qualityActivity: 'D (Below Average)'
      },
      {
        year: new Date().getFullYear(),
        category: 'Production',
        isoKnowledge: 'E (Poor)',
        computerSkills: 'F (Fail)',
        productKnowledge: 'N/A',
        qualityActivity: 'A (Excellent)'
      }
    ]
  };
  const saved = await request(`/api/employees/profile/${encodeURIComponent(recordId)}`, {
    token: adminToken,
    ...json('PUT', { data: profileData })
  });
  assert.equal(saved.status, 200, `${saved.body.error || 'HR profile saves'}\n${serverOutput}`);
  assert.equal(saved.body.employee.name, employeeData.name, 'profile edits cannot change ERP employee identity');
  assert.equal(saved.body.employee.mobile, employeeData.mobile, 'profile edits cannot change ERP employee contact data');
  assert.deepEqual(saved.body.employee.departmentAssignments, employeeData.departmentAssignments, 'HR department selection does not alter ERP permission assignments');
  assert.equal(saved.body.profile.bloodGroup, 'A+');
  assert.equal(saved.body.profile.personalContact, profileData.personalContact);
  assert.equal(saved.body.profile.customFields[0].value, 'Day');
  assert.equal(saved.body.profile.skillAssessments[0].category, 'Production');
  assert.equal(saved.body.profile.skillAssessments.length, 2, 'assessment years are saved independently');
  assert.equal(saved.body.profile.skillAssessments[0].computerSkills, 'B (Good)', 'each assessment field saves independently');
  const profileIndexAfter = await request('/api/employees/profiles', { token: adminToken });
  assert.equal(profileIndexAfter.body.records.find((row) => row.id === recordId)?.hasProfile, true, 'profile index status updates after a profile is saved');

  const persistedEmployee = await pool.query('SELECT name,mobile,department_assignments FROM employees WHERE id=$1', [recordId]);
  assert.deepEqual(persistedEmployee.rows[0], {
    name: employeeData.name,
    mobile: employeeData.mobile,
    department_assignments: employeeData.departmentAssignments
  }, 'profile save leaves the existing Employee Master record and ERP assignments unchanged');
  const encryptedProfile = await pool.query('SELECT sensitive_data_ciphertext FROM hr_employee_profiles WHERE employee_id=$1', [recordId]);
  assert.ok(encryptedProfile.rows[0].sensitive_data_ciphertext);
  assert.equal(encryptedProfile.rows[0].sensitive_data_ciphertext.includes(profileData.aadhaarNumber), false, 'Aadhaar is not stored in plaintext');
  assert.equal(encryptedProfile.rows[0].sensitive_data_ciphertext.includes(profileData.panNumber), false, 'PAN is not stored in plaintext');

  const reloaded = await request(`/api/employees/profile/${encodeURIComponent(recordId)}`, { token: adminToken });
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.profile.aadhaarNumber, profileData.aadhaarNumber, 'encrypted sensitive data decrypts for authorized reads');
  assert.equal(reloaded.body.profile.accountNumber, profileData.accountNumber);
  assert.equal(reloaded.body.profile.customFields[0].value, 'Day', 'custom fields persist after reload');
  assert.deepEqual(reloaded.body.profile.skillAssessments, profileData.skillAssessments, 'all assessment grades persist independently after reload');

  const skillMatrix = await pool.query('SELECT employee_record_id,payload FROM vyavastha_skill_matrices WHERE employee_record_id=$1', [recordId]);
  assert.equal(skillMatrix.rowCount, 1, 'skill matrix is linked to the existing employee row');
  assert.equal(skillMatrix.rows[0].payload.years[0].category, 'Production');

  const matrixUrl = `/api/vyavastha/skill-matrices/${encodeURIComponent(employeeId)}`;
  const emptyMatrix = await request(matrixUrl, { token: adminToken });
  assert.equal(emptyMatrix.status, 200);
  assert.equal(emptyMatrix.body.record.employeeId, employeeId.toUpperCase(), 'skill matrix loads by the existing employee code');
  const firstYear = new Date().getFullYear() - 2;
  const matrixAssessments = [
    {
      id: `general-${suffix}`,
      year: firstYear,
      category: 'General Skills',
      skillsByCategory: {
        'General Skills': { isoKnowledge: 'A (Excellent)', computerSkills: 'B (Good)', productKnowledge: 'C (Average)', qualityActivity: 'D (Below Average)' },
        'Operational Skills': { isoKnowledge: 'E (Poor)', computerSkills: 'F (Fail)', productKnowledge: 'N/A', qualityActivity: 'A (Excellent)' }
      }
    },
    {
      id: `operational-${suffix}`,
      year: firstYear,
      category: 'Operational Skills',
      skillsByCategory: {
        'General Skills': { isoKnowledge: '', computerSkills: '', productKnowledge: '', qualityActivity: '' },
        'Operational Skills': { isoKnowledge: 'Expert', computerSkills: 'Advanced', productKnowledge: 'Intermediate', qualityActivity: 'Basic' }
      }
    },
    {
      id: `later-general-${suffix}`,
      year: firstYear + 1,
      category: 'General Skills',
      skillsByCategory: {
        'General Skills': { isoKnowledge: 'Intermediate', computerSkills: 'Basic', productKnowledge: 'Advanced', qualityActivity: '' },
        'Operational Skills': { isoKnowledge: '', computerSkills: '', productKnowledge: '', qualityActivity: '' }
      }
    }
  ];
  const matrixSaved = await request(matrixUrl, {
    token: adminToken,
    ...json('PUT', { data: { version: emptyMatrix.body.record.version, years: matrixAssessments } })
  });
  assert.equal(matrixSaved.status, 200, matrixSaved.body.error || 'multiple year/category skill assessments save');
  assert.equal(matrixSaved.body.record.skillMatrix.assessments.length, 3);
  assert.deepEqual(matrixSaved.body.record.skillMatrix.assessments[0].skillsByCategory['General Skills'], {
    isoKnowledge: 'A (Excellent)',
    computerSkills: 'B (Good)',
    productKnowledge: 'C (Average)',
    qualityActivity: 'D (Below Average)'
  }, 'the Skill Matrix API stores each new grade independently');
  assert.deepEqual(matrixSaved.body.record.skillMatrix.assessments[0].skillsByCategory['Operational Skills'], {
    isoKnowledge: 'E (Poor)',
    computerSkills: 'F (Fail)',
    productKnowledge: 'N/A',
    qualityActivity: 'A (Excellent)'
  }, 'all seven grades are accepted and persisted');
  assert.equal(matrixSaved.body.record.years.filter((row) => row.year === firstYear).length, 2, 'same year supports separate general and operational categories');
  const matrixProfileView = await request(`/api/employees/profile/${encodeURIComponent(recordId)}`, { token: adminToken });
  assert.equal(matrixProfileView.body.profile.skillAssessments.length, 3, 'existing Employee Profile reads the compatible active assessment values');
  assert.equal(matrixProfileView.body.profile.skillAssessments[0].category, 'General Skills');

  const duplicateMatrix = await request(matrixUrl, {
    token: adminToken,
    ...json('PUT', { data: { version: matrixSaved.body.record.version, years: [...matrixAssessments, { ...matrixAssessments[0], id: `duplicate-${suffix}` }] } })
  });
  assert.equal(duplicateMatrix.status, 409, 'same employee/year/category duplicates are rejected');
  const invalidRatingMatrix = await request(matrixUrl, {
    token: adminToken,
    ...json('PUT', { data: {
      version: matrixSaved.body.record.version,
      years: [{ ...matrixAssessments[0], skillsByCategory: {
        ...matrixAssessments[0].skillsByCategory,
        'General Skills': { ...matrixAssessments[0].skillsByCategory['General Skills'], isoKnowledge: 'Unrecognized Rating' }
      } }]
    } })
  });
  assert.equal(invalidRatingMatrix.status, 400, 'unsupported skill ratings are rejected');

  const editedAssessments = matrixSaved.body.record.skillMatrix.assessments.map((assessment) =>
    assessment.id === `general-${suffix}` ? {
      ...assessment,
      skillsByCategory: {
        ...assessment.skillsByCategory,
        'General Skills': { ...assessment.skillsByCategory['General Skills'], isoKnowledge: 'Expert' }
      }
    } : assessment
  );
  const editedMatrix = await request(matrixUrl, {
    token: adminToken,
    ...json('PUT', { data: { version: matrixSaved.body.record.version, years: editedAssessments } })
  });
  assert.equal(editedMatrix.status, 200, editedMatrix.body.error || 'one skill assessment can be edited independently');
  const reopenedMatrix = await request(`/api/vyavastha/skill-matrices/${encodeURIComponent(recordId)}`, { token: adminToken });
  assert.equal(reopenedMatrix.status, 200);
  const reopenedAssessments = reopenedMatrix.body.record.skillMatrix.assessments;
  assert.equal(reopenedAssessments.length, 3, 'saving one assessment leaves all other years and categories intact');
  assert.equal(reopenedAssessments.find((assessment) => assessment.id === `general-${suffix}`).skillsByCategory['General Skills'].isoKnowledge, 'Expert');
  assert.equal(reopenedAssessments.find((assessment) => assessment.id === `operational-${suffix}`).skillsByCategory['Operational Skills'].isoKnowledge, 'Expert');
  assert.equal(reopenedAssessments.find((assessment) => assessment.id === `later-general-${suffix}`).year, firstYear + 1);
  assert.deepEqual(reopenedAssessments[0].skillsByCategory['Operational Skills'], matrixAssessments[0].skillsByCategory['Operational Skills'], 'changing category-specific values preserves the other category values');
  const staleMatrix = await request(matrixUrl, {
    token: adminToken,
    ...json('PUT', { data: { version: matrixSaved.body.record.version, years: matrixAssessments } })
  });
  assert.equal(staleMatrix.status, 409, 'stale matrix edits are rejected instead of overwriting newer assessments');
  const missingMatrix = await request('/api/vyavastha/skill-matrices/NO-SUCH-EMPLOYEE', { token: adminToken });
  assert.equal(missingMatrix.status, 404, 'skill matrix requires an existing Employee Master record');

  const documentContent = `employee,document\n${employeeId},profile test`;
  const documentForm = new FormData();
  documentForm.append('category', 'other');
  documentForm.append('file', new Blob([documentContent], { type: 'text/csv' }), `profile-${suffix}.csv`);
  const uploadResponse = await fetch(`${base}/api/employees/profile/${encodeURIComponent(recordId)}/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}` },
    body: documentForm
  });
  const uploaded = await uploadResponse.json();
  assert.equal(uploadResponse.status, 201, uploaded.error || 'employee attachment uploads into ERP file storage');
  const documentId = uploaded.record.id;

  const attachmentList = await request(`/api/employees/profile/${encodeURIComponent(recordId)}/attachments`, { token: adminToken });
  assert.ok(attachmentList.body.records.some((document) => document.id === documentId), 'attachment metadata persists');
  const attachment = await fetch(`${base}/api/employees/profile/${encodeURIComponent(recordId)}/attachments/${encodeURIComponent(documentId)}/content`, {
    headers: { authorization: `Bearer ${adminToken}` }
  });
  assert.equal(await attachment.text(), documentContent, 'uploaded attachment content can be retrieved');

  const employeeLogin = await request('/api/auth/login', json('POST', { email, password, portal: 'employee' }));
  assert.equal(employeeLogin.status, 200, 'existing employee login remains usable after adding HR profile');
  assert.equal((await request(`/api/employees/profile/${encodeURIComponent(recordId)}`, { token: employeeLogin.body.token })).status, 403, 'non-admin users cannot read sensitive HR profiles');
  assert.equal((await request(`/api/employees/profile/${encodeURIComponent(recordId)}/attachments`, { token: employeeLogin.body.token })).status, 403, 'non-admin users cannot read HR attachments');
  assert.equal((await request(matrixUrl, { token: employeeLogin.body.token })).status, 200, 'employee can load their own Skill Matrix');
  assert.equal((await request(matrixUrl, {
    token: employeeLogin.body.token,
    ...json('PUT', { data: { years: [] } })
  })).status, 403, 'employee cannot save Skill Matrix without manager/admin authorization');
  assert.equal((await request('/api/vyavastha/skill-matrices/OTHER-EMPLOYEE', { token: employeeLogin.body.token })).status, 403, 'employee cannot load another employee Skill Matrix');

  const deleted = await request(`/api/employees/profile/${encodeURIComponent(recordId)}/attachments/${encodeURIComponent(documentId)}`, {
    token: adminToken,
    method: 'DELETE'
  });
  assert.equal(deleted.status, 200, deleted.body.error || 'Admin can delete an employee attachment');

  console.log('Employee Profile integration passed: Admin-only access, identity/permission preservation, database persistence, AES-GCM sensitive data, skill matrix, custom fields, and file upload/read/delete.');
} finally {
  if (serverRunning && server.exitCode === null && server.signalCode === null) {
    server.kill();
    await new Promise((resolve) => server.once('exit', resolve)).catch(() => {});
  }
  try {
    if (employeeCreated) {
      await pool.query('DELETE FROM erp_sessions WHERE lower(user_id)=lower($1)', [recordId]);
      await pool.query("DELETE FROM erp_audit_log WHERE module='employees' AND record_id=$1", [employeeId]);
      await pool.query('DELETE FROM employees WHERE id=$1', [recordId]);
    }
    await pool.query('DELETE FROM master_idempotency WHERE token=$1', [createToken]);
  } finally {
    await pool.end();
  }
}

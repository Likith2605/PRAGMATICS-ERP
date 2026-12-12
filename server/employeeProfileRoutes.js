import express from 'express';
import multer from 'multer';
import { createHash, randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { requireAdmin } from './auth.js';
import { DEPARTMENT_ROLE_OPTIONS, normalizeDepartment } from './departmentAccess.js';
import { readDepartmentRoleCatalogs } from './departmentRoleCatalogStore.js';
import { stableDepartmentId } from '../shared/roleIdentity.js';
import { decryptEmployeeSensitiveData, encryptEmployeeSensitiveData } from './employeeProfileSecurity.js';
import { LEGACY_SKILL_ASSESSMENT_RATINGS, SKILL_ASSESSMENT_RATINGS } from '../shared/skillAssessmentRatings.js';

const router = express.Router();
const text = (value, max = 500) => String(value ?? '').trim().slice(0, max);
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const missing = (message) => Object.assign(new Error(message), { status: 404 });
const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const fileUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 1 } });
const genderChoices = new Set(['', 'female', 'male', 'non-binary', 'self-described', 'prefer not to say']);
const bloodGroups = new Set(['', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']);
const qualificationChoices = new Set([
  '', 'secondary', 'higher secondary', 'diploma', "bachelor's", "master's", 'doctorate', 'other'
]);
const employeeTypes = new Set(['permanent', 'contract', 'temporary', 'intern']);
const employeeStatuses = new Set(['active', 'inactive', 'on_leave']);
const skillCategories = new Set(['production', 'quality', 'safety', 'computer', 'product', 'technical', 'soft skills', 'other', 'general skills', 'operational skills']);
const skillLevels = new Set([
  ...SKILL_ASSESSMENT_RATINGS.map((rating) => rating.toLowerCase()),
  ...LEGACY_SKILL_ASSESSMENT_RATINGS.map((rating) => rating.toLowerCase())
]);
const documentCategories = new Set([
  'employee_photograph', 'resume', 'identity_proof', 'address_proof',
  'educational_certificate', 'experience_certificate', 'appointment_letter', 'other'
]);
const documentMimes = {
  '.pdf': ['application/pdf'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.png': ['image/png'],
  '.gif': ['image/gif'],
  '.webp': ['image/webp'],
  '.doc': ['application/msword', 'application/octet-stream'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip', 'application/octet-stream'],
  '.xls': ['application/vnd.ms-excel', 'application/octet-stream'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip', 'application/octet-stream'],
  '.csv': ['text/csv', 'application/csv', 'text/plain', 'application/octet-stream']
};
const employeeDocumentScope = 'hr-employee';

const employeeFromIdentity = async (executor, identity, lock = false) => {
  const result = await executor.query(
    `SELECT id,employee_id,name,email,active,department,department_assignments,mobile,designation,joined_date,version
     FROM employees
     WHERE (id=$1 OR lower(employee_id)=lower($1)) AND deleted_at IS NULL
     LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [text(identity, 120)]
  );
  if (!result.rowCount) throw missing('Employee Master record not found.');
  return result.rows[0];
};

const activeDepartmentChoices = async (executor = getPool()) => {
  const catalogs = await readDepartmentRoleCatalogs(executor);
  const choices = [
    ...Object.keys(DEPARTMENT_ROLE_OPTIONS).map((name) => ({
      id: stableDepartmentId(name, catalogs.departments), name, active: true
    })),
    ...catalogs.departments.map((item) => ({ id: item.id, name: item.name, active: item.active !== false && !item.deletedAt }))
  ];
  const unique = new Map();
  for (const choice of choices) {
    const key = normalizeDepartment(choice.name).toLowerCase();
    if (key && !unique.has(key)) unique.set(key, choice);
  }
  return [...unique.values()];
};

const validDate = (value, label, allowEmpty = true) => {
  const input = text(value, 20);
  if (!input && allowEmpty) return null;
  const parsed = new Date(`${input}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== input) {
    throw bad(`${label} must be a valid date.`);
  }
  return input;
};

const normalizeCustomFields = (value) => {
  if (!Array.isArray(value) || value.length > 100) throw bad('Additional employee fields must be a list of at most 100 fields.');
  return value.map((field) => {
    const name = text(field?.name, 120);
    if (!name) throw bad('Every additional employee field requires a name.');
    return { id: text(field.id || `employee-field-${randomUUID()}`, 160), name, value: text(field.value, 4000) };
  });
};

const normalizeSkillAssessments = (value, existingAssessments = []) => {
  if (!Array.isArray(value) || value.length > 100) throw bad('Skill assessments must be a list of at most 100 years.');
  const seenYears = new Set();
  return value.map((assessment) => {
    const year = Number(assessment?.year ?? assessment?.assessmentYear);
    const category = text(assessment?.category ?? assessment?.skillCategory, 100);
    if (!Number.isInteger(year) || year < 1900 || year > 2200) throw bad('Each skill assessment requires a valid assessment year.');
    if (seenYears.has(year)) throw bad('Only one skill assessment per year is allowed.');
    seenYears.add(year);
    if (!skillCategories.has(category.toLowerCase())) throw bad('Select a valid skill category.');
    const normalizeLevel = (key) => {
      const level = text(assessment?.[key], 40);
      const prior = existingAssessments.find((item) =>
        Number(item.year ?? item.assessmentYear) === year &&
        String(item.category ?? item.skillCategory ?? '').toLowerCase() === category.toLowerCase()
      );
      if (!skillLevels.has(level.toLowerCase()) && String(prior?.[key] ?? '') !== level) {
        throw bad(`${key} must use a supported assessment level.`);
      }
      return level;
    };
    return {
      year,
      category,
      isoKnowledge: normalizeLevel('isoKnowledge'),
      computerSkills: normalizeLevel('computerSkills'),
      productKnowledge: normalizeLevel('productKnowledge'),
      qualityActivity: normalizeLevel('qualityActivity')
    };
  }).sort((a, b) => a.year - b.year);
};

const validateProfile = async (data, employee, existing, executor, existingSkillAssessments = []) => {
  const name = text(employee.name, 240);
  if (!name) throw bad('Employee name is required.');
  const personalEmail = text(data.personalEmail ?? existing?.personal_email, 320).toLowerCase();
  if (personalEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(personalEmail)) throw bad('Enter a valid personal email address.');
  const personalContact = text(data.personalContact ?? existing?.personal_contact, 40);
  if (personalContact && !/^\+?[0-9][0-9 ()-]{5,18}$/.test(personalContact)) throw bad('Enter a valid personal contact number.');
  const gender = text(data.gender ?? existing?.gender, 40);
  if (!genderChoices.has(gender.toLowerCase())) throw bad('Select a valid gender.');
  const qualification = text(data.highestQualification ?? existing?.highest_qualification, 120);
  if (!qualificationChoices.has(qualification.toLowerCase())) throw bad('Select a valid highest qualification.');
  const dateOfBirth = validDate(data.dateOfBirth ?? existing?.date_of_birth, 'Date of birth');
  if (dateOfBirth && dateOfBirth > new Date().toISOString().slice(0, 10)) throw bad('Date of birth cannot be in the future.');
  const joinedDate = validDate(data.joinedDate ?? employee.joined_date, 'Date of joining');
  const employmentType = text(data.employmentType ?? existing?.employment_type ?? 'permanent', 30).toLowerCase();
  if (!employeeTypes.has(employmentType)) throw bad('Select a valid employee type.');
  const employmentStatus = text(data.employmentStatus ?? existing?.employment_status ?? 'active', 30).toLowerCase();
  if (!employeeStatuses.has(employmentStatus)) throw bad('Select a valid employee status.');

  const bloodGroup = text(data.bloodGroup ?? existing?.blood_group, 4).toUpperCase();
  if (!bloodGroups.has(bloodGroup)) throw bad('Select a valid blood group.');
  const reportingManagerId = text(data.reportingManagerId ?? existing?.reporting_manager_id, 160) || null;
  if (reportingManagerId) {
    if (reportingManagerId === employee.id) throw bad('An employee cannot be their own reporting manager.');
    const isCurrentManager = reportingManagerId === String(existing?.reporting_manager_id || '');
    const manager = await executor.query(
      'SELECT id,active,deleted_at FROM employees WHERE id=$1',
      [reportingManagerId]
    );
    if (!manager.rowCount || ((manager.rows[0].active === false || manager.rows[0].deleted_at) && !isCurrentManager)) {
      throw bad('Select an active reporting manager from Employee Master.');
    }
  }
  const emergencyContactNumber = text(data.emergencyContactNumber ?? existing?.emergency_contact_number, 40);
  if (emergencyContactNumber && !/^\+?[0-9][0-9 ()-]{5,18}$/.test(emergencyContactNumber)) {
    throw bad('Enter a valid emergency contact number.');
  }

  const departmentId = text(data.departmentId ?? existing?.department_id, 160);
  const departments = await activeDepartmentChoices(executor);
  const selectedDepartment = departments.find((item) => item.id === departmentId);
  const currentDepartmentId = String(existing?.department_id || '');
  if (!selectedDepartment) throw bad('Select a department from the existing Department Master.');
  if (!selectedDepartment.active && departmentId !== currentDepartmentId) throw bad('Select an active department from Department Master.');

  const sensitiveData = {
    aadhaarNumber: text(data.aadhaarNumber, 12),
    panNumber: text(data.panNumber, 10).toUpperCase(),
    bankName: text(data.bankName, 160),
    accountNumber: text(data.accountNumber, 32),
    ifscCode: text(data.ifscCode, 11).toUpperCase(),
    pfNumber: text(data.pfNumber, 40).toUpperCase(),
    esiNumber: text(data.esiNumber, 40).toUpperCase()
  };
  if (sensitiveData.aadhaarNumber && !/^\d{12}$/.test(sensitiveData.aadhaarNumber)) throw bad('Aadhaar Number must contain exactly 12 digits.');
  if (sensitiveData.panNumber && !/^[A-Z]{5}\d{4}[A-Z]$/.test(sensitiveData.panNumber)) throw bad('Enter a valid PAN Number.');
  if (sensitiveData.accountNumber && !/^[0-9]{6,32}$/.test(sensitiveData.accountNumber)) throw bad('Account Number must contain 6 to 32 digits.');
  if (sensitiveData.ifscCode && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(sensitiveData.ifscCode)) throw bad('Enter a valid IFSC Code.');
  if (sensitiveData.pfNumber && !/^[A-Z0-9/-]{1,40}$/.test(sensitiveData.pfNumber)) throw bad('Enter a valid PF Number.');
  if (sensitiveData.esiNumber && !/^[A-Z0-9/-]{1,40}$/.test(sensitiveData.esiNumber)) throw bad('Enter a valid ESI Number.');

  const customFields = normalizeCustomFields(data.customFields ?? existing?.custom_fields ?? []);
  let skillAssessments;
  if (data.skillAssessments !== undefined) {
    skillAssessments = normalizeSkillAssessments(data.skillAssessments, existingSkillAssessments);
  }
  const names = name.split(/\s+/);
  const firstName = names.shift() || '';
  const lastName = names.length ? names.pop() : firstName;
  const middleName = names.join(' ');
  return {
    name,
    firstName,
    middleName,
    lastName,
    personalContact,
    designation: text(data.designation ?? employee.designation, 160),
    joinedDate,
    gender,
    dateOfBirth,
    personalEmail,
    qualification,
    address: text(data.currentAddress ?? existing?.address, 3000),
    permanentAddress: text(data.permanentAddress ?? existing?.permanent_address, 3000),
    hobbies: text(data.hobbies ?? existing?.hobbies, 2000),
    departmentId,
    bloodGroup,
    reportingManagerId,
    emergencyContactPerson: text(data.emergencyContactPerson ?? existing?.emergency_contact_person, 160),
    emergencyRelationship: text(data.emergencyRelationship ?? existing?.emergency_relationship, 80),
    emergencyContactNumber,
    emergencyAddress: text(data.emergencyAddress ?? existing?.emergency_address, 1000),
    employmentType,
    employmentStatus,
    workLocation: text(data.workLocation ?? existing?.work_location, 200),
    customFields,
    sensitiveData,
    skillAssessments
  };
};

const profileView = (row, employee, sensitiveData, skillAssessments = []) => ({
  employee: {
    id: employee.id,
    employeeId: employee.employee_id,
    name: employee.name,
    companyEmail: employee.email,
    mobile: employee.mobile,
    department: employee.department,
    departmentAssignments: Array.isArray(employee.department_assignments) ? employee.department_assignments : [],
    designation: employee.designation,
    joinedDate: employee.joined_date
  },
  profile: row ? {
    version: Number(row.version),
    dateOfBirth: row.date_of_birth || '',
    gender: row.gender,
    aadhaarNumber: sensitiveData.aadhaarNumber,
    panNumber: sensitiveData.panNumber,
    personalEmail: row.personal_email,
    personalContact: row.personal_contact || '',
    highestQualification: row.highest_qualification || '',
    currentAddress: row.address,
    permanentAddress: row.permanent_address || '',
    hobbies: row.hobbies || '',
    departmentId: row.department_id,
    bloodGroup: row.blood_group || '',
    employmentStatus: row.employment_status,
    employmentType: row.employment_type,
    designation: employee.designation,
    joinedDate: employee.joined_date,
    workLocation: row.work_location,
    bankName: sensitiveData.bankName,
    accountNumber: sensitiveData.accountNumber,
    ifscCode: sensitiveData.ifscCode,
    pfNumber: sensitiveData.pfNumber,
    esiNumber: sensitiveData.esiNumber,
    reportingManagerId: row.reporting_manager_id || '',
    emergencyContactPerson: row.emergency_contact_person || '',
    emergencyRelationship: row.emergency_relationship || '',
    emergencyContactNumber: row.emergency_contact_number || '',
    emergencyAddress: row.emergency_address || '',
    customFields: Array.isArray(row.custom_fields) ? row.custom_fields : [],
    skillAssessments
  } : {
    version: null,
    dateOfBirth: '',
    gender: '',
    aadhaarNumber: '',
    panNumber: '',
    personalEmail: '',
    personalContact: '',
    highestQualification: '',
    currentAddress: '',
    permanentAddress: '',
    hobbies: '',
    departmentId: '',
    bloodGroup: '',
    employmentStatus: 'active',
    employmentType: 'permanent',
    designation: employee.designation,
    joinedDate: employee.joined_date,
    workLocation: '',
    bankName: '',
    accountNumber: '',
    ifscCode: '',
    pfNumber: '',
    esiNumber: '',
    reportingManagerId: '',
    emergencyContactPerson: '',
    emergencyRelationship: '',
    emergencyContactNumber: '',
    emergencyAddress: '',
    customFields: [],
    skillAssessments: []
  }
});

const getProfileRows = async (executor, employee) => {
  const [profileResult, skillsResult] = await Promise.all([
    executor.query('SELECT * FROM hr_employee_profiles WHERE employee_id=$1', [employee.id]),
    executor.query(
      'SELECT payload FROM vyavastha_skill_matrices WHERE employee_record_id=$1 OR lower(employee_id)=lower($2) LIMIT 1',
      [employee.id, employee.employee_id]
    )
  ]);
  return {
    profile: profileResult.rows[0] || null,
    skillAssessments: Array.isArray(skillsResult.rows[0]?.payload?.years) ? skillsResult.rows[0].payload.years : []
  };
};

const attachmentView = (row) => ({
  id: row.id,
  category: row.category,
  fileName: row.file_name,
  mimeType: row.mime_type,
  sizeBytes: Number(row.size_bytes),
  createdAt: row.created_at
});

const validateDocument = (file) => {
  if (!file?.buffer?.length) throw bad('Choose an employee attachment to upload.');
  const extension = file.originalname.match(/\.[^.]+$/)?.[0]?.toLowerCase() || '';
  const acceptedMimes = documentMimes[extension];
  if (!acceptedMimes) throw bad('Use a supported PDF, image, Office document, or CSV attachment.');
  const mimeType = String(file.mimetype || '').toLowerCase();
  if (!acceptedMimes.includes(mimeType)) throw bad('The attachment MIME type does not match its file extension.');
  const bytes = file.buffer;
  if (extension === '.pdf' && bytes.subarray(0, 5).toString() !== '%PDF-') throw bad('The attachment is not a valid PDF file.');
  if (extension === '.png' && bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw bad('The attachment is not a valid PNG image.');
  if (['.jpg', '.jpeg'].includes(extension) && !(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw bad('The attachment is not a valid JPEG image.');
  if (extension === '.gif' && !['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString())) throw bad('The attachment is not a valid GIF image.');
  if (extension === '.webp' && (bytes.subarray(0, 4).toString() !== 'RIFF' || bytes.subarray(8, 12).toString() !== 'WEBP')) throw bad('The attachment is not a valid WebP image.');
  if (['.docx', '.xlsx'].includes(extension) && bytes.subarray(0, 2).toString() !== 'PK') throw bad('The attachment is not a valid Office document.');
  if (extension === '.doc' && bytes.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') throw bad('The attachment is not a valid Word document.');
  if (extension === '.xls' && bytes.subarray(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') throw bad('The attachment is not a valid Excel document.');
  if (extension === '.csv' && bytes.includes(0)) throw bad('CSV attachments must be text files.');
  return mimeType === 'application/octet-stream' ? acceptedMimes[0] : mimeType;
};

router.get('/profiles', requireAdmin, async (_req, res) => {
  const result = await getPool().query(
    `SELECT employee.id,employee.employee_id,employee.name,employee.email,employee.active,
            (profile.employee_id IS NOT NULL) AS has_profile
     FROM employees employee
     LEFT JOIN hr_employee_profiles profile ON profile.employee_id=employee.id
     WHERE employee.deleted_at IS NULL
     ORDER BY lower(employee.name),lower(employee.employee_id)`
  );
  res.json({ records: result.rows.map((row) => ({
    id: row.id,
    employeeId: row.employee_id,
    name: row.name,
    companyEmail: row.email,
    active: row.active,
    hasProfile: row.has_profile
  })) });
});

router.get('/profile/:employeeId', requireAdmin, async (req, res) => {
  const employee = await employeeFromIdentity(getPool(), req.params.employeeId);
  const { profile, skillAssessments } = await getProfileRows(getPool(), employee);
  const sensitiveData = decryptEmployeeSensitiveData(profile?.sensitive_data_ciphertext || '');
  res.json({
    ...profileView(profile, employee, sensitiveData, skillAssessments),
    departments: await activeDepartmentChoices()
  });
});

router.put('/profile/:employeeId', requireAdmin, async (req, res) => {
  const data = req.body?.data || req.body;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('Employee profile data is required.');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const employee = await employeeFromIdentity(client, req.params.employeeId, true);
    const currentResult = await client.query('SELECT * FROM hr_employee_profiles WHERE employee_id=$1 FOR UPDATE', [employee.id]);
    const current = currentResult.rows[0] || null;
    const expectedVersion = data.version === null || data.version === undefined || data.version === '' ? null : Number(data.version);
    if (current && (!Number.isInteger(expectedVersion) || expectedVersion !== Number(current.version))) {
      throw conflict('Employee profile was updated by another administrator. Reload and retry.');
    }
    let skillResult = null;
    let existingSkillAssessments = [];
    if (data.skillAssessments !== undefined) {
      skillResult = await client.query(
        'SELECT payload FROM vyavashta_skill_matrices WHERE employee_record_id=$1 OR lower(employee_id)=lower($2) FOR UPDATE',
        [employee.id,employee.employee_id]
      );
      existingSkillAssessments = Array.isArray(skillResult.rows[0]?.payload?.years)
        ? skillResult.rows[0].payload.years
        : [];
    }
    const normalized = await validateProfile(data, employee, current, client, existingSkillAssessments);
    const sensitiveDataCiphertext = encryptEmployeeSensitiveData(normalized.sensitiveData);
    const savedProfile = await client.query(
      `INSERT INTO hr_employee_profiles
       (employee_id,first_name,middle_name,last_name,gender,date_of_birth,personal_contact,personal_email,
        official_email,address,employment_type,employment_status,work_location,version,created_by,updated_by,
        highest_qualification,permanent_address,hobbies,department_id,custom_fields,sensitive_data_ciphertext,
        blood_group,reporting_manager_id,emergency_contact_person,emergency_relationship,emergency_contact_number,emergency_address)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1,$14,$14,$15,$16,$17,$18,$19::jsonb,$20,
        $21,$22,$23,$24,$25,$26)
       ON CONFLICT(employee_id) DO UPDATE SET
        first_name=EXCLUDED.first_name,middle_name=EXCLUDED.middle_name,last_name=EXCLUDED.last_name,
        gender=EXCLUDED.gender,date_of_birth=EXCLUDED.date_of_birth,personal_contact=EXCLUDED.personal_contact,
        personal_email=EXCLUDED.personal_email,official_email=EXCLUDED.official_email,address=EXCLUDED.address,
        employment_type=EXCLUDED.employment_type,employment_status=EXCLUDED.employment_status,
        work_location=EXCLUDED.work_location,version=hr_employee_profiles.version+1,updated_by=EXCLUDED.updated_by,
        updated_at=now(),highest_qualification=EXCLUDED.highest_qualification,
        permanent_address=EXCLUDED.permanent_address,hobbies=EXCLUDED.hobbies,department_id=EXCLUDED.department_id,
        custom_fields=EXCLUDED.custom_fields,sensitive_data_ciphertext=EXCLUDED.sensitive_data_ciphertext,
        blood_group=EXCLUDED.blood_group,reporting_manager_id=EXCLUDED.reporting_manager_id,
        emergency_contact_person=EXCLUDED.emergency_contact_person,emergency_relationship=EXCLUDED.emergency_relationship,
        emergency_contact_number=EXCLUDED.emergency_contact_number,emergency_address=EXCLUDED.emergency_address
       RETURNING *`,
      [employee.id,normalized.firstName,normalized.middleName,normalized.lastName,normalized.gender,normalized.dateOfBirth,
        normalized.personalContact,normalized.personalEmail,employee.email,normalized.address,normalized.employmentType,
        normalized.employmentStatus,normalized.workLocation,req.user.id,normalized.qualification,normalized.permanentAddress,
        normalized.hobbies,normalized.departmentId,JSON.stringify(normalized.customFields),sensitiveDataCiphertext,
        normalized.bloodGroup,normalized.reportingManagerId,normalized.emergencyContactPerson,
        normalized.emergencyRelationship,normalized.emergencyContactNumber,normalized.emergencyAddress]
    );
    let skillAssessments = [];
    if (normalized.skillAssessments !== undefined) {
      const priorPayload = skillResult.rows[0]?.payload || {};
      skillAssessments = normalized.skillAssessments;
      const skillPayload = { ...priorPayload, employeeId: employee.employee_id, years: skillAssessments };
      await client.query(
        `INSERT INTO vyavastha_skill_matrices(employee_id,employee_record_id,payload,updated_by)
         VALUES($1,$2,$3::jsonb,$4)
         ON CONFLICT(employee_id) DO UPDATE SET employee_record_id=EXCLUDED.employee_record_id,
          payload=EXCLUDED.payload,version=vyavastha_skill_matrices.version+1,updated_by=EXCLUDED.updated_by,updated_at=now()`,
        [employee.employee_id,employee.id,JSON.stringify(skillPayload),req.user.email]
      );
    } else {
      skillAssessments = (await client.query(
        "SELECT payload->'years' AS years FROM vyavastha_skill_matrices WHERE employee_record_id=$1 OR lower(employee_id)=lower($2) LIMIT 1",
        [employee.id,employee.employee_id]
      )).rows[0]?.years || [];
    }
    await client.query('COMMIT');
    res.json({
      ...profileView(savedProfile.rows[0],employee,normalized.sensitiveData,skillAssessments),
      success: true
    });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23503') throw bad('The selected department or employee reference is no longer available.');
    throw error;
  } finally {
    client.release();
  }
});

router.get('/profile/:employeeId/attachments', requireAdmin, async (req, res) => {
  const employee = await employeeFromIdentity(getPool(), req.params.employeeId);
  const result = await getPool().query(
    `SELECT id,category,file_name,mime_type,size_bytes,created_at
     FROM hr_employee_documents WHERE employee_id=$1 ORDER BY created_at DESC`,
    [employee.id]
  );
  res.json({ records: result.rows.map(attachmentView) });
});

router.post('/profile/:employeeId/attachments', requireAdmin, fileUpload.single('file'), async (req, res) => {
  const employee = await employeeFromIdentity(getPool(), req.params.employeeId);
  const category = text(req.body?.category, 40);
  if (!documentCategories.has(category)) throw bad('Select a valid employee document category.');
  const file = req.file;
  const mimeType = validateDocument(file);
  const fileName = String(file.originalname || 'employee-document').replace(/[\\/\0-\x1f]/g, '_').slice(0, 300);
  const fileId = `hr-employee-file-${randomUUID()}`;
  const documentId = `hr-employee-document-${randomUUID()}`;
  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO file_blobs(id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by)
       VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
      [fileId,fileName,mimeType,file.size,employeeDocumentScope,JSON.stringify({ employeeId: employee.id, documentId }),file.buffer,checksum,req.user.email]
    );
    const saved = await client.query(
      `INSERT INTO hr_employee_documents(id,employee_id,file_id,category,file_name,mime_type,size_bytes,uploaded_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,category,file_name,mime_type,size_bytes,created_at`,
      [documentId,employee.id,fileId,category,fileName,mimeType,file.size,req.user.email]
    );
    await client.query('COMMIT');
    res.status(201).json({ record: attachmentView(saved.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

router.get('/profile/:employeeId/attachments/:documentId/content', requireAdmin, async (req, res) => {
  const employee = await employeeFromIdentity(getPool(), req.params.employeeId);
  const result = await getPool().query(
    `SELECT file.id,file.file_name,file.mime_type,file.size_bytes,file.content
     FROM hr_employee_documents document JOIN file_blobs file ON file.id=document.file_id
     WHERE document.id=$1 AND document.employee_id=$2 AND file.scope=$3`,
    [text(req.params.documentId, 180),employee.id,employeeDocumentScope]
  );
  if (!result.rowCount) throw missing('Employee attachment not found.');
  const file = result.rows[0];
  const fileName = String(file.file_name || 'employee-document').replace(/[\r\n"]/g, '_');
  res.set({
    'Content-Type': String(file.mime_type).replace(/[\r\n]/g, ''),
    'Content-Length': String(file.size_bytes),
    'Content-Disposition': `${/^(application\/pdf|image\/)/i.test(file.mime_type) ? 'inline' : 'attachment'}; filename="${fileName}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.send(file.content);
});

router.delete('/profile/:employeeId/attachments/:documentId', requireAdmin, async (req, res) => {
  const employee = await employeeFromIdentity(getPool(), req.params.employeeId);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const deleted = await client.query(
      `DELETE FROM hr_employee_documents
       WHERE id=$1 AND employee_id=$2 RETURNING file_id`,
      [text(req.params.documentId, 180),employee.id]
    );
    if (!deleted.rowCount) throw missing('Employee attachment not found.');
    await client.query('DELETE FROM file_blobs WHERE id=$1 AND scope=$2', [deleted.rows[0].file_id,employeeDocumentScope]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

export default router;

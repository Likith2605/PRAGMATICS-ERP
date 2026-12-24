import express from 'express';
import multer from 'multer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getPool } from './database.js';
import { requireAdmin } from './auth.js';
import { DEPARTMENT_ROLE_OPTIONS, normalizeDepartment, hasPermissionForRole } from './departmentAccess.js';
import { readDepartmentRoleCatalogs } from './departmentRoleCatalogStore.js';
import { isVyavasthaAdminRole, isVyavasthaManagerRole, legacyRoleForPragmaticsRole, VYAVASTHA_LEGACY_ROLES } from '../shared/vyavasthaRoleMapping.js';
import { stableDepartmentId } from '../shared/roleIdentity.js';
import { hashEmployeePassword } from './employeeCredentials.js';
import { sendEmail } from './emailTransport.js';
import { IMPORT_FIELD_DEFINITIONS } from './csvImportCatalog.js';
import { csvTemplate, isValidEmail, parseCsvText } from './csvImportUtils.js';
import { LEGACY_SKILL_ASSESSMENT_RATINGS, SKILL_ASSESSMENT_RATINGS } from '../shared/skillAssessmentRatings.js';

const router = express.Router();
const text = (value, limit = 500) => String(value ?? '').trim().slice(0, limit);
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const forbidden = (message) => Object.assign(new Error(message), { status: 403 });
const notFound = (message) => Object.assign(new Error(message), { status: 404 });
const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const skillMatrixCategories = ['General Skills', 'Operational Skills'];
const skillMatrixFields = ['isoKnowledge', 'computerSkills', 'productKnowledge', 'qualityActivity'];
const skillMatrixRatings = new Set([
  ...SKILL_ASSESSMENT_RATINGS.map((rating) => rating.toLowerCase()),
  ...LEGACY_SKILL_ASSESSMENT_RATINGS.map((rating) => rating.toLowerCase())
]);
const normalizeSkillMatrixAssessments = (value, existingAssessments = []) => {
  if (!Array.isArray(value) || value.length > 100) throw bad('Skill assessments must be a list of at most 100 assessments.');
  const seenPairs = new Set();
  const seenIds = new Set();
  return value.map((assessment) => {
    const yearText = String(assessment?.year ?? '').trim();
    if (!/^\d{4}$/.test(yearText)) throw bad('Enter a four-digit year for each skill assessment.');
    const year = Number(yearText);
    if (year < 1900 || year > 2200) throw bad('Assessment years must be between 1900 and 2200.');
    const category = text(assessment?.category, 80);
    if (!skillMatrixCategories.includes(category)) throw bad('Select General Skills or Operational Skills for each assessment.');
    const pair = `${year}:${category.toLowerCase()}`;
    if (seenPairs.has(pair)) throw conflict(`Only one ${category} assessment is allowed for ${year}.`);
    seenPairs.add(pair);
    const id = text(assessment?.id, 120);
    if (id && seenIds.has(id)) throw bad('Each skill assessment must have a unique ID.');
    if (id) seenIds.add(id);
    const previousAssessment = existingAssessments.find((item) =>
      Number(item.year) === year &&
      String(item.category || '').toLowerCase() === category.toLowerCase()
    );
    const sourceByCategory = assessment?.skillsByCategory && typeof assessment.skillsByCategory === 'object'
      ? assessment.skillsByCategory
      : {};
    const skillsByCategory = Object.fromEntries(skillMatrixCategories.map((skillCategory) => {
      const source = sourceByCategory[skillCategory] && typeof sourceByCategory[skillCategory] === 'object'
        ? sourceByCategory[skillCategory]
        : skillCategory === category ? (assessment?.skills || assessment || {}) : {};
      const normalized = {};
      for (const field of skillMatrixFields) {
        const rating = text(source[field], 40);
        const previousRating = previousAssessment?.skillsByCategory?.[skillCategory]?.[field]
          ?? (previousAssessment?.category === skillCategory
            ? previousAssessment[field] ?? previousAssessment.skills?.[field]
            : undefined);
        if (!skillMatrixRatings.has(rating.toLowerCase()) && String(previousRating ?? '') !== rating) {
          throw bad(`${field} must use a supported skill rating.`);
        }
        normalized[field] = rating;
      }
      return [skillCategory, normalized];
    }));
    return {
      ...(assessment && typeof assessment === 'object' ? assessment : {}),
      id: id || randomUUID(),
      year,
      category,
      skillsByCategory,
      ...skillsByCategory[category]
    };
  });
};
const isAdmin = (req) => isVyavasthaAdminRole(req.user?.roleKey, req.user?.role);
const isManager = (req) => isVyavasthaManagerRole(req.user?.roleKey, req.user?.role);
const isStaff = (req) => legacyRoleForPragmaticsRole(req.user?.roleKey, req.user?.role) === VYAVASTHA_LEGACY_ROLES.STAFF;
const employeeId = (req) => text(req.user?.employeeId);
const managerForDepartment = (req, department) =>
  isManager(req) && normalizeDepartment(req.user?.department) === normalizeDepartment(department);
const employeeCanAccessRecord = (req, row, ownerField = 'assigned_employee_id') => {
  if (isAdmin(req)) return true;
  if (isManager(req)) return managerForDepartment(req, row.department);
  return Boolean(employeeId(req) && text(row[ownerField]).toLowerCase() === employeeId(req).toLowerCase());
};
const employeeInDepartment = async (employeeIdValue, department) => {
  const result = await getPool().query(
    `SELECT department,department_assignments FROM employees
     WHERE deleted_at IS NULL AND (id=$1 OR lower(employee_id)=lower($1)) LIMIT 1`,
    [text(employeeIdValue,120)]
  );
  if (!result.rowCount) return false;
  const row = result.rows[0];
  if (normalizeDepartment(row.department) === normalizeDepartment(department)) return true;
  const assignments = Array.isArray(row.department_assignments) ? row.department_assignments : [];
  return assignments.some((assignment) => normalizeDepartment(assignment.department) === normalizeDepartment(department));
};
const createVyNotification = async (req, department, type, title, message, referenceId, navigationPath, extra = {}) => {
  const targetDepartment=normalizeDepartment(department)||normalizeDepartment(req.user?.department)||'Admin';
  const eventKey=extra.eventKey||`vy-${type}-${referenceId}-${randomUUID()}`;
  const category=extra.category||(type==='purchase_request'?'requests':type==='complaint'?'requests':'general');
  const severity=extra.severity||(type==='purchase_request'?'warning':type==='complaint'?'info':'neutral');
  const documentType=extra.documentType||(type==='purchase_request'?'Purchase Request':type==='complaint'?'Complaint':'Asset');
  try {
    await notifyEvent(getPool(), req, {
      eventKey,
      targetDepartment,
      targetPermission: extra.targetPermission||null,
      targetRoleKeys: extra.targetRoleKeys||null,
      sourceDepartment: normalizeDepartment(req.user?.department||''),
      type,
      category,
      severity,
      title,
      message,
      referenceId,
      documentType,
      documentNumber: referenceId,
      action: extra.action||title,
      actionRequired: extra.actionRequired||'',
      navigationPath,
      metadata: extra.metadata||{}
    });
  } catch (error) {
    console.error('[vyavastha] Notification could not be delivered:', error?.message||error);
  }
};
const complaintCanAccess = (req, row) => {
  if (isAdmin(req)) return true;
  if (isManager(req)) return managerForDepartment(req, row.department);
  const identity = employeeId(req);
  return Boolean(identity && (text(row.created_by_employee_id) === identity || text(row.assigned_employee_id) === identity));
};

const requirePermission = (req, permission) => {
  if (isAdmin(req)) return;
  if (!hasPermissionForRole(req.user?.roleKey, permission, req.user?.rolePermissions)) throw forbidden(`Permission denied: ${permission}`);
};
const machineryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024, files: 1 }
});
const purchaseRequestUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024, files: 20 }
});
const complaintUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024, files: 20 }
});
const machineryFileTypes = Object.freeze({
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv'
});
const recordName = (value) => text(value, 120);
const findMachineryMaster = async (table, rawValue) => {
  const value = text(rawValue, 120);
  if (!value) return null;
  const result = await getPool().query(
    `SELECT id,name FROM ${table} WHERE active=true AND (id=$1 OR lower(name)=lower($1)) LIMIT 1`,
    [value]
  );
  return result.rows[0] || null;
};
const validateMachineryForm = async (data, existing = null) => {
  const name = text(data.name ?? data.assetName ?? existing?.name, 240);
  const serialNumber = text(data.serialNumber ?? existing?.serial_number, 120);
  const department = normalizeDepartment(data.department ?? existing?.department);
  if (!name) throw bad('Asset name is required.');
  if (!serialNumber) throw bad('Serial number is required.');
  if (!department) throw bad('Department is required.');
  const duplicateSerial = await getPool().query(
    `SELECT id FROM vyavastha_assets
     WHERE asset_type='machinery' AND lower(serial_number)=lower($1)
       AND deleted_at IS NULL AND ($2::text IS NULL OR id<>$2)
     LIMIT 1`,
    [serialNumber,existing?.id || null]
  );
  if (duplicateSerial.rowCount) throw conflict('That serial number is already registered for another machinery asset.');

  const catalogs = await readDepartmentRoleCatalogs();
  const departmentRecord = catalogs.departments.find((entry) =>
    normalizeDepartment(entry.name) === department && entry.active !== false && !entry.deletedAt
  );
  const employeeDepartments = await getPool().query(
    `SELECT DISTINCT department FROM employees
     WHERE deleted_at IS NULL AND active=true AND department<>''`
  );
  const isEmployeeDepartment = employeeDepartments.rows.some((entry) =>
    normalizeDepartment(entry.department) === department
  );
  if (!departmentRecord && !isEmployeeDepartment) throw bad('Select an active department from Department Master.');

  let employee = null;
  const employeeValue = text(data.employeeId ?? existing?.assigned_employee_id, 120);
  if (employeeValue) {
    const employeeResult = await getPool().query(
      `SELECT id,employee_id,name,department,active,deleted_at
       FROM employees WHERE id=$1 OR lower(employee_id)=lower($1) LIMIT 1`,
      [employeeValue]
    );
    employee = employeeResult.rows[0] || null;
    if (!employee || employee.deleted_at || !employee.active) throw bad('Select an active employee from Employee Master.');
    if (normalizeDepartment(employee.department) !== department) {
      const assignments = await getPool().query(
        'SELECT department_assignments FROM employees WHERE id=$1',
        [employee.id]
      );
      const assigned = Array.isArray(assignments.rows[0]?.department_assignments)
        ? assignments.rows[0].department_assignments
        : [];
      if (!assigned.some((entry) => normalizeDepartment(entry.department) === department)) {
        throw bad('The assigned employee must belong to the selected department.');
      }
    }
  }

  const machineType = await findMachineryMaster('vyavastha_machinery_types', data.machineTypeId ?? data.machineType ?? existing?.machine_type);
  const machineCategory = await findMachineryMaster('vyavastha_machinery_categories', data.machineCategoryId ?? data.machineCategory ?? existing?.machine_category);
  if ((data.machineTypeId || data.machineType) && !machineType) throw bad('Select a machine type from Machine Type Master.');
  if ((data.machineCategoryId || data.machineCategory) && !machineCategory) throw bad('Select a category from Machine Category Master.');

  const purchaseCostValue = data.purchaseCost ?? existing?.purchase_cost;
  const purchaseCost = purchaseCostValue === '' || purchaseCostValue === null || purchaseCostValue === undefined
    ? null
    : Number(purchaseCostValue);
  if (purchaseCost !== null && (!Number.isFinite(purchaseCost) || purchaseCost < 0 || purchaseCost > 999999999999.99)) {
    throw bad('Purchase cost must be a non-negative number with no more than 12 digits before the decimal point.');
  }
  const optionalDays = (value, label, fallback) => {
    const input = value === undefined ? fallback : value;
    if (input === '' || input === null || input === undefined) return null;
    const number = Number(input);
    if (!Number.isInteger(number) || number < 0) throw bad(`${label} must be a non-negative whole number.`);
    return number;
  };
  const dateValue = (value, label, fallback) => {
    const rawInput = value === undefined ? fallback : value;
    const input = rawInput instanceof Date ? rawInput.toISOString().slice(0, 10) : rawInput;
    if (!input) return null;
    const parsed = new Date(`${input}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input)) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== input) {
      throw bad(`${label} must be a valid date.`);
    }
    return String(input);
  };
  const status = text(data.status ?? existing?.status ?? 'Active', 50);
  if (!status) throw bad('A machinery asset status is required.');
  const customFields = data.customFields === undefined ? existing?.custom_fields || [] : data.customFields;
  if (!Array.isArray(customFields) || customFields.some((field) =>
    !field || typeof field !== 'object' || Array.isArray(field) || !text(field.name, 120)
  )) throw bad('Additional fields must have a name and a value.');
  if (customFields.length > 100) throw bad('No more than 100 additional fields may be saved.');

  return {
    name,
    serialNumber,
    modelNumber: text(data.modelNumber ?? existing?.model_number, 120),
    department,
    departmentRecordId: departmentRecord?.id || null,
    employeeId: employee?.employee_id || '',
    employeeRecordId: employee?.id || null,
    employeeName: employee?.name || '',
    location: text(data.location ?? existing?.location, 240),
    machineType: machineType?.name || '',
    machineTypeId: machineType?.id || null,
    machineCategory: machineCategory?.name || '',
    machineCategoryId: machineCategory?.id || null,
    machineMake: text(data.machineMake ?? existing?.machine_make, 160),
    purchaseCost,
    purchaseDate: dateValue(data.purchaseDate, 'Purchase date', existing?.purchase_date),
    warrantyPeriodDays: optionalDays(data.warrantyPeriodDays, 'Warranty period', existing?.warranty_period_days),
    maintenanceFrequencyDays: optionalDays(data.maintenanceFrequencyDays, 'Maintenance frequency', existing?.maintenance_frequency_days),
    nextMaintenanceDate: dateValue(data.nextMaintenanceDate, 'Next maintenance date', existing?.next_maintenance_date),
    status,
    description: text(data.description ?? existing?.payload?.description, 4000),
    customFields
  };
};
const validateMachineryFile = (file) => {
  if (!file?.buffer?.length) throw bad('Choose an attachment to upload.');
  const extension = file.originalname.match(/\.[^.]+$/)?.[0]?.toLowerCase() || '';
  const trustedMimeType = machineryFileTypes[extension];
  if (!trustedMimeType) throw bad('Attachment must be PDF, JPG, JPEG, PNG, GIF, WebP, XLS, XLSX, or CSV.');
  const declaredMimeType = String(file.mimetype || '').toLowerCase();
  const allowedDeclaredMimeTypes = new Set([trustedMimeType, 'application/octet-stream']);
  if (extension === '.csv') {
    allowedDeclaredMimeTypes.add('application/csv');
    allowedDeclaredMimeTypes.add('application/vnd.ms-excel');
    allowedDeclaredMimeTypes.add('text/plain');
  }
  if (declaredMimeType && !allowedDeclaredMimeTypes.has(declaredMimeType)) {
    throw bad('The attachment file type does not match its filename.');
  }
  const bytes = file.buffer;
  const startsWith = (signature) => bytes.subarray(0, signature.length).equals(Buffer.from(signature));
  const valid = extension === '.pdf'
    ? bytes.subarray(0, 1024).includes(Buffer.from('%PDF-')) && bytes.subarray(-1024).includes(Buffer.from('%%EOF'))
    : ['.jpg', '.jpeg'].includes(extension) ? startsWith([0xff, 0xd8, 0xff])
    : extension === '.png' ? startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    : extension === '.gif' ? ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
    : extension === '.webp' ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
    : extension === '.xls' ? startsWith([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    : extension === '.xlsx' ? startsWith([0x50, 0x4b, 0x03, 0x04])
    : extension === '.csv' ? !bytes.includes(0) && !bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))
    : false;
  if (!valid) throw bad('Attachment contents do not match the selected file type.');
  return trustedMimeType;
};

const validateITAssetForm = async (data, existing = null) => {
  const name = text(data.name ?? data.assetName ?? existing?.name, 240);
  const serialNumber = text(data.serialNumber ?? existing?.serial_number, 120);
  const departmentValue = text(data.departmentId ?? data.department ?? existing?.department_record_id ?? existing?.department, 160);
  const catalogs = await readDepartmentRoleCatalogs();
  const department = purchaseRequestDepartmentChoices(catalogs).find((entry) =>
    entry.id === departmentValue || normalizeDepartment(entry.name) === normalizeDepartment(departmentValue)
  );
  if (!name) throw bad('Asset name is required.');
  if (!serialNumber) throw bad('Serial number is required.');
  if (!department) throw bad('Select an active department from Department Master.');

  const duplicateSerial = await getPool().query(
    `SELECT id FROM vyavastha_assets
     WHERE asset_type='it' AND lower(serial_number)=lower($1)
       AND deleted_at IS NULL AND ($2::text IS NULL OR id<>$2)
     LIMIT 1`,
    [serialNumber, existing?.id || null]
  );
  if (duplicateSerial.rowCount) throw conflict('That serial number is already registered for another IT asset.');

  const departmentName = normalizeDepartment(department.name);
  let employee = null;
  const employeeValue = text(data.assignedEmployeeId ?? data.employeeId ?? existing?.assigned_employee_id, 120);
  if (employeeValue) {
    const employeeResult = await getPool().query(
      `SELECT id,employee_id,name,department,active,deleted_at,department_assignments
       FROM employees WHERE id=$1 OR lower(employee_id)=lower($1) LIMIT 1`,
      [employeeValue]
    );
    employee = employeeResult.rows[0] || null;
    if (!employee || employee.deleted_at || !employee.active) throw bad('Select an active employee from Employee Master.');
    const assignments = Array.isArray(employee.department_assignments) ? employee.department_assignments : [];
    if (normalizeDepartment(employee.department) !== departmentName &&
        !assignments.some((assignment) => normalizeDepartment(assignment.department) === departmentName)) {
      throw bad('The assigned employee must belong to the selected department.');
    }
  }

  const purchaseCostValue = data.purchaseCost ?? existing?.purchase_cost;
  const purchaseCost = purchaseCostValue === '' || purchaseCostValue === null || purchaseCostValue === undefined
    ? null
    : Number(purchaseCostValue);
  if (purchaseCost !== null && (!Number.isFinite(purchaseCost) || purchaseCost < 0 || purchaseCost > 999999999999.99)) {
    throw bad('Purchase cost must be a non-negative number with no more than 12 digits before the decimal point.');
  }
  const wholeNumber = (value, label, fallback) => {
    const input = value === undefined ? fallback : value;
    if (input === '' || input === null || input === undefined) return null;
    const number = Number(input);
    if (!Number.isInteger(number) || number < 0 || number > 2147483647) {
      throw bad(`${label} must be a non-negative whole number.`);
    }
    return number;
  };
  const dateValue = (value, label, fallback) => {
    const input = value === undefined ? fallback : value;
    if (!input) return null;
    const parsed = new Date(`${input}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input)) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== input) {
      throw bad(`${label} must be a valid date.`);
    }
    return String(input);
  };
  const customFields = data.customFields === undefined ? existing?.custom_fields || existing?.payload?.customFields || [] : data.customFields;
  if (!Array.isArray(customFields) || customFields.length > 100 || customFields.some((field) =>
    !field || typeof field !== 'object' || Array.isArray(field) || !text(field.name, 120)
  )) throw bad('Additional fields must have a name and a value.');
  const normalizedFields = customFields.map((field) => ({
    id: text(field.id || `it-field-${randomUUID()}`, 160),
    name: text(field.name, 120),
    value: text(field.value, 4000)
  }));
  const status = text(data.status ?? existing?.status ?? 'Active', 50);
  if (!status) throw bad('IT asset status is required.');
  const maintenanceFrequencyDays = wholeNumber(
    data.maintenanceFrequencyDays,
    'Maintenance frequency',
    existing?.maintenance_frequency_days ?? 180
  );

  return {
    name,
    serialNumber,
    modelNumber: text(data.modelNumber ?? existing?.model_number, 120),
    department: departmentName,
    departmentRecordId: catalogs.departments.find((entry) =>
      normalizeDepartment(entry.name) === departmentName && entry.active !== false && !entry.deletedAt
    )?.id || null,
    employeeId: employee?.employee_id || '',
    employeeRecordId: employee?.id || null,
    employeeName: employee?.name || '',
    location: text(data.location ?? existing?.location, 240),
    purchaseCost,
    purchaseDate: dateValue(data.purchaseDate, 'Purchase date', existing?.purchase_date),
    warrantyPeriodDays: wholeNumber(data.warrantyPeriodDays, 'Warranty period', existing?.warranty_period_days),
    maintenanceFrequencyDays,
    nextMaintenanceDate: dateValue(data.nextMaintenanceDate, 'Next maintenance date', existing?.next_maintenance_date),
    status,
    description: text(data.description ?? existing?.description ?? existing?.payload?.description, 4000),
    customFields: normalizedFields
  };
};

const insertITAssetAttachment = async (client, assetId, file, req) => {
  if (!file) return null;
  const mimeType = validateMachineryFile(file);
  const fileName = String(file.originalname || 'attachment').replace(/[\\/\0-\x1f]/g, '_').slice(0, 300);
  const fileId = `vy-it-${randomUUID()}`;
  const attachmentId = `vy-it-att-${randomUUID()}`;
  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  await client.query(
    `INSERT INTO file_blobs(id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by)
     VALUES($1,$2,$3,$4,'vyavastha-it-asset',$5::jsonb,$6,$7,$8)`,
    [fileId,fileName,mimeType,file.size,JSON.stringify({ assetId }),file.buffer,checksum,req.user.email]
  );
  await client.query(
    `INSERT INTO vyavastha_asset_attachments(id,asset_id,file_id,uploaded_by)
     VALUES($1,$2,$3,$4)`,
    [attachmentId,assetId,fileId,req.user.email]
  );
  return { id: attachmentId, fileId, fileName, mimeType, sizeBytes: file.size };
};

const findEquipmentMaster = async (table, rawValue) => {
  const value = text(rawValue, 160);
  if (!value) return null;
  const result = await getPool().query(
    `SELECT id,name FROM ${table} WHERE active=true AND (id=$1 OR lower(name)=lower($1)) LIMIT 1`,
    [value]
  );
  return result.rows[0] || null;
};

const validateEquipmentAssetForm = async (data, existing = null) => {
  const name = text(data.name ?? data.assetName ?? existing?.name, 240);
  const serialNumber = text(data.serialNumber ?? existing?.serial_number, 120);
  const departmentValue = text(data.departmentId ?? data.department ?? existing?.department_record_id ?? existing?.department, 160);
  const catalogs = await readDepartmentRoleCatalogs();
  const department = purchaseRequestDepartmentChoices(catalogs).find((entry) =>
    entry.id === departmentValue || normalizeDepartment(entry.name) === normalizeDepartment(departmentValue)
  );
  if (!name) throw bad('Asset name is required.');
  if (!serialNumber) throw bad('Serial number is required.');
  if (!department) throw bad('Select an active department from Department Master.');

  const duplicateSerial = await getPool().query(
    `SELECT id FROM vyavastha_assets
     WHERE asset_type='equipment' AND lower(serial_number)=lower($1)
       AND deleted_at IS NULL AND ($2::text IS NULL OR id<>$2)
     LIMIT 1`,
    [serialNumber,existing?.id || null]
  );
  if (duplicateSerial.rowCount) throw conflict('That serial number is already registered for another equipment asset.');

  const departmentName = normalizeDepartment(department.name);
  let employee = null;
  const employeeValue = text(data.assignedEmployeeId ?? data.employeeId ?? existing?.assigned_employee_id, 120);
  if (employeeValue) {
    const employeeResult = await getPool().query(
      `SELECT id,employee_id,name,department,active,deleted_at,department_assignments
       FROM employees WHERE id=$1 OR lower(employee_id)=lower($1) LIMIT 1`,
      [employeeValue]
    );
    employee = employeeResult.rows[0] || null;
    if (!employee || employee.deleted_at || !employee.active) throw bad('Select an active employee from Employee Master.');
    const assignments = Array.isArray(employee.department_assignments) ? employee.department_assignments : [];
    if (normalizeDepartment(employee.department) !== departmentName &&
        !assignments.some((assignment) => normalizeDepartment(assignment.department) === departmentName)) {
      throw bad('The assigned employee must belong to the selected department.');
    }
  }

  const equipmentType = await findEquipmentMaster(
    'vyavastha_equipment_types',
    data.equipmentTypeId ?? data.equipmentType ?? existing?.equipment_type_id ??
      (existing?.equipment_type || existing?.payload?.equipmentType || existing?.machine_type)
  );
  const equipmentCategory = await findEquipmentMaster(
    'vyavastha_equipment_categories',
    data.equipmentCategoryId ?? data.equipmentCategory ?? existing?.equipment_category_id ??
      (existing?.equipment_category || existing?.payload?.equipmentCategory || existing?.machine_category)
  );
  if ((data.equipmentTypeId || data.equipmentType) && !equipmentType) throw bad('Select an active equipment type from Equipment Type Master.');
  if ((data.equipmentCategoryId || data.equipmentCategory) && !equipmentCategory) throw bad('Select an active equipment category from Equipment Category Master.');

  const purchaseCostValue = data.purchaseCost ?? existing?.purchase_cost;
  const purchaseCost = purchaseCostValue === '' || purchaseCostValue === null || purchaseCostValue === undefined
    ? null
    : Number(purchaseCostValue);
  if (purchaseCost !== null && (!Number.isFinite(purchaseCost) || purchaseCost < 0 || purchaseCost > 999999999999.99)) {
    throw bad('Purchase cost must be a non-negative number with no more than 12 digits before the decimal point.');
  }
  const wholeNumber = (value, label, fallback) => {
    const input = value === undefined ? fallback : value;
    if (input === '' || input === null || input === undefined) return null;
    const number = Number(input);
    if (!Number.isInteger(number) || number < 0 || number > 2147483647) throw bad(`${label} must be a non-negative whole number.`);
    return number;
  };
  const dateValue = (value, label, fallback) => {
    const input = value === undefined ? fallback : value;
    if (!input) return null;
    const parsed = new Date(`${input}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input)) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== input) {
      throw bad(`${label} must be a valid date.`);
    }
    return String(input);
  };
  const lastCalibratedOn = dateValue(data.lastCalibratedOn, 'Last calibrated date', existing?.last_calibrated_on || existing?.payload?.lastCalibratedOn);
  const calibrationDueDate = dateValue(data.calibrationDueDate, 'Calibration due date', existing?.calibration_due_date || existing?.payload?.calibrationDueDate);
  if (lastCalibratedOn && calibrationDueDate && calibrationDueDate < lastCalibratedOn) {
    throw bad('Calibration due date cannot be before the last calibrated date.');
  }
  const customFields = data.customFields === undefined ? existing?.custom_fields || existing?.payload?.customFields || [] : data.customFields;
  if (!Array.isArray(customFields) || customFields.length > 100 || customFields.some((field) =>
    !field || typeof field !== 'object' || Array.isArray(field) || !text(field.name, 120)
  )) throw bad('Additional fields must have a name and a value.');
  const normalizedFields = customFields.map((field) => ({
    id: text(field.id || `equipment-field-${randomUUID()}`,160),
    name: text(field.name,120),
    value: text(field.value,4000)
  }));
  const status = text(data.status ?? existing?.status ?? 'Active',50);
  if (!status) throw bad('Equipment asset status is required.');
  const maintenanceFrequencyDays = wholeNumber(
    data.maintenanceFrequencyDays,
    'Maintenance frequency',
    existing?.maintenance_frequency_days ?? 180
  );

  return {
    name,
    serialNumber,
    modelNumber: text(data.modelNumber ?? existing?.model_number,120),
    department: departmentName,
    departmentRecordId: catalogs.departments.find((entry) =>
      normalizeDepartment(entry.name) === departmentName && entry.active !== false && !entry.deletedAt
    )?.id || null,
    employeeId: employee?.employee_id || '',
    employeeRecordId: employee?.id || null,
    employeeName: employee?.name || '',
    location: text(data.location ?? existing?.location,240),
    equipmentType: equipmentType?.name || '',
    equipmentTypeId: equipmentType?.id || null,
    equipmentCategory: equipmentCategory?.name || '',
    equipmentCategoryId: equipmentCategory?.id || null,
    equipmentMake: text(data.equipmentMake || existing?.equipment_make || existing?.machine_make,160),
    purchaseCost,
    purchaseDate: dateValue(data.purchaseDate,'Purchase date',existing?.purchase_date),
    warrantyPeriodDays: wholeNumber(data.warrantyPeriodDays,'Warranty period',existing?.warranty_period_days),
    maintenanceFrequencyDays,
    nextMaintenanceDate: dateValue(data.nextMaintenanceDate,'Next maintenance date',existing?.next_maintenance_date),
    calibrationRange: text(data.calibrationRange ?? existing?.calibration_range ?? existing?.payload?.calibrationRange,240),
    lastCalibratedOn,
    calibrationDueDate,
    certificateNumber: text(data.certificateNumber ?? existing?.certificate_number ?? existing?.payload?.certificateNumber,160),
    status,
    description: text(data.description ?? existing?.description ?? existing?.payload?.description,4000),
    customFields: normalizedFields
  };
};

const assetView = (row) => ({
  ...row.payload,
  id: row.id,
  assetId: row.asset_id,
  assetType: row.asset_type,
  name: row.name,
  status: row.status,
  department: row.department,
  employeeId: row.assigned_employee_id,
  employeeName: row.assigned_employee_name,
  location: row.location,
  serialNumber: row.serial_number || row.payload?.serialNumber || '',
  modelNumber: row.model_number || row.payload?.modelNumber || '',
  machineType: row.machine_type || '',
  machineTypeId: row.machine_type_id || '',
  machineCategory: row.machine_category || '',
  machineCategoryId: row.machine_category_id || '',
  machineMake: row.machine_make || row.payload?.machineMake || '',
  purchaseCost: row.purchase_cost === null || row.purchase_cost === undefined
    ? row.payload?.purchaseCost ?? ''
    : Number(row.purchase_cost),
  purchaseDate: row.purchase_date || row.payload?.purchaseDate || '',
  warrantyPeriodDays: row.warranty_period_days ?? row.payload?.warrantyPeriodDays ?? '',
  maintenanceFrequencyDays: row.maintenance_frequency_days ?? row.payload?.maintenanceFrequencyDays ?? '',
  description: row.description || row.payload?.description || '',
  customFields: Array.isArray(row.custom_fields) ? row.custom_fields : row.payload?.customFields || [],
  nextMaintenanceDate: row.next_maintenance_date,
  lastMaintenanceDate: row.last_maintenance_date,
  maintenanceFrequency: row.maintenance_frequency,
  version: Number(row.version),
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const equipmentAssetView = (row) => ({
  ...assetView(row),
  equipmentType: row.equipment_type || row.payload?.equipmentType || '',
  equipmentTypeId: row.equipment_type_id || '',
  equipmentCategory: row.equipment_category || row.payload?.equipmentCategory || '',
  equipmentCategoryId: row.equipment_category_id || '',
  equipmentMake: row.equipment_make || row.payload?.equipmentMake || row.machine_make || '',
  calibrationRange: row.calibration_range || row.payload?.calibrationRange || '',
  lastCalibratedOn: row.last_calibrated_on || row.payload?.lastCalibratedOn || '',
  calibrationDueDate: row.calibration_due_date || row.payload?.calibrationDueDate || '',
  certificateNumber: row.certificate_number || row.payload?.certificateNumber || ''
});

const insertEquipmentAssetAttachment = async (client, assetId, file, req) => {
  if (!file) return null;
  const mimeType = validateMachineryFile(file);
  const fileName = String(file.originalname || 'attachment').replace(/[\\/\0-\x1f]/g,'_').slice(0,300);
  const fileId = `vy-eq-file-${randomUUID()}`;
  const attachmentId = `vy-eq-att-${randomUUID()}`;
  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  await client.query(
    `INSERT INTO file_blobs(id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by)
     VALUES($1,$2,$3,$4,'vyavastha-equipment-asset',$5::jsonb,$6,$7,$8)`,
    [fileId,fileName,mimeType,file.size,JSON.stringify({assetId}),file.buffer,checksum,req.user.email]
  );
  await client.query(
    `INSERT INTO vyavastha_asset_attachments(id,asset_id,file_id,uploaded_by)
     VALUES($1,$2,$3,$4)`,
    [attachmentId,assetId,fileId,req.user.email]
  );
  return {id:attachmentId,fileId,fileName,mimeType,sizeBytes:file.size};
};

const getMachineryAsset = async (id) => {
  const result = await getPool().query(
    `SELECT * FROM vyavastha_assets
     WHERE asset_type='machinery' AND (id=$1 OR lower(asset_id)=lower($1)) AND deleted_at IS NULL
     LIMIT 1`,
    [text(id,120)]
  );
  if (!result.rowCount) throw notFound('Machinery asset not found.');
  return result.rows[0];
};
const requireMachineryView = (req, row) => {
  if (!employeeCanAccessRecord(req, row)) throw forbidden('You may only access assigned machinery assets or assets in your department.');
};
const requireMachineryEdit = (req, row) => {
  if (isAdmin(req)) return;
  if (isManager(req) && managerForDepartment(req, row.department)) return;
  throw forbidden('Only administrators or managers in the asset department may change machinery assets.');
};

router.get('/machinery-assets/master-data', async (req, res) => {
  if (!isAdmin(req) && !isManager(req) && !isStaff(req)) throw forbidden('Machinery asset access is restricted to authorized ERP roles.');
  const catalogs = await readDepartmentRoleCatalogs();
  const employees = await getPool().query(
    `SELECT id,employee_id,name,department,active,department_assignments
     FROM employees WHERE deleted_at IS NULL AND active=true ORDER BY lower(name),lower(employee_id)`
  );
  const departmentMap = new Map();
  catalogs.departments.filter((department) =>
    department.active !== false && !department.deletedAt &&
    (!isManager(req) || normalizeDepartment(department.name) === normalizeDepartment(req.user.department))
  )
    .forEach((department) => departmentMap.set(normalizeDepartment(department.name).toLowerCase(), {
      id: department.id, name: normalizeDepartment(department.name)
    }));
  Object.keys(DEPARTMENT_ROLE_OPTIONS).filter((name) =>
    !isManager(req) || normalizeDepartment(name) === normalizeDepartment(req.user.department)
  ).forEach((name) => {
    if (!departmentMap.has(normalizeDepartment(name).toLowerCase())) {
      departmentMap.set(normalizeDepartment(name).toLowerCase(), { id: '', name: normalizeDepartment(name) });
    }
  });
  employees.rows.forEach((employee) => {
    const department = normalizeDepartment(employee.department);
    if (department && (!isManager(req) || normalizeDepartment(req.user.department) === department)) {
      if (!departmentMap.has(department.toLowerCase())) departmentMap.set(department.toLowerCase(), { id: '', name: department });
    }
    const assignments = Array.isArray(employee.department_assignments) ? employee.department_assignments : [];
    assignments.forEach((assignment) => {
      const assignedDepartment = normalizeDepartment(assignment.department);
      if (assignedDepartment && (!isManager(req) || normalizeDepartment(req.user.department) === assignedDepartment)) {
        if (!departmentMap.has(assignedDepartment.toLowerCase())) departmentMap.set(assignedDepartment.toLowerCase(), { id: '', name: assignedDepartment });
      }
    });
  });
  const visibleEmployees = isAdmin(req) ? employees.rows
    : isManager(req) ? employees.rows.filter((employee) =>
      normalizeDepartment(employee.department) === normalizeDepartment(req.user.department) ||
      (Array.isArray(employee.department_assignments) && employee.department_assignments.some((assignment) =>
        normalizeDepartment(assignment.department) === normalizeDepartment(req.user.department)
      ))
    )
    : employees.rows.filter((employee) => String(employee.employee_id).toLowerCase() === employeeId(req).toLowerCase());
  const [types,categories,statuses] = await Promise.all([
    getPool().query('SELECT id,name FROM vyavastha_machinery_types WHERE active=true ORDER BY lower(name)'),
    getPool().query('SELECT id,name FROM vyavastha_machinery_categories WHERE active=true ORDER BY lower(name)'),
    getPool().query("SELECT DISTINCT status FROM vyavastha_assets WHERE asset_type='machinery' AND deleted_at IS NULL AND status<>'' ORDER BY status")
  ]);
  res.json({
    departments: [...departmentMap.values()].sort((left,right) => left.name.localeCompare(right.name)),
    employees: visibleEmployees.map((employee) => ({
      id: employee.id,
      employeeId: employee.employee_id,
      name: employee.name,
      department: employee.department,
      departments: [...new Set([employee.department, ...(Array.isArray(employee.department_assignments)
        ? employee.department_assignments.map((assignment) => assignment.department)
        : [])].map(normalizeDepartment).filter(Boolean))]
    })),
    machineTypes: types.rows,
    machineCategories: categories.rows,
    statuses: statuses.rows.map((row) => row.status)
  });
});

router.post('/machinery-assets/types', async (req, res) => {
  if (!isAdmin(req)) throw forbidden('Administrator access is required to manage machine types.');
  const name = recordName(req.body?.name);
  if (!name) throw bad('Machine type name is required.');
  const saved = await getPool().query(
    `INSERT INTO vyavastha_machinery_types(id,name,created_by)
     VALUES($1,$2,$3) ON CONFLICT (lower(name)) DO NOTHING RETURNING id,name`,
    [`machine-type-${randomUUID()}`,name,req.user.email]
  );
  if (!saved.rowCount) throw conflict('That machine type already exists.');
  res.status(201).json({ record: saved.rows[0] });
});

router.post('/machinery-assets/categories', async (req, res) => {
  if (!isAdmin(req)) throw forbidden('Administrator access is required to manage machine categories.');
  const name = recordName(req.body?.name);
  if (!name) throw bad('Machine category name is required.');
  const saved = await getPool().query(
    `INSERT INTO vyavastha_machinery_categories(id,name,created_by)
     VALUES($1,$2,$3) ON CONFLICT (lower(name)) DO NOTHING RETURNING id,name`,
    [`machine-category-${randomUUID()}`,name,req.user.email]
  );
  if (!saved.rowCount) throw conflict('That machine category already exists.');
  res.status(201).json({ record: saved.rows[0] });
});

router.get('/machinery-assets/:id/attachments', async (req, res) => {
  const asset = await getMachineryAsset(req.params.id);
  requireMachineryView(req, asset);
  const result = await getPool().query(
    `SELECT attachment.id,file.id AS file_id,file.file_name,file.mime_type,file.size_bytes,file.created_at
     FROM vyavastha_asset_attachments attachment
     JOIN file_blobs file ON file.id=attachment.file_id
     WHERE attachment.asset_id=$1 ORDER BY attachment.created_at`,
    [asset.id]
  );
  res.json({ records: result.rows.map((row) => ({
    id: row.id, fileId: row.file_id, fileName: row.file_name, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), createdAt: row.created_at
  })) });
});

router.post('/machinery-assets/:id/attachments', machineryUpload.single('file'), async (req, res) => {
  const asset = await getMachineryAsset(req.params.id);
  requireMachineryEdit(req, asset);
  const file = req.file;
  const mimeType = validateMachineryFile(file);
  const fileName = String(file.originalname || 'attachment').replace(/[\\/\0-\x1f]/g, '_').slice(0, 300);
  const fileId = `vy-mach-${randomUUID()}`;
  const attachmentId = `vy-mach-att-${randomUUID()}`;
  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO file_blobs(id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by)
       VALUES($1,$2,$3,$4,'vyavastha-machinery-asset',$5::jsonb,$6,$7,$8)`,
      [fileId,fileName,mimeType,file.size,JSON.stringify({ assetId: asset.id }),file.buffer,checksum,req.user.email]
    );
    await client.query(
      `INSERT INTO vyavastha_asset_attachments(id,asset_id,file_id,uploaded_by)
       VALUES($1,$2,$3,$4)`,
      [attachmentId,asset.id,fileId,req.user.email]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  res.status(201).json({ record: { id: attachmentId, fileId, fileName, mimeType, sizeBytes: file.size } });
});

router.get('/machinery-assets/:id/attachments/:attachmentId/content', async (req, res) => {
  const asset = await getMachineryAsset(req.params.id);
  requireMachineryView(req, asset);
  const result = await getPool().query(
    `SELECT file.* FROM vyavastha_asset_attachments attachment
     JOIN file_blobs file ON file.id=attachment.file_id
     WHERE attachment.id=$1 AND attachment.asset_id=$2`,
    [text(req.params.attachmentId,160),asset.id]
  );
  if (!result.rowCount) throw notFound('Machinery asset attachment not found.');
  const file = result.rows[0];
  const name = String(file.file_name || 'attachment').replace(/[\r\n"]/g, '_');
  res.set({
    'Content-Type': file.mime_type,
    'Content-Length': String(file.size_bytes),
    'Content-Disposition': `${/^(application\/pdf|image\/)/i.test(file.mime_type) ? 'inline' : 'attachment'}; filename="${name}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.send(file.content);
});

router.delete('/machinery-assets/:id/attachments/:attachmentId', async (req, res) => {
  const asset = await getMachineryAsset(req.params.id);
  requireMachineryEdit(req, asset);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const deleted = await client.query(
      `DELETE FROM vyavastha_asset_attachments WHERE id=$1 AND asset_id=$2 RETURNING file_id`,
      [text(req.params.attachmentId,160),asset.id]
    );
    if (!deleted.rowCount) throw notFound('Machinery asset attachment not found.');
    await client.query('DELETE FROM file_blobs WHERE id=$1', [deleted.rows[0].file_id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  res.json({ success: true });
});

const getITAsset = async (id) => {
  const result = await getPool().query(
    `SELECT * FROM vyavastha_assets
     WHERE asset_type='it' AND (id=$1 OR lower(asset_id)=lower($1)) AND deleted_at IS NULL
     LIMIT 1`,
    [text(id,120)]
  );
  if (!result.rowCount) throw notFound('IT asset not found.');
  return result.rows[0];
};
const requireITAssetView = (req, row) => {
  if (!employeeCanAccessRecord(req, row)) throw forbidden('You may only access assigned IT assets or assets in your department.');
};
const requireITAssetManage = (req, row) => {
  if (isAdmin(req)) return;
  if (isManager(req) && managerForDepartment(req, row.department)) return;
  throw forbidden('Only administrators or managers in the IT asset department may change IT assets.');
};

router.get('/it-assets/:id/attachments', async (req, res) => {
  const asset = await getITAsset(req.params.id);
  requireITAssetView(req, asset);
  const result = await getPool().query(
    `SELECT attachment.id,file.id AS file_id,file.file_name,file.mime_type,file.size_bytes,file.created_at
     FROM vyavastha_asset_attachments attachment
     JOIN file_blobs file ON file.id=attachment.file_id
     WHERE attachment.asset_id=$1 ORDER BY attachment.created_at`,
    [asset.id]
  );
  res.json({ records: result.rows.map((row) => ({
    id: row.id,fileId: row.file_id,fileName: row.file_name,mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),createdAt: row.created_at
  })) });
});

router.post('/it-assets/:id/attachments', machineryUpload.single('file'), async (req, res) => {
  const asset = await getITAsset(req.params.id);
  requireITAssetManage(req, asset);
  const file = req.file;
  if (!file) throw bad('Choose an attachment to upload.');
  validateMachineryFile(file);
  const client = await getPool().connect();
  let attachment;
  try {
    await client.query('BEGIN');
    const removed = await client.query(
      `DELETE FROM vyavastha_asset_attachments WHERE asset_id=$1 RETURNING file_id`,
      [asset.id]
    );
    if (removed.rowCount) {
      await client.query('DELETE FROM file_blobs WHERE id=ANY($1::text[])', [removed.rows.map((row) => row.file_id)]);
    }
    attachment = await insertITAssetAttachment(client, asset.id, file, req);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  res.status(201).json({ record: attachment });
});

router.get('/it-assets/:id/attachments/:attachmentId/content', async (req, res) => {
  const asset = await getITAsset(req.params.id);
  requireITAssetView(req, asset);
  const result = await getPool().query(
    `SELECT file.* FROM vyavastha_asset_attachments attachment
     JOIN file_blobs file ON file.id=attachment.file_id
     WHERE attachment.id=$1 AND attachment.asset_id=$2`,
    [text(req.params.attachmentId,160),asset.id]
  );
  if (!result.rowCount) throw notFound('IT asset attachment not found.');
  const file = result.rows[0];
  const name = String(file.file_name || 'attachment').replace(/[\r\n"]/g, '_');
  res.set({
    'Content-Type': file.mime_type,
    'Content-Length': String(file.size_bytes),
    'Content-Disposition': `${/^(application\/pdf|image\/)/i.test(file.mime_type) ? 'inline' : 'attachment'}; filename="${name}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.send(file.content);
});

router.delete('/it-assets/:id/attachments/:attachmentId', async (req, res) => {
  const asset = await getITAsset(req.params.id);
  requireITAssetManage(req, asset);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query(
      `DELETE FROM vyavastha_asset_attachments WHERE id=$1 AND asset_id=$2 RETURNING file_id`,
      [text(req.params.attachmentId,160),asset.id]
    );
    if (!removed.rowCount) throw notFound('IT asset attachment not found.');
    await client.query('DELETE FROM file_blobs WHERE id=$1', [removed.rows[0].file_id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  res.json({ success: true });
});

const getEquipmentAsset = async (id) => {
  const result = await getPool().query(
    `SELECT * FROM vyavastha_assets
     WHERE asset_type='equipment' AND (id=$1 OR lower(asset_id)=lower($1)) AND deleted_at IS NULL
     LIMIT 1`,
    [text(id,120)]
  );
  if (!result.rowCount) throw notFound('Equipment asset not found.');
  return result.rows[0];
};
const requireEquipmentAssetView = (req, row) => {
  if (!employeeCanAccessRecord(req,row)) throw forbidden('You may only access assigned equipment assets or assets in your department.');
};
const requireEquipmentAssetManage = (req, row) => {
  if (isAdmin(req)) return;
  if (isManager(req) && managerForDepartment(req,row.department)) return;
  throw forbidden('Only administrators or managers in the equipment asset department may change equipment assets.');
};

router.get('/equipment-assets/master-data', async (req,res) => {
  if (!isAdmin(req) && !isManager(req) && !isStaff(req)) throw forbidden('Equipment asset access is restricted to authorized ERP roles.');
  const [types,categories,statuses] = await Promise.all([
    getPool().query('SELECT id,name FROM vyavastha_equipment_types WHERE active=true ORDER BY lower(name)'),
    getPool().query('SELECT id,name FROM vyavastha_equipment_categories WHERE active=true ORDER BY lower(name)'),
    getPool().query("SELECT DISTINCT status FROM vyavastha_assets WHERE asset_type='equipment' AND deleted_at IS NULL AND status<>'' ORDER BY status")
  ]);
  res.json({
    equipmentTypes:types.rows,
    equipmentCategories:categories.rows,
    statuses:statuses.rows.map((row)=>row.status)
  });
});

router.post('/equipment-assets/types', async (req,res) => {
  if (!isAdmin(req)) throw forbidden('Administrator access is required to manage equipment types.');
  const name=recordName(req.body?.name);
  if (!name) throw bad('Equipment type name is required.');
  const saved=await getPool().query(
    `INSERT INTO vyavastha_equipment_types(id,name,created_by)
     VALUES($1,$2,$3) ON CONFLICT (lower(name)) DO NOTHING RETURNING id,name`,
    [`equipment-type-${randomUUID()}`,name,req.user.email]
  );
  if (!saved.rowCount) throw conflict('That equipment type already exists.');
  res.status(201).json({record:saved.rows[0]});
});

router.post('/equipment-assets/categories', async (req,res) => {
  if (!isAdmin(req)) throw forbidden('Administrator access is required to manage equipment categories.');
  const name=recordName(req.body?.name);
  if (!name) throw bad('Equipment category name is required.');
  const saved=await getPool().query(
    `INSERT INTO vyavastha_equipment_categories(id,name,created_by)
     VALUES($1,$2,$3) ON CONFLICT (lower(name)) DO NOTHING RETURNING id,name`,
    [`equipment-category-${randomUUID()}`,name,req.user.email]
  );
  if (!saved.rowCount) throw conflict('That equipment category already exists.');
  res.status(201).json({record:saved.rows[0]});
});

router.get('/equipment-assets/:id/attachments', async (req,res) => {
  const asset=await getEquipmentAsset(req.params.id);
  requireEquipmentAssetView(req,asset);
  const result=await getPool().query(
    `SELECT attachment.id,file.id AS file_id,file.file_name,file.mime_type,file.size_bytes,file.created_at
     FROM vyavastha_asset_attachments attachment JOIN file_blobs file ON file.id=attachment.file_id
     WHERE attachment.asset_id=$1 ORDER BY attachment.created_at`,
    [asset.id]
  );
  res.json({records:result.rows.map((row)=>({
    id:row.id,fileId:row.file_id,fileName:row.file_name,mimeType:row.mime_type,
    sizeBytes:Number(row.size_bytes),createdAt:row.created_at
  }))});
});

router.post('/equipment-assets/:id/attachments', machineryUpload.single('file'), async (req,res) => {
  const asset=await getEquipmentAsset(req.params.id);
  requireEquipmentAssetManage(req,asset);
  const file=req.file;
  if (!file) throw bad('Choose an attachment to upload.');
  validateMachineryFile(file);
  const client=await getPool().connect();
  let attachment;
  try {
    await client.query('BEGIN');
    const removed=await client.query(
      'DELETE FROM vyavastha_asset_attachments WHERE asset_id=$1 RETURNING file_id',[asset.id]
    );
    if (removed.rowCount) await client.query('DELETE FROM file_blobs WHERE id=ANY($1::text[])',[removed.rows.map((row)=>row.file_id)]);
    attachment=await insertEquipmentAssetAttachment(client,asset.id,file,req);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  res.status(201).json({record:attachment});
});

router.get('/equipment-assets/:id/attachments/:attachmentId/content', async (req,res) => {
  const asset=await getEquipmentAsset(req.params.id);
  requireEquipmentAssetView(req,asset);
  const result=await getPool().query(
    `SELECT file.* FROM vyavastha_asset_attachments attachment JOIN file_blobs file ON file.id=attachment.file_id
     WHERE attachment.id=$1 AND attachment.asset_id=$2`,
    [text(req.params.attachmentId,160),asset.id]
  );
  if (!result.rowCount) throw notFound('Equipment asset attachment not found.');
  const file=result.rows[0];
  const name=String(file.file_name||'attachment').replace(/[\r\n"]/g,'_');
  res.set({
    'Content-Type':file.mime_type,
    'Content-Length':String(file.size_bytes),
    'Content-Disposition':`${/^(application\/pdf|image\/)/i.test(file.mime_type)?'inline':'attachment'}; filename="${name}"`,
    'Cache-Control':'private, no-store',
    'X-Content-Type-Options':'nosniff'
  });
  res.send(file.content);
});

router.delete('/equipment-assets/:id/attachments/:attachmentId', async (req,res) => {
  const asset=await getEquipmentAsset(req.params.id);
  requireEquipmentAssetManage(req,asset);
  const client=await getPool().connect();
  try {
    await client.query('BEGIN');
    const removed=await client.query(
      'DELETE FROM vyavastha_asset_attachments WHERE id=$1 AND asset_id=$2 RETURNING file_id',
      [text(req.params.attachmentId,160),asset.id]
    );
    if (!removed.rowCount) throw notFound('Equipment asset attachment not found.');
    await client.query('DELETE FROM file_blobs WHERE id=$1',[removed.rows[0].file_id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  res.json({success:true});
});

const complaintView = (row) => ({
  ...row.payload,
  id: row.id,
  complaintId: row.complaint_id,
  department: row.department,
  status: row.status,
  priority: row.priority,
  assignedTo: row.assigned_employee_id,
  createdByEmployeeId: row.created_by_employee_id,
  version: Number(row.version),
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const purchaseView = (row) => ({
  ...row.payload,
  id: row.id,
  prNumber: row.pr_number,
  departmentId: row.department_id || '',
  department: row.department,
  status: row.status,
  requestedByEmployeeId: row.requested_by_employee_id,
  requestCategory: row.request_category,
  requestSource: row.request_source,
  version: Number(row.version),
  createdAt: row.created_at,
  updatedAt: row.updated_at
});
const purchaseRequestDepartmentChoices = (catalogs) => {
  const choices = [
    ...Object.keys(DEPARTMENT_ROLE_OPTIONS).map((name) => ({
      id: stableDepartmentId(name, catalogs.departments),
      name,
      active: true
    })),
    ...catalogs.departments
      .filter((entry) => entry.active !== false && !entry.deletedAt)
      .map((entry) => ({ id: entry.id, name: entry.name, active: true }))
  ];
  const distinct = new Map();
  for (const department of choices) {
    const key = normalizeDepartment(department.name).toLowerCase();
    if (key && !distinct.has(key)) distinct.set(key, department);
  }
  return [...distinct.values()].sort((a, b) => a.name.localeCompare(b.name));
};

router.get('/assets', async (req, res) => {
  if(!isAdmin(req)&&!isManager(req)&&!isStaff(req)) throw forbidden('Asset access is restricted to authorized ERP roles.');
  const alias = text(req.assetType || req.query.assetType).toLowerCase();
  if (alias && !['it','machinery','equipment'].includes(alias)) throw bad('A valid asset type filter is required.');
  const values = [];
  const filters = ['deleted_at IS NULL'];
  const addFilter = (sql, value) => {
    values.push(value);
    filters.push(sql.replace('?', `$${values.length}`));
  };
  if (alias) {
    addFilter('asset_type=?', alias);
  }
  if (!isAdmin(req) && isManager(req)) {
    addFilter('lower(department)=lower(?)', normalizeDepartment(req.user?.department));
  } else if (!isAdmin(req)) {
    if (!employeeId(req)) throw forbidden('An employee identity is required to view assigned assets.');
    addFilter('lower(assigned_employee_id)=lower(?)', employeeId(req));
  }
  const search = text(req.query.search, 240);
  if (search) addFilter(`lower(concat_ws(' ',asset_id,name,serial_number,model_number,machine_type,machine_category,machine_make,equipment_type,equipment_category,equipment_make,calibration_range,certificate_number,department,assigned_employee_name,location,description,payload::text)) LIKE '%'||lower(?)||'%'`, search);
  if (text(req.query.status)) addFilter('lower(status)=lower(?)', text(req.query.status, 50));
  if (alias === 'equipment' && text(req.query.equipmentType)) addFilter('lower(equipment_type)=lower(?)', text(req.query.equipmentType, 120));
  if (alias === 'equipment' && text(req.query.equipmentCategory)) addFilter('lower(equipment_category)=lower(?)', text(req.query.equipmentCategory, 120));
  if (text(req.query.machineType)) addFilter('lower(machine_type)=lower(?)', text(req.query.machineType, 120));
  if (text(req.query.department)) addFilter('lower(department)=lower(?)', normalizeDepartment(text(req.query.department, 120)));
  const result = await getPool().query(
    `SELECT * FROM vyavastha_assets WHERE ${filters.join(' AND ')} ORDER BY created_at DESC`,
    values
  );
  res.json({ records: result.rows.map((row) => row.asset_type === 'equipment' ? equipmentAssetView(row) : assetView(row)) });
});

router.get('/assets/:id', async (req, res) => {
  if(!isAdmin(req)&&!isManager(req)&&!isStaff(req)) throw forbidden('Asset access is restricted to authorized ERP roles.');
  const result = await getPool().query(
    'SELECT * FROM vyavastha_assets WHERE (id=$1 OR lower(asset_id)=lower($1)) AND deleted_at IS NULL LIMIT 1',
    [text(req.params.id, 120)]
  );
  if (!result.rowCount) throw notFound('Asset not found.');
  const row = result.rows[0];
  const expectedType = text(req.assetType || req.query.assetType).toLowerCase();
  if (expectedType && row.asset_type !== expectedType) throw notFound('Asset not found.');
  if (!isAdmin(req) && isManager(req) && !managerForDepartment(req, row.department)) throw forbidden('Managers may view only assets in their department.');
  if (!isAdmin(req) && !isManager(req) &&
      (!employeeId(req) || text(row.assigned_employee_id).toLowerCase() !== employeeId(req).toLowerCase())) {
    throw forbidden('You may only view assets assigned to your employee account.');
  }
  res.json({ record: row.asset_type === 'equipment' ? equipmentAssetView(row) : assetView(row) });
});

router.post('/assets', machineryUpload.single('file'), async (req, res) => {
  if (!isAdmin(req)) throw forbidden('Administrator access is required.');
  let data = req.body?.data || req.body;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { throw bad('Asset data must be valid JSON.'); }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('Asset data is required.');
  const type = text(req.assetType || data.assetType, 30).toLowerCase();
  if (!['it','machinery','equipment'].includes(type)) throw bad('A valid asset type is required.');
  if (type === 'equipment') {
    const form = await validateEquipmentAssetForm(data);
    if (req.file) validateMachineryFile(req.file);
    const id = `asset-${randomUUID()}`;
    const assetId = `EQ-${randomUUID().slice(0,8).toUpperCase()}`;
    const payload = {
      ...data,
      assetId,
      assetType: 'equipment',
      departmentId: form.departmentRecordId || data.departmentId || '',
      department: form.department,
      employeeId: form.employeeId,
      employeeName: form.employeeName,
      equipmentType: form.equipmentType,
      equipmentTypeId: form.equipmentTypeId || '',
      equipmentCategory: form.equipmentCategory,
      equipmentCategoryId: form.equipmentCategoryId || '',
      equipmentMake: form.equipmentMake,
      maintenanceFrequencyDays: form.maintenanceFrequencyDays,
      calibrationRange: form.calibrationRange,
      lastCalibratedOn: form.lastCalibratedOn || '',
      calibrationDueDate: form.calibrationDueDate || '',
      certificateNumber: form.certificateNumber,
      customFields: form.customFields,
      description: form.description
    };
    const client = await getPool().connect();
    let saved;
    try {
      await client.query('BEGIN');
      saved = await client.query(
        `INSERT INTO vyavastha_assets
         (id,asset_id,asset_type,name,status,department,assigned_employee_id,assigned_employee_name,location,
          next_maintenance_date,maintenance_frequency,payload,serial_number,model_number,purchase_cost,purchase_date,
          warranty_period_days,maintenance_frequency_days,description,custom_fields,department_record_id,
          assigned_employee_record_id,equipment_type,equipment_type_id,equipment_category,equipment_category_id,
          equipment_make,calibration_range,last_calibrated_on,calibration_due_date,certificate_number,created_by,updated_by)
         VALUES($1,$2,'equipment',$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,
          $20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$31) RETURNING *`,
        [id,assetId,form.name,form.status,form.department,form.employeeId,form.employeeName,form.location,
          form.nextMaintenanceDate,form.maintenanceFrequencyDays === null ? '' : String(form.maintenanceFrequencyDays),
          JSON.stringify(payload),form.serialNumber,form.modelNumber,form.purchaseCost,form.purchaseDate,
          form.warrantyPeriodDays,form.maintenanceFrequencyDays,form.description,JSON.stringify(form.customFields),
          form.departmentRecordId,form.employeeRecordId,form.equipmentType,form.equipmentTypeId,form.equipmentCategory,
          form.equipmentCategoryId,form.equipmentMake,form.calibrationRange,form.lastCalibratedOn,
          form.calibrationDueDate,form.certificateNumber,req.user.email]
      );
      if (req.file) await insertEquipmentAssetAttachment(client,id,req.file,req);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    await createVyNotification(req,form.department,'asset','Equipment asset created',`Equipment asset ${assetId} was created.`,assetId,'/vyavastha/equipment-assets');
    return res.status(201).json({record:equipmentAssetView(saved.rows[0])});
  }
  if (type === 'it') {
    const form = await validateITAssetForm(data);
    if (req.file) validateMachineryFile(req.file);
    const id = `asset-${randomUUID()}`;
    const assetId = `IT-${randomUUID().slice(0,8).toUpperCase()}`;
    const payload = {
      ...data,
      assetId,
      assetType: 'it',
      departmentId: form.departmentRecordId || data.departmentId || '',
      department: form.department,
      employeeId: form.employeeId,
      employeeName: form.employeeName,
      maintenanceFrequencyDays: form.maintenanceFrequencyDays,
      customFields: form.customFields,
      description: form.description
    };
    const client = await getPool().connect();
    let saved;
    try {
      await client.query('BEGIN');
      saved = await client.query(
        `INSERT INTO vyavastha_assets
         (id,asset_id,asset_type,name,status,department,assigned_employee_id,assigned_employee_name,location,
          next_maintenance_date,maintenance_frequency,payload,serial_number,model_number,purchase_cost,purchase_date,
          warranty_period_days,maintenance_frequency_days,description,custom_fields,department_record_id,
          assigned_employee_record_id,created_by,updated_by)
         VALUES($1,$2,'it',$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22,$22)
         RETURNING *`,
        [id,assetId,form.name,form.status,form.department,form.employeeId,form.employeeName,form.location,
          form.nextMaintenanceDate,form.maintenanceFrequencyDays === null ? '' : String(form.maintenanceFrequencyDays),
          JSON.stringify(payload),form.serialNumber,form.modelNumber,form.purchaseCost,form.purchaseDate,
          form.warrantyPeriodDays,form.maintenanceFrequencyDays,form.description,JSON.stringify(form.customFields),
          form.departmentRecordId,form.employeeRecordId,req.user.email]
      );
      if (req.file) await insertITAssetAttachment(client,id,req.file,req);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    await createVyNotification(req,form.department,'asset','IT asset created',`IT asset ${assetId} was created.` ,assetId,'/vyavastha/it-assets');
    return res.status(201).json({record:assetView(saved.rows[0])});
  }
  if (req.file) throw bad('Attachments are supported only for IT and equipment assets through their asset forms.');
  if (type === 'machinery') {
    const form = await validateMachineryForm(data);
    const id = text(data.id) || `asset-${randomUUID()}`;
    const assetId = text(data.assetId).toUpperCase() || `MC-${randomUUID().slice(0,8).toUpperCase()}`;
    const payload = {
      ...data,
      assetId,
      assetType: type,
      employeeId: form.employeeId,
      employeeName: form.employeeName,
      customFields: form.customFields,
      description: form.description
    };
    const saved = await getPool().query(
      `INSERT INTO vyavastha_assets
       (id,asset_id,asset_type,name,status,department,assigned_employee_id,assigned_employee_name,location,
        next_maintenance_date,maintenance_frequency,payload,serial_number,model_number,machine_type,machine_type_id,
        machine_category,machine_category_id,machine_make,purchase_cost,purchase_date,warranty_period_days,
        maintenance_frequency_days,description,custom_fields,department_record_id,assigned_employee_record_id,created_by,updated_by)
       VALUES($1,$2,'machinery',$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb,$25,$26,$27,$27)
       RETURNING *`,
      [id,assetId,form.name,form.status,form.department,form.employeeId,form.employeeName,form.location,
        form.nextMaintenanceDate,form.maintenanceFrequencyDays == null ? '' : String(form.maintenanceFrequencyDays),
        JSON.stringify(payload),form.serialNumber,form.modelNumber,form.machineType,form.machineTypeId,form.machineCategory,
        form.machineCategoryId,form.machineMake,form.purchaseCost,form.purchaseDate,form.warrantyPeriodDays,
        form.maintenanceFrequencyDays,form.description,JSON.stringify(form.customFields),form.departmentRecordId,
        form.employeeRecordId,req.user.email]
    );
    await createVyNotification(req, form.department, 'asset','Machinery asset created',`Machinery asset ${assetId} was created.`,assetId,'/vyavastha/assets/machinery');
    return res.status(201).json({ record: assetView(saved.rows[0]) });
  }
  const name = text(data.name || data.assetName, 240);
  if (!name) throw bad('Asset name is required.');
  const id = text(data.id) || `asset-${randomUUID()}`;
  const assetId = text(data.assetId).toUpperCase() || `${type === 'it' ? 'IT' : type === 'machinery' ? 'MC' : 'EQ'}-${randomUUID().slice(0,8).toUpperCase()}`;
  const saved = await getPool().query(
    `INSERT INTO vyavastha_assets(id,asset_id,asset_type,name,status,department,assigned_employee_id,assigned_employee_name,location,next_maintenance_date,last_maintenance_date,maintenance_frequency,payload,created_by,updated_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$14) RETURNING *`,
    [id,assetId,type,name,text(data.status || 'Active',50),normalizeDepartment(data.department),text(data.employeeId),text(data.employeeName),
      text(data.location),data.nextMaintenanceDate || null,data.lastMaintenanceDate || null,text(data.maintenanceFrequency),
      JSON.stringify(data),req.user.email]
  );
  await createVyNotification(req, data.department, 'asset','Asset created',`Asset ${assetId} was created.`,assetId,'/vyavastha/assets');
  res.status(201).json({ record: assetView(saved.rows[0]) });
});

router.put('/assets/:id', machineryUpload.single('file'), async (req, res) => {
  const current = await getPool().query('SELECT * FROM vyavastha_assets WHERE (id=$1 OR lower(asset_id)=lower($1)) AND deleted_at IS NULL LIMIT 1', [text(req.params.id,120)]);
  if (!current.rowCount) throw notFound('Asset not found.');
  const row = current.rows[0];
  const expectedType = text(req.assetType || req.query.assetType).toLowerCase();
  if (expectedType && row.asset_type !== expectedType) throw notFound('Asset not found.');
  if (row.asset_type === 'equipment') {
    if (!isAdmin(req) && !(isManager(req) && managerForDepartment(req,row.department))) {
      throw forbidden('Only administrators or managers in the equipment asset department may edit equipment assets.');
    }
    let data = req.body?.data || req.body;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { throw bad('Asset data must be valid JSON.'); }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('Asset data is required.');
    const form = await validateEquipmentAssetForm(data,row);
    if (!isAdmin(req) && normalizeDepartment(form.department) !== normalizeDepartment(row.department)) {
      throw forbidden('Managers may not transfer equipment assets to another department.');
    }
    const removeAttachment = data.removeAttachment === true || String(data.removeAttachment).toLowerCase() === 'true';
    if (req.file && removeAttachment) throw bad('Choose either a replacement attachment or remove the current attachment.');
    if (req.file) validateMachineryFile(req.file);
    const payload = {
      ...row.payload,
      ...data,
      assetId: row.asset_id,
      assetType: 'equipment',
      departmentId: form.departmentRecordId || data.departmentId || '',
      department: form.department,
      employeeId: form.employeeId,
      employeeName: form.employeeName,
      equipmentType: form.equipmentType,
      equipmentTypeId: form.equipmentTypeId || '',
      equipmentCategory: form.equipmentCategory,
      equipmentCategoryId: form.equipmentCategoryId || '',
      equipmentMake: form.equipmentMake,
      maintenanceFrequencyDays: form.maintenanceFrequencyDays,
      calibrationRange: form.calibrationRange,
      lastCalibratedOn: form.lastCalibratedOn || '',
      calibrationDueDate: form.calibrationDueDate || '',
      certificateNumber: form.certificateNumber,
      customFields: form.customFields,
      description: form.description
    };
    const client = await getPool().connect();
    let saved;
    try {
      await client.query('BEGIN');
      saved = await client.query(
        `UPDATE vyavastha_assets SET name=$2,status=$3,department=$4,assigned_employee_id=$5,
         assigned_employee_name=$6,location=$7,next_maintenance_date=$8,
         maintenance_frequency=$9,serial_number=$10,model_number=$11,purchase_cost=$12,
         purchase_date=$13,warranty_period_days=$14,maintenance_frequency_days=$15,
         description=$16,custom_fields=$17::jsonb,department_record_id=$18,
         assigned_employee_record_id=$19,equipment_type=$20,equipment_type_id=$21,
         equipment_category=$22,equipment_category_id=$23,equipment_make=$24,
         calibration_range=$25,last_calibrated_on=$26,calibration_due_date=$27,
         certificate_number=$28,payload=$29::jsonb,version=version+1,updated_by=$30,
         updated_at=now() WHERE id=$1 RETURNING *`,
        [row.id,form.name,form.status,form.department,form.employeeId,form.employeeName,form.location,
          form.nextMaintenanceDate,form.maintenanceFrequencyDays === null ? '' : String(form.maintenanceFrequencyDays),
          form.serialNumber,form.modelNumber,form.purchaseCost,form.purchaseDate,form.warrantyPeriodDays,
          form.maintenanceFrequencyDays,form.description,JSON.stringify(form.customFields),form.departmentRecordId,
          form.employeeRecordId,form.equipmentType,form.equipmentTypeId,form.equipmentCategory,
          form.equipmentCategoryId,form.equipmentMake,form.calibrationRange,form.lastCalibratedOn,
          form.calibrationDueDate,form.certificateNumber,JSON.stringify(payload),req.user.email]
      );
      if (req.file || removeAttachment) {
        const removed=await client.query(
          'DELETE FROM vyavastha_asset_attachments WHERE asset_id=$1 RETURNING file_id',[row.id]
        );
        if (removed.rowCount) await client.query('DELETE FROM file_blobs WHERE id=ANY($1::text[])',[removed.rows.map((item)=>item.file_id)]);
      }
      if (req.file) await insertEquipmentAssetAttachment(client,row.id,req.file,req);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    return res.json({record:equipmentAssetView(saved.rows[0])});
  }
  if (row.asset_type === 'it') {
    if (!isAdmin(req) && !(isManager(req) && managerForDepartment(req,row.department))) {
      throw forbidden('Only administrators or managers in the IT asset department may edit IT assets.');
    }
    let data = req.body?.data || req.body;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { throw bad('Asset data must be valid JSON.'); }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('Asset data is required.');
    const form = await validateITAssetForm(data,row);
    if (!isAdmin(req) && normalizeDepartment(form.department) !== normalizeDepartment(row.department)) {
      throw forbidden('Managers may not transfer IT assets to another department.');
    }
    const removeAttachment = data.removeAttachment === true || String(data.removeAttachment).toLowerCase() === 'true';
    if (req.file && removeAttachment) throw bad('Choose either a replacement attachment or remove the current attachment.');
    if (req.file) validateMachineryFile(req.file);
    const payload = {
      ...row.payload,
      ...data,
      assetId: row.asset_id,
      assetType: 'it',
      departmentId: form.departmentRecordId || data.departmentId || '',
      department: form.department,
      employeeId: form.employeeId,
      employeeName: form.employeeName,
      maintenanceFrequencyDays: form.maintenanceFrequencyDays,
      customFields: form.customFields,
      description: form.description
    };
    const client = await getPool().connect();
    let saved;
    try {
      await client.query('BEGIN');
      saved = await client.query(
        `UPDATE vyavastha_assets SET name=$2,status=$3,department=$4,assigned_employee_id=$5,
         assigned_employee_name=$6,location=$7,next_maintenance_date=$8,
         maintenance_frequency=$9,serial_number=$10,model_number=$11,purchase_cost=$12,
         purchase_date=$13,warranty_period_days=$14,maintenance_frequency_days=$15,
         description=$16,custom_fields=$17::jsonb,department_record_id=$18,
         assigned_employee_record_id=$19,payload=$20::jsonb,version=version+1,
         updated_by=$21,updated_at=now() WHERE id=$1 RETURNING *`,
        [row.id,form.name,form.status,form.department,form.employeeId,form.employeeName,form.location,
          form.nextMaintenanceDate,form.maintenanceFrequencyDays === null ? '' : String(form.maintenanceFrequencyDays),
          form.serialNumber,form.modelNumber,form.purchaseCost,form.purchaseDate,form.warrantyPeriodDays,
          form.maintenanceFrequencyDays,form.description,JSON.stringify(form.customFields),form.departmentRecordId,
          form.employeeRecordId,JSON.stringify(payload),req.user.email]
      );
      if (req.file || removeAttachment) {
        const removed = await client.query(
          `DELETE FROM vyavastha_asset_attachments WHERE asset_id=$1 RETURNING file_id`,
          [row.id]
        );
        if (removed.rowCount) {
          await client.query('DELETE FROM file_blobs WHERE id=ANY($1::text[])', [removed.rows.map((item) => item.file_id)]);
        }
      }
      if (req.file) await insertITAssetAttachment(client,row.id,req.file,req);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    return res.json({record:assetView(saved.rows[0])});
  }
  if (req.file) throw bad('Attachments are supported only for IT assets through their asset form.');
  if (row.asset_type === 'machinery') {
    if (!isAdmin(req) && !isManager(req)) throw forbidden('Only administrators or department managers may edit machinery assets.');
    if (!isAdmin(req) && !managerForDepartment(req, row.department)) throw forbidden('Managers may update only machinery assets in their department.');
    const data = req.body?.data || req.body;
    const form = await validateMachineryForm(data, row);
    if (!isAdmin(req) && normalizeDepartment(form.department) !== normalizeDepartment(row.department)) {
      throw forbidden('Managers may not transfer machinery assets to another department.');
    }
    const payload = {
      ...row.payload,
      ...data,
      assetId: row.asset_id,
      assetType: 'machinery',
      employeeId: form.employeeId,
      employeeName: form.employeeName,
      customFields: form.customFields,
      description: form.description
    };
    const saved = await getPool().query(
      `UPDATE vyavastha_assets SET name=$2,status=$3,department=$4,assigned_employee_id=$5,assigned_employee_name=$6,
       location=$7,next_maintenance_date=$8,maintenance_frequency=$9,serial_number=$10,model_number=$11,
       machine_type=$12,machine_type_id=$13,machine_category=$14,machine_category_id=$15,machine_make=$16,
       purchase_cost=$17,purchase_date=$18,warranty_period_days=$19,maintenance_frequency_days=$20,
       description=$21,custom_fields=$22::jsonb,department_record_id=$23,assigned_employee_record_id=$24,
       payload=$25::jsonb,version=version+1,updated_by=$26,updated_at=now()
       WHERE id=$1 RETURNING *`,
      [row.id,form.name,form.status,form.department,form.employeeId,form.employeeName,form.location,
        form.nextMaintenanceDate,form.maintenanceFrequencyDays == null ? '' : String(form.maintenanceFrequencyDays),
        form.serialNumber,form.modelNumber,form.machineType,form.machineTypeId,form.machineCategory,
        form.machineCategoryId,form.machineMake,form.purchaseCost,form.purchaseDate,form.warrantyPeriodDays,
        form.maintenanceFrequencyDays,form.description,JSON.stringify(form.customFields),form.departmentRecordId,
        form.employeeRecordId,JSON.stringify(payload),req.user.email]
    );
    return res.json({ record: assetView(saved.rows[0]) });
  }
  const ownAsset = Boolean(employeeId(req) && text(row.assigned_employee_id).toLowerCase() === employeeId(req).toLowerCase());
  if (!isAdmin(req) && !isManager(req) && !ownAsset) throw forbidden('Only assigned employees may update their asset.');
  if (!isAdmin(req) && isManager(req) && normalizeDepartment(row.department) !== normalizeDepartment(req.user?.department)) throw forbidden('Managers may update only their department assets.');
  const data = req.body?.data || req.body;
  const name = text(data.name ?? row.name, 240);
  const status = text(data.status ?? row.status, 50);
  if (!isAdmin(req) && (data.employeeId !== undefined || data.department !== undefined || data.assetId !== undefined)) throw forbidden('Employees may not change asset assignment or identity.');
  const nextDate = data.nextMaintenanceDate === undefined ? row.next_maintenance_date : (data.nextMaintenanceDate || null);
  const lastDate = data.lastMaintenanceDate === undefined ? row.last_maintenance_date : (data.lastMaintenanceDate || null);
  const saved = await getPool().query(
    `UPDATE vyavastha_assets SET name=$2,status=$3,next_maintenance_date=$4,last_maintenance_date=$5,
     maintenance_frequency=$6,payload=$7::jsonb,version=version+1,updated_by=$8,updated_at=now()
     WHERE id=$1 RETURNING *`,
    [row.id,name,status,nextDate,lastDate,text(data.maintenanceFrequency ?? row.maintenance_frequency),JSON.stringify({...row.payload,...data,assetId:row.asset_id,assetType:row.asset_type}),req.user.email]
  );
  res.json({ record: assetView(saved.rows[0]) });
});

router.delete('/assets/:id', requireAdmin, async (req, res) => {
  const reason = text(req.body?.reason,1000);
  if (!reason) throw bad('A deletion reason is required.');
  const expectedType = text(req.assetType || req.query.assetType).toLowerCase();
  if (expectedType) {
    const current = await getPool().query(
      'SELECT asset_type FROM vyavastha_assets WHERE (id=$1 OR lower(asset_id)=lower($1)) AND deleted_at IS NULL LIMIT 1',
      [text(req.params.id,120)]
    );
    if (!current.rowCount || current.rows[0].asset_type !== expectedType) throw notFound('Asset not found.');
  }
  const saved = await getPool().query(
    `UPDATE vyavastha_assets SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_at=now()
     WHERE (id=$1 OR lower(asset_id)=lower($1)) AND deleted_at IS NULL RETURNING *`,
    [text(req.params.id,120),req.user.email,reason]
  );
  if (!saved.rowCount) throw notFound('Asset not found.');
  res.json({ record: assetView(saved.rows[0]) });
});

router.post('/assets/:id/maintenance', async (req, res) => {
  const current = await getPool().query('SELECT * FROM vyavastha_assets WHERE (id=$1 OR lower(asset_id)=lower($1)) AND deleted_at IS NULL LIMIT 1', [text(req.params.id,120)]);
  if (!current.rowCount) throw notFound('Asset not found.');
  const row = current.rows[0];
  if (!isAdmin(req) && isManager(req) && !managerForDepartment(req, row.department)) throw forbidden('Managers may maintain only assets in their department.');
  if (!isAdmin(req) && !isManager(req) &&
      (!employeeId(req) || text(row.assigned_employee_id).toLowerCase() !== employeeId(req).toLowerCase())) {
    throw forbidden('This maintenance action is restricted to assigned employees, managers and administrators.');
  }
  const payload = req.body || {};
  const saved = await getPool().query(
    `UPDATE vyavastha_assets SET status=$2,last_maintenance_date=$3,next_maintenance_date=$4,
     maintenance_frequency=$5,payload=$6::jsonb,version=version+1,updated_by=$7,updated_at=now()
     WHERE id=$1 RETURNING *`,
    [row.id,text(payload.status || 'Active',50),payload.lastMaintenanceDate || new Date().toISOString().slice(0,10),
      payload.nextMaintenanceDate || row.next_maintenance_date,text(payload.maintenanceFrequency ?? row.maintenance_frequency),
      JSON.stringify({...row.payload,...payload,maintenanceNotes:text(payload.notes || payload.maintenanceNotes)}),req.user.email]
  );
  res.json({ record: assetView(saved.rows[0]) });
});

router.get('/complaints', async (req, res) => {
  if(!isAdmin(req)&&!isManager(req)&&!isStaff(req)) throw forbidden('Complaint access is restricted to authorized ERP roles.');
  const values = [];
  const filters = ['deleted_at IS NULL'];
  const addFilter = (sql, value) => {
    values.push(value);
    filters.push(sql.replace('?', `$${values.length}`));
  };
  if (!isAdmin(req)) {
    const ownId = employeeId(req);
    if (ownId) {
      if (isManager(req)) {
        values.push(normalizeDepartment(req.user?.department));
        values.push(ownId);
        filters.push(`(lower(department)=lower($${values.length - 1}) OR created_by_employee_id=$${values.length} OR assigned_employee_id=$${values.length})`);
      } else {
        values.push(ownId);
        filters.push(`(created_by_employee_id=$${values.length} OR assigned_employee_id=$${values.length})`);
      }
    }
  }
  const search = text(req.query.search, 240);
  if (search) addFilter(`lower(concat_ws(' ',complaint_id,customer_name,customer,part_name,drawing_number,invoice_number,department,status,priority,details_of_complaint,payload::text)) LIKE '%'||lower(?)||'%'`, search);
  if (text(req.query.status,50)) addFilter('lower(status)=lower(?)', text(req.query.status,50));
  if (text(req.query.priority,20)) addFilter('lower(priority)=lower(?)', text(req.query.priority,20));
  const result = await getPool().query(`SELECT * FROM vyavastha_complaints WHERE ${filters.join(' AND ')} ORDER BY created_at DESC`, values);
  res.json({ records: result.rows.map(complaintView) });
});

router.get('/complaints/master-data', async (req, res) => {
  if(!isAdmin(req)&&!isManager(req)&&!isStaff(req)) throw forbidden('Complaint master data is restricted to authorized ERP roles.');
  const [customerResult, catalogs, employeeResult] = await Promise.all([
    getPool().query(`SELECT id,company_name,customer_code,contact_person,status FROM customers WHERE deleted_at IS NULL AND lower(status)='active' ORDER BY company_name,id`),
    readDepartmentRoleCatalogs(),
    getPool().query(`SELECT id,employee_id,name,department,department_assignments,active,deleted_at FROM employees WHERE deleted_at IS NULL AND active=true ORDER BY name,employee_id`)
  ]);
  res.json({
    customers: customerResult.rows.map((row) => ({ id: row.id, name: row.company_name, code: row.customer_code, contactPerson: row.contact_person })),
    departments: purchaseRequestDepartmentChoices(catalogs),
    employees: employeeResult.rows
      .filter((row) => isAdmin(req) || isManager(req) || text(row.employee_id).toLowerCase() === employeeId(req).toLowerCase())
      .map((row) => ({ id: row.id, employeeId: row.employee_id, name: row.name, department: row.department,
        departments: Array.isArray(row.department_assignments) ? row.department_assignments.map((entry) => entry.department).filter(Boolean) : [row.department].filter(Boolean) }))
  });
});

router.post('/complaints', complaintUpload.fields([
  { name: 'customerAttachment', maxCount: 1 },
  { name: 'drawingAttachment', maxCount: 1 }
]), async (req, res) => {
  if(!isAdmin(req)&&!isManager(req)&&!isStaff(req)) throw forbidden('Complaint creation is restricted to authorized ERP roles.');
  let data = req.body?.data || req.body;
  if (typeof data === 'string') data = JSON.parse(data);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('Complaint data is required.');
  const customerId = text(data.customerId,160);
  if (!customerId) throw bad('Customer is required.');
  const customer = await getPool().query(`SELECT id,company_name,customer_code FROM customers WHERE id=$1 AND deleted_at IS NULL AND lower(status)='active' LIMIT 1`, [customerId]);
  if (!customer.rowCount) throw bad('Select an active customer from Customer Master.');
  const catalogs = await readDepartmentRoleCatalogs();
  const departmentId = text(data.departmentId,160);
  const departmentChoice = purchaseRequestDepartmentChoices(catalogs).find((entry) => entry.id === departmentId);
  if (!departmentChoice) throw bad('Department is required.');
  const partName = text(data.partName,240);
  const complaintDetails = text(data.detailsOfComplaint || data.details,4000);
  if (!partName) throw bad('Part name is required.');
  if (!complaintDetails) throw bad('Complaint details are required.');
  const date = text(data.date || data.complaintDate,20);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad('Date is required.');
  const lotQuantity = data.lotQuantity === '' || data.lotQuantity === undefined ? null : Number(data.lotQuantity);
  const rejectedQuantity = data.rejectedQuantity === '' || data.rejectedQuantity === undefined ? null : Number(data.rejectedQuantity);
  if (lotQuantity !== null && (!Number.isInteger(lotQuantity) || lotQuantity < 0)) throw bad('Lot quantity must be a whole number that is not negative.');
  if (rejectedQuantity !== null && (!Number.isInteger(rejectedQuantity) || rejectedQuantity < 0)) throw bad('Rejected quantity must be a whole number that is not negative.');
  if (lotQuantity !== null && rejectedQuantity !== null && rejectedQuantity > lotQuantity) throw bad('Rejected quantity cannot exceed lot quantity.');
  const customFields = data.customFields === undefined ? [] : data.customFields;
  if (!Array.isArray(customFields) || customFields.length > 100 || customFields.some((field) => !field || !text(field.name,120))) throw bad('Additional fields must have a field name.');
  for (const file of [...(req.files?.customerAttachment || []), ...(req.files?.drawingAttachment || [])]) validateMachineryFile(file);
  const createToken = text(req.body?.createToken || data.createToken || `create-${randomUUID()}`,120);
  const complaintId = text(data.complaintId).toUpperCase() || `CMP-${randomUUID().slice(0,8).toUpperCase()}`;
  const department = normalizeDepartment(departmentChoice.name);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const replay = await client.query(`SELECT * FROM vyavastha_complaints WHERE create_token=$1 AND deleted_at IS NULL LIMIT 1`, [createToken]);
    if (replay.rowCount) {
      await client.query('COMMIT');
      return res.json({ record: complaintView(replay.rows[0]), idempotentReplay: true });
    }
    const payload = {
      ...data,
      date, complaintDate: date, customerId, customer: customer.rows[0].company_name,
      customerName: customer.rows[0].company_name, partName, detailsOfComplaint: complaintDetails,
      departmentId: departmentChoice.id, department, lotQuantity, rejectedQuantity,
      customFields
    };
    const id = `complaint-${randomUUID()}`;
    const saved = await client.query(
      `INSERT INTO vyavastha_complaints
       (id,complaint_id,customer,customer_id,customer_name,part_name,drawing_number,invoice_number,invoice_date,
        complaint_date,lot_quantity,rejected_quantity,details_of_complaint,department,department_id,status,priority,
        assigned_employee_id,created_by_employee_id,payload,create_token,created_by,updated_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21,$22,$22) RETURNING *`,
      [id,complaintId,customer.rows[0].company_name,customerId,customer.rows[0].company_name,partName,
       text(data.drawingNumber,120),text(data.invoiceNumber,120),data.invoiceDate || null,date,lotQuantity,rejectedQuantity,
       complaintDetails,department,departmentChoice.id,text(data.status || 'Open',50),text(data.priority || 'Medium',20),
       text(data.assignedTo || ''),employeeId(req) || req.user?.id,JSON.stringify(payload),createToken,req.user.email]
    );
    for (const field of customFields) {
      await client.query(
        `INSERT INTO vyavastha_complaint_custom_fields(id,complaint_id,field_name,field_value)
         VALUES($1,$2,$3,$4)`,
        [`vcf-${randomUUID()}`,id,text(field.name,120),text(field.value,4000)]
      );
    }
    for (const [attachmentType, files] of [['customer',req.files?.customerAttachment || []],['drawing',req.files?.drawingAttachment || []]]) {
      for (const file of files) {
        const mimeType = validateMachineryFile(file);
        const fileName = String(file.originalname || 'attachment').replace(/[\\/\0-\x1f]/g,'_').slice(0,300);
        const fileId = `vc-file-${randomUUID()}`;
        const attachmentId = `vc-att-${randomUUID()}`;
        const checksum = createHash('sha256').update(file.buffer).digest('hex');
        await client.query(
          `INSERT INTO file_blobs(id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by)
           VALUES($1,$2,$3,$4,'vyavastha-complaint',$5::jsonb,$6,$7,$8)`,
          [fileId,fileName,mimeType,file.size,JSON.stringify({ complaintId:id,attachmentType }),file.buffer,checksum,req.user.email]
        );
        await client.query(
          `INSERT INTO vyavastha_complaint_attachments(id,complaint_id,file_id,attachment_type,uploaded_by)
           VALUES($1,$2,$3,$4,$5)`,
          [attachmentId,id,fileId,attachmentType,req.user.email]
        );
      }
    }
    await client.query('COMMIT');
    await createVyNotification(req, department, 'complaint','Complaint created',`Complaint ${complaintId} was created.`,complaintId,'/vyavastha/complaints');
    res.status(201).json({ record: complaintView(saved.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
});

router.get('/complaints/:id', async (req, res) => {
  const result = await getPool().query('SELECT * FROM vyavastha_complaints WHERE (id=$1 OR lower(complaint_id)=lower($1)) AND deleted_at IS NULL LIMIT 1',[text(req.params.id,120)]);
  if (!result.rowCount) throw notFound('Complaint not found.');
  const row=result.rows[0];
  if (!complaintCanAccess(req, row)) throw forbidden('Complaint access is restricted to the creator, assignee or department manager.');
  const [fields,attachments] = await Promise.all([
    getPool().query(`SELECT * FROM vyavastha_complaint_custom_fields WHERE complaint_id=$1 ORDER BY created_at,id`,[row.id]),
    getPool().query(`SELECT attachment.id,file.id AS file_id,file.file_name,file.mime_type,file.size_bytes,file.created_at,attachment.attachment_type
      FROM vyavastha_complaint_attachments attachment JOIN file_blobs file ON file.id=attachment.file_id
      WHERE attachment.complaint_id=$1 ORDER BY attachment.created_at`,[row.id])
  ]);
  res.json({record:{
    ...complaintView(row),
    customFields:fields.rows.map((field)=>({id:field.id,name:field.field_name,value:field.field_value})),
    attachments:attachments.rows.map((file)=>({
      id:file.id,fileId:file.file_id,fileName:file.file_name,mimeType:file.mime_type,
      sizeBytes:Number(file.size_bytes),createdAt:file.created_at,attachmentType:file.attachment_type
    }))
  }});
});

router.put('/complaints/:id', async (req,res)=>{
  const current=await getPool().query('SELECT * FROM vyavastha_complaints WHERE (id=$1 OR lower(complaint_id)=lower($1)) AND deleted_at IS NULL LIMIT 1',[text(req.params.id,120)]);
  if(!current.rowCount) throw notFound('Complaint not found.');
  const row=current.rows[0];
  if (!complaintCanAccess(req, row)) throw forbidden('Complaint update access is restricted.');
  const data=req.body?.data||req.body;
  const keys = Object.keys(data);
  const staffFields = ['rootCause','rootCauseAnalysis','correctiveAction','preventiveAction','remarks'];
  const identity = employeeId(req);
  const isAssignedStaff = Boolean(identity && text(row.assigned_employee_id).toLowerCase() === identity.toLowerCase());
  if (!isAdmin(req) && !isManager(req)) {
    const hasStaffField = keys.some((key) => staffFields.includes(key));
    const hasUnauthorizedField = keys.some((key) => !staffFields.includes(key) && !['comment','comments','updatedFields'].includes(key));
    if (!isAssignedStaff || !hasStaffField || hasUnauthorizedField) {
      throw forbidden('Only assigned staff may update staff-only fields. Administrative fields require administrator or manager access.');
    }
  }
  if (keys.includes('lotQuantity') || keys.includes('rejectedQuantity')) {
    const lot = keys.includes('lotQuantity') ? Number(data.lotQuantity) : Number(row.lot_quantity);
    const rejected = keys.includes('rejectedQuantity') ? Number(data.rejectedQuantity) : Number(row.rejected_quantity);
    if ((Number.isFinite(lot) && (!Number.isInteger(lot) || lot < 0)) || (Number.isFinite(rejected) && (!Number.isInteger(rejected) || rejected < 0))) throw bad('Quantities must be whole numbers that are not negative.');
    if (Number.isFinite(lot) && Number.isFinite(rejected) && rejected > lot) throw bad('Rejected quantity cannot exceed lot quantity.');
  }
  const next = {...row.payload,...data};
  const saved=await getPool().query(
    `UPDATE vyavastha_complaints SET
       customer=$2,customer_id=$3,customer_name=$4,part_name=$5,drawing_number=$6,invoice_number=$7,
       invoice_date=$8,complaint_date=$9,lot_quantity=$10,rejected_quantity=$11,
       details_of_complaint=$12,department=$13,department_id=$14,status=$15,priority=$16,
       assigned_employee_id=$17,payload=$18::jsonb,version=version+1,updated_by=$19,updated_at=now()
     WHERE id=$1 RETURNING *`,
    [row.id,next.customerName||next.customer||row.customer||'',text(next.customerId||row.customer_id,160),
      next.customerName||next.customer||row.customer_name||'',text(next.partName||row.part_name,240),
      text(next.drawingNumber||row.drawing_number,120),text(next.invoiceNumber||row.invoice_number,120),
      next.invoiceDate||row.invoice_date||null,next.date||next.complaintDate||row.complaint_date||null,
      next.lotQuantity===undefined||next.lotQuantity===null||next.lotQuantity===''?row.lot_quantity:Number(next.lotQuantity),
      next.rejectedQuantity===undefined||next.rejectedQuantity===null||next.rejectedQuantity===''?row.rejected_quantity:Number(next.rejectedQuantity),
      text(next.detailsOfComplaint||next.details||row.details_of_complaint,4000),
      normalizeDepartment(data.department||row.department),text(next.departmentId||row.department_id,160),
      text(data.status||row.status,50),text(data.priority||row.priority,20),
      text(data.assignedTo||row.assigned_employee_id),JSON.stringify(next),req.user.email]
  );
  if (Array.isArray(data.customFields) && (isAdmin(req)||isManager(req))) {
    await getPool().query(`DELETE FROM vyavastha_complaint_custom_fields WHERE complaint_id=$1`,[row.id]);
    for (const field of data.customFields) {
      if (!text(field.name,120)) throw bad('Additional field names are required.');
      await getPool().query(`INSERT INTO vyavastha_complaint_custom_fields(id,complaint_id,field_name,field_value) VALUES($1,$2,$3,$4)`,
        [`vcf-${randomUUID()}`,row.id,text(field.name,120),text(field.value,4000)]);
    }
  }
  res.json({record:complaintView(saved.rows[0])});
});

router.delete('/complaints/:id', requireAdmin, async(req,res)=>{
  const reason=text(req.body?.reason,1000); if(!reason) throw bad('A deletion reason is required.');
  const saved=await getPool().query(`UPDATE vyavastha_complaints SET deleted_at=now(),deleted_by=$2,delete_reason=$3,version=version+1,updated_at=now() WHERE (id=$1 OR lower(complaint_id)=lower($1)) AND deleted_at IS NULL RETURNING *`,[text(req.params.id,120),req.user.email,reason]);
  if(!saved.rowCount) throw notFound('Complaint not found.');
  res.json({record:complaintView(saved.rows[0])});
});

router.get('/complaints/:id/attachments/:attachmentId/content', async(req,res)=>{
  const current=await getPool().query(`SELECT * FROM vyavastha_complaints WHERE (id=$1 OR lower(complaint_id)=lower($1)) AND deleted_at IS NULL LIMIT 1`,[text(req.params.id,120)]);
  if(!current.rowCount) throw notFound('Complaint not found.');
  const row=current.rows[0];
  if(!complaintCanAccess(req,row)) throw forbidden('Complaint attachment access is restricted.');
  const result=await getPool().query(`SELECT file.* FROM vyavastha_complaint_attachments attachment
    JOIN file_blobs file ON file.id=attachment.file_id
    WHERE attachment.id=$1 AND attachment.complaint_id=$2`,
    [text(req.params.attachmentId,160),row.id]);
  if(!result.rowCount) throw notFound('Complaint attachment not found.');
  const file=result.rows[0];
  const name=String(file.file_name||'attachment').replace(/[\r\n"]/g,'_');
  res.set({
    'Content-Type':file.mime_type,'Content-Length':String(file.size_bytes),
    'Content-Disposition':`${/^(application\/pdf|image\/)/i.test(file.mime_type)?'inline':'attachment'}; filename="${name}"`,
    'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'
  });
  res.send(file.content);
});

router.get('/complaints/:id/comments', async(req,res)=>{
  const result=await getPool().query(`SELECT * FROM vyavastha_complaints WHERE (id=$1 OR lower(complaint_id)=lower($1)) AND deleted_at IS NULL LIMIT 1`,[text(req.params.id,120)]);
  if(!result.rowCount) throw notFound('Complaint not found.');
  const row=result.rows[0];
  if(!complaintCanAccess(req,row)) throw forbidden('Complaint comment access is restricted.');
  const comments=row.payload?.comments||[];
  res.json({records:comments});
});

router.post('/complaints/:id/comments', async(req,res)=>{
  const textComment=text(req.body?.comment,2000); if(!textComment) throw bad('Comment text is required.');
  const current=await getPool().query(`SELECT * FROM vyavastha_complaints WHERE (id=$1 OR lower(complaint_id)=lower($1)) AND deleted_at IS NULL LIMIT 1`,[text(req.params.id,120)]);
  if(!current.rowCount) throw notFound('Complaint not found.');
  const row=current.rows[0];
  if(!complaintCanAccess(req,row)) throw forbidden('Complaint comment access is restricted.');
  const payload={...row.payload,comments:[...(row.payload?.comments||[]),{id:`comment-${randomUUID()}`,comment:textComment,author:req.user.name||req.user.email,authorEmployeeId:employeeId(req),createdAt:new Date().toISOString()}]};
  await getPool().query(`UPDATE vyavastha_complaints SET payload=$2::jsonb,version=version+1,updated_by=$3,updated_at=now() WHERE id=$1`,[row.id,JSON.stringify(payload),req.user.email]);
  res.status(201).json({record:payload.comments[payload.comments.length-1]});
});

router.get('/purchase-requests', async(req,res)=>{
  if(!isAdmin(req)&&!isManager(req)&&!isStaff(req)) throw forbidden('Purchase Request access is restricted to authorized ERP roles.');
  if(req.query.forConsumablesInward==='true'){
    const result=await getPool().query(`SELECT r.id,r.pr_number,r.department,r.vendor_id,r.vendor_name,r.status,r.request_category,r.payload,COALESCE(r.payload->>'indentNumber',r.payload->'indentNumbers'->>0,'') indent_number,COALESCE(jsonb_agg(jsonb_build_object('id',i.id,'partNumber',i.part_number,'materialName',i.material_name,'material',i.material_name,'description',i.description,'unit',i.unit,'unitPrice',i.unit_price,'approvedQty',COALESCE(NULLIF(i.payload->>'approvedQty','')::numeric,i.quantity),'status',COALESCE(i.payload->>'status',r.payload->'items'->(i.line_number-1)->>'status',CASE WHEN r.status='Approved' THEN 'Approved' ELSE 'Pending Approval' END),'receivedQty',COALESCE((SELECT sum(l.received_qty) FROM consumables_inward_lines l JOIN consumables_inward_documents d ON d.id=l.inward_id AND d.posted=true WHERE l.po_number=r.pr_number AND l.po_item_key=i.id),0),'itemCode',COALESCE((SELECT inv.item_code FROM inventory_items inv WHERE inv.deleted_at IS NULL AND (lower(COALESCE(inv.category,''))='consumables' OR EXISTS(SELECT 1 FROM consumables_stock owned WHERE owned.item_code=inv.item_code)) AND (lower(inv.item_code)=lower(i.part_number) OR lower(COALESCE(inv.payload->>'partNumber',inv.payload->>'part_number',inv.payload->>'partNo',''))=lower(i.part_number) OR lower(COALESCE((SELECT st.item_overrides->>'partNumber' FROM consumables_stock st WHERE st.item_code=inv.item_code),''))=lower(i.part_number)) ORDER BY CASE WHEN lower(inv.item_code)=lower(i.part_number) THEN 0 ELSE 1 END LIMIT 1),'')) ORDER BY i.line_number) FILTER(WHERE i.id IS NOT NULL),'[]'::jsonb) items FROM vyavastha_purchase_requests r JOIN vyavastha_purchase_request_items i ON i.purchase_request_id=r.id WHERE r.deleted_at IS NULL AND r.request_category='CONSUMABLES_STORE' AND upper(r.status) IN ('APPROVED','PARTIALLY APPROVED') AND COALESCE(i.payload->>'status',r.payload->'items'->(i.line_number-1)->>'status',CASE WHEN r.status='Approved' THEN 'Approved' ELSE 'Pending Approval' END) IN ('Approved','Partially Approved') GROUP BY r.id ORDER BY r.created_at DESC`);
    const records=result.rows.map(row=>({...purchaseView(row),vendorId:row.vendor_id||'',indentNumber:row.indent_number||'',items:row.items.map(item=>({...item,quantity:Number(item.approvedQty),approvedQty:Number(item.approvedQty),receivedQty:Number(item.receivedQty),remainingQty:Math.max(0,Number(item.approvedQty)-Number(item.receivedQty))})).filter(item=>Number(item.approvedQty)>Number(item.receivedQty))})).filter(row=>row.items.length);
    return res.json({records});
  }
  const values=[]; let filter='';
  if(!isAdmin(req)&&isManager(req)){
    values.push(normalizeDepartment(req.user?.department)); filter=`AND lower(department)=lower($1)`;
  } else if(!isAdmin(req)){
    values.push(employeeId(req)||req.user?.id||''); filter=`AND requested_by_employee_id=$1`;
  }
  const result=await getPool().query(`SELECT * FROM vyavastha_purchase_requests WHERE deleted_at IS NULL ${filter} ORDER BY created_at DESC`,values);
  res.json({records:result.rows.map(purchaseView)});
});

router.get('/purchase-requests/master-data', async(req,res)=>{
  if(!isAdmin(req)&&!isManager(req)&&!isStaff(req)) throw forbidden('Purchase Request master data is restricted to authorized ERP roles.');
  const [vendorsResult,catalogs,employeesResult]=await Promise.all([
    getPool().query(`SELECT id,vendor_code,name,status FROM vendors WHERE deleted_at IS NULL AND lower(status)='active' ORDER BY name,id`),
    readDepartmentRoleCatalogs(),
    getPool().query(`SELECT id,employee_id,name,department,department_assignments,active,deleted_at FROM employees WHERE deleted_at IS NULL AND active=true ORDER BY name,employee_id`)
  ]);
  const currentEmployeeId=employeeId(req);
  const employeeRows=employeesResult.rows.filter((row)=>isAdmin(req)||isManager(req)||text(row.employee_id).toLowerCase()===currentEmployeeId.toLowerCase());
  // Determine default category/source based on user department/role
  const userDepartment = normalizeDepartment(req.user?.department || '');
  const defaultCategory = userDepartment === normalizeDepartment('Production Department') ? 'PRODUCTION' : 'GENERAL';
  const defaultSource = userDepartment === normalizeDepartment('Production Department') ? 'PRODUCTION_DEPARTMENT' : 'LEGACY_PURCHASE_REQUEST';
  res.json({
    vendors:vendorsResult.rows.map((row)=>({id:row.id,vendorCode:row.vendor_code,name:row.name,status:row.status})),
    departments:purchaseRequestDepartmentChoices(catalogs),
    employees:employeeRows.map((row)=>({
      id:row.id,employeeId:row.employee_id,name:row.name,department:row.department,
      departments:Array.isArray(row.department_assignments)?row.department_assignments.map((entry)=>entry.department).filter(Boolean):[row.department].filter(Boolean)
    })),
    requestedBy:{
      employeeId:currentEmployeeId,
      name:req.user?.name||req.user?.username||req.user?.email||'',
      department:req.user?.department||''
    },
    requestCategoryChoices: [
      { id: 'PRODUCTION', name: 'Production Department' },
      { id: 'CONSUMABLES_STORE', name: 'Consumables Store' },
      { id: 'GENERAL', name: 'General Purchase' }
    ],
    requestSourceChoices: [
      { id: 'PRODUCTION_DEPARTMENT', name: 'Production Department' },
      { id: 'CONSUMABLES_STORE', name: 'Consumables Store' },
      { id: 'LEGACY_PURCHASE_REQUEST', name: 'Legacy Purchase Request' }
    ],
    defaultCategory: defaultCategory,
    defaultSource: defaultSource
  });
});

router.post('/purchase-requests', purchaseRequestUpload.array('files',20), async(req,res)=>{
  if(!isAdmin(req)&&!isManager(req)&&!isStaff(req)) throw forbidden('Purchase Request creation is restricted to authorized ERP roles.');
  let data=req.body?.data||req.body;
  if(typeof data==='string') data=JSON.parse(data);
  if(!data||typeof data!=='object'||Array.isArray(data)) throw bad('Purchase Request data is required.');
  const vendorId=text(data.vendorId,160);
  if(!vendorId) throw bad('Vendor is required.');
  const vendor=await getPool().query(`SELECT id,name,vendor_code FROM vendors WHERE id=$1 AND deleted_at IS NULL AND lower(status)='active' LIMIT 1`,[vendorId]);
  if(!vendor.rowCount) throw bad('Select an active vendor from Vendor Master.');
  const catalogs=await readDepartmentRoleCatalogs();
  const departmentId=text(data.departmentId,160);
  if(!departmentId) throw bad('Department is required.');
  const selectedDepartment=purchaseRequestDepartmentChoices(catalogs).find((entry)=>entry.id===departmentId);
  if(!selectedDepartment) throw bad('Select an active department from Department Master.');
  const department=normalizeDepartment(selectedDepartment.name);
  if(!Array.isArray(data.items)||!data.items.length) throw bad('At least one purchase item is required.');
  if(data.items.length>100) throw bad('No more than 100 purchase items may be added.');
  const items=data.items.map((item,index)=>{
    const partNumber=text(item.partNumber||item.part_number,120);
    const materialName=text(item.materialName||item.material||item.material_name,240);
    const description=text(item.description,4000);
    const unit=text(item.unit,40)||'Nos';
    const quantity=Number(item.quantity);
    const unitPrice=item.unitPrice===undefined||item.unitPrice===''?0:Number(item.unitPrice);
    if(!partNumber||!materialName||!description) throw bad(`Item ${index+1} requires part number, material and description.`);
    if(!Number.isFinite(quantity)||quantity<=0) throw bad(`Item ${index+1} quantity must be greater than zero.`);
    if(!Number.isFinite(unitPrice)||unitPrice<0) throw bad(`Item ${index+1} unit price must be non-negative.`);
    const totalPrice=Math.round(quantity*unitPrice*100)/100;
    return {partNumber,materialName,description,quantity,unit,unitPrice,totalPrice,remarks:text(item.remarks,4000)};
  });
  const customFields=data.customFields===undefined?[]:data.customFields;
  if(!Array.isArray(customFields)||customFields.length>100||customFields.some((field)=>!field||!text(field.name,120))) throw bad('Additional fields must have a field name and value.');
  for(const file of req.files||[]) validateMachineryFile(file);
  const requesterId=employeeId(req);
  let requesterIdentity=requesterId;
  let requesterName='';
  let requesterDepartment='';
  if(isAdmin(req)&&(!requesterId||requesterId==='-')){
    requesterIdentity='ADMIN';
    requesterName=req.user?.name||req.user?.username||'Administrator';
    requesterDepartment=req.user?.department||'Admin';
  } else {
    if(!requesterId) throw bad('The logged-in account is not linked to an Employee Master record.');
    const employee=await getPool().query(`SELECT id,employee_id,name,department,department_assignments FROM employees WHERE lower(employee_id)=lower($1) AND deleted_at IS NULL AND active=true LIMIT 1`,[requesterId]);
    if(!employee.rowCount) throw bad('The logged-in employee record could not be found.');
    requesterName=employee.rows[0].name;
    requesterDepartment=employee.rows[0].department;
  }
  const prNumber=text(data.prNumber,120).toUpperCase()||`VPR-${randomUUID().slice(0,8).toUpperCase()}`;
  const createToken=text(req.body?.createToken||req.body?.create_token||data.createToken||`create-${randomUUID()}`,120);
  const requestDate=data.requestDate||new Date().toISOString().slice(0,10);
  const client=await getPool().connect();
  try{
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`vyastha-purchase-request:${createToken}`]);
    const retried=await client.query(`SELECT * FROM vyavastha_purchase_requests WHERE create_token=$1 LIMIT 1`,[createToken]);
    if(retried.rowCount){
      await client.query('COMMIT');
      return res.json({record:purchaseView(retried.rows[0]),idempotentReplay:true});
    }
    // Determine request category and source for shared request tracking
    const explicitCategory = text(data.requestCategory, 40);
    const explicitSource = text(data.requestSource, 40);
    let requestCategory = 'GENERAL';
    let requestSource = 'LEGACY_PURCHASE_REQUEST';
    if (explicitCategory && ['PRODUCTION','CONSUMABLES_STORE','GENERAL'].includes(explicitCategory.toUpperCase())) {
      requestCategory = explicitCategory.toUpperCase();
      requestSource = explicitSource.toUpperCase() || (requestCategory === 'CONSUMABLES_STORE' ? 'CONSUMABLES_STORE' : requestCategory === 'PRODUCTION' ? 'PRODUCTION_DEPARTMENT' : 'LEGACY_PURCHASE_REQUEST');
    } else if (explicitSource && ['CONSUMABLES_STORE','REORDER_ALERT'].includes(explicitSource.toUpperCase())) {
      requestSource = explicitSource.toUpperCase();
    } else if (department && normalizeDepartment(department) === normalizeDepartment('Production Department')) {
      requestCategory = 'PRODUCTION';
      requestSource = 'PRODUCTION_DEPARTMENT';
    } else if (explicitCategory) {
      requestCategory = explicitCategory.toUpperCase();
      requestSource = explicitCategory.toUpperCase() + '_STORE';
    }
    if(requestCategory==='CONSUMABLES_STORE'&&requestSource==='REORDER_ALERT'){
      for(const item of items){
        const partNumber=item.partNumber.toLowerCase();
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`consumables-reorder:${partNumber}`]);
        const open=await client.query(`SELECT r.pr_number FROM vyavastha_purchase_requests r JOIN vyavastha_purchase_request_items line ON line.purchase_request_id=r.id WHERE r.deleted_at IS NULL AND r.request_category='CONSUMABLES_STORE' AND upper(r.status) IN ('PENDING APPROVAL','PARTIALLY APPROVED','APPROVED') AND lower(line.part_number)=lower($1) AND CASE WHEN line.payload->>'status'='Rejected' THEN 0 WHEN line.payload->>'status'='Partially Approved' THEN COALESCE(NULLIF(line.payload->>'approvedQty','')::numeric,0) WHEN line.payload->>'status'='Approved' OR r.status='Approved' THEN COALESCE(NULLIF(line.payload->>'approvedQty','')::numeric,line.quantity) ELSE line.quantity END>COALESCE((SELECT SUM(receipt.received_qty) FROM consumables_inward_lines receipt JOIN consumables_inward_documents doc ON doc.id=receipt.inward_id AND doc.posted=true WHERE receipt.po_number=r.pr_number AND receipt.po_item_key=line.id),0) LIMIT 1`,[item.partNumber]);
        if(open.rowCount) throw Object.assign(new Error(`An open Consumables Store Purchase Request (${open.rows[0].pr_number}) already covers part number ${item.partNumber}.`),{status:409});
      }
    }
    const saved=await client.query(
      `INSERT INTO vyavastha_purchase_requests(id,pr_number,department,department_id,status,requested_by_employee_id,vendor_id,vendor_name,request_date,notes,remarks,payload,create_token,created_by,updated_by,request_category,request_source)
       VALUES($1,$2,$3,$4,'Pending Approval',$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16) RETURNING *`,
      [`vpr-${randomUUID()}`,prNumber,department,departmentId,requesterIdentity,vendor.rows[0].id,vendor.rows[0].name,
       requestDate,text(data.notes,4000),text(data.remarks,4000),
       JSON.stringify({...data,departmentId,department,vendorId:vendor.rows[0].id,vendorName:vendor.rows[0].name,requestDate,requestCategory,requestSource,requester:{employeeId:requesterIdentity,name:requesterName,department:requesterDepartment},items,customFields}),
       createToken,String(req.user?.email||userId(req)),String(req.user?.email||userId(req)),requestCategory,requestSource]
    );
    const requestRow=saved.rows[0];
    for(let i=0;i<items.length;i++){
      const item=items[i];
      await client.query(
        `INSERT INTO vyavastha_purchase_request_items(id,purchase_request_id,line_number,part_number,material_name,description,quantity,unit,unit_price,total_price,remarks,payload)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
        [`vpr-item-${randomUUID()}`,requestRow.id,i+1,item.partNumber,item.materialName,item.description,item.quantity,item.unit,item.unitPrice,item.totalPrice,item.remarks,JSON.stringify(item)]
      );
    }
    for(const field of customFields){
      await client.query(
        `INSERT INTO vyavastha_purchase_request_custom_fields(id,purchase_request_id,field_name,field_value)
         VALUES($1,$2,$3,$4)`,
        [`vpr-field-${randomUUID()}`,requestRow.id,text(field.name,120),text(field.value,4000)]
      );
    }
    for(const file of req.files||[]){
      const mimeType=validateMachineryFile(file);
      const fileName=String(file.originalname||'attachment').replace(/[\\/\0-\x1f]/g,'_').slice(0,300);
      const fileId=`vpr-file-${randomUUID()}`;
      const attachmentId=`vpr-att-${randomUUID()}`;
      const checksum=createHash('sha256').update(file.buffer).digest('hex');
      await client.query(
        `INSERT INTO file_blobs(id,file_name,mime_type,size_bytes,scope,metadata,content,checksum_sha256,uploaded_by)
         VALUES($1,$2,$3,$4,'vyavastha-purchase-request',$5::jsonb,$6,$7,$8)`,
        [fileId,fileName,mimeType,file.size,JSON.stringify({purchaseRequestId:requestRow.id}),file.buffer,checksum,String(req.user?.email||userId(req))]
      );
      await client.query(
        `INSERT INTO vyavastha_purchase_request_attachments(id,purchase_request_id,file_id,uploaded_by)
         VALUES($1,$2,$3,$4)`,
        [attachmentId,requestRow.id,fileId,String(req.user?.email||userId(req))]
      );
    }
    await client.query('COMMIT');
    await createVyNotification(req,'Admin','purchase_request','Purchase Request created',`Purchase Request ${prNumber} is pending approval.`,prNumber,'/vyavastha/purchase-requests',{eventKey:`vy-purchase-request-created:${prNumber}`,targetPermission:'purchase_request.approve',action:'Approve or reject Purchase Request',actionRequired:'Review and approve Purchase Request',metadata:{prNumber,department,requestCategory,requestSource,vendorName:vendor.rows[0].name,itemCount:items.length,requestedBy:requesterIdentity}});
    res.status(201).json({record:purchaseView(requestRow)});
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }finally{client.release();}
});

const getPurchaseRequestForUser = async (req, id) => {
  const result=await getPool().query(`SELECT * FROM vyavastha_purchase_requests WHERE (id=$1 OR lower(pr_number)=lower($1)) AND deleted_at IS NULL LIMIT 1`,[text(id,120)]);
  if(!result.rowCount) throw notFound('Purchase Request not found.');
  const row=result.rows[0];
  if(!isAdmin(req)){
    if(isManager(req)&&normalizeDepartment(row.department)!==normalizeDepartment(req.user?.department)) throw forbidden('Purchase Request access is restricted to your department.');
    if(!isManager(req)){
      // Creator cannot self-approve/reject their own requests even with approval permission
      if(text(row.requested_by_employee_id).toLowerCase()===employeeId(req).toLowerCase()) throw forbidden('Creators may not approve or reject their own purchase requests.');
      if(text(row.requested_by_employee_id).toLowerCase()!==employeeId(req).toLowerCase()) throw forbidden('You may access only your own purchase requests.');
    }
  }
  return row;
};

router.get('/purchase-requests/:id', async(req,res)=>{
  const row=await getPurchaseRequestForUser(req,req.params.id);
  const [items,fields,attachments]=await Promise.all([
    getPool().query(`SELECT * FROM vyavastha_purchase_request_items WHERE purchase_request_id=$1 ORDER BY line_number`,[row.id]),
    getPool().query(`SELECT * FROM vyavastha_purchase_request_custom_fields WHERE purchase_request_id=$1 ORDER BY created_at,id`,[row.id]),
    getPool().query(`SELECT attachment.id,file.id AS file_id,file.file_name,file.mime_type,file.size_bytes,file.created_at
      FROM vyavastha_purchase_request_attachments attachment
      JOIN file_blobs file ON file.id=attachment.file_id
      WHERE attachment.purchase_request_id=$1 ORDER BY attachment.created_at`,[row.id])
  ]);
  res.json({record:{
    ...purchaseView(row),
    items:items.rows.map((item)=>({...item.payload,id:item.id,lineNumber:item.line_number,partNumber:item.part_number,materialName:item.material_name,description:item.description,quantity:Number(item.quantity),unitPrice:Number(item.unit_price),totalPrice:Number(item.total_price),remarks:item.remarks})),
    customFields:fields.rows.map((field)=>({id:field.id,name:field.field_name,value:field.field_value})),
    attachments:attachments.rows.map((file)=>({id:file.id,fileId:file.file_id,fileName:file.file_name,mimeType:file.mime_type,sizeBytes:Number(file.size_bytes),createdAt:file.created_at}))
  }});
});

router.get('/purchase-requests/:id/attachments/:attachmentId/content', async(req,res)=>{
  const row=await getPurchaseRequestForUser(req,req.params.id);
  const result=await getPool().query(`SELECT file.* FROM vyavastha_purchase_request_attachments attachment
    JOIN file_blobs file ON file.id=attachment.file_id
    WHERE attachment.id=$1 AND attachment.purchase_request_id=$2`,
    [text(req.params.attachmentId,160),row.id]);
  if(!result.rowCount) throw notFound('Purchase Request attachment not found.');
  const file=result.rows[0];
  const name=String(file.file_name||'attachment').replace(/[\r\n"]/g,'_');
  res.set({
    'Content-Type':file.mime_type,'Content-Length':String(file.size_bytes),
    'Content-Disposition':`${/^(application\/pdf|image\/)/i.test(file.mime_type)?'inline':'attachment'}; filename="${name}"`,
    'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'
  });
  res.send(file.content);
});

const applyPurchaseRequestDecision = async (req, id, status, reason = '') => {
  const current = await getPool().query(`SELECT * FROM vyavastha_purchase_requests WHERE (id=$1 OR lower(pr_number)=lower($1)) AND deleted_at IS NULL LIMIT 1`,[text(id,120)]);
  if(!current.rowCount) throw notFound('Purchase Request not found.');
  const row = current.rows[0];
  if(isManager(req)&&normalizeDepartment(row.department)!==normalizeDepartment(req.user?.department)) {
    throw forbidden(`Managers may ${status==='Approved'?'approve':'reject'} purchase requests only from their department.`);
  }
  const now = new Date().toISOString();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query(`SELECT * FROM vyavastha_purchase_requests WHERE id=$1 FOR UPDATE`,[row.id]);
    const itemRows = await client.query(`SELECT * FROM vyavastha_purchase_request_items WHERE purchase_request_id=$1 ORDER BY line_number`,[row.id]);
    const history = Array.isArray(locked.rows[0].payload?.approvalHistory) ? [...locked.rows[0].payload.approvalHistory] : [];
    for(const line of itemRows.rows){
      const quantity = Number(line.quantity);
      const decision = {
        status,
        approvedQty: status==='Approved' ? quantity : 0,
        rejectedQty: status==='Rejected' ? quantity : 0,
        reason,
        notes: '',
        decidedBy: req.user?.email || '',
        decidedAt: now
      };
      await client.query(`UPDATE vyavastha_purchase_request_items SET payload=$2::jsonb WHERE id=$1`,[line.id, JSON.stringify({...(line.payload||{}), ...decision})]);
      history.push({
        id: `vpr-hist-${randomUUID()}`, itemId: line.id, lineNumber: Number(line.line_number),
        partNumber: line.part_number, materialName: line.material_name, ...decision,
        actor: req.user?.name || req.user?.email || '', createdAt: now
      });
    }
    const baseItems = Array.isArray(locked.rows[0].payload?.items) ? locked.rows[0].payload.items : [];
    const items = itemRows.rows.map((line,index)=>({
      ...(baseItems[index]||{}),
      id: line.id,
      lineNumber: Number(line.line_number),
      status,
      approvedQty: status==='Approved' ? Number(line.quantity) : 0,
      rejectedQty: status==='Rejected' ? Number(line.quantity) : 0,
      decisionReason: reason,
      decidedBy: req.user?.email || '',
      decidedAt: now
    }));
    const payload = { ...(locked.rows[0].payload||{}), status, items, approvalHistory: history };
    if(status==='Rejected') payload.rejectionReason = reason;
    const result = await client.query(
      `UPDATE vyavastha_purchase_requests SET status=$2,payload=$3::jsonb,version=version+1,updated_by=$4,updated_at=now() WHERE id=$1 RETURNING *`,
      [row.id, status, JSON.stringify(payload), req.user?.email || '']
    );
    const approved = status === 'Approved';
    await notifyEvent(client, req, {
      eventKey: `vy-purchase-request-${approved ? 'approved' : 'rejected'}:${row.pr_number}:${Number(row.version) + 1}`,
      targetDepartment: normalizeDepartment(row.department || 'Purchase Department'),
      targetEmployeeId: text(row.requested_by_employee_id) || null,
      sourceDepartment: normalizeDepartment(req.user?.department || 'Admin'),
      type: approved ? 'vyavastha_purchase_request_approved' : 'vyavastha_purchase_request_rejected',
      category: 'approvals',
      severity: approved ? 'success' : 'danger',
      title: approved ? 'Purchase Request Approved' : 'Purchase Request Rejected',
      message: `Purchase Request ${row.pr_number} was ${approved ? 'approved' : 'rejected'} by ${req.user?.email || 'an approver'}${reason ? `. Reason: ${reason}` : ''}.`,
      referenceId: row.pr_number,
      documentType: 'Purchase Request',
      documentNumber: row.pr_number,
      action: approved ? 'Proceed with procurement' : 'Review rejection reason',
      actionRequired: approved ? 'Create Purchase Indent or Vendor Enquiry' : 'Review and correct the rejected request',
      navigationPath: '/vyavastha/purchase-requests',
      metadata: { prNumber: row.pr_number, status, reason, decidedBy: req.user?.email || '', requestCategory: row.request_category || '' }
    });
    await client.query('COMMIT');
    return purchaseView(result.rows[0]);
  } catch(error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
};

router.post('/purchase-requests/:id/approve',async(req,res)=>{
  requirePermission(req,'purchase_request.approve');
  const record = await applyPurchaseRequestDecision(req, req.params.id, 'Approved', text(req.body?.reason,1000));
  res.json({record});
});

router.post('/purchase-requests/:id/reject',async(req,res)=>{
  requirePermission(req,'purchase_request.approve');
  const reason=text(req.body?.reason,1000); if(!reason) throw bad('A rejection reason is required.');
  const record = await applyPurchaseRequestDecision(req, req.params.id, 'Rejected', reason);
  res.json({record});
});

const purchaseItemStatuses = new Set(['Pending Approval','Approved','Rejected','Partially Approved']);

router.post('/purchase-requests/:id/items/:itemId/decision',async(req,res)=>{
  requirePermission(req,'purchase_request.approve');
  const status = text(req.body?.status,40) || 'Pending Approval';
  if(!purchaseItemStatuses.has(status)) throw bad('A valid item status is required.');
  const reason = text(req.body?.reason,1000);
  const notes = text(req.body?.notes,2000);
  if((status==='Rejected'||status==='Partially Approved')&&!reason) throw bad('A reason is required for rejection or partial approval.');
  const current=await getPool().query(`SELECT * FROM vyavastha_purchase_requests WHERE (id=$1 OR lower(pr_number)=lower($1)) AND deleted_at IS NULL LIMIT 1`,[text(req.params.id,120)]);
  if(!current.rowCount) throw notFound('Purchase Request not found.');
  const row=current.rows[0];
  if(isManager(req)&&normalizeDepartment(row.department)!==normalizeDepartment(req.user?.department)) throw forbidden('Managers may approve purchase requests only from their department.');
  const itemResult=await getPool().query(`SELECT * FROM vyavastha_purchase_request_items WHERE id=$1 AND purchase_request_id=$2 LIMIT 1`,[text(req.params.itemId,160),row.id]);
  if(!itemResult.rowCount) throw notFound('Purchase Request item not found.');
  const itemRow=itemResult.rows[0];
  const requestedQty=Number(itemRow.quantity);
  const rawApproved=req.body?.approvedQty;
  const rawRejected=req.body?.rejectedQty;
  let approvedQty = rawApproved===undefined||rawApproved===null||rawApproved==='' ? undefined : Number(rawApproved);
  let rejectedQty = rawRejected===undefined||rawRejected===null||rawRejected==='' ? undefined : Number(rawRejected);
  if(status==='Pending Approval'){
    approvedQty=0; rejectedQty=0;
  } else if(status==='Approved'){
    if(approvedQty===undefined) approvedQty=requestedQty;
    if(rejectedQty===undefined) rejectedQty=0;
  } else if(status==='Rejected'){
    if(rejectedQty===undefined) rejectedQty=requestedQty;
    if(approvedQty===undefined) approvedQty=0;
  } else {
    if(approvedQty===undefined) approvedQty=0;
    if(rejectedQty===undefined) rejectedQty=0;
    if(approvedQty+rejectedQty<=0) throw bad('Enter an approved or rejected quantity for partial approval.');
  }
  if(!Number.isFinite(approvedQty)||approvedQty<0) throw bad('Approved quantity must be a non-negative number.');
  if(!Number.isFinite(rejectedQty)||rejectedQty<0) throw bad('Rejected quantity must be a non-negative number.');
  if(approvedQty>requestedQty+1e-9) throw bad(`Approved quantity must not exceed the requested quantity (${requestedQty}).`);
  if(rejectedQty>requestedQty+1e-9) throw bad(`Rejected quantity must not exceed the requested quantity (${requestedQty}).`);
  if(approvedQty+rejectedQty>requestedQty+1e-9) throw bad('Approved and rejected quantities together must not exceed the requested quantity.');
  const now=new Date().toISOString();
  const client=await getPool().connect();
  try{
    await client.query('BEGIN');
    const locked=await client.query(`SELECT * FROM vyavastha_purchase_requests WHERE id=$1 FOR UPDATE`,[row.id]);
    if(!locked.rowCount) throw notFound('Purchase Request not found.');
    const decision={status,approvedQty,rejectedQty,reason,notes,decidedBy:req.user?.email||'',decidedAt:now};
    await client.query(`UPDATE vyavastha_purchase_request_items SET payload=$2::jsonb WHERE id=$1`,[itemRow.id,JSON.stringify({...(itemRow.payload||{}),...decision})]);
    const allItems=await client.query(`SELECT * FROM vyavastha_purchase_request_items WHERE purchase_request_id=$1 ORDER BY line_number`,[row.id]);
    const fallbackStatus = row.status === 'Approved' || row.status === 'Rejected' ? row.status : 'Pending Approval';
    const statuses=allItems.rows.map((line)=>line.id===itemRow.id?status:(line.payload?.status||fallbackStatus));
    let overallStatus='Pending Approval';
    if(statuses.length&&statuses.every((entry)=>entry==='Approved')) overallStatus='Approved';
    else if(statuses.length&&statuses.every((entry)=>entry==='Rejected')) overallStatus='Rejected';
    else if(statuses.some((entry)=>entry!=='Pending Approval')) overallStatus='Partially Approved';
    const payload={...(locked.rows[0].payload||{})};
    const baseItems=Array.isArray(payload.items)?payload.items:[];
    payload.items=allItems.rows.map((line,index)=>{
      const linePayload=line.payload||{};
      return {...(baseItems[index]||{}),...linePayload,id:line.id,lineNumber:Number(line.line_number),partNumber:line.part_number,materialName:line.material_name,description:line.description,quantity:Number(line.quantity),unitPrice:Number(line.unit_price),totalPrice:Number(line.total_price),remarks:line.remarks};
    });
    const historyEntry={id:`vpr-hist-${randomUUID()}`,itemId:itemRow.id,lineNumber:Number(itemRow.line_number),partNumber:itemRow.part_number,materialName:itemRow.material_name,...decision,actor:req.user?.name||req.user?.email||'',createdAt:now};
    payload.approvalHistory=Array.isArray(payload.approvalHistory)?[...payload.approvalHistory,historyEntry]:[historyEntry];
    payload.status=overallStatus;
    if(overallStatus==='Rejected') payload.rejectionReason=reason;
    const updated=await client.query(
      `UPDATE vyavastha_purchase_requests SET status=$2,payload=$3::jsonb,version=version+1,updated_by=$4,updated_at=now() WHERE id=$1 RETURNING *`,
      [row.id,overallStatus,JSON.stringify(payload),req.user?.email||'']
    );
    const approvedItem = status === 'Approved';
    const rejectedItem = status === 'Rejected';
    await notifyEvent(client, req, {
      eventKey: `vy-purchase-request-item-${status.toLowerCase().replace(/\s+/g,'-')}:${row.pr_number}:${itemRow.id}`,
      targetDepartment: normalizeDepartment(row.department || 'Purchase Department'),
      targetEmployeeId: text(row.requested_by_employee_id) || null,
      sourceDepartment: normalizeDepartment(req.user?.department || 'Admin'),
      type: `vyavastha_purchase_request_item_${approvedItem ? 'approved' : rejectedItem ? 'rejected' : 'partially_approved'}`,
      category: 'approvals',
      severity: rejectedItem ? 'danger' : approvedItem ? 'success' : 'warning',
      title: `Purchase Request Line ${approvedItem ? 'Approved' : rejectedItem ? 'Rejected' : 'Partially Approved'}`,
      message: `Line ${itemRow.line_number} (${itemRow.part_number || itemRow.material_name}) of Purchase Request ${row.pr_number} was ${status.toLowerCase()}${reason ? `: ${reason}` : ''}. Approved ${approvedQty}, rejected ${rejectedQty}.`,
      referenceId: row.pr_number,
      documentType: 'Purchase Request',
      documentNumber: row.pr_number,
      action: 'Review Purchase Request decision',
      actionRequired: rejectedItem ? 'Review rejection reason and resubmit if required' : 'Proceed with approved quantity',
      navigationPath: '/vyavastha/purchase-requests',
      metadata: { prNumber: row.pr_number, itemId: itemRow.id, lineNumber: Number(itemRow.line_number), status, approvedQty, rejectedQty, reason, overallStatus }
    });
    await client.query('COMMIT');
    res.json({record:purchaseView(updated.rows[0])});
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }finally{client.release();}
});

router.get('/skill-matrices/:employeeId',async(req,res)=>{
  const identity=text(req.params.employeeId,120);
  const requesterEmployeeId=employeeId(req).toLowerCase();
  const requesterRecordId=text(req.user?.id,120).toLowerCase();
  const isManagerRole=isManager(req);
  if(!isAdmin(req)&&!isManagerRole&&![requesterEmployeeId,requesterRecordId].includes(identity.toLowerCase())){
    throw forbidden('Skill Matrix access is restricted to the employee, department manager or administrator.');
  }
  const pool=getPool();
  const employee=await pool.query(
    'SELECT id,employee_id,department,department_assignments FROM employees WHERE deleted_at IS NULL AND (id=$1 OR lower(employee_id)=lower($1)) LIMIT 1',
    [identity]
  );
  if(!employee.rowCount){
    if(isManagerRole&&!isAdmin(req)) throw forbidden('Managers may view skill matrices only for employees in their department.');
    throw notFound('Employee Master record not found.');
  }
  const target=employee.rows[0];
  if(!isAdmin(req)&&target.employee_id.toLowerCase()!==requesterEmployeeId&&target.id.toLowerCase()!==requesterRecordId){
    if(!isManager(req)) throw forbidden('Skill Matrix access is restricted to the employee, department manager or administrator.');
    const sameDepartment=normalizeDepartment(target.department)===normalizeDepartment(req.user?.department) ||
      (Array.isArray(target.department_assignments) && target.department_assignments.some((assignment) =>
        normalizeDepartment(assignment.department)===normalizeDepartment(req.user?.department)));
    if(!sameDepartment) throw forbidden('Managers may view skill matrices only for employees in their department.');
  }
  const result=await pool.query(
    'SELECT * FROM vyavastha_skill_matrices WHERE employee_record_id=$1 OR lower(employee_id)=lower($2) LIMIT 1',
    [target.id,target.employee_id]
  );
  const row=result.rows[0];
  res.json({
    record:row
      ? {...row.payload,employeeId:target.employee_id,version:Number(row.version)}
      : {employeeId:target.employee_id,version:null,years:[]}
  });
});

router.put('/skill-matrices/:employeeId',async(req,res)=>{
  if(!isAdmin(req)&&!isManager(req)) throw forbidden('Only administrators or managers may update skill matrices.');
  const identity=text(req.params.employeeId,120);
  const pool=getPool();
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const employee=await client.query(
      `SELECT id,employee_id,department,department_assignments FROM employees
       WHERE deleted_at IS NULL AND (id=$1 OR lower(employee_id)=lower($1))
       LIMIT 1 FOR UPDATE`,
      [identity]
    );
    if(!employee.rowCount){
      if(isManager(req)&&!isAdmin(req)) throw forbidden('Managers may update skill matrices only for employees in their department.');
      throw notFound('Employee Master record not found.');
    }
    const target=employee.rows[0];
    if(isManager(req)&&!isAdmin(req)){
      const sameDepartment=normalizeDepartment(target.department)===normalizeDepartment(req.user?.department) ||
        (Array.isArray(target.department_assignments) && target.department_assignments.some((assignment) =>
          normalizeDepartment(assignment.department)===normalizeDepartment(req.user?.department)));
      if(!sameDepartment) throw forbidden('Managers may update skill matrices only for employees in their department.');
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtext('vyavastha-skill-matrix'),hashtext($1))",[target.id]);
    const existingResult=await client.query(
      'SELECT * FROM vyavastha_skill_matrices WHERE employee_record_id=$1 OR lower(employee_id)=lower($2) LIMIT 1 FOR UPDATE',
      [target.id,target.employee_id]
    );
    const existing=existingResult.rows[0]||null;
    const data=req.body?.data||req.body||{};
    const expectedVersion=data.version===undefined||data.version===null||data.version===''?null:Number(data.version);
    if(existing&&expectedVersion!==null&&(!Number.isInteger(expectedVersion)||expectedVersion!==Number(existing.version))){
      throw conflict('Skill Matrix was updated by another user. Reload it and retry.');
    }
    const existingPayload=existing?.payload&&typeof existing.payload==='object'?existing.payload:{};
    const incoming=data.skillMatrix?.assessments ?? data.years;
    const existingAssessments=Array.isArray(existingPayload.years)?existingPayload.years:[];
    const assessments=normalizeSkillMatrixAssessments(incoming,existingAssessments);
    const legacyYears=assessments.map((assessment)=>({
      id:assessment.id,
      year:assessment.year,
      category:assessment.category,
      ...assessment.skillsByCategory[assessment.category]
    }));
    const payload={
      ...existingPayload,
      employeeId:target.employee_id,
      years:legacyYears,
      skillMatrix:{assessments}
    };
    const saved=existing
      ? await client.query(
        `UPDATE vyavastha_skill_matrices
         SET employee_id=$2,employee_record_id=$3,payload=$4::jsonb,
           version=version+1,updated_by=$5,updated_at=now()
         WHERE employee_id=$1 RETURNING *`,
        [existing.employee_id,target.employee_id,target.id,JSON.stringify(payload),req.user.email]
      )
      : await client.query(
        `INSERT INTO vyavastha_skill_matrices(employee_id,employee_record_id,payload,updated_by)
         VALUES($1,$2,$3::jsonb,$4) RETURNING *`,
        [target.employee_id,target.id,JSON.stringify(payload),req.user.email]
      );
    await client.query('COMMIT');
    res.json({record:{...saved.rows[0].payload,version:Number(saved.rows[0].version)}});
  }catch(error){
    await client.query('ROLLBACK');
    if(error.code==='23503') throw bad('The selected Employee Master record is no longer available.');
    throw error;
  }finally{
    client.release();
  }
});

router.get('/import/field-definitions/:entityType', (req, res) => {
  if (!isAdmin(req)) throw forbidden('Administrator access is required for imports.');
  const entityType = text(req.params.entityType, 50).toLowerCase();
  const fields = IMPORT_FIELD_DEFINITIONS[entityType];
  if (!fields) throw bad('Unsupported import entity type.');
  res.json({ fields, count: fields.length });
});

router.get('/import/template/:entityType', (req, res) => {
  if (!isAdmin(req)) throw forbidden('Administrator access is required for imports.');
  const entityType = text(req.params.entityType, 50).toLowerCase();
  const fields = IMPORT_FIELD_DEFINITIONS[entityType];
  if (!fields) throw bad('Unsupported import entity type.');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${entityType}-import-template.csv"`);
  res.send(`\uFEFF${csvTemplate(fields)}`);
});

const importRowValue = (row, names) => {
  for (const name of names) {
    if (row[name] !== undefined && row[name] !== null) return text(row[name], 4000);
  }
  return '';
};

const normalizeImportDate = (value, label) => {
  if (!value) return '';
  const raw = String(value).trim();
  let iso = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) iso = raw;
  else if (/^\d{2}\/\d{2}\/\d{4}$/.test(raw)) {
    const [month, day, year] = raw.split('/');
    iso = `${year}-${month}-${day}`;
  } else if (/^\d{2}-\d{2}-\d{4}$/.test(raw)) {
    const [day, month, year] = raw.split('-');
    iso = `${year}-${month}-${day}`;
  } else if (/^\d{4}\/\d{2}\/\d{2}$/.test(raw)) iso = raw.replace(/\//g, '-');
  if (!iso) throw bad(`${label} must be a valid date.`);
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) throw bad(`${label} must be a valid date.`);
  return iso;
};

const normalizeImportNumber = (value, label, allowZero = true) => {
  if (!value) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || (!allowZero && number === 0) || number < 0) throw bad(`${label} must be a non-negative number.`);
  return number;
};

const normalizeImportSelect = (value, field) => {
  if (!value) return '';
  const match = field.options?.find((option) => option.toLowerCase() === value.toLowerCase());
  if (!match) throw bad(`${field.label} must be one of: ${field.options.join(', ')}.`);
  return match;
};

const durationToDays = (value) => {
  const raw = text(value, 120).toLowerCase();
  if (!raw) return null;
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*(day|days|month|months|year|years)?$/);
  if (!match) {
    if (/^\d+$/.test(raw)) return Number(raw);
    throw bad('Warranty Period and Maintenance Frequency must use values such as 30 days, 6 months or 1 year.');
  }
  const amount = Number(match[1]);
  const unit = match[2] || 'days';
  if (!Number.isFinite(amount) || amount < 0) throw bad('Warranty Period and Maintenance Frequency must be non-negative.');
  if (unit.startsWith('year')) return Math.round(amount * 365);
  if (unit.startsWith('month')) return Math.round(amount * 30);
  return Math.round(amount);
};

const generateImportPassword = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  const bytes = randomBytes(12);
  return Array.from(bytes, (byte) => chars[byte % chars.length]).join('');
};

const validateImportHeaders = (entityType, headers) => {
  if (!headers?.length) return;
  const allowed = new Set();
  for (const field of IMPORT_FIELD_DEFINITIONS[entityType]) {
    allowed.add(field.name.toLowerCase());
  }
  const aliases = {
    employees: ['employee_id', 'joined_date', 'email'],
    'it-assets': ['asset_id', 'serial_number', 'model_number', 'assetName', 'employee_name', 'assigned_employee_id'],
    'machinery-assets': ['asset_id', 'serial_number', 'model_number', 'assetName', 'employee_name', 'assigned_employee_id'],
    'equipment-assets': ['asset_id', 'serial_number', 'model_number', 'assetName', 'employee_name', 'assigned_employee_id', 'last_calibrated_on'],
    customers: ['customer_code', 'company_name', 'contact_person', 'gstin', 'pan', 'email', 'phone'],
    vendors: ['vendor_code', 'vendor_name', 'contact_person', 'gstin', 'pan', 'email', 'phone']
  };
  for (const alias of aliases[entityType] || []) allowed.add(alias.toLowerCase());
  const seen = new Set();
  for (const header of headers) {
    const key = header.toLowerCase();
    if (seen.has(key)) throw bad(`Duplicate CSV header '${header}'.`);
    seen.add(key);
    if (!allowed.has(key)) throw bad(`Unknown CSV header '${header}'. Download the template for the correct columns.`);
  }
  const required = IMPORT_FIELD_DEFINITIONS[entityType].filter((field) => field.required);
  for (const field of required) {
    if (!headers.some((header) => header.toLowerCase() === field.name.toLowerCase())) {
      throw bad(`Required CSV header '${field.name}' is missing.`);
    }
  }
};

router.post('/import/:entityType', async (req, res) => {
  if (!isAdmin(req)) throw forbidden('Administrator access is required for imports.');
  const entityType = text(req.params.entityType, 50).toLowerCase();
  if (!IMPORT_FIELD_DEFINITIONS[entityType]) throw bad('Unsupported import entity type.');
  const fileName = text(req.body?.fileName || req.body?.filename || `${entityType}.csv`, 240);
  const csvText = typeof req.body?.csvText === 'string' ? req.body.csvText : '';
  if (csvText && Buffer.byteLength(csvText, 'utf8') > 10 * 1024 * 1024) throw bad('CSV file exceeds the 10 MB limit.');
  let records = Array.isArray(req.body?.records) ? req.body.records : [];
  let headers = [];
  if (csvText) {
    const parsed = parseCsvText(csvText);
    headers = parsed.headers;
    records = parsed.records;
  } else if (records.length) {
    headers = Object.keys(records[0]).filter((key) => key !== '__rowNumber');
  }
  validateImportHeaders(entityType, headers);

  const preview = req.body?.preview === true;
  const client = await getPool().connect();
  const result = {
    total: records.length,
    success: 0,
    failed: 0,
    skipped: 0,
    errors: [],
    records: []
  };
  try {
    await client.query('BEGIN');
    const seen = new Set();
    for (let index = 0; index < records.length; index += 1) {
      const row = records[index];
      const rowNumber = Number(row.__rowNumber) || index + 2;
      const rowErrors = [];
      try {
        for (const field of IMPORT_FIELD_DEFINITIONS[entityType]) {
          const raw = importRowValue(row, [field.name]);
          if (field.required && !raw) throw bad(`Missing required field '${field.name}'.`);
          if (field.type === 'email' && raw && !isValidEmail(raw)) throw bad(`${field.label} must be a valid email address.`);
          if (field.type === 'number' && raw) {
            if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) throw bad(`${field.label} must be a number.`);
          }
          if (field.type === 'date' && raw) normalizeImportDate(raw, field.label);
          if (field.type === 'select' && raw) normalizeImportSelect(raw, field);
        }

        if (entityType === 'employees') {
          const employeeId = importRowValue(row, ['employeeId', 'employee_id', 'id']).toUpperCase();
          const name = importRowValue(row, ['name']);
          const companyEmail = importRowValue(row, ['companyEmail', 'company_email', 'email']).toLowerCase();
          if (!employeeId || !name || !companyEmail) throw bad('employeeId, name and companyEmail are required.');
          if (seen.has(`employee:${employeeId.toLowerCase()}`)) {
            result.skipped += 1;
            result.records.push({ row: rowNumber, status: 'skipped', identifier: employeeId, message: 'Duplicate Employee ID in CSV.' });
            continue;
          }
          seen.add(`employee:${employeeId.toLowerCase()}`);
          const existing = await client.query(
            'SELECT id FROM employees WHERE deleted_at IS NULL AND (lower(employee_id)=lower($1) OR lower(email)=lower($2)) LIMIT 1',
            [employeeId, companyEmail]
          );
          if (existing.rowCount) {
            result.skipped += 1;
            result.records.push({ row: rowNumber, status: 'skipped', identifier: employeeId, message: 'Employee ID or login email already exists.' });
            continue;
          }
          if (preview) {
            result.success += 1;
            result.records.push({ row: rowNumber, status: 'ready', identifier: employeeId });
            continue;
          }
          const rawDepartment = importRowValue(row, ['department']);
          let department = normalizeDepartment(rawDepartment || 'Production');
          const catalogs = await readDepartmentRoleCatalogs();
          const departmentRecord = catalogs.departments.find((entry) =>
            entry.active !== false && !entry.deletedAt &&
            (normalizeDepartment(entry.name) === department || entry.name.toLowerCase() === rawDepartment.toLowerCase())
          );
          if (rawDepartment && !departmentRecord) throw bad(`Department '${rawDepartment}' is not an active Department Master value.`);
          if (!departmentRecord && rawDepartment) throw bad(`Department '${rawDepartment}' is not an active Department Master value.`);
          if (!rawDepartment) department = 'Production Department';
          const roleKeyInput = importRowValue(row, ['roleKey', 'role_key', 'role']).toLowerCase();
          const defaultRoleKeys = { 'Sales Department': 'sales_employee', 'Purchase Department': 'purchase_employee', 'Production Department': 'production_employee', 'Store Department': 'store_employee' };
          const roleKey = DEPARTMENT_ROLE_OPTIONS[department]?.some((entry) => entry.roleKey === roleKeyInput) ? roleKeyInput : (defaultRoleKeys[department] || 'employee');
          const role = DEPARTMENT_ROLE_OPTIONS[department]?.find((entry) => entry.roleKey === roleKey)?.role || text(row.role || 'Staff / Employee', 120);
          const age = importRowValue(row, ['age']) ? Number(importRowValue(row, ['age'])) : null;
          if (age !== null && (!Number.isInteger(age) || age < 0 || age > 120)) throw bad('Age must be a whole number from 0 to 120.');
          const dob = normalizeImportDate(importRowValue(row, ['dob']), 'Date of Birth');
          const dateOfJoining = normalizeImportDate(importRowValue(row, ['dateOfJoining', 'date_of_joining', 'joined_date', 'joinedDate']), 'Date of Joining');
          const password = generateImportPassword();
          const passwordHash = await hashEmployeePassword(password);
          const employeeStatus = normalizeImportSelect(importRowValue(row, ['employeeStatus', 'employee_status', 'status']), IMPORT_FIELD_DEFINITIONS.employees.find((field) => field.name === 'employeeStatus')) || 'Active';
          const active = !['Inactive', 'Terminated', 'Resigned'].includes(employeeStatus);
          const payload = { ...row };
          delete payload.__rowNumber;
          await client.query(
            `INSERT INTO employees(id,employee_id,name,email,password_hash,active,department,role,role_key,mobile,designation,joined_date,department_assignments,payload,source_key,legacy_id,created_by,updated_by)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16,$17,$17)`,
            [`emp-${employeeId.toLowerCase()}-${randomUUID()}`, employeeId, name, companyEmail, passwordHash, active, department, role, roleKey,
              importRowValue(row, ['contactNumber', 'mobile']), importRowValue(row, ['designation']),
              dateOfJoining, JSON.stringify([{ department, role, roleKey }]), JSON.stringify(payload),
              'vyavastha-import', employeeId, req.user.id]
          );
          try {
            await sendEmail({
              to: companyEmail,
              subject: 'Your PRAGMATICS1 ERP account',
              text: `Welcome ${name}. Your ERP login is ${companyEmail} and your temporary password is ${password}.`
            });
          } catch (emailError) {
            // Credential creation remains successful when SMTP is unavailable.
          }
          result.success += 1;
          result.records.push({ row: rowNumber, status: 'imported', identifier: employeeId });
        } else if (entityType === 'customers' || entityType === 'vendors') {
          const isVendor = entityType === 'vendors';
          const name = importRowValue(row, isVendor ? ['name', 'vendorName'] : ['name', 'companyName', 'company_name']);
          const firmName = importRowValue(row, ['firmName', 'firm_name']);
          const gstNumber = importRowValue(row, ['gstNumber', 'gstin']);
          const panNumber = importRowValue(row, ['panNumber', 'pan']);
          const email1 = importRowValue(row, ['email1', 'email']).toLowerCase();
          const duplicate = await client.query(
            isVendor
              ? `SELECT id FROM vendors WHERE deleted_at IS NULL AND ((gstin<>'' AND lower(gstin)=lower($1)) OR lower(name)=lower($2)) LIMIT 1`
              : `SELECT id FROM customers WHERE deleted_at IS NULL AND ((gstin<>'' AND lower(gstin)=lower($1)) OR lower(company_name)=lower($2)) LIMIT 1`,
            [gstNumber, firmName || name]
          );
          if (duplicate.rowCount) {
            result.skipped += 1;
            result.records.push({ row: rowNumber, status: 'skipped', identifier: firmName || name, message: 'Matching customer or vendor already exists.' });
            continue;
          }
          if (preview) {
            result.success += 1;
            result.records.push({ row: rowNumber, status: 'ready', identifier: firmName || name });
            continue;
          }
          const payload = { ...row };
          delete payload.__rowNumber;
          if (isVendor) {
            await client.query(
              `INSERT INTO vendors(id,vendor_code,name,gstin,pan,contact_person,phone,email,address,status,payload,created_by,updated_by)
               VALUES($1,'',$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$11)`,
              [`vendor-${randomUUID()}`, firmName || name, gstNumber, panNumber,
                name, importRowValue(row, ['contact1', 'phone']), email1,
                importRowValue(row, ['address']), normalizeImportSelect(importRowValue(row, ['status']), IMPORT_FIELD_DEFINITIONS.vendors.find((field) => field.name === 'status')) || 'Active',
                JSON.stringify(payload), req.user.id]
            );
          } else {
            await client.query(
              `INSERT INTO customers(id,company_name,customer_code,gstin,pan,contact_person,phone,email,address,state,pincode,status,payload,created_by,updated_by)
               VALUES($1,$2,'',$3,$4,$5,$6,$7,$8,'','',$9,$10::jsonb,$11,$11)`,
              [`customer-${randomUUID()}`, firmName || name, gstNumber, panNumber,
                name, importRowValue(row, ['contact1', 'phone']), email1,
                importRowValue(row, ['address']), normalizeImportSelect(importRowValue(row, ['status']), IMPORT_FIELD_DEFINITIONS.customers.find((field) => field.name === 'status')) || 'Active',
                JSON.stringify(payload), req.user.id]
            );
          }
          result.success += 1;
          result.records.push({ row: rowNumber, status: 'imported', identifier: firmName || name });
        } else {
          const assetType = entityType.replace('-assets', '');
          const name = importRowValue(row, ['assetName', 'name']);
          const serialNumber = importRowValue(row, ['serialNo', 'serial_number']);
          const modelNumber = importRowValue(row, ['modelNo', 'model_number']);
          const duplicate = serialNumber
            ? await client.query(`SELECT id FROM vyavastha_assets WHERE asset_type=$1 AND deleted_at IS NULL AND lower(serial_number)=lower($2) LIMIT 1`, [assetType, serialNumber])
            : await client.query(`SELECT id FROM vyavastha_assets WHERE asset_type=$1 AND deleted_at IS NULL AND lower(name)=lower($2) AND lower(coalesce(model_number,''))=lower($3) LIMIT 1`, [assetType, name, modelNumber]);
          if (duplicate.rowCount) {
            result.skipped += 1;
            result.records.push({ row: rowNumber, status: 'skipped', identifier: serialNumber || name, message: 'Matching asset already exists.' });
            continue;
          }
          if (preview) {
            result.success += 1;
            result.records.push({ row: rowNumber, status: 'ready', identifier: serialNumber || name });
            continue;
          }
          const departmentRaw = importRowValue(row, ['department']);
          const department = normalizeDepartment(departmentRaw);
          let departmentRecordId = null;
          if (departmentRaw) {
            const catalogs = await readDepartmentRoleCatalogs();
            const departmentRecord = catalogs.departments.find((entry) =>
              entry.active !== false && !entry.deletedAt &&
              (normalizeDepartment(entry.name) === department || entry.name.toLowerCase() === departmentRaw.toLowerCase())
            );
            if (!departmentRecord) throw bad(`Department '${departmentRaw}' is not an active Department Master value.`);
            departmentRecordId = departmentRecord.id;
          }
          const employeeId = importRowValue(row, ['employeeId', 'assigned_employee_id']);
          let employee = null;
          if (employeeId) {
            const employeeResult = await client.query(
              'SELECT id,employee_id,name,department,active,deleted_at,department_assignments FROM employees WHERE deleted_at IS NULL AND active=true AND (id=$1 OR lower(employee_id)=lower($1)) LIMIT 1',
              [employeeId]
            );
            employee = employeeResult.rows[0] || null;
            if (!employee) throw bad(`Employee '${employeeId}' was not found in Employee Master.`);
            if (department && normalizeDepartment(employee.department) !== department) {
              const assigned = Array.isArray(employee.department_assignments) ? employee.department_assignments : [];
              if (!assigned.some((entry) => normalizeDepartment(entry.department) === department)) throw bad('The assigned employee must belong to the selected department.');
            }
          }
          const purchaseCost = normalizeImportNumber(importRowValue(row, ['purchaseCost']), 'Purchase Cost');
          const purchaseDate = normalizeImportDate(importRowValue(row, ['purchaseDate']), 'Purchase Date');
          const nextMaintenanceDate = normalizeImportDate(importRowValue(row, ['nextMaintenanceDate']), 'Next Maintenance Date');
          const warrantyPeriodDays = durationToDays(importRowValue(row, ['warrantyPeriod']));
          const maintenanceFrequencyDays = durationToDays(importRowValue(row, ['maintenanceFrequency']));
          let calculatedNextMaintenance = nextMaintenanceDate;
          if (!calculatedNextMaintenance && purchaseDate && maintenanceFrequencyDays) {
            const date = new Date(`${purchaseDate}T00:00:00Z`);
            date.setUTCDate(date.getUTCDate() + maintenanceFrequencyDays);
            calculatedNextMaintenance = date.toISOString().slice(0, 10);
          }
          const statusRaw = importRowValue(row, ['status']) || 'Active';
          const status = normalizeImportSelect(statusRaw, IMPORT_FIELD_DEFINITIONS[entityType].find((field) => field.name === 'status'));
          const normalizedStatus = status === 'Maintenance' ? 'Under Maintenance' : status;
          const prefix = assetType === 'it' ? 'IT' : assetType === 'machinery' ? 'MC' : 'EQ';
          const assetId = `${prefix}-${randomBytes(4).toString('hex').toUpperCase()}`;
          let payload = { ...row };
          delete payload.__rowNumber;
          let machineType = '';
          let machineTypeId = null;
          let machineCategory = '';
          let machineCategoryId = null;
          let equipmentType = '';
          let equipmentTypeId = null;
          let equipmentCategory = '';
          let equipmentCategoryId = null;
          let equipmentMake = '';
          let calibrationRange = '';
          let calibratedOn = '';
          let calibrationDueDate = '';
          let certificateNumber = '';

          if (assetType === 'machinery') {
            machineType = normalizeImportSelect(importRowValue(row, ['machineType']), IMPORT_FIELD_DEFINITIONS[entityType].find((field) => field.name === 'machineType'));
            machineCategory = normalizeImportSelect(importRowValue(row, ['machineCategory']), IMPORT_FIELD_DEFINITIONS[entityType].find((field) => field.name === 'machineCategory'));
            if (machineType) {
              const result = await client.query(`INSERT INTO vyavastha_machinery_types(id,name,active,created_by) VALUES($1,$2,true,$3) ON CONFLICT (lower(name)) DO UPDATE SET active=true RETURNING id,name`, [`machine-type-${randomUUID()}`, machineType, req.user.id]);
              machineTypeId = result.rows[0].id;
            }
            if (machineCategory) {
              const result = await client.query(`INSERT INTO vyavastha_machinery_categories(id,name,active,created_by) VALUES($1,$2,true,$3) ON CONFLICT (lower(name)) DO UPDATE SET active=true RETURNING id,name`, [`machine-category-${randomUUID()}`, machineCategory, req.user.id]);
              machineCategoryId = result.rows[0].id;
            }
          } else if (assetType === 'equipment') {
            equipmentType = normalizeImportSelect(importRowValue(row, ['equipmentType']), IMPORT_FIELD_DEFINITIONS[entityType].find((field) => field.name === 'equipmentType'));
            equipmentCategory = normalizeImportSelect(importRowValue(row, ['equipmentCategory']), IMPORT_FIELD_DEFINITIONS[entityType].find((field) => field.name === 'equipmentCategory'));
            if (equipmentType) {
              const result = await client.query(`INSERT INTO vyavastha_equipment_types(id,name,active,created_by) VALUES($1,$2,true,$3) ON CONFLICT (lower(name)) DO UPDATE SET active=true RETURNING id,name`, [`equipment-type-${randomUUID()}`, equipmentType, req.user.id]);
              equipmentTypeId = result.rows[0].id;
            }
            if (equipmentCategory) {
              const result = await client.query(`INSERT INTO vyavastha_equipment_categories(id,name,active,created_by) VALUES($1,$2,true,$3) ON CONFLICT (lower(name)) DO UPDATE SET active=true RETURNING id,name`, [`equipment-category-${randomUUID()}`, equipmentCategory, req.user.id]);
              equipmentCategoryId = result.rows[0].id;
            }
            equipmentMake = importRowValue(row, ['equipmentMake']);
            calibrationRange = importRowValue(row, ['calibrationRange']);
            calibratedOn = normalizeImportDate(importRowValue(row, ['calibratedOn', 'lastCalibratedOn']), 'Calibrated On');
            calibrationDueDate = normalizeImportDate(importRowValue(row, ['calibrationDueDate']), 'Calibration Due Date');
            certificateNumber = importRowValue(row, ['certificateNumber']);
            if (calibratedOn && calibrationDueDate && calibrationDueDate < calibratedOn) throw bad('Calibration Due Date cannot be before Calibrated On.');
          }
          payload = {
            ...payload,
            ...(assetType === 'machinery' ? { machineType, machineCategory, machineMake: importRowValue(row, ['machineMake']) } : {}),
            ...(assetType === 'equipment' ? { equipmentType, equipmentCategory, equipmentMake, calibrationRange, lastCalibratedOn: calibratedOn, calibrationDueDate, certificateNumber } : {})
          };
          await client.query(
            `INSERT INTO vyavastha_assets(id,asset_id,asset_type,name,status,department,department_record_id,
              assigned_employee_id,assigned_employee_record_id,assigned_employee_name,location,serial_number,model_number,
              purchase_cost,purchase_date,warranty_period_days,maintenance_frequency_days,next_maintenance_date,
              machine_type,machine_type_id,machine_category,machine_category_id,machine_make,
              equipment_type,equipment_type_id,equipment_category,equipment_category_id,equipment_make,
              calibration_range,last_calibrated_on,calibration_due_date,certificate_number,
              description,payload,created_by,updated_by)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34::jsonb,$35,$35)`,
            [`asset-${randomUUID()}`, assetId, assetType, name, normalizedStatus || 'Active', department, departmentRecordId,
              employee?.employee_id || '', employee?.id || null, importRowValue(row, ['employeeName']) || employee?.name || '',
              importRowValue(row, ['location']), serialNumber, modelNumber, purchaseCost, purchaseDate || null,
              warrantyPeriodDays, maintenanceFrequencyDays, calculatedNextMaintenance || null,
              machineType, machineTypeId, machineCategory, machineCategoryId, importRowValue(row, ['machineMake']),
              equipmentType, equipmentTypeId, equipmentCategory, equipmentCategoryId, equipmentMake,
              calibrationRange, calibratedOn || null, calibrationDueDate || null, certificateNumber,
              importRowValue(row, ['description']), JSON.stringify(payload), req.user.id]
          );
          result.success += 1;
          result.records.push({ row: rowNumber, status: 'imported', identifier: assetId });
        }
      } catch (error) {
        result.failed += 1;
        result.errors.push({ row: rowNumber, message: error.message || 'Validation failed.' });
      }
    }

    if (!preview) {
      const summary = {
        total: result.total,
        imported: result.success,
        failed: result.failed,
        skipped: result.skipped,
        errors: result.errors
      };
      await client.query(
        `INSERT INTO vyavastha_import_jobs(id,entity_type,file_name,status,summary,created_by)
         VALUES($1,$2,$3,'Completed',$4::jsonb,$5)`,
        [`import-${randomUUID()}`, entityType, fileName, JSON.stringify(summary), req.user.id]
      );
      await client.query(
        `INSERT INTO erp_audit_log(user_id,email,role,module,record_id,record_label,action,reason,after_values)
         VALUES($1,$2,$3,'data-import',$4,$5,'IMPORT','',$6::jsonb)`,
        [req.user.id, req.user.email, req.user.role, `import-${randomUUID()}`, fileName, JSON.stringify(summary)]
      );
    }
    await client.query(preview ? 'ROLLBACK' : 'COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  res.status(preview ? 200 : 201).json({
    record: {
      id: preview ? '' : `import-${randomUUID()}`,
      entityType,
      fileName,
      status: preview ? 'Ready for review' : 'Completed',
      summary: {
        total: result.total,
        imported: result.success,
        failed: result.failed,
        skipped: result.skipped,
        errors: result.errors
      },
      rowResults: result.records
    }
  });
});

router.get('/reports',async(req,res)=>{
  if(!isAdmin(req)&&!isManager(req)) throw forbidden('Administrative report access is restricted to administrators and managers.');
  const [assets,complaints,purchaseRequests] = await Promise.all([
    getPool().query('SELECT count(*) AS count FROM vyavastha_assets WHERE deleted_at IS NULL'),
    getPool().query('SELECT count(*) AS count FROM vyavastha_complaints WHERE deleted_at IS NULL'),
    getPool().query('SELECT count(*) AS count FROM vyavastha_purchase_requests WHERE deleted_at IS NULL')
  ]);
  res.json({records:{assets:Number(assets.rows[0].count),complaints:Number(complaints.rows[0].count),purchaseRequests:Number(purchaseRequests.rows[0].count)}});
});

export default router;

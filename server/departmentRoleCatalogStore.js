import { getPool } from './database.js';
import { DEPARTMENT_ROLE_OPTIONS, normalizeDepartment, normalizeEmployeeAssignments } from './departmentAccess.js';
import { permissionAssignmentKey, stableDepartmentId, stableRoleId } from '../shared/roleIdentity.js';

const rowDate = (value) => value?.toISOString?.() || value || null;

const departmentFromRow = (row) => ({
  id: row.id,
  name: row.name,
  active: row.active,
  version: Number(row.version),
  createdAt: rowDate(row.created_at),
  updatedAt: rowDate(row.updated_at),
  deletedAt: rowDate(row.deleted_at),
  deletedBy: row.deleted_by || null,
  deleteReason: row.delete_reason || '',
});

const roleFromRow = (row) => ({
  id: row.id,
  departmentId: row.department_id,
  department: row.department,
  name: row.name,
  roleKey: row.role_key,
  active: row.active,
  version: Number(row.version),
  createdAt: rowDate(row.created_at),
  updatedAt: rowDate(row.updated_at),
  deletedAt: rowDate(row.deleted_at),
  deletedBy: row.deleted_by || null,
  deleteReason: row.delete_reason || '',
});

const permissionFromRow = (row) => ({
  departmentId: row.department_id,
  roleId: row.role_id,
  department: row.department,
  roleKey: row.role_key,
  permissions: Array.isArray(row.permissions) ? row.permissions : [],
  version: Number(row.version),
  updatedAt: rowDate(row.updated_at),
});

export const readDepartmentRoleCatalogs = async (executor = getPool()) => {
  const departmentsResult = await executor.query('SELECT * FROM department_catalog ORDER BY lower(name),id');
  const rolesResult = await executor.query('SELECT * FROM role_catalog ORDER BY lower(department),lower(name),id');
  const permissionsResult = await executor.query('SELECT * FROM role_permission_catalog ORDER BY department_id,role_id');
  return {
    departments: departmentsResult.rows.map(departmentFromRow),
    roles: rolesResult.rows.map(roleFromRow),
    permissions: permissionsResult.rows.map(permissionFromRow)
  };
};

export const validateEmployeeCatalogAssignments = async (employee, executor = getPool(), existingEmployee = null) => {
  const assignmentError = employee?.departmentAssignments !== undefined && !Array.isArray(employee.departmentAssignments)
    ? 'Department assignments must be a list.'
    : '';
  if (assignmentError) return assignmentError;
  const catalogs = await readDepartmentRoleCatalogs(executor);
  const assignments = normalizeEmployeeAssignments(employee);
  const existingAssignments = normalizeEmployeeAssignments(existingEmployee || {});
  for (const assignment of assignments) {
    const department = normalizeDepartment(assignment.department);
    const builtInDepartment = Object.hasOwn(DEPARTMENT_ROLE_OPTIONS, department);
    const departmentRecord = catalogs.departments.find((item) =>
      normalizeDepartment(item.name) === department && !item.deletedAt
    );
    if (!builtInDepartment && !departmentRecord) return `Department '${department}' no longer exists or is inactive.`;

    const departmentId = stableDepartmentId(department, catalogs.departments);
    const source = (employee.departmentAssignments || []).find((entry) => normalizeDepartment(entry.department) === department);
    if (source?.departmentId && String(source.departmentId) !== departmentId) return 'Department assignment does not match the saved department ID.';

    const builtInRole = (DEPARTMENT_ROLE_OPTIONS[department] || []).some((role) => role.roleKey === assignment.roleKey);
    const customRole = catalogs.roles.find((item) =>
      item.departmentId === departmentId &&
      String(item.roleKey).toLowerCase() === String(assignment.roleKey).toLowerCase() &&
      !item.deletedAt
    );
    const roleId = stableRoleId(department, assignment.roleKey, catalogs.roles, catalogs.departments);
    if (source?.roleId && String(source.roleId) !== roleId) return `Role assignment does not match the saved role ID for '${department}'.`;
    const retainedAssignment = existingAssignments.some((existing) =>
      existing.department === department &&
      String(existing.roleKey).toLowerCase() === String(assignment.roleKey).toLowerCase() &&
      stableDepartmentId(existing.department, catalogs.departments) === departmentId &&
      stableRoleId(existing.department, existing.roleKey, catalogs.roles, catalogs.departments) === roleId
    );
    if (!builtInDepartment && (departmentRecord?.active === false) && !retainedAssignment) {
      return `Department '${department}' is inactive and cannot be newly assigned.`;
    }
    if (!builtInRole && !customRole) return `Role '${assignment.role}' no longer exists or is inactive in '${department}'.`;
    if (!builtInRole && customRole.active === false && !retainedAssignment) {
      return `Role '${assignment.role}' is inactive and cannot be newly assigned in '${department}'.`;
    }
  }
  return null;
};

export const resolveRolePermission = (catalogs, departmentId, roleId) =>
  catalogs.permissions.find((entry) => permissionAssignmentKey(entry.departmentId, entry.roleId) === permissionAssignmentKey(departmentId, roleId)) || null;

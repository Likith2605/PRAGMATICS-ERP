export const VYAVASTHA_LEGACY_ROLES = Object.freeze({
  ADMIN: 'admin',
  MANAGER: 'manager',
  STAFF: 'staff'
});

export const legacyRoleForPragmaticsRole = (roleKey = '', role = '') => {
  const key = String(roleKey || '').toLowerCase();
  const label = String(role || '').toLowerCase();
  if (key === 'admin' || key === 'administrator' || label === 'administrator') {
    return VYAVASTHA_LEGACY_ROLES.ADMIN;
  }
  if (key.endsWith('_manager') || key === 'store_incharge' || label.includes('manager') || label.includes('in-charge')) {
    return VYAVASTHA_LEGACY_ROLES.MANAGER;
  }
  return VYAVASTHA_LEGACY_ROLES.STAFF;
};

export const isVyavasthaAdminRole = (roleKey = '', role = '') =>
  legacyRoleForPragmaticsRole(roleKey, role) === VYAVASTHA_LEGACY_ROLES.ADMIN;

export const isVyavasthaManagerRole = (roleKey = '', role = '') =>
  legacyRoleForPragmaticsRole(roleKey, role) === VYAVASTHA_LEGACY_ROLES.MANAGER;

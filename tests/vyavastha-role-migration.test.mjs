import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [comparison, migration, machineryMigration, routeSource, appSource, sidebarSource, mappingSource, purchaseSource, notificationSource, pageSource] = await Promise.all([
  readFile('docs/vyavastha-role-comparison.md', 'utf8'),
  readFile('migrations/076_vyavastha_role_module.sql', 'utf8'),
  readFile('migrations/078_vyavastha_machinery_assets.sql', 'utf8'),
  readFile('server/vyavasthaRoutes.js', 'utf8'),
  readFile('src/App.jsx', 'utf8'),
  readFile('src/components/Sidebar.jsx', 'utf8'),
  readFile('shared/vyavasthaRoleMapping.js', 'utf8'),
  readFile('server/purchaseRequestRoutes.js', 'utf8'),
  readFile('server/notificationRoutes.js', 'utf8'),
  readFile('src/pages/VyavasthaModulePage.jsx', 'utf8')
]);

assert.match(comparison, /Old Admin access[\s\S]*Old Employee access/);
assert.match(comparison, /Role mapping/i);
assert.match(migration, /CREATE TABLE IF NOT EXISTS vyavastha_assets/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS vyavastha_complaints/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS vyavastha_purchase_requests/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS vyavastha_skill_matrices/);
assert.match(routeSource, /router\.post\('\/assets'/);
assert.match(routeSource, /router\.post\('\/complaints'/);
assert.match(routeSource, /router\.post\('\/purchase-requests'/);
assert.match(routeSource, /requested_by_employee_id/);
assert.match(routeSource, /Only administrators or managers may update skill matrices/);
assert.match(routeSource, /Administrator access is required for imports/);
assert.match(appSource, /VyavasthaModulePage/);
assert.match(appSource, /\/vyavastha\/:tab/);
assert.doesNotMatch(sidebarSource, /label: 'Dashboard', path: '\/vyavastha'/);
assert.doesNotMatch(pageSource, /dashboard/i);
assert.match(pageSource, /!MODULE_TABS\.has\(routeTab\)[\s\S]*navigate\('\/vyavastha\/it-assets'/);
assert.match(appSource, /path="\/vyavastha" element={<Navigate to="\/vyavastha\/it-assets" replace \/>}/);
assert.match(routeSource, /router\.get\('\/reports'/);
assert.match(sidebarSource, /label: 'Import', path: '\/vyavastha\/import'/);
assert.match(sidebarSource, /Machinery Assets/);
assert.match(mappingSource, /legacyRoleForPragmaticsRole/);
assert.match(routeSource, /complaintCanAccess/);
assert.match(routeSource, /Managers may view only assets in their department/);
assert.match(routeSource, /Managers may approve purchase requests only from their department/);
assert.match(routeSource, /Managers may update skill matrices only for employees in their department/);
assert.match(routeSource, /CREATE Vy|createVyNotification|createVyNotification/);
assert.match(purchaseSource, /isManager\(req\)[\s\S]*payload->>'department'/);
assert.match(purchaseSource, /Purchase Request not found for your employee identity/);
assert.match(notificationSource, /return department \? \{ allDepartments/);
assert.match(pageSource, /Create asset/);
assert.match(pageSource, /Create complaint/);
assert.match(pageSource, /Create purchase request/);
assert.match(pageSource, /accept=".csv,text\/csv"/);
assert.match(machineryMigration, /CREATE TABLE IF NOT EXISTS vyavastha_machinery_categories/);
assert.match(machineryMigration, /CREATE TABLE IF NOT EXISTS vyavastha_asset_attachments/);

const mapping = await import('../shared/vyavasthaRoleMapping.js');
assert.equal(mapping.legacyRoleForPragmaticsRole('admin', 'Administrator'), 'admin');
assert.equal(mapping.legacyRoleForPragmaticsRole('production_manager', 'Production Manager'), 'manager');
assert.equal(mapping.legacyRoleForPragmaticsRole('production_employee', 'Production Employee'), 'staff');

console.log('Vyavastha role migration source checks passed.');

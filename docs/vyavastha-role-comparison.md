# Vyavastha Role Comparison

| Feature | Old Admin access | Old Employee access | Old Manager access | New PRAGMATICS1 Admin | New PRAGMATICS1 Employee |
|---|---|---|---|---|---|
| Dashboard | Full asset, employee, complaint and purchase-request metrics; asset-health summary | Overview, assigned assets, due maintenance, skill summary and own purchase requests | Department asset/complaint metrics | Administrator dashboard with the equivalent management summary | Employee dashboard scoped to the signed-in employee |
| Assets | CRUD for IT, machinery and equipment assets | View assigned assets; update permitted maintenance/status fields | View and update department assets; no asset creation/deletion in UI | Administrator CRUD and maintenance management | Employee view plus maintenance/status operations for assigned assets |
| Purchase Requests | View all; approve/reject item or request status | Create, view, edit pending and print own requests | View department requests and approve/reject in the purchase workflow | Existing ERP purchase workflow plus admin approval/delete | Create and track only own request records |
| Complaints | Full view, assignment, status control and record management | Create, view own/visible complaints, attachments and status visibility | Department-only view/edit/status and assignment workflow | Full complaint management and assignment | Create, attach, update allowed fields and track own complaints |
| Maintenance | Schedule, reminders, status and maintenance history | View due maintenance and complete permitted maintenance updates | Department asset maintenance and reminders | Administrator scheduling/reminders/status | Assigned-asset due list and permitted completion |
| Employees | Employee CRUD, directory and skill-matrix management | View own employee details and own skill matrix | Department staff visibility and employee skill editing in the old manager dashboard | Employee Master administrator operations | Own-profile and own skill-matrix view |
| Skill Matrix | Read/manage all employee skill matrices | Read own matrix and print it | Edit department employee skill data in legacy UI | Administrator manage-all | Employee read-own, print-own |
| Import | Admin-only `/import` page and CSV imports for employees/assets/customers/vendors | No employee import access | No manager import route in old UI | Administrator import administration | No import access |
| Notifications | Protected notifications and administrative reminders | Protected own/operational notifications | Protected manager notifications | Administrator all relevant notifications | Employee notification records limited to own/assigned/department activity |
| Reports | Full reports tab | No dedicated reports tab in StaffDashboard | Purchase/manager screens and complaint/asset views | Existing ERP reports plus migrated administrative reports | No administrative reports; own data is accessible only in employee dashboard |
| Vendors/Customers | Admin management | Read access is present in some protected APIs but no dedicated Staff navigation | No dedicated manager item in the legacy sidebar | Existing ERP and old-equivalent Admin management | No administrative customer/vendor management |

Role mapping:

- Old `admin` -> PRAGMATICS1 `Administrator` / `roleKey=admin`
- Old `manager` -> PRAGMATICS1 department Manager role (for example Sales Manager, Purchase Manager, Production Manager, Store Manager/In-charge)
- Old `staff` -> PRAGMATICS1 department Employee role (Sales Employee, Purchase Employee, Production Employee, Store Employee)

Source evidence:

- Old frontend role dashboards: `Dashboard/Dashboard.js`, `AdminDashboard.js`, `ManagerDashboard.js`, `StaffDashboard.js`
- Old frontend navigation: `Common/Sidebar.js`
- Old backend authorization: `middleware/auth.js`
- Old asset restrictions: `routes/assets.js`, `routes/itAssets.js`, `routes/machineryAssets.js`, `routes/equipmentAssets.js`
- Old purchase restrictions and ownership: `routes/purchaseRequests.js`, `controllers/purchaseRequestController.js`
- Old complaint scoping: `routes/complaints.js`, `controllers/complaintController.js`
- Old employee and skill routes: `routes/employee.js`
- Old import route: `routes/import.js` and `/import` frontend route

Security note: several legacy employee/import routes use authentication only or have no route-level role middleware. The migration enforces the UI-equivalent restrictions above in PRAGMATICS1 at backend route level; it does not reproduce legacy insecure access.

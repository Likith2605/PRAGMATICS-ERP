# Employee Credential Storage and Login Audit

## Scope and verification limits

This is a read-only source audit of the current worktree. No source code or database records were changed. No real employee login was attempted, no credentials or hashes were read, and no `.env` or database connection setting was opened.

The database was not queried. Its identity could not be positively verified from a safe, non-secret source, so no database connection was made. Table and column descriptions below are verified from migrations and SQL statements, not from live schema/data. This report does not establish whether any particular legacy row has an empty or plaintext password value.

Some employee-related source files were already modified in the worktree at the time of this audit. They were read as-is and left unchanged.

## 1. Employee creation flow

1. The Utilities → Employees screen is implemented by `src/pages/EmployeeMasterPage.jsx`.
   - `openAdd()` initializes the form and proposes the next employee ID.
   - The Add Employee form holds name, employee ID, email/login ID, password, mobile, designation, joined date, and department/role assignments in React component state.
   - `handleSave()` validates the form, normalizes the email and employee ID, resolves department/role IDs, and sends the payload.
   - For creation it calls `createEmployee({ ...payload, active: true })`; the Save Employee button invokes `handleSave()`.
2. `src/services/employeeApi.js` implements `createEmployee()` and sends JSON to `POST /api/employees`, with an idempotency token and the current bearer authorization header from `src/utils/auth.js`.
3. `server.js` mounts `employeeRoutes.js` at `/api/employees`.
4. `server/employeeRoutes.js` handles `router.post('/', requireAdmin, ...)`:
   - Normalizes the record and department assignments.
   - Validates catalog assignments.
   - Requires a password if a login email is supplied and validates its complexity/maximum length.
   - Hashes a supplied password with `hashEmployeePassword()`.
   - Inserts employee columns and JSON data into PostgreSQL inside a transaction.
   - Writes an audit row and returns a sanitized employee view.
5. On edit, `EmployeeMasterPage.handleSave()` calls `updateEmployee()`, which sends `PUT /api/employees/:employeeId`. The backend uses optimistic version checking. A blank password retains the current hash; a supplied new password follows the same hashing path as creation.

## 2. PostgreSQL storage

### Employee table

Migration `migrations/048_employee_master.sql` defines `employees`.

Relevant columns:

| Purpose | Column(s) |
|---|---|
| Internal record key | `id` (primary key) |
| Employee ID | `employee_id` |
| Login identity | `email` |
| Password credential | `password_hash` |
| Account status | `active`, `deleted_at`, `deleted_by`, `delete_reason`, `deleted_was_active` |
| Primary/summary assignment | `department`, `role`, `role_key` |
| Employee profile | `name`, `mobile`, `designation`, `joined_date` |
| Full department/role assignments | `department_assignments` (`jsonb`) |
| Other non-core fields | `payload` (`jsonb`) |
| Version/idempotency/audit metadata | `version`, `create_token`, `created_by`, `updated_by`, timestamps, `source_key`, `legacy_id` |

There is no distinct username column: employee login uses `email`. `employee_id` is not accepted as a login name by the current login flow.

The database has a case-insensitive unique index on `lower(employee_id)` with no deleted-row predicate, so soft deletion does not free an Employee ID. The case-insensitive email unique index applies to non-empty email addresses where `deleted_at IS NULL`; inactive, non-deleted accounts continue to reserve their email, while a soft-deleted account does not.

### Department and role storage

`department_assignments` stores the employee's assignments as JSONB objects, including department/role names and stable IDs/keys where available. Summary assignment columns also store the first assignment.

Related catalog tables are defined in `migrations/049_department_role_catalog.sql`:

- `department_catalog`: department identities and active/deleted state.
- `role_catalog`: role identities, department relationship, role key and active/deleted state.
- `role_permission_catalog`: permissions JSONB keyed by department and role IDs.

Assignments are checked against these catalogs by `server/departmentRoleCatalogStore.js`. During authentication, role permissions are resolved from the current catalog rather than relying solely on browser-provided role data.

### Sessions

`migrations/009_admin_auth_audit.sql` defines `erp_sessions`. It stores `token_hash`, user/session display and role fields, `created_at`, `expires_at`, and `revoked_at`; it does not store the raw bearer token or employee password hash.

## 3. Password security

### Verified behavior

- Password hashing is backend-side, in `server/employeeCredentials.js`.
- New and updated passwords use Node.js `crypto.scrypt` with a random 16-byte salt and a 64-byte derived key. The stored form is encoded with a `scrypt$...` prefix.
- Password comparisons for recognized scrypt entries use `timingSafeEqual`.
- Employee create/update SQL stores the resulting hash in `employees.password_hash`; it does not put the password into the employee JSON payload.
- Employee update with a blank password retains the existing database hash.
- Employee responses derive `hasLoginPassword` as a boolean and do not select/map `password_hash` into the normal employee record. Create/update responses use `publicEmployee()`, which removes credential-like fields recursively.
- The employee route replaces the password with a placeholder before computing the idempotency request hash. Auditing uses `safeAuditValues()`, which filters password/token/secret/credential-named fields.
- The login password is held temporarily in React state, sent in the login request body, and cleared after a successful login. No password is written by the inspected Employee Master or login code to LocalStorage, SessionStorage, IndexedDB, or cookies.

### Security observations requiring follow-up

1. **Legacy plaintext comparison fallback — verified code path; live data unknown.** `verifyEmployeePassword()` treats any stored value that does not match the scrypt encoding as a candidate plaintext value and compares it directly to the submitted password. `hashLegacyEmployeePassword()` exists but no caller was found in the active source search. This means the implementation supports plaintext-valued legacy credential rows rather than rejecting them or necessarily upgrading them at login. No database rows were inspected, so this audit cannot say whether such rows exist.
2. **Empty stored password edge case — verified conditional behavior; live data unknown.** The same fallback compares empty strings as equal, and the backend login route does not independently reject an empty submitted password. Employee Master normally requires a password when an email is set, but the schema allows an empty `password_hash` by default. If a login-enabled row with an empty value exists from a legacy/import/manual path, the verifier can accept an empty password. No such row was checked.
3. **Employee GET payload hardening — conditional risk.** `employeeRecordFromRow()` spreads `row.payload`, while `GET /api/employees` and `GET /api/employees/:employeeId` return that mapped record directly. Current writes filter credential-like keys from `payload`, and create/update views and directory responses are sanitized. However, the GET path does not itself call `publicEmployee()`; if an older row contains sensitive properties inside `payload`, those properties could be returned to an authorized employee-directory reader. Whether any such row exists is unverified.
4. Password length/complexity rules are checked in both frontend and backend for normal Employee Master creation/update. Server-side validation is authoritative.
5. The inspected employee/auth routes do not log submitted passwords. This is a source review finding, not a proof about external proxy/access logs or uninspected infrastructure.

## 4. Employee Portal login

1. `src/pages/LoginPage.jsx` collects email and password. Its `handleLogin()` posts `{ email, password, portal }` to `POST /api/auth/login`.
2. There is a frontend restriction: `validateEmail()` currently accepts only addresses ending in `@gmail.com`. The employee table and backend employee validation accept general valid email addresses. Therefore, a non-Gmail employee login created through Employee Master can be rejected by the current login UI before the request reaches the server.
3. `server/auth.js` handles `POST /login`. For the Employee Portal it calls `findEmployeeForAuthentication()` in `server/employeeStore.js`.
4. The PostgreSQL lookup can match internal ID, Employee ID, or email, but the subsequent login predicate requires `employee.email` to match the submitted email. In practice, Employee ID is not a supported login identifier; email is.
5. Employee login is rejected when the account is missing, soft-deleted, inactive, marked as an Administrator account, or has an email mismatch. The password is checked by `verifyEmployeePassword()`.
6. `roleStateFor()` reads department/role catalogs and resolves the employee's active assignments and role permissions. The initial login response contains the assignment list and selected department/role.
7. On success, the server creates a random bearer token, stores only its SHA-256 hash in `erp_sessions`, and returns the raw token once with user data and an expiry time. `ERP_SESSION_TTL_HOURS` controls session lifetime; the source default is 12 hours.
8. For authenticated requests, `authenticateRequest()` hashes the presented bearer token, checks the matching session has not expired or been revoked, then reloads the employee and current assignments. A deleted or inactive employee is denied even if a session row otherwise exists. The `X-ERP-Department` header selects only an assignment belonging to that employee.
9. Deactivation and soft deletion revoke matching sessions. Restore reactivates according to the saved prior status, but does not restore previously revoked sessions.

The Admin Portal is separate: the admin identity is checked against server environment settings, not the Employee Master password hash. No environment values were read.

## 5. Browser-side storage

- **Employee password/password hash:** Not stored by the inspected application code in browser storage. Passwords exist briefly in form/component state and are sent in request bodies.
- **Authentication token:** Stored in `localStorage` under `erp_auth` by `src/utils/auth.js`; requests send it as a bearer token. This is persistent browser storage, not an HttpOnly cookie.
- **Employee profile and role information:** The login user object, including email/name/role/department assignments and permissions returned by the server, is saved alongside the token in `erp_auth`. Employee Master list data is held in React state after API loading.
- **SessionStorage/IndexedDB/cookies:** No auth credential storage in these mechanisms was found in the inspected code. This does not account for browser password-manager behavior: the form uses standard username/current-password autocomplete attributes, so a browser password manager may offer to save or autofill credentials.
- `src/App.jsx` verifies a saved token through `/api/auth/me` at startup and periodically refreshes current permissions. Logout calls `/api/auth/logout` and removes `erp_auth`.
- The ERP state synchronization excludes `erp_auth` from generic shared state snapshots.
- In the Vite development path, the frontend constructs an `http://<host>:3001/api` URL. Production/proxy TLS configuration was not inspected; therefore encryption in transit outside a local development setup is unverified.

## 6. Security and consistency checks

### Verified controls

- Employee create/update/delete/restore endpoints require Administrator authorization.
- Employee ID uniqueness is enforced by PostgreSQL, including for soft-deleted rows. Email uniqueness is enforced for non-empty email addresses on non-deleted rows. Backend unique conflicts are returned as HTTP 409.
- Inactive and deleted employees cannot authenticate. Directory references exclude inactive and deleted employees.
- Deactivation requires a reason in the backend and revokes existing sessions. Soft deletion also revokes existing sessions and retains the row.
- A deleted employee must be explicitly restored. Restore checks department/role assignments and may reject restoration if dependencies have become invalid.
- Role/dept assignment is validated against the catalogs; authenticated requests derive permission state server-side and reject unassigned department selection.
- Employee ID/email collisions are surfaced by database uniqueness constraints; create/update also use transaction and optimistic version checks.
- Employee credential values are removed from normal create/update responses and audit snapshots.
- No employee hardcoded password was found in the inspected Employee Master/auth implementation.

### Other scoped observations

- `server/qcSyncClient.js` contains a built-in fallback credential for its separate QualityApp sync integration when environment configuration is absent. This is not an Employee Portal credential, and its actual deployment use was not verified. Configure that integration explicitly with a secret if it is enabled.
- The current Employee Portal Gmail-only frontend check conflicts with backend support for arbitrary valid email domains.
- Static source search found no login rate-limiting middleware in `server.js` or `server/auth.js`; deployment-level rate limiting was not inspected.
- No login attempts were made using real employee credentials.

## 7. Automated tests and database verification

- Automated tests were not run. The available employee/auth integration tests create and delete fixture records in a database; running them would conflict with the read-only restriction.
- Existing test source was inspected. `tests/employee-master-api.test.mjs` asserts that new employee passwords are stored with the scrypt prefix and omitted from responses. `tests/auth-login.test.mjs` has safeguards requiring the named `vyavastha_test` database before its fixture operations, and covers login, department switching, and authorization. These are test assertions, not tests executed during this audit.
- No database connection was attempted; consequently, `SELECT current_database()` was not run and live row contents, constraint state, and actual password formats remain unverified.

## 8. Issues found

1. **Conditional password-verifier weakness:** non-scrypt stored values are compared as plaintext; empty stored values can match empty submissions. The presence of affected rows is unknown because the database was not inspected.
2. **Login identifier validation mismatch:** Employee Master/backend accept general valid email addresses, but the login UI allows only Gmail addresses.
3. **Conditional response hardening gap:** employee GET responses spread JSONB payload fields without applying the recursive public-response sanitizer. Current writes filter credential-like keys, but old-row contents are unknown.
4. **Development transport configuration:** the Vite API URL uses HTTP. Deployment TLS behavior is outside this source-only audit.
5. **Separate integration default:** QualityApp sync has a source-code fallback credential if not configured.

No finding above was confirmed against live employee records, actual credentials, or production infrastructure.

**LAN verification: EXCLUDED FROM SCOPE — NOT PERFORMED.**

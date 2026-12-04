# Business data reset

`scripts/reset-business-data.js` is a one-off CLI reset. It is not an HTTP endpoint.
It preserves the customer, vendor, employee, inventory-item and system masters,
keeps security audit history, and resets transaction numbering to `0001`.
It also clears inventory quantities while retaining item definitions.

The script defaults to dry-run and prints the public-table counts and actions.
It refuses unclassified tables or state keys, checks the foreign-key cascade
graph, and requires a verified PostgreSQL dump plus a verified drawing-storage
copy before opening its reset transaction.

## Run

Apply migrations first, stop the Node server, then inspect a dry run:

```powershell
npm run db:migrate
node scripts/reset-business-data.js
```

Only after reviewing the printed target database and table plan, execute:

```powershell
node scripts/reset-business-data.js --execute --confirm "DELETE ALL BUSINESS DATA" --database-name vyavashta_test
```

The expected database name is `vyavashta_test`. The script prints the database
name parsed from `DATABASE_URL`; `--database-name` must match it exactly. It
refuses production mode or a different database name unless `--allow-production`
is explicitly passed. That flag is an override, not a safety check replacement.

On success, the script prints the verified backup paths and restore instructions.
Keep both the database backup and drawing backup. After the reset, restart the
Node server before users reconnect. Their browser cache is cleared when it sees
the new reset epoch; old-epoch state, record, availability, and enquiry sync
requests are rejected by the server.

## Tests

Run the focused reset-plan and cache-reset checks with:

```powershell
node tests/reset-business-data.test.mjs
```

The CLI has not been run against the configured database. Any end-to-end reset
test must use a separate, disposable PostgreSQL database with `pg_dump` and
`pg_restore` available; never point that test at the real ERP database.

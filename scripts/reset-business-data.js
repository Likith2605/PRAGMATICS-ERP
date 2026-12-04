import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { createReadStream } from 'node:fs';
import {
    access,
    copyFile,
    mkdir,
    readdir,
    rename,
    stat,
    writeFile,
    realpath
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { resolveLegacyDrawingPath } from '../server/ballooningDrawingStorage.js';

const { Pool } = pg;
const PROJECT_ROOT = resolve(fileURLToPath(new URL('..',
    import.meta.url)));
const EXPECTED_DATABASE_NAME = 'vyavashta_test';
const EXECUTE_CONFIRMATION = 'DELETE ALL BUSINESS DATA';
const INVENTORY_MASTER_KEY = 'inventoryItems';
const INVENTORY_DERIVED_FIELDS = new Set([
    'currentqty', 'reservedqty', 'availableqty', 'stockqty', 'onhandqty',
    'reservedquantity', 'availablequantity', 'onhandquantity',
    'current_qty', 'reserved_qty', 'available_qty', 'stock_qty', 'on_hand_qty',
    'reserved_quantity', 'available_quantity', 'on_hand_quantity'
]);

const KEEP_TABLES = new Set([
    'customers', 'vendors', 'employees', 'inventory_items',
    'company_settings', 'uom_master', 'inventory_categories',
    'material_master', 'machines', 'department_catalog', 'role_catalog',
    'role_permission_catalog', 'erp_sessions', 'schema_migrations',
    'erp_audit_log', 'quality_instruments', 'erp_system_settings'
]);

const TRUNCATE_ALLOWLIST = new Set([
    'ballooning_projects', 'ballooning_drawings', 'ballooning_balloons',
    'ballooning_characteristics', 'ballooning_inspections', 'ballooning_approvals',
    'bom_headers', 'bom_items', 'bom_audit',
    'commercial_returns', 'commercial_return_items',
    'customer_advances', 'customer_advance_adjustments', 'customer_advance_audit',
    'supplier_advances', 'supplier_advance_adjustments', 'supplier_advance_audit',
    'customer_invoices', 'customer_invoice_items', 'customer_invoice_audit',
    'customer_purchase_orders', 'customer_purchase_order_items',
    'delivery_challans', 'delivery_challan_items', 'delivery_challan_audit',
    'sales_orders', 'sales_order_items',
    'quotations', 'quotation_items',
    'export_invoices', 'export_invoice_items', 'export_invoice_audit',
    'vendor_enquiries', 'vendor_quotations',
    'purchase_requests', 'purchase_request_items', 'purchase_request_audit',
    'purchase_indents', 'purchase_indent_quality_checks',
    'purchase_indent_quality_audit', 'purchase_indent_qc_stock_movements',
    'purchase_indent_qc_stock_audit',
    'purchase_orders', 'purchase_order_audit',
    'supplier_invoices', 'supplier_invoice_audit',
    'material_receipts', 'material_receipt_items', 'material_receipt_audit',
    'material_receipt_inspections', 'material_receipt_inspection_items',
    'material_receipt_inspection_audit',
    'receipt_stock_movements', 'receipt_stock_movement_audit',
    'material_requests', 'material_request_items',
    'store_issues', 'store_issue_items', 'store_returns', 'store_return_items',
    'material_issue_audit',
    'stock_transfers', 'stock_transfer_items',
    'stock_verifications', 'stock_verification_items',
    'stock_ledger_entries', 'inventory_batches',
    'inventory_location_balances', 'inventory_location_batch_balances',
    'production_requirements', 'production_requirement_items',
    'production_entries', 'production_operation_entries',
    'job_cards', 'job_card_items', 'job_card_operations', 'job_card_audit',
    'ht_outsource_requests', 'ht_outsource_audit',
    'quality_checks', 'quality_dimensions', 'quality_dispatches',
    'quality_drawings', 'quality_measurements',
    'incoming_quality_checks', 'incoming_quality_check_items',
    'incoming_rejection_reports', 'incoming_rejection_report_items',
    'tally_export_files', 'tally_export_history',
    'procurement_record_audit', 'enquiry_tombstones', 'master_idempotency',
    'quotation_sequences', 'customer_po_sequences', 'customer_invoice_sequences',
    'export_invoice_sequences', 'procurement_sequences', 'production_sequences',
    'advance_sequences', 'store_sequences',
    'enquiries', 'enquiry_records', 'project_requests', 'projectRequests'
]);

const REQUIRED_TABLES = new Set([
    'customers', 'vendors', 'employees', 'inventory_items', 'erp_audit_log',
    'erp_sessions', 'schema_migrations', 'erp_state', 'module_records',
    'file_blobs', 'file_checksum_verifications', 'ballooning_drawings',
    'erp_system_settings'
]);

const KEEP_STATE_KEYS = new Set([
    'customQuotationTemplates', 'termsAndConditionsTemplates',
    'companyProfiles', 'exportProfiles', 'departmentSettings', 'roleSettings',
    'departmentCatalog', 'roleCatalog', 'rolePermissions', 'companySettings',
    'customUnits', 'deletedDefaultUnits', 'customInventoryCategories',
    'deletedDefaultInventoryCategories', 'machines', 'customers', 'vendors',
    'employees', 'customerMaster', 'vendorMaster', 'employeeMaster',
    INVENTORY_MASTER_KEY
]);

const DELETE_STATE_KEY_PATTERN =
    /(?:notification|history|histories|snapshot|dashboard.*seen|sequence|project.?requests?|enquir(?:y|ies)|quotation|purchase|sales.?order|delivery.?challan|invoice|procurement|vendor.?enquir|vendor.?quotation|material.?receipt|material.?request|store.?issue|store.?return|stock.?transaction|stock.?transfer|inventory.?batch|inventory.?location|production|job.?card|bom|quality.?check|rejection|advance|debit.?note|ht.?outsource|tally|balloon|workflow|indent|recycle|dispatch)/i;
const KEEP_STATE_KEY_PATTERN = /(?:template|terms|profile|settings|catalog|permissions?)$/i;

const dateStamp = (date = new Date()) => date.toISOString().replace(/[:.]/g, '-');
const quoteIdentifier = (name) => `"${String(name).replace(/"/g, '""')}"`;
const publicTable = (name) => `public.${quoteIdentifier(name)}`;

export const classifyErpStateKey = (key) => {
    if (KEEP_STATE_KEYS.has(key) || KEEP_STATE_KEY_PATTERN.test(key)) return 'KEEP';
    if (DELETE_STATE_KEY_PATTERN.test(key)) return 'DELETE';
    return 'UNCLASSIFIED';
};

const isMasterFile = (file, masterIds) => {
    const metadata = typeof file.metadata === 'string' ?
        JSON.parse(file.metadata || '{}') :
        (file.metadata || {});
    const masterTypes = new Set(['customer', 'vendor', 'employee', 'inventory', 'inventory_item']);
    const rawType = String(
        metadata.masterType || metadata.ownerType || metadata.entityType || metadata.recordType || ''
    ).toLowerCase();
    const scope = String(file.scope || '').toLowerCase();
    if (['ballooning-drawing', 'drawing', 'workflow', 'quality-report'].includes(scope)) return false;
    const normalizeType = (value) => value
        .replace(/^master[-_ ]?/, '')
        .replace(/[-_ ]?(master|profile|attachment|document)s?$/, '')
        .replace(/^inventoryitem$/, 'inventory_item')
        .replace(/^inventory-item$/, 'inventory_item');
    let type = normalizeType(rawType);
    if (!masterTypes.has(type)) {
        const scopeType = normalizeType(scope);
        if (masterTypes.has(scopeType)) type = scopeType;
    }
    if (!masterTypes.has(type)) {
        if (metadata.customerId) type = 'customer';
        else if (metadata.vendorId) type = 'vendor';
        else if (metadata.employeeId) type = 'employee';
        else if (metadata.itemCode) type = 'inventory_item';
    }
    const reference = metadata.masterId || metadata.ownerId || metadata.recordId ||
        metadata.customerId || metadata.vendorId || metadata.employeeId || metadata.itemCode;
    const ids = masterIds ? .[type];
    return masterTypes.has(type) && Boolean(reference) &&
        (!ids || ids.has(String(reference).toLowerCase()));
};

const stateDataCount = (data) => {
    if (Array.isArray(data)) return data.length;
    if (data && typeof data === 'object') return Object.keys(data).length;
    return data == null ? 0 : 1;
};

const zeroInventoryQuantities = (value) => {
    if (Array.isArray(value)) return value.map(zeroInventoryQuantities);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
        key,
        INVENTORY_DERIVED_FIELDS.has(key.toLowerCase()) ?
        0 :
        zeroInventoryQuantities(child)
    ]));
};

const scanTree = async(root) => {
    const manifest = [];
    const visit = async(directory) => {
        const entries = await readdir(directory, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const fullPath = join(directory, entry.name);
            if (entry.isSymbolicLink()) {
                throw new Error(`Refusing to back up a symbolic link in drawing storage: ${fullPath}`);
            }
            if (entry.isDirectory()) {
                await visit(fullPath);
                continue;
            }
            if (!entry.isFile()) {
                throw new Error(`Refusing to back up a non-regular drawing-storage entry: ${fullPath}`);
            }
            const fileStat = await stat(fullPath);
            const hash = createHash('sha256');
            await new Promise((resolvePromise, rejectPromise) => {
                const stream = createReadStream(fullPath);
                stream.on('data', (chunk) => hash.update(chunk));
                stream.on('error', rejectPromise);
                stream.on('end', resolvePromise);
            });
            manifest.push({
                path: relative(root, fullPath),
                size: fileStat.size,
                sha256: hash.digest('hex')
            });
        }
    };
    await visit(root);
    return manifest;
};

const copyDrawingDirectory = async(source, destination) => {
    await mkdir(source, { recursive: true });
    await mkdir(destination, { recursive: true });
    const before = await scanTree(source);
    for (const entry of before) {
        const from = resolve(source, entry.path);
        const to = resolve(destination, entry.path);
        await mkdir(dirname(to), { recursive: true });
        await copyFile(from, to);
    }
    const after = await scanTree(destination);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
        throw new Error('Drawing storage backup verification failed; no database rows were changed.');
    }
    await writeFile(join(destination, 'backup-manifest.json'), JSON.stringify(after, null, 2), { flag: 'wx' });
    return { fileCount: before.length, bytes: before.reduce((total, item) => total + item.size, 0) };
};

const parseArgs = (args) => {
    const options = { execute: false, allowProduction: false, help: false };
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--execute') options.execute = true;
        else if (argument === '--allow-production') options.allowProduction = true;
        else if (argument === '--help' || argument === '-h') options.help = true;
        else if (argument === '--confirm' || argument === '--database-name') {
            const value = args[index + 1];
            if (!value || value.startsWith('--')) throw new Error(`${argument} requires a value.`);
            options[argument === '--confirm' ? 'confirmation' : 'typedDatabaseName'] = value;
            index += 1;
        } else {
            throw new Error(`Unknown option: ${argument}`);
        }
    }
    return options;
};

const runtimeDatabaseUrl = () => process.env.ERP_TEST_MODE === '1' ?
    process.env.ERP_TEST_DATABASE_URL :
    process.env.DATABASE_URL;

const databaseNameFromUrl = (connectionString) => {
    let url;
    try {
        url = new URL(connectionString);
    } catch {
        throw new Error('DATABASE_URL is missing or is not a valid PostgreSQL URL.');
    }
    const name = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (!name) throw new Error('DATABASE_URL must include a database name.');
    return name;
};

const pgToolEnvironment = (connectionString) => {
    const url = new URL(connectionString);
    const env = {...process.env };
    delete env.DATABASE_URL;
    delete env.ERP_TEST_DATABASE_URL;
    env.PGHOST = url.hostname;
    env.PGPORT = url.port || '5432';
    env.PGUSER = decodeURIComponent(url.username);
    env.PGPASSWORD = decodeURIComponent(url.password);
    env.PGDATABASE = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    env.PGAPPNAME = 'erp-business-data-reset-backup';
    const sslMode = url.searchParams.get('sslmode');
    if (sslMode) env.PGSSLMODE = sslMode;
    else if (process.env.DATABASE_SSL === 'true') env.PGSSLMODE = 'require';
    return env;
};

const findPgTool = async(name) => {
    const override = process.env[`ERP_${name.toUpperCase()}_PATH`];
    if (override) return override;
    if (process.platform === 'win32') {
        const root = join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL');
        try {
            const versions = (await readdir(root, { withFileTypes: true }))
                .filter((entry) => entry.isDirectory())
                .map((entry) => entry.name)
                .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
            for (const version of versions) {
                const candidate = join(root, version, 'bin', `${name}.exe`);
                try {
                    await access(candidate, constants.X_OK);
                    return candidate;
                } catch {
                    // Try another installed PostgreSQL version.
                }
            }
        } catch {
            // Fall back to the executable available on PATH.
        }
    }
    return name;
};

const runPgTool = async(toolName, args, env) => {
        const executable = await findPgTool(toolName);
        return new Promise((resolvePromise, rejectPromise) => {
                    let child;
                    try {
                        child = spawn(executable, args, { env, shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
                    } catch {
                        rejectPromise(new Error(`${toolName} could not be started.`));
                        return;
                    }
                    let stderr = '';
                    child.stderr.setEncoding('utf8');
                    child.stderr.on('data', (chunk) => {
                        if (stderr.length < 2000) stderr += chunk.slice(0, 2000 - stderr.length);
                    });
                    child.on('error', () => rejectPromise(new Error(`${toolName} is unavailable. Install PostgreSQL client utilities and retry.`)));
                    child.on('close', (code) => {
                                if (code !== 0) rejectPromise(new Error(`${toolName} failed with exit code ${code}.${stderr ? ` ${stderr.trim()}` : ''}`));
        else resolvePromise();
    });
    });
};

const createVerifiedBackup = async (connectionString, backupRoot) => {
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const dumpPath = join(backupRoot, 'database.backup');
    const env = pgToolEnvironment(connectionString);
    await runPgTool('pg_dump', [
        '--format=custom', '--no-owner', '--no-acl', '--no-password', '--file', dumpPath
    ], env);
    const backupStat = await stat(dumpPath);
    if (!backupStat.isFile() || backupStat.size === 0) {
        throw new Error('pg_dump did not produce a non-empty backup file.');
    }
    await runPgTool('pg_restore', ['--list', '--no-password', dumpPath], env);
    return dumpPath;
};

const discoverTables = async (client) => {
    const result = await client.query(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name
    `);
    return result.rows.map((row) => row.table_name);
};

const getTableCounts = async (client, tables) => {
    const counts = {};
    for (const table of tables) {
        const result = await client.query(`SELECT count(*)::bigint AS count FROM ${publicTable(table)}`);
        counts[table] = Number(result.rows[0].count);
    }
    return counts;
};

const getMasterIds = async (client) => {
    const sets = {
        customer: new Set(),
        vendor: new Set(),
        employee: new Set(),
        inventory: new Set(),
        inventory_item: new Set()
    };
    const add = (set, values) => {
        for (const value of values) {
            if (value != null && String(value).trim()) set.add(String(value).toLowerCase());
        }
    };
    const customers = await client.query('SELECT id, customer_code FROM public.customers');
    const vendors = await client.query('SELECT id, vendor_code FROM public.vendors');
    const employees = await client.query('SELECT id, employee_id FROM public.employees');
    const inventory = await client.query('SELECT item_code FROM public.inventory_items');
    for (const row of customers.rows) add(sets.customer, [row.id, row.customer_code]);
    for (const row of vendors.rows) add(sets.vendor, [row.id, row.vendor_code]);
    for (const row of employees.rows) add(sets.employee, [row.id, row.employee_id]);
    for (const row of inventory.rows) add(sets.inventory_item, [row.item_code]);
    sets.inventory = sets.inventory_item;
    return sets;
};

const getForeignKeyEdges = async (client) => {
    const result = await client.query(`
        SELECT child.relname AS child_table, parent.relname AS parent_table
        FROM pg_constraint constraint_row
        JOIN pg_class child ON child.oid = constraint_row.conrelid
        JOIN pg_namespace child_schema ON child_schema.oid = child.relnamespace
        JOIN pg_class parent ON parent.oid = constraint_row.confrelid
        JOIN pg_namespace parent_schema ON parent_schema.oid = parent.relnamespace
        WHERE constraint_row.contype = 'f'
          AND child_schema.nspname = 'public'
          AND parent_schema.nspname = 'public'
    `);
    return result.rows;
};

export const findTruncateCascadeRisks = (truncateTables, foreignKeyEdges) => {
    const reached = new Set(truncateTables);
    let changed = true;
    while (changed) {
        changed = false;
        for (const edge of foreignKeyEdges) {
            if (reached.has(edge.parent_table) && !reached.has(edge.child_table)) {
                reached.add(edge.child_table);
                changed = true;
            }
        }
    }
    return [...reached].filter((table) => !truncateTables.includes(table));
};

const classifyTable = (table) => {
    if (KEEP_TABLES.has(table)) {
        if (table === 'erp_audit_log') return 'KEEP; append one reset audit entry';
        if (table === 'erp_system_settings') return 'KEEP; update reset epoch';
        if (table === 'inventory_items') return 'KEEP definitions; zero current and derived quantities';
        return 'KEEP';
    }
    if (TRUNCATE_ALLOWLIST.has(table)) {
        return table.endsWith('_sequences')
            ? 'RESET transactional numbering to 0001'
            : 'DELETE using explicit TRUNCATE allowlist';
    }
    if (table === 'erp_state') return 'DELETE classified transactional keys; retain configuration/templates';
    if (table === 'module_records') return 'DELETE transactional keys; retain inventoryItems master and zero quantities';
    if (table === 'file_blobs') return 'DELETE transactional-scope files; retain identified master files';
    if (table === 'file_checksum_verifications') return 'DELETE transactional/orphan verifications; retain master-file verifications';
    return 'UNCLASSIFIED; execution is blocked';
};

const readPartialData = async (client, tables) => {
    const partial = { stateRows: [], moduleRows: [], blobs: [] };
    if (tables.has('erp_state')) {
        const result = await client.query('SELECT storage_key, data FROM public.erp_state ORDER BY storage_key');
        partial.stateRows = result.rows;
    }
    if (tables.has('module_records')) {
        const result = await client.query(
            'SELECT storage_key, record_id, data FROM public.module_records ORDER BY storage_key, record_id'
        );
        partial.moduleRows = result.rows;
    }
    if (tables.has('file_blobs')) {
        const result = await client.query('SELECT id, scope, metadata FROM public.file_blobs ORDER BY scope, id');
        partial.blobs = result.rows;
    }
    return partial;
};

const describePartial = (partial, masterIds) => {
    const state = partial.stateRows.map((row) => ({
        key: row.storage_key,
        count: stateDataCount(row.data),
        action: classifyErpStateKey(row.storage_key)
    }));
    const moduleCounts = new Map();
    for (const row of partial.moduleRows) {
        moduleCounts.set(row.storage_key, (moduleCounts.get(row.storage_key) || 0) + 1);
    }
    const modules = [...moduleCounts.entries()].map(([key, count]) => ({
        key,
        count,
        action: key === INVENTORY_MASTER_KEY
            ? 'KEEP master records; zero derived quantities'
            : 'DELETE'
    }));
    const blobCounts = new Map();
    for (const file of partial.blobs) {
        const key = `${file.scope}${isMasterFile(file, masterIds) ? ' [identified master]' : ''}`;
        blobCounts.set(key, (blobCounts.get(key) || 0) + 1);
    }
    const blobs = [...blobCounts.entries()].map(([scope, count]) => ({
        scope,
        count,
        action: scope.endsWith('[identified master]') ? 'KEEP' : 'DELETE'
    }));
    return { state, modules, blobs };
};

const printPlan = (tables, counts, partial, masterIds) => {
    console.log('\nDatabase table plan:');
    for (const table of tables) {
        console.log(`  ${table}: ${counts[table]} row(s) — ${classifyTable(table)}`);
    }
    const details = describePartial(partial, masterIds);
    for (const [label, rows] of [
        ['erp_state keys', details.state],
        ['module_records keys', details.modules],
        ['file_blobs scopes', details.blobs]
    ]) {
        if (!rows.length) continue;
        console.log(`\n${label}:`);
        for (const row of rows) {
            const name = row.key || row.scope;
            console.log(`  ${name}: ${row.count} row(s) — ${row.action}`);
        }
    }
};

const validatePlan = (tables, partial, truncateTables, foreignKeyEdges) => {
    const tableSet = new Set(tables);
    const missingRequired = [...REQUIRED_TABLES].filter((table) => !tableSet.has(table));
    if (missingRequired.length) {
        throw new Error(`Required table(s) are missing; apply current migrations first: ${missingRequired.join(', ')}`);
    }
    const unclassified = tables.filter((table) => classifyTable(table).startsWith('UNCLASSIFIED'));
    if (unclassified.length) {
        throw new Error(`Unclassified public table(s) block execution. Review and explicitly classify: ${unclassified.join(', ')}`);
    }
    const unknownState = partial.stateRows
        .filter((row) => classifyErpStateKey(row.storage_key) === 'UNCLASSIFIED')
        .map((row) => row.storage_key);
    if (unknownState.length) {
        throw new Error(`Unclassified erp_state key(s) block execution: ${unknownState.join(', ')}`);
    }
    const cascadeRisks = findTruncateCascadeRisks(truncateTables, foreignKeyEdges);
    const reachesKeep = cascadeRisks.filter((table) => KEEP_TABLES.has(table));
    if (reachesKeep.length) {
        throw new Error(`TRUNCATE CASCADE would reach KEEP table(s); execution aborted: ${reachesKeep.join(', ')}`);
    }
    const unlistedCascadeTables = cascadeRisks.filter((table) => !KEEP_TABLES.has(table));
    if (unlistedCascadeTables.length) {
        throw new Error(`TRUNCATE would require CASCADE to reach unlisted table(s); execution aborted: ${unlistedCascadeTables.join(', ')}`);
    }
};

const printRestoreInstructions = (dumpPath) => {
    console.log(`Database backup: ${dumpPath}`);
    console.log('Restore (after stopping the Node server):');
    console.log(`  pg_restore --clean --if-exists --exit-on-error --single-transaction --no-owner --no-acl --dbname="<DATABASE_URL>" "${dumpPath}"`);
    console.log('Replace <DATABASE_URL> with the target PostgreSQL URL without sharing or logging it.');
};

const moveLegacyDrawings = async (storageNames, drawingDirectory, backupRoot) => {
    const moveRoot = join(backupRoot, 'moved-drawing-files');
    let moved = 0;
    const root = await realpath(drawingDirectory);
    for (const storageName of storageNames) {
        let source;
        try {
            source = await resolveLegacyDrawingPath(drawingDirectory, storageName);
        } catch (error) {
            if (error.code === 'ENOENT') {
                console.warn(`Legacy drawing file was already missing: ${storageName}`);
                continue;
            }
            throw error;
        }
        const relativePath = relative(root, source);
        if (!relativePath || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
            throw new Error(`Refusing to move a drawing outside storage/drawings: ${storageName}`);
        }
        const target = resolve(moveRoot, relativePath);
        await mkdir(dirname(target), { recursive: true });
        await rename(source, target);
        moved += 1;
    }
    return moved;
};

const resetInventoryColumns = async (client) => {
    const columns = await client.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'inventory_items'
    `);
    const names = new Set(columns.rows.map((row) => row.column_name));
    const zeroColumns = [
        'current_qty', 'reserved_qty', 'available_qty', 'on_hand_qty', 'stock_qty',
        'current_quantity', 'reserved_quantity', 'available_quantity', 'on_hand_quantity'
    ].filter((column) => names.has(column));
    if (!zeroColumns.length) throw new Error('inventory_items has no recognized quantity columns; execution aborted.');

    const assignments = zeroColumns.map((column) =>
        `${quoteIdentifier(column)} = 0`
    );
    if (names.has('payload')) {
        const rows = await client.query('SELECT item_code, payload FROM public.inventory_items');
        for (const row of rows.rows) {
            await client.query(
                'UPDATE public.inventory_items SET payload = $2::jsonb WHERE item_code = $1',
                [row.item_code, JSON.stringify(zeroInventoryQuantities(row.payload))]
            );
        }
    }
    await client.query(`UPDATE public.inventory_items SET ${assignments.join(', ')}`);
    return zeroColumns;
};

const clearInventoryModuleQuantities = async (client) => {
    const result = await client.query(
        'SELECT record_id, data FROM public.module_records WHERE storage_key = $1 FOR UPDATE',
        [INVENTORY_MASTER_KEY]
    );
    for (const row of result.rows) {
        const data = zeroInventoryQuantities(row.data);
        await client.query(
            `UPDATE public.module_records
             SET data = $3::jsonb, version = version + 1, updated_at = now()
             WHERE storage_key = $1 AND record_id = $2`,
            [INVENTORY_MASTER_KEY, row.record_id, JSON.stringify(data)]
        );
    }
    return result.rowCount;
};

const writeResetEpoch = async (client, epoch) => {
    await client.query(
        `INSERT INTO public.erp_system_settings (setting_key, setting_value, updated_at)
         VALUES ('business_data_reset_epoch', $1::jsonb, now())
         ON CONFLICT (setting_key) DO UPDATE
         SET setting_value = EXCLUDED.setting_value, updated_at = now()`,
        [JSON.stringify({ epoch })]
    );
};

const auditReset = async (client, { databaseName, backupPath, resetEpoch, before, after, actor }) => {
    await client.query(
        `INSERT INTO public.erp_audit_log
           (user_id, email, role, module, record_id, record_label, action, reason, before_values, after_values)
         VALUES ($1,$2,'system','business-data-reset',$3,$4,'RESET_BUSINESS_DATA',$5,$6::jsonb,$7::jsonb)`,
        [
            actor,
            actor,
            resetEpoch,
            `Business data reset for ${databaseName}`,
            'One-off reset preserving configured master and system data.',
            JSON.stringify({ tableCounts: before }),
            JSON.stringify({ tableCounts: after, backupPath, resetEpoch })
        ]
    );
};

const executeResetTransaction = async (pool, tables, truncateTables, backupPath, databaseName) => {
    const client = await pool.connect();
    const beforeMasterCounts = {};
    let beforeCounts = {};
    let afterCounts = {};
    let inventoryModuleMasterCount = 0;
    const resetEpoch = randomUUID();
    const actor = process.env.USERNAME || process.env.USER || 'cli-operator';
    try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '15s'");
        await client.query(
            `LOCK TABLE ${tables.map(publicTable).join(', ')} IN ACCESS EXCLUSIVE MODE`
        );
        const liveTables = await discoverTables(client);
        if (JSON.stringify(liveTables) !== JSON.stringify(tables)) {
            throw new Error('Public table list changed since preflight; no reset was applied.');
        }
        const tableSet = new Set(liveTables);
        const currentPartial = await readPartialData(client, tableSet);
        validatePlan(
            liveTables,
            currentPartial,
            truncateTables,
            await getForeignKeyEdges(client)
        );
        const masterIds = await getMasterIds(client);
        const liveCounts = await getTableCounts(client, tables);
        beforeCounts = liveCounts;
        for (const table of ['customers', 'vendors', 'employees', 'inventory_items']) {
            beforeMasterCounts[table] = liveCounts[table];
        }
        const inventoryModuleRows = await client.query(
            'SELECT count(*)::integer AS count FROM public.module_records WHERE storage_key = $1',
            [INVENTORY_MASTER_KEY]
        );
        inventoryModuleMasterCount = Number(inventoryModuleRows.rows[0].count);

        const targets = truncateTables.filter((table) => tables.includes(table));
        if (targets.length) {
            const names = targets.map(publicTable).join(', ');
            await client.query(`TRUNCATE TABLE ${names} RESTART IDENTITY`);
        }

        const stateResult = await client.query('SELECT storage_key, data FROM public.erp_state');
        const stateKeysToDelete = stateResult.rows
            .filter((row) => classifyErpStateKey(row.storage_key) === 'DELETE')
            .map((row) => row.storage_key);
        if (stateKeysToDelete.length) {
            await client.query('DELETE FROM public.erp_state WHERE storage_key = ANY($1::text[])', [stateKeysToDelete]);
        }
        const inventoryState = stateResult.rows.find((row) => row.storage_key === INVENTORY_MASTER_KEY);
        if (inventoryState) {
            await client.query(
                `UPDATE public.erp_state SET data = $2::jsonb, updated_at = now(), version = version + 1
                 WHERE storage_key = $1`,
                [INVENTORY_MASTER_KEY, JSON.stringify(zeroInventoryQuantities(inventoryState.data))]
            );
        }

        await client.query(
            'DELETE FROM public.module_records WHERE storage_key <> $1',
            [INVENTORY_MASTER_KEY]
        );
        const fileRows = await client.query('SELECT id, scope, metadata FROM public.file_blobs FOR UPDATE');
        const transactionFileIds = fileRows.rows
            .filter((file) => !isMasterFile(file, masterIds))
            .map((file) => file.id);
        if (transactionFileIds.length) {
            await client.query(
                'DELETE FROM public.file_checksum_verifications WHERE file_id = ANY($1::text[])',
                [transactionFileIds]
            );
            await client.query('DELETE FROM public.file_blobs WHERE id = ANY($1::text[])', [transactionFileIds]);
        }
        await client.query(`
            DELETE FROM public.file_checksum_verifications verification
            WHERE NOT EXISTS (
                SELECT 1 FROM public.file_blobs file WHERE file.id = verification.file_id
            )
        `);

        const quantityColumns = await resetInventoryColumns(client);
        const inventoryModuleCount = await clearInventoryModuleQuantities(client);
        if (inventoryModuleCount !== inventoryModuleMasterCount) {
            throw new Error('Inventory master count changed; rolling back.');
        }
        const epoch = resetEpoch;
        await writeResetEpoch(client, epoch);

        const afterPartial = await readPartialData(client, new Set(tables));
        const stateLeft = afterPartial.stateRows.filter((row) => classifyErpStateKey(row.storage_key) === 'DELETE');
        const transactionModulesLeft = afterPartial.moduleRows.filter((row) => row.storage_key !== INVENTORY_MASTER_KEY);
        const transactionBlobsLeft = afterPartial.blobs.filter((file) => !isMasterFile(file, masterIds));
        if (stateLeft.length || transactionModulesLeft.length || transactionBlobsLeft.length) {
            throw new Error('Post-reset transactional-key assertion failed; rolling back.');
        }
        afterCounts = await getTableCounts(client, tables);
        for (const table of ['customers', 'vendors', 'employees', 'inventory_items']) {
            if (afterCounts[table] !== beforeMasterCounts[table]) {
                throw new Error(`${table} count changed (${beforeMasterCounts[table]} -> ${afterCounts[table]}); rolling back.`);
            }
        }
        for (const table of truncateTables) {
            if (tables.includes(table) && afterCounts[table] !== 0) {
                throw new Error(`${table} still contains rows after reset; rolling back.`);
            }
        }
        for (const column of quantityColumns) {
            const inventoryQuantities = await client.query(
                `SELECT count(*)::integer AS nonzero
                 FROM public.inventory_items WHERE ${quoteIdentifier(column)} IS DISTINCT FROM 0`
            );
            if (Number(inventoryQuantities.rows[0].nonzero) !== 0) {
                throw new Error(`Inventory quantity reset assertion failed for ${column}; rolling back.`);
            }
        }
        const orphanVerifications = await client.query(`
            SELECT count(*)::integer AS count
            FROM public.file_checksum_verifications verification
            LEFT JOIN public.file_blobs file ON file.id = verification.file_id
            WHERE file.id IS NULL
        `);
        if (Number(orphanVerifications.rows[0].count) !== 0) {
            throw new Error('Orphaned file checksum verification assertion failed; rolling back.');
        }

        const countWithReset = { ...afterCounts };
        countWithReset.erp_audit_log += 1;
        await auditReset(client, {
            databaseName,
            backupPath,
            resetEpoch: epoch,
            before: beforeCounts,
            after: countWithReset,
            actor
        });
        await client.query('COMMIT');
        return { before: beforeCounts, after: countWithReset, resetEpoch: epoch };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
};

const printCounts = (before, after) => {
    console.log('\nCommitted before/after row counts:');
    for (const table of Object.keys(before)) {
        console.log(`  ${table}: ${before[table]} -> ${after[table]}`);
    }
};

const printHelp = () => {
    console.log([
        'Safe business-data reset (dry-run by default)',
        '',
        '  node scripts/reset-business-data.js',
        '  node scripts/reset-business-data.js --execute --confirm "DELETE ALL BUSINESS DATA" --database-name vyavashta_test',
        '',
        `Expected database: ${EXPECTED_DATABASE_NAME}`,
        'Add --allow-production only for a separately reviewed production reset.'
    ].join('\n'));
};

export const main = async (args = process.argv.slice(2)) => {
    const options = parseArgs(args);
    if (options.help) {
        printHelp();
        return;
    }

    if (process.env.NODE_ENV === 'production' && !options.allowProduction) {
        throw new Error('Refusing to run with NODE_ENV=production. Explicitly pass --allow-production only after review.');
    }
    const connectionString = runtimeDatabaseUrl();
    if (!connectionString) throw new Error('DATABASE_URL is not configured.');
    const databaseName = databaseNameFromUrl(connectionString);
    console.log(`Target database: ${databaseName}`);

    if (databaseName !== EXPECTED_DATABASE_NAME && !options.allowProduction) {
        throw new Error(`Refusing database '${databaseName}'. Expected '${EXPECTED_DATABASE_NAME}'.`);
    }
    if (options.execute) {
        if (options.confirmation !== EXECUTE_CONFIRMATION) {
            throw new Error(`Execution requires --confirm "${EXECUTE_CONFIRMATION}" exactly.`);
        }
        if (options.typedDatabaseName !== databaseName) {
            throw new Error(`Execution requires --database-name "${databaseName}" exactly as printed above.`);
        }
    } else {
        console.log('DRY RUN — no rows or files will be changed. Use --execute and both exact confirmations to proceed.');
    }

    const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
    let backupPath = null;
    let backupRoot = null;
    let legacyDrawingNames = [];
    const storageRoot = resolve(process.env.FILE_STORAGE_DIR || join(PROJECT_ROOT, 'storage'));
    const drawingDirectory = join(storageRoot, 'drawings');
    try {
        const client = await pool.connect();
        let tables;
        let partial;
        let counts;
        let truncateTables;
        try {
            const identity = await client.query('SELECT current_database() AS name');
            if (identity.rows[0]?.name !== databaseName) {
                throw new Error('Connected database identity does not match the DATABASE_URL database name.');
            }
            tables = await discoverTables(client);
            const tableSet = new Set(tables);
            partial = await readPartialData(client, tableSet);
            counts = await getTableCounts(client, tables);
            const masterIds = await getMasterIds(client);
            truncateTables = [...TRUNCATE_ALLOWLIST].filter((table) => tableSet.has(table)).sort();
            if (tableSet.has('ballooning_drawings')) {
                const drawings = await client.query(
                    `SELECT DISTINCT storage_name FROM public.ballooning_drawings
                     WHERE storage_name IS NOT NULL AND storage_name <> ''`
                );
                legacyDrawingNames = drawings.rows.map((row) => row.storage_name);
            }
            printPlan(tables, counts, partial, masterIds);
            const foreignKeyEdges = await getForeignKeyEdges(client);
            validatePlan(tables, partial, truncateTables, foreignKeyEdges);
        } finally {
            client.release();
        }

        if (!options.execute) return;

        const id = `${dateStamp()}-${randomUUID()}`;
        backupRoot = join(PROJECT_ROOT, 'DB_Backups', `business-reset-${id}`);
        backupPath = await createVerifiedBackup(connectionString, backupRoot);
        printRestoreInstructions(backupPath);
        const drawingBackup = join(backupRoot, 'drawings');
        const drawingSummary = await copyDrawingDirectory(drawingDirectory, drawingBackup);
        console.log(`Verified drawing backup: ${drawingBackup} (${drawingSummary.fileCount} files, ${drawingSummary.bytes} bytes)`);
        for (const storageName of legacyDrawingNames) {
            try {
                await resolveLegacyDrawingPath(drawingDirectory, storageName);
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
                console.warn(`Legacy drawing file was already missing: ${storageName}`);
            }
        }

        const result = await executeResetTransaction(pool, tables, truncateTables, backupPath, databaseName);
        printCounts(result.before, result.after);
        let movedFiles;
        try {
            movedFiles = await moveLegacyDrawings(legacyDrawingNames, drawingDirectory, backupRoot);
        } catch (error) {
            throw new Error(`Database reset committed, but a legacy drawing file could not be moved. Database backup: ${backupPath}. ${error.message}`);
        }
        console.log(`Data reset epoch: ${result.resetEpoch}`);
        console.log(`Legacy drawing files moved to backup: ${movedFiles}`);
        console.log('Reset completed. Restart the Node server before users reconnect.');
    } finally {
        await pool.end();
    }
};

const isDirectExecution = process.argv[1] &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
    main().catch((error) => {
        console.error(`Business data reset aborted: ${error.message}`);
        process.exitCode = 1;
    });
}
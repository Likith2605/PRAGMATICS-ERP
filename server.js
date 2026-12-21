import express from 'express';
import cors from 'cors';
import { createCorsOptions } from './server/corsConfig.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import ballooningRouter from './server/ballooningRoutes.js';
import erpStateRouter from './server/erpStateRoutes.js';
import fileRouter from './server/fileRoutes.js';
import moduleRecordsRouter from './server/moduleRecordsRoutes.js';
import customerPurchaseOrderRouter from './server/customerPurchaseOrderRoutes.js';
import qualityRouter from './server/qualityRoutes.js';
import tallyExportRouter from './server/tallyExportRoutes.js';
import enquiryRouter from './server/enquiryRoutes.js';
import quotationRouter from './server/quotationRoutes.js';
import salesOrderRouter from './server/salesOrderRoutes.js';
import deliveryChallanRouter from './server/deliveryChallanRoutes.js';
import deliveryChallanReferenceRouter from './server/deliveryChallanReferenceRoutes.js';
import { normalizeDepartment } from './server/departmentAccess.js';
import customerInvoiceRouter from './server/customerInvoiceRoutes.js';
import exportInvoiceRouter from './server/exportInvoiceRoutes.js';
import procurementIntakeRouter from './server/procurementIntakeRoutes.js';
import materialReceiptRouter from './server/materialReceiptRoutes.js';
import storeRouter from './server/storeRoutes.js';
import inventoryRouter from './server/inventoryRoutes.js';
import consumablesRouter from './server/consumablesRoutes.js';
import projectStoreRouter from './server/projectStoreRoutes.js';
import masterRouter from './server/masterRoutes.js';
import debitNoteRouter from './server/debitNoteRoutes.js';
import commercialReturnsRouter from './server/commercialReturnRoutes.js';
import databaseBackupRouter from './server/databaseBackupRoutes.js';
import bomRouter from './server/bomRoutes.js';
import productionRouter from './server/productionRoutes.js';
import routingRouter from './server/routingRoutes.js';
import recycleBinRouter from './server/recycleBinRoutes.js';
import purchaseRequestRouter from './server/purchaseRequestRoutes.js';
import advanceRouter from './server/advanceRoutes.js';
import availabilityCheckRouter from './server/availabilityCheckRoutes.js';
import employeeProfileRouter from './server/employeeProfileRoutes.js';
import employeeRouter from './server/employeeRoutes.js';
import departmentRoleCatalogRouter from './server/departmentRoleCatalogRoutes.js';
import notificationRouter from './server/notificationRoutes.js';
import vyavasthaRouter from './server/vyavasthaRoutes.js';
import { checkDatabase, closeDatabase, ensureQuotationTemplates, runMigrations, getMigrationStatus, hasDatabaseConfiguration } from './server/database.js';
import { startQualityPullSync } from './server/qualityPullSync.js';
import { validateEmail } from './shared/fieldValidation.js';
import { authRouter, authenticateRequest, requireDepartmentPermission } from './server/auth.js';
import { sendEmail } from './server/emailTransport.js';

const __filename = fileURLToPath(
    import.meta.url);
const __dirname = dirname(__filename);

// Public health capabilities let the dev orchestrator distinguish a current API
// process from an older process that still answers /api/health. Node does not
// hot-reload Express routers, so a stale process can otherwise serve a new
// frontend with missing routes and return misleading 404s.
const hasGetRoute = (router, path) => router.stack.some((layer) =>
  layer.route?.path === path && Boolean(layer.route.methods?.get));
const hasPostRoute = (router, path) => router.stack.some((layer) =>
  layer.route?.path === path && Boolean(layer.route.methods?.post));
const hasPutRoute = (router, path) => router.stack.some((layer) =>
  layer.route?.path === path && Boolean(layer.route.methods?.put));
const apiCapabilities = Object.freeze({
  customerEnquiries: hasGetRoute(enquiryRouter, '/') &&
    hasPostRoute(enquiryRouter, '/') &&
    hasPutRoute(enquiryRouter, '/:id'),
  customerPurchaseOrders: hasGetRoute(customerPurchaseOrderRouter, '/'),
  salesOrders: hasGetRoute(salesOrderRouter, '/'),
  inventoryCategoriesMaster: hasGetRoute(masterRouter, '/inventoryCategories'),
  productionInventoryAvailability: hasGetRoute(productionRouter, '/inventory-availability'),
  productionSalesOrderReferences: hasGetRoute(productionRouter, '/sales-order-references'),
  vendorQuotationRevisionRequests: hasPostRoute(procurementIntakeRouter, '/vendor-quotations/:number/revision-requests'),
  procurementEmailHistory: hasGetRoute(procurementIntakeRouter, '/vendor-enquiries/:number/emails') &&
    hasPostRoute(procurementIntakeRouter, '/vendor-enquiries/:number/emails'),
  employeeProfiles: hasGetRoute(employeeProfileRouter, '/profiles') &&
    hasGetRoute(employeeProfileRouter, '/profile/:employeeId'),
  quotationTemplates: hasGetRoute(quotationRouter, '/templates') &&
    hasGetRoute(quotationRouter, '/templates/:id'),
  consumablesStore: hasGetRoute(consumablesRouter, '/stock') &&
    hasGetRoute(consumablesRouter, '/reorder-alerts') &&
    hasGetRoute(consumablesRouter, '/outward-documents') &&
    hasPostRoute(consumablesRouter, '/outward-documents') &&
    hasGetRoute(consumablesRouter, '/reports/:kind') &&
    hasGetRoute(consumablesRouter, '/outward-reports/:kind'),
  projectStore: hasGetRoute(projectStoreRouter, '/dashboard') &&
    hasGetRoute(projectStoreRouter, '/projects') &&
    hasGetRoute(projectStoreRouter, '/purchase-orders') &&
    hasGetRoute(projectStoreRouter, '/job-cards') &&
    hasGetRoute(projectStoreRouter, '/employees') &&
    hasGetRoute(projectStoreRouter, '/balances') &&
    hasGetRoute(projectStoreRouter, '/receipts') &&
    hasPostRoute(projectStoreRouter, '/receipts') &&
    hasPostRoute(projectStoreRouter, '/receipts/:receiptNumber/qc') &&
    hasGetRoute(projectStoreRouter, '/issues') &&
    hasGetRoute(projectStoreRouter, '/issues/my-pending') &&
    hasPostRoute(projectStoreRouter, '/issues') &&
    hasPostRoute(projectStoreRouter, '/issues/:issueNumber/acknowledge') &&
    hasPostRoute(projectStoreRouter, '/returns') &&
    hasPostRoute(projectStoreRouter, '/adjustments') &&
    hasGetRoute(projectStoreRouter, '/transactions') &&
    hasGetRoute(projectStoreRouter, '/reports'),
  vyavasthaSkillMatrices: hasGetRoute(vyavasthaRouter, '/skill-matrices/:employeeId') &&
    hasPutRoute(vyavasthaRouter, '/skill-matrices/:employeeId'),
  postgresNotifications: hasGetRoute(notificationRouter, '/') && hasPostRoute(notificationRouter, '/read'),
  ballooningDrawingFilesPostgres: hasPostRoute(ballooningRouter, '/projects/:id/drawing') &&
    hasGetRoute(ballooningRouter, '/drawings/:id/file')
});

const app = express();
app.use(cors(createCorsOptions()));
let databaseReady = !hasDatabaseConfiguration();
let quotationTemplatesReady = false;
// Base64 file payloads inflate ~33%; the limit must fit MAX_FILE_BYTES (50 MB)
// uploads for /api/files alongside the existing ERP state records.
app.use(express.json({ limit: '120mb' }));
app.use('/api', (req, res, next) => {
    if (req.path === '/health' || databaseReady) return next();
    return res.status(503).json({ error: 'ERP database migrations are not ready yet. Retry shortly.' });
});
app.use('/api/auth', authRouter);

app.post('/api/send-quotation-email', authenticateRequest, requireDepartmentPermission('sales.quotation'), async(req, res) => {
    try {
        const { to, cc, bcc, subject, htmlBody, pdfBase64, fileName, attachments } = req.body;
        if (!to) return res.status(400).json({ success: false, error: 'Recipient email (to) is required.' });
        for (const [label, address] of [['to', to], ['cc', cc], ['bcc', bcc]]) {
            if (!address) continue;
            const recipients = String(address).split(',').map((entry) => entry.trim()).filter(Boolean);
            if (recipients.some((email) => validateEmail(email))) {
                return res.status(400).json({ success: false, error: 'Please enter a valid email address.', field: label });
            }
        }

        // Accepts the multi-attachment array (ballooning share), and still honours
        // the legacy single pdfBase64 field the quotation email modal sends.
        const requested =
            Array.isArray(attachments) && attachments.length ?
            attachments :
            pdfBase64 ?
            [{
                fileName: fileName || 'Quotation.pdf',
                contentType: 'application/pdf',
                contentBase64: pdfBase64
            }] :
            [];

        if (requested.length === 0) {
            return res.status(400).json({ success: false, error: 'At least one attachment is required.' });
        }

        const mailOptions = {
            from: process.env.SMTP_FROM || process.env.SMTP_USER,
            to,
            cc: cc || undefined,
            bcc: bcc || undefined,
            subject: subject || 'Quotation',
            html: htmlBody || '',
            attachments: requested.map((item) => ({
                filename: item.fileName || 'attachment',
                content: Buffer.from(item.contentBase64 || '', 'base64'),
                contentType: item.contentType || 'application/octet-stream'
            }))
        };

        const info = await sendEmail(mailOptions);
        res.json({
            success: true,
            message: `Email sent successfully with ${requested.length} attachment(s).`,
            messageId: info.messageId
        });
    } catch (err) {
        console.error('Email send error:', err);
        res.status(500).json({ success: false, error: err.message || 'Failed to send email.' });
    }
});

app.get('/api/health', async (_req, res) => {
    let database = { configured: hasDatabaseConfiguration(), connected: false };
    if (database.configured) {
        try {
            database.connected = await checkDatabase();
            database.migrations = await getMigrationStatus();
        } catch (error) {
            database.error = error.message || 'Database unavailable';
        }
    }
    const degraded = database.configured && !database.connected;
    res.status(degraded ? 503 : 200).json({
        status: degraded ? 'degraded' : 'ok',
        smtp: Boolean(process.env.SMTP_HOST),
        database,
        ready: databaseReady && quotationTemplatesReady &&
            (!database.configured || database.connected),
        version: '1.1.0',
        capabilities: {
            ...apiCapabilities,
            quotationTemplatesReady
        }
    });
});

// All ERP data routes require a server issued identity. UI role checks are
// only for presentation; sensitive mutations also use requireAdmin at routes.
app.use('/api', authenticateRequest);
app.use('/api/notifications', notificationRouter);
app.use('/api/employees', employeeProfileRouter);
app.use('/api/employees', employeeRouter);
app.use('/api/organization-catalogs', departmentRoleCatalogRouter);
app.use('/api/ballooning', requireDepartmentPermission('ballooning.view', 'ballooning.manage'), ballooningRouter);
app.use('/api/enquiries', enquiryRouter);
app.use('/api/quotations', requireDepartmentPermission('sales.quotation'), quotationRouter);
// Store roles can read the Sales Order data needed by Delivery Challans through
// the dedicated lookup permission; all writes retain the existing Sales guard.
app.use('/api/sales-orders', (req, res, next) => {
  const department = normalizeDepartment(req.user?.activeDepartment || req.user?.department);
  const read = ['GET', 'HEAD'].includes(req.method);
  const permission = department === 'Store Department' && read
    ? 'delivery.sales_order.lookup'
    : read ? 'sales_order.view' : 'sales.customer_order';
  return requireDepartmentPermission(permission)(req, res, next);
}, salesOrderRouter);
app.use('/api/delivery-challan-references', requireDepartmentPermission('delivery.status.view', 'delivery.view'), deliveryChallanReferenceRouter);
app.use('/api/delivery-challans', (req, res, next) => {
  const department = normalizeDepartment(req.user?.activeDepartment || req.user?.department);
  if (req.user?.roleKey === 'admin' || req.user?.role === 'Administrator' || department === 'Store Department') return next();
  return res.status(403).json({ error: 'Delivery Challans are managed by the Store Department.' });
}, requireDepartmentPermission('delivery.view', 'delivery.create'), deliveryChallanRouter);
// Customer Invoices currently use invoice.view for existing Sales read/write
// workflows. Keep that behavior for Sales and Accounts while making the new
// Store access strictly read-only.
app.use('/api/customer-invoices', (req, res, next) => {
  const department = normalizeDepartment(req.user?.activeDepartment || req.user?.department);
  if (department === 'Store Department') {
    if (!['GET', 'HEAD'].includes(req.method)) {
      return res.status(403).json({ error: 'Store Department users may only view Customer Invoices.' });
    }
    return requireDepartmentPermission('delivery.invoice.lookup')(req, res, next);
  }
  return requireDepartmentPermission('invoice.view')(req, res, next);
}, customerInvoiceRouter);
app.use('/api/export-invoices', requireDepartmentPermission('invoice.view'), exportInvoiceRouter);
app.use('/api/procurement', procurementIntakeRouter);
app.use('/api/store', storeRouter);
app.use('/api/inventory', inventoryRouter);
app.use('/api/consumables', consumablesRouter);
app.use('/api/project-store', projectStoreRouter);
app.use('/api/masters', masterRouter);
app.use('/api/debit-notes', debitNoteRouter);
app.use('/api/commercial-returns', commercialReturnsRouter);
app.use('/api/database-backups', databaseBackupRouter);
app.use('/api/bom', bomRouter);
app.use('/api/production', productionRouter);
app.use('/api/routing', routingRouter);
app.use('/api/recycle-bin', recycleBinRouter);
app.use('/api/purchase-requests', purchaseRequestRouter);
app.use('/api/advances', advanceRouter);
app.use('/api/availability-checks', availabilityCheckRouter);
app.use('/api', materialReceiptRouter);
app.use('/api', erpStateRouter);
app.use('/api/files', fileRouter);
app.use('/api/records', moduleRecordsRouter);
app.use('/api/customer-purchase-orders', requireDepartmentPermission('sales.customer_order'), customerPurchaseOrderRouter);
app.use('/api/quality', requireDepartmentPermission('production.qc.view', 'production.qc.manage'), qualityRouter);
app.use('/api/vyavastha', vyavasthaRouter);
app.use('/api/assets', (req, _res, next) => { req.url = `/assets${req.url === '/' ? '' : req.url}`; next(); }, vyavasthaRouter);
app.use('/api/it-assets', (req, _res, next) => { req.assetType = 'it'; req.url = `/assets${req.url === '/' ? '' : req.url}`; next(); }, vyavasthaRouter);
app.use('/api/machinery-assets', (req, _res, next) => { req.assetType = 'machinery'; req.url = `/assets${req.url === '/' ? '' : req.url}`; next(); }, vyavasthaRouter);
app.use('/api/equipment-assets', (req, _res, next) => { req.assetType = 'equipment'; req.url = `/assets${req.url === '/' ? '' : req.url}`; next(); }, vyavasthaRouter);
app.use('/api/complaints', (req, _res, next) => { req.url = `/complaints${req.url === '/' ? '' : req.url}`; next(); }, vyavasthaRouter);
app.use('/api/import', (req, _res, next) => { req.url = `/import${req.url === '/' ? '' : req.url}`; next(); }, vyavasthaRouter);
app.use('/api/reports', (req, _res, next) => { req.url = `/reports${req.url === '/' ? '' : req.url}`; next(); }, vyavasthaRouter);
app.use('/api', requireDepartmentPermission('tally.export'), tallyExportRouter);

// Catch unhandled /api calls and return a clean JSON error (never HTML)
app.use('/api', (req, res) => {
    res.status(404).json({ error: `API endpoint '${req.method} ${req.originalUrl}' not found` });
});

// Serve production React bundle from dist directory
const distDir = join(__dirname, 'dist');
app.use(express.static(distDir));

// Missing static files must not fall through to the SPA document. Browsers
// require JavaScript and CSS module assets to be served with their real MIME
// types, and an HTML fallback for a missing bundle produces a blank screen.
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const pathname = req.path || '';
    const isAssetRequest = pathname.startsWith('/assets/') || /\.(?:js|mjs|css|map|png|jpe?g|gif|svg|ico|woff2?|ttf|eot)$/i.test(pathname);
    if (isAssetRequest) return res.status(404).type('text/plain').send('Asset not found');
    next();
});

// React SPA client-side routing fallback for non-API GET requests
app.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && !req.originalUrl.startsWith('/api')) {
        const indexPath = join(distDir, 'index.html');
        if (existsSync(indexPath)) {
            return res.sendFile(indexPath);
        }
        return res.status(503).send('React production build not found. Run "npm run build" first.');
    }
    next();
});

app.use((error, _req, res, _next) => {
    const explicitStatus = Number(error.status);
    const status = explicitStatus >= 400 && explicitStatus < 600 ? explicitStatus : 500;
    // 4xx messages and explicitly exposed operational errors (for example an
    // unconfigured backup directory) are safe to return. Unexpected 5xx errors
    // remain generic so internal details are never leaked to clients.
    const exposed = error.expose === true || status < 500;
    const message = exposed ? error.message : 'Internal server error';
    if (!exposed) console.error('API error:', error.message);
    res.status(status).json({ error: message, ...(error.code ? { code: error.code } : {}), ...(error.current ? { current: error.current } : {}) });
});

const HOST = process.env.HOST || '0.0.0.0';
const PORT = process.env.PORT || 3001;
const server = app.listen(PORT, HOST, async() => {
    console.log(`VYAVASTA ERP running on http://${HOST}:${PORT}`);
    console.log(`Local access: http://localhost:${PORT}`);
    console.log(`SMTP configured: ${Boolean(process.env.SMTP_HOST)}`);
    if (hasDatabaseConfiguration()) {
        try {
            if (process.env.ERP_RUN_STARTUP_MIGRATIONS !== '1' ||
                process.env.ERP_SKIP_STARTUP_MIGRATIONS === '1') {
                await checkDatabase();
                console.log('PostgreSQL connection verified; startup migrations are disabled.');
            } else {
                await runMigrations();
                console.log('PostgreSQL migrations are up to date.');
            }
            await ensureQuotationTemplates();
            console.log('PostgreSQL quotation templates are initialized.');
            quotationTemplatesReady = true;
            databaseReady = true;
            // Two-way sync with the mobile QC server: periodically pull
            // checks/measurements/dispatches recorded on phones into the
            // ERP Quality Module. Disable with QC_PULL_ENABLED=0.
            if (process.env.QC_PULL_ENABLED !== '0') startQualityPullSync();
        } catch (error) {
            databaseReady = false;
            quotationTemplatesReady = false;
            console.error('PostgreSQL migration startup check failed:', error.message);
        }
    } else {
        console.log('PostgreSQL disabled: DATABASE_URL is not configured.');
    }
});

const shutdown = async(signal) => {
    console.log(`${signal} received; shutting down.`);
    server.close(async() => {
        await closeDatabase();
        process.exit(0);
    });
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

const walk = (directory) => {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) return walk(fullPath);
    if (!entry.isFile() || !/\.(?:js|jsx)$/.test(entry.name)) return [];
    return [fullPath];
  });
};

const read = (path) => readFileSync(path, 'utf8');
const sourceFiles = [...walk(join(root, 'src')), ...walk(join(root, 'server'))];
const sourceText = sourceFiles.map((file) => `${relative(root, file)}\n${read(file)}`).join('\n');

const forbidden = [
  ['the removed enquiry review panel', /Existing browser enquiries need review/i],
  ['migration preview endpoints', /migration-preview/],
  ['legacy preview/import endpoints', /\/legacy\/(?:preview|import)/],
  ['legacy drawing migration helpers', /(?:preview|migrate|findEmbedded)LegacyDrawing/],
  ['legacy import client functions', /(?:preview|import)Legacy(?:Advances|Employees|AvailabilityChecks)|importMissing(?:Enquiries|Quotations|SalesOrders|CustomerInvoices|DeliveryChallans|ExportInvoices|ProcurementRecords|DebitNotes|PurchaseRequests|CustomerPOs)|confirmLegacyImport/],
  ['migration review components', /ProcurementMigrationReview|PurchaseRequestMigrationReview|MaterialReceiptMigrationReview/],
  ['create-only attachment import support', /ifAbsent/],
  ['browser archive backup/restore functions', /triggerFullManualBackupAndDownload|restoreSystemFromJSON|collectAllERPData/],
  ['browser archive UI labels', /Legacy Browser Archive|Download legacy browser archive|Restore Browser Archive Only/i]
];

for (const [label, pattern] of forbidden) {
  const offenders = sourceFiles
    .filter((file) => pattern.test(read(file)))
    .map((file) => relative(root, file));
  assert.deepEqual(offenders, [], `Unexpected ${label} in: ${offenders.join(', ')}`);
}

// Only the generic /api/state synchronization route may still touch erp_state.
// Business reads, numbering and dependency checks must use PostgreSQL tables.
const genericStateRoute = relative(root, join(root, 'server/erpStateRoutes.js'));
const businessStateSql = /\b(?:FROM|JOIN|UPDATE|INTO)\s+erp_state\b/i;
const stateSqlOffenders = sourceFiles
  .filter((file) => relative(root, file) !== genericStateRoute && businessStateSql.test(read(file)))
  .map((file) => relative(root, file));
assert.deepEqual(stateSqlOffenders, [], `Business records must not read erp_state snapshots in: ${stateSqlOffenders.join(', ')}`);

const removedSurfaces = [
  ['removed scoped permission state endpoints', /['"`]\/state\/rolePermissions\b/],
  ['removed customer directory deletion endpoint', /['"`]\/state\/customerDirectory\/[^'"`]+/],
  ['removed catalog state endpoints', /['"`]\/state\/(?:departmentCatalog|roleCatalog)\//],
  ['removed catalog mutation guards', /router\.use\(['"`]\/state\/(?:departmentCatalog|roleCatalog)\b/],
  ['removed client customer directory deletion helper', /\bdeleteCustomerDirectoryRecord\b/],
  ['removed whole-catalog removal validator', /\bvalidateReferencedMasterRemovals\b/],
  ['removed legacy snapshot readers', /\b(?:readLegacyDepartmentRoleSnapshots|getLegacyEmployeeRecords|legacyRows|departmentRoleLegacyId)\b/],
  ['removed snapshot compatibility flags', /\blegacy:\s*(?:false|Boolean\()/],
  ['removed import/recovery wording', /must be imported|import or reconcile|read-only historical data|Historical \(read-only\)|preserved legacy snapshot/i]
];
for (const [label, pattern] of removedSurfaces) {
  const offenders = sourceFiles
    .filter((file) => pattern.test(read(file)))
    .map((file) => relative(root, file));
  assert.deepEqual(offenders, [], `Unexpected ${label} in: ${offenders.join(', ')}`);
}

const stateRoutes = read(join(root, 'server/erpStateRoutes.js'));
assert.match(stateRoutes, /router\.get\('\/state\/:key'/, 'generic PostgreSQL state reads remain.');
assert.match(stateRoutes, /router\.put\('\/state\/:key'/, 'generic PostgreSQL state writes remain.');
assert.match(stateRoutes, /moduleOwnedKeys/, 'module-owned keys stay excluded from whole-key synchronization.');
const clientStateSync = read(join(root, 'src/services/erpStateSync.js'));
assert.match(clientStateSync, /export const syncERPState/, 'generic PostgreSQL state synchronization remains on the client.');
assert.match(clientStateSync, /\/state\/\$\{encodeURIComponent\(key\)\}/, 'generic state calls use the PostgreSQL-backed API.');
const clientRecordsSync = read(join(root, 'src/services/recordsSync.js'));
assert.match(clientRecordsSync, /\/records\/\$\{encodeURIComponent\(key\)\}/, 'per-record PostgreSQL synchronization remains.');
assert.match(read(join(root, 'server/moduleRecordsRoutes.js')), /router\.put\('\/:key'/, 'module record writes remain available.');

const pgAuthority = [
  ['server/customerInvoiceRoutes.js', /customer_invoice_sequences/],
  ['server/exportInvoiceRoutes.js', /export_invoice_sequences/],
  ['server/purchaseRequestRoutes.js', /procurement_sequences/],
  ['server/procurementIntakeRoutes.js', /procurement_sequences/],
  ['server/debitNoteSource.js', /procurement_sequences/],
  ['server/materialReceiptRoutes.js', /material_receipt_inspections/],
  ['server/salesOrderRoutes.js', /delivery_challans/],
  ['server/customerPurchaseOrderRoutes.js', /sales_orders/],
  ['server/deliveryChallanRoutes.js', /customer_invoices/],
  ['server/employeeStore.js', /password_hash/],
  ['server/masterRoutes.js', /FROM module_records/]
];
for (const [file, pattern] of pgAuthority) {
  assert.match(read(join(root, file)), pattern, `${file} must use PostgreSQL-authoritative data.`);
}

assert.equal(existsSync(join(root, 'src/utils/backupManager.js')), false, 'Legacy browser backup manager must be removed.');
assert.equal(existsSync(join(root, 'src/components/ProcurementMigrationReview.jsx')), false, 'Procurement migration review component must be removed.');
assert.equal(existsSync(join(root, 'src/components/PurchaseRequestMigrationReview.jsx')), false, 'Purchase request migration review component must be removed.');
assert.equal(existsSync(join(root, 'src/components/MaterialReceiptMigrationReview.jsx')), false, 'Material receipt migration review component must be removed.');

const drawingStorage = read(join(root, 'src/utils/drawingStorage.js'));
assert.match(drawingStorage, /putFile\(/, 'Drawing uploads must still write to PostgreSQL file storage.');
assert.match(drawingStorage, /getFileContentWithMetadata\(/, 'Drawing reads must still verify PostgreSQL bytes.');
assert.match(drawingStorage, /checksumSha256/, 'Drawing checksum verification must remain.');
assert.doesNotMatch(drawingStorage, /indexedDB|DrawingFilesDB/, 'Drawing storage must not retain a browser copy.');

const enquiryRoutes = read(join(root, 'server/enquiryRoutes.js'));
for (const route of ["router.get('/'", "router.get('/:id'", "router.post('/'", "router.put('/:id'", "router.delete('/:id'"]) {
  assert.ok(enquiryRoutes.includes(route), `Customer Enquiry route ${route} must remain.`);
}
assert.match(enquiryRoutes, /validateDrawingReferences/, 'Enquiry drawing linkage integrity checks must remain.');

const fileRoutes = read(join(root, 'server/fileRoutes.js'));
assert.match(fileRoutes, /\/integrity\/checksum-review\/:id\/verify/, 'Attachment checksum review verification must remain.');
assert.match(fileRoutes, /checksum_sha256/, 'Attachment checksum storage must remain.');
assert.match(fileRoutes, /router\.get\/|\.get\(/, 'File read/download routes must remain.');

const projectPage = read(join(root, 'src/pages/ProjectRequestPage.jsx'));
assert.match(projectPage, /FileChecksumReviewPanel/, 'Attachment Checksum Review panel must remain on Customer Enquiries.');
assert.match(projectPage, /listEnquiries\(/, 'Customer Enquiries must load from the PostgreSQL API.');

assert.ok(statSync(join(root, 'src/components/FileChecksumReviewPanel.jsx')).isFile(), 'FileChecksumReviewPanel must remain.');

const exportInvoiceService = read(join(root, 'src/utils/exportInvoiceService.js'));
for (const removedFn of [
  'setLegacyExportMigrationMode', 'previewExportInvoiceNumber', 'listExportInvoices',
  'createExportInvoice', 'updateExportInvoice', 'getExportInvoice',
  'deleteExportInvoice', 'cancelExportInvoice'
]) {
  assert.doesNotMatch(exportInvoiceService, new RegExp(`export const ${removedFn}\\b`), `Legacy browser export-invoice function ${removedFn} must be removed.`);
}
assert.match(exportInvoiceService, /Records and numbering are owned by PostgreSQL/, 'Export invoice helpers must declare PostgreSQL-only authority.');

console.log(`Browser recovery removal static checks passed across ${sourceFiles.length} source files.`);

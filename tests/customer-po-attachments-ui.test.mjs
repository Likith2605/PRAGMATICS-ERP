import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [page, client, routes, files, migration, server] = await Promise.all([
  readFile(new URL('../src/pages/CustomerPurchaseOrderPage.jsx', import.meta.url), 'utf8'),
  readFile(new URL('../src/services/customerPurchaseOrderApi.js', import.meta.url), 'utf8'),
  readFile(new URL('../server/customerPurchaseOrderRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../server/fileRoutes.js', import.meta.url), 'utf8'),
  readFile(new URL('../migrations/087_customer_po_attachments.sql', import.meta.url), 'utf8'),
  readFile(new URL('../server.js', import.meta.url), 'utf8')
]);

assert.ok(
  page.indexOf('<h3>Customer Information</h3>') < page.indexOf('{renderCustomerPoDocuments(true)}') &&
    page.indexOf('{renderCustomerPoDocuments(true)}') < page.indexOf('<h3>PO Items & Agreed Rates</h3>'),
  'Customer PO Documents section sits between customer information and PO items'
);
assert.match(page, /accept=\{CUSTOMER_PO_ATTACHMENT_ACCEPT\}[\s\S]*?multiple/);
assert.match(page, /onDrop=\{\(event\) => \{[\s\S]*?handleCustomerPoAttachmentFiles\(event\.dataTransfer\.files\)/);
assert.match(page, /Preview/);
assert.match(page, /Download/);
assert.match(page, /Remove/);
assert.match(page, /window\.confirm\(`Remove "\$\{attachment\.fileName\}"/);
assert.match(page, /customerPoAttachments\.length === 0/);
assert.match(page, /setCustomerPoAttachments\(record\.attachments \|\| \[\]\)/);
assert.match(page, /await uploadPendingCustomerPoAttachments\(customerPoNumber\)/);
assert.doesNotMatch(page, /Description of Goods is required\.|Item Description \*/);
assert.match(page, /value=\{item\.itemName \|\| ''\}[\s\S]*?onChange=\{\(e\) => handleFieldChange\(idx, 'itemName', e\.target\.value\)\}/);
assert.match(page, /<div className="doc-item-title">\{item\.itemName \|\| '-'\}<\/div>/);
assert.match(page, /generateQuotationPDF\(pdfPayload\)/);

for (const extension of ['pdf', 'jpg', 'jpeg', 'png', 'doc', 'docx', 'xls', 'xlsx']) {
  assert.ok(page.includes(`.${extension}`), `frontend accepts .${extension} files`);
}
assert.match(client, /listCustomerPurchaseOrderAttachments/);
assert.match(client, /uploadCustomerPurchaseOrderAttachment/);
assert.match(client, /getCustomerPurchaseOrderAttachmentContent/);
assert.match(client, /removeCustomerPurchaseOrderAttachment/);

assert.match(routes, /router\.post\('\/:poNumber\/attachments', receiveCustomerPoFile/);
assert.match(routes, /router\.get\('\/:poNumber\/attachments\/:attachmentId\/content'/);
assert.match(routes, /router\.delete\('\/:poNumber\/attachments\/:attachmentId'/);
assert.match(routes, /file\.scope='customer-po'/);
assert.match(routes, /SET deleted_at=now\(\),deleted_by=\$3/);
assert.doesNotMatch(routes, /Description of Goods is required\./);
assert.match(routes, /word\/document\.xml/);
assert.match(routes, /xl\/workbook\.xml/);
assert.match(routes, /file\.buffer/);
assert.match(files, /row\.scope === CUSTOMER_PO_FILE_SCOPE/);
assert.match(files, /scope === CUSTOMER_PO_FILE_SCOPE/);
assert.match(migration, /customer_po_id bigint NOT NULL REFERENCES customer_purchase_orders\(id\) ON DELETE RESTRICT/);
assert.match(migration, /file_id text NOT NULL UNIQUE REFERENCES file_blobs\(id\) ON DELETE RESTRICT/);
assert.match(migration, /original_file_name text NOT NULL/);
assert.match(migration, /deleted_at timestamptz/);
assert.match(server, /app\.use\('\/api\/customer-purchase-orders', requireDepartmentPermission\('sales\.customer_order'\), customerPurchaseOrderRouter\)/);

console.log('Customer PO attachment UI, API access controls, and storage migration checks passed.');

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const preview = readFileSync(new URL('../src/pages/VendorEnquiryPreviewPage.jsx', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/pages/VendorEnquiryPage.jsx', import.meta.url), 'utf8');
const api = readFileSync(new URL('../server/procurementIntakeRoutes.js', import.meta.url), 'utf8');

const actionBarStart = preview.indexOf('className="preview-actions no-print"');
const actionBarEnd = preview.indexOf('</div>\n    </div>\n  );', actionBarStart);
const actionBar = preview.slice(actionBarStart, actionBarEnd);

assert.ok(actionBar.includes('Edit Enquiry'), 'preview action bar exposes Edit Enquiry');
assert.ok(actionBar.indexOf('onClick={handlePrintPDF}') < actionBar.indexOf('Edit Enquiry'), 'Edit Enquiry follows Print');
assert.ok(actionBar.indexOf('Edit Enquiry') < actionBar.indexOf('onClick={() => setShareOpen'), 'Edit Enquiry precedes Share');
assert.ok(preview.includes("navigate('/vendor-enquiry', { state: { editVendorEnquiryNumber: enquiry.enquiryNumber } })"), 'edit navigation passes the selected enquiry number');
assert.ok(page.includes("getProcurementRecord('vendorEnquiry', enquiryNumber)"), 'edit mode reloads the selected enquiry from PostgreSQL');
assert.ok(page.includes("getProcurementRecord('purchaseIndent', record.indentNumber)"), 'edit mode reloads the original Purchase Indent');
assert.ok(page.includes('termsOverride: record.termsAndConditions ||'), 'saved vendor terms prepopulate edit mode');
assert.ok(page.includes('remarks: record.remarks ||'), 'saved vendor remarks prepopulate edit mode');
assert.ok(page.includes('setValidUntil(record.validUntil ||'), 'saved quote validity date prepopulates edit mode');
assert.ok(page.includes('status: editingEnquiry.status'), 'saving preserves the existing enquiry status');
assert.ok(page.includes("updateProcurementRecord(\n            'vendorEnquiry',\n            editingEnquiry.enquiryNumber"), 'edit mode updates the existing enquiry ID');
assert.ok(api.includes('DELETE FROM vendor_enquiry_items WHERE enquiry_number=$1'), 'allocation edits replace only the selected enquiry allocation rows');
assert.ok(api.includes('existingIndentAllocationTotals(client, indentNumber, sourceItems, req.params.id)'), 'allocation validation excludes the selected enquiry but includes other vendors');

console.log('PASS Vendor Enquiry edit navigation, prepopulation, and update wiring');

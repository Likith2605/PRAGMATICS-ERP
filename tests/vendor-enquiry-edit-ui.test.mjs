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
assert.ok(api.includes('DELETE FROM vendor_enquiry_items WHERE enquiry_number=$1'), 'enquiry edits replace only the selected enquiry item rows');
assert.ok(api.includes('const allocatedQty = Number(source.required_qty)'), 'edited enquiry lines retain the original Purchase Indent quantity');
assert.ok(api.includes('const enquiryQty = Number(item.enquiryQty ?? item.enquiryQuantity ?? item.quantity ?? item.requiredQty ?? item.allocatedQty)'), 'edited enquiry lines validate their vendor-specific enquiry quantity');
assert.ok(page.includes('Enquiry Quantity ({item.unit || \'Nos\'})'), 'vendor cards expose a unit-aware enquiry quantity input for selected materials');
assert.ok(page.includes("allocations: (selectedPR.items || []).flatMap"), 'each vendor submits only its selected Purchase Indent materials');
assert.ok(!api.includes('existingIndentAllocationTotals(client, indentNumber, sourceItems, req.params.id)'), 'editing one enquiry is not constrained by other vendors');

console.log('PASS Vendor Enquiry edit navigation, prepopulation, and update wiring');

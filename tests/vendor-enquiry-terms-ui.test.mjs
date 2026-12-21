import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../src/pages/VendorEnquiryPage.jsx', import.meta.url), 'utf8');
const preview = readFileSync(new URL('../src/pages/VendorEnquiryPreviewPage.jsx', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../src/styles/quotation.css', import.meta.url), 'utf8');
const headerStart = preview.indexOf('<div className="header-actions no-print">');
const headerEnd = preview.indexOf('</div>', headerStart);
const previewHeader = preview.slice(headerStart, headerEnd);

assert.ok(!page.includes('VendorEnquiryTermsSection'), 'general terms editor is removed from Vendor Enquiry');
assert.ok(!page.includes('Terms &amp; Conditions and templates'), 'general terms/templates collapsible section is removed');
assert.ok(!page.includes('termsAndConditions, setTermsAndConditions'), 'general terms state is removed');
assert.ok(!page.includes('termsAndConditions, validUntil'), 'general terms are not attached to standard enquiry creation');
assert.ok(page.includes('Vendor-specific terms and remarks'), 'per-vendor terms and remarks remain available');
assert.ok(page.includes('value={v.termsOverride}'), 'vendor-specific terms remain editable');
assert.ok(page.includes('termsAndConditions: vendor.termsOverride.trim()'), 'each vendor submits its own terms');
assert.ok(!page.includes('Allocation Summary'), 'vendor-wise allocation summary is removed');
assert.ok(page.includes('Materials and Enquiry Quantities') && page.includes('Enquiry Quantity'), 'Purchase Indent materials have editable vendor-specific enquiry quantities');
assert.ok(page.includes('<h3>Remarks</h3>'), 'remarks remain');
assert.ok(page.includes('vendor-enquiry-sticky-actions'), 'sticky create/cancel action bar remains');
assert.ok(!styles.includes('vendor-enquiry-terms-details'), 'removed section styles are cleaned up');
assert.ok(!preview.includes('defaultRfqTerms'), 'Vendor Enquiry preview has no hardcoded standard terms');
assert.ok(!preview.includes('Standard RFQ Terms'), 'Vendor Enquiry preview does not name a default template');
assert.ok(preview.includes("const getVendorTermsAndConditions = (enq) => String(enq?.termsAndConditions ?? '')"), 'print terms come only from the loaded enquiry record');
assert.ok(preview.includes("getProcurementRecord('vendorEnquiry', id)"), 'preview retrieves terms from the selected enquiry ID');
assert.ok(preview.includes("display: 'block', whiteSpace: 'pre-wrap'"), 'print terms preserve entered line breaks');
assert.ok(preview.includes('{getVendorTermsAndConditions(enquiry)}'), 'empty vendor terms render blank without a fallback');
assert.ok(previewHeader.includes('Back to Enquiries'), 'Back to Enquiries remains in the preview header');
assert.ok(!previewHeader.includes('Download RFQ PDF'), 'PDF download is removed from the top-level header');
assert.ok(!previewHeader.includes('Download RFQ Excel'), 'Excel download is removed from the top-level header');
assert.ok(preview.includes('className="preview-actions no-print"'), 'preview action buttons remain available below the document');
assert.ok(preview.includes('onClick={handleDownloadPDF}') && preview.includes('onClick={handleDownloadExcel}'), 'PDF and Excel downloads remain available outside the header');

console.log('PASS Vendor Enquiry preview terms and actions');

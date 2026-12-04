import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateQualityCheckReportPDF } from '../src/services/pdfGenerator.js';
import { ensureQualityCheckReport } from '../src/services/qualityCheckReportService.js';

globalThis.localStorage = { getItem: () => null };
const onePixelPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n9sAAAAASUVORK5CYII=';
const receipt = {
  receiptNumber: 'REC-TEST-1',
  poNumber: 'PO-TEST-1',
  soNumber: 'SO-TEST-1',
  vendor: 'Test Vendor',
  invoiceNumber: 'INV-1',
  invoiceDate: '2026-04-10',
  dcNumber: 'DC-1',
  deliveredBy: 'Test Driver',
  contactNumber: '5550100',
  items: []
};

for (const status of ['Approved', 'Partially Approved', 'Rejected']) {
  for (const withImage of [false, true]) {
    const qc = {
      qcNumber: `QC-${status.replace(/\W/g, '')}`,
      status,
      inspectionDate: '2026-04-11',
      inspector: 'Test Inspector',
      items: [{
        materialName: 'Steel plate',
        materialCode: 'MAT-1',
        batchNumber: 'B-1',
        unit: 'kg',
        receivedQty: 5,
        acceptedQty: status === 'Rejected' ? 0 : status === 'Partially Approved' ? 3 : 5,
        rejectedQty: status === 'Rejected' ? 5 : status === 'Partially Approved' ? 2 : 0,
        parameters: 'Thickness 4 mm',
        result: status,
        rejectionReason: status === 'Approved' ? '' : 'Out of tolerance'
      }]
    };
    const blob = await generateQualityCheckReportPDF(qc, receipt, {
      images: withImage ? [{ dataUrl: onePixelPng, caption: 'Surface test' }] : []
    });
    const bytes = Buffer.from(await blob.arrayBuffer());
    assert.equal(blob.type, 'application/pdf');
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-', `${status}, withImage=${withImage}`);
    assert.ok(bytes.includes(Buffer.from('Incoming Material Inspection Report')));
    if (withImage) assert.ok(bytes.includes(Buffer.from('Surface test')));
  }
}

const stored = { id: 'existing-report', name: 'qc.pdf', version: 1, recordVersion: 4 };
const reused = await ensureQualityCheckReport({
  qcNumber: 'QC-EXISTING',
  version: 4,
  recordVersion: 4,
  reportDocument: stored
}, receipt, { canGenerate: true, download: false });
assert.equal(reused.generated, false, 'a report matching the QC record version is reused');
assert.equal(reused.reportDocument.id, stored.id);

const qcPage = readFileSync('src/pages/QualityCheckPage.jsx', 'utf8');
assert.match(qcPage, /key=\{inspectTarget\}/, 'focus/refresh does not remount the inspection form');
assert.match(qcPage, /saveWorkflowDocument\(file,\s*\{\s*scope:\s*'workflow'/);
assert.match(qcPage, /qualityCheckUpload:\s*true/);
assert.match(qcPage, /Read text from image/);
assert.match(qcPage, /ocrConfidence/);
const workflow = readFileSync('src/utils/workflowService.js', 'utf8');
assert.match(workflow, /inspectionImages = \[\]/);
assert.match(workflow, /inspectionImages: inspectionImages \|\| existing\?\.inspectionImages/);

const receiptRoutes = readFileSync('server/materialReceiptRoutes.js', 'utf8');
assert.match(receiptRoutes, /router\.post\('\/material-receipt-quality-checks\/:qcNumber\/report'/);
assert.match(receiptRoutes, /authorize\(req,\s*'production\.qc\.manage'\)/);
assert.match(receiptRoutes, /reportHistory/);

const fileRoutes = readFileSync('server/fileRoutes.js', 'utf8');
assert.match(fileRoutes, /Requires production\.qc\.manage to upload Quality Check files/);
assert.match(fileRoutes, /receipt\.view.*production\.qc\.view.*production\.qc\.manage/);

console.log('Incoming Quality Check PDF, report reuse, attachment and permission checks passed.');

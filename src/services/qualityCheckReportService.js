import { generateQualityCheckReportPDF } from './pdfGenerator.js';
import { saveMaterialReceiptQualityCheckReportApi } from './materialReceiptApi.js';
import { downloadWorkflowDocument, getWorkflowDocument, saveWorkflowDocument } from '../utils/workflowFiles.js';

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error || new Error('Could not read inspection image.'));
  reader.readAsDataURL(blob);
});

const toReportImage = async (document) => {
  if (!document?.id || document.type === 'application/pdf' || document.mimeType === 'application/pdf') return null;
  const blob = await getWorkflowDocument(document.id);
  if (!blob) throw new Error(`Inspection image '${document.name || document.id}' could not be loaded from PostgreSQL.`);
  let dataUrl = await blobToDataUrl(blob);
  if (blob.type === 'image/webp' && typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    const canvas = window.document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    dataUrl = canvas.toDataURL('image/png');
    bitmap.close();
  }
  return { dataUrl, caption: document.caption || document.name, name: document.name };
};

export const generateAndSaveQualityCheckReport = async (check, receipt = {}) => {
  const imageDocuments = [
    ...(Array.isArray(check.inspectionImages) ? check.inspectionImages : []),
    ...(Array.isArray(check.documents) ? check.documents : [])
  ].filter((document, index, rows) =>
    document?.id && rows.findIndex((row) => row.id === document.id) === index
  );
  const images = (await Promise.all(imageDocuments.map(toReportImage))).filter(Boolean);
  const version = Number(check.reportDocument?.version || 0) + 1;
  const filename = `Incoming-Material-QC-${check.qcNumber}-v${version}.pdf`;
  const blob = await generateQualityCheckReportPDF(check, receipt, { images });
  const file = new File([blob], filename, { type: 'application/pdf' });
  const stored = await saveWorkflowDocument(file, {
    scope: 'quality-report',
    metadata: { qcNumber: check.qcNumber, receiptNumber: check.receiptNumber || '', reportVersion: version }
  });
  if (!stored.checksumSha256) throw new Error('PostgreSQL did not return a checksum for the saved QC report.');
  const reportDocument = {
    id: stored.id,
    name: stored.name,
    version,
    generatedAt: stored.uploadedAt,
    checksum: stored.checksumSha256
  };
  const result = await saveMaterialReceiptQualityCheckReportApi(
    check.qcNumber,
    reportDocument,
    Number(check.recordVersion || check.version || 0)
  );
  return result.record;
};

export const ensureQualityCheckReport = async (
  check,
  receipt = {},
  { canGenerate = false, forceGenerate = false, download = true } = {}
) => {
  const currentVersion = Number(check.recordVersion || check.version || 0);
  const stored = check.reportDocument;
  const reportIsCurrent = stored && Number(stored.recordVersion) === currentVersion;
  if (!forceGenerate && stored && (reportIsCurrent || !canGenerate)) {
    if (download) await downloadWorkflowDocument(stored);
    return { record: check, reportDocument: stored, generated: false };
  }
  if (!canGenerate) {
    throw new Error(stored
      ? 'The saved report is available, but this role cannot generate a new report version.'
      : 'A Quality user must generate the first report before it can be downloaded.');
  }
  const updated = await generateAndSaveQualityCheckReport(check, receipt);
  if (download) await downloadWorkflowDocument(updated.reportDocument);
  return { record: updated, reportDocument: updated.reportDocument, generated: true };
};

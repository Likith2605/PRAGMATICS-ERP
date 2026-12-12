import { buildReplacementOptions } from './replacementEligibility.js';

const text = (value) => String(value ?? '').trim();
const quantity = (value) => Number(value) || 0;
const normalizedStatus = (value) => text(value).toLowerCase();
const isCancelled = (record) => /cancel|void|deleted/.test(normalizedStatus(record?.status));
const isCompletedQualityCheck = (record) =>
  ['approved', 'partially approved', 'rejected'].includes(normalizedStatus(record?.status));

const reportLineFromInspection = (line, receipt, storedItems = []) => {
  const receiptLineNumber = Number(line?.receiptLineNumber) || 0;
  if (!receiptLineNumber) return null;

  const receiptLine = (receipt?.items || []).find(
    (item) => Number(item?.receiptLineNumber) === receiptLineNumber
  );
  if (!receiptLine) return null;

  const storedLine = storedItems.find(
    (item) => Number(item?.receiptLineNumber) === receiptLineNumber
  ) || {};
  const rejectedQty = quantity(line.rejectedQty);
  const replacementQty = quantity(storedLine.replacementQty);
  return {
    ...storedLine,
    ...receiptLine,
    ...line,
    receiptLineNumber,
    materialCode: text(line.materialCode || receiptLine.materialCode || storedLine.materialCode),
    materialName: text(line.materialName || receiptLine.materialName || storedLine.materialName),
    lotNumber: text(line.lotNumber || receiptLine.lotNumber || storedLine.lotNumber),
    receivedQty: quantity(line.receivedQty),
    acceptedQty: quantity(line.acceptedQty),
    rejectedQty,
    replacementQty,
    pendingReplacementQty: Math.max(0, rejectedQty - replacementQty),
    reason: text(storedLine.reason || line.rejectionReason || line.remarks) || 'Not recorded'
  };
};

const inspectionItems = (qc, receipt, storedItems = []) =>
  (qc?.items || [])
    .filter((line) => quantity(line.rejectedQty) > 0)
    .map((line) => reportLineFromInspection(line, receipt, storedItems))
    .filter(Boolean);

const qcReportNumber = (qc) =>
  text(qc?.rejectionNumber || qc?.rejectionReportNumber) || `RRN-${text(qc?.qcNumber)}`;

export const buildMaterialReceiptRejectionReports = ({
  receipts = [],
  qualityChecks = [],
  storedReports = []
} = {}) => {
  const receiptsByNumber = new Map(
    receipts.map((receipt) => [text(receipt?.receiptNumber), receipt]).filter(([number]) => number)
  );
  const qualityChecksByNumber = new Map(
    qualityChecks.map((qc) => [text(qc?.qcNumber), qc]).filter(([number]) => number)
  );
  const replacementProgressByQc = new Map(
    buildReplacementOptions({
      reports: storedReports,
      receipts,
      qualityChecks,
      poNumber: '',
      includeCompleted: true
    }).map((replacement) => [text(replacement.qcNumber), replacement])
  );
  const withReplacementProgress = (items, qcNumber) => {
    const progressItems = replacementProgressByQc.get(text(qcNumber))?.items || [];
    const progressByReceiptLine = new Map(
      progressItems.map((item) => [Number(item.receiptLineNumber), item])
    );
    return items.map((item) => {
      const progress = progressByReceiptLine.get(Number(item.receiptLineNumber));
      if (!progress) {
        return {
          ...item,
          pendingReplacementQty: Math.max(0, quantity(item.rejectedQty) - quantity(item.replacementQty))
        };
      }
      if (!progress.replacementReceivedQty && quantity(item.replacementQty) > 0) {
        return {
          ...item,
          replacementReceivedQty: quantity(item.replacementQty),
          pendingReplacementQty: Math.max(0, quantity(item.rejectedQty) - quantity(item.replacementQty))
        };
      }
      return {
        ...item,
        replacementQty: progress.replacementReceivedQty,
        replacementReceivedQty: progress.replacementReceivedQty,
        replacementAcceptedQty: progress.replacementAcceptedQty,
        replacementAwaitingQCQty: progress.replacementAwaitingQCQty,
        pendingReplacementQty: progress.pendingReplacementQty
      };
    });
  };

  const reportedQcNumbers = new Set();
  const reportGroups = new Map();
  const reportsWithoutQc = new Map();
  for (const report of storedReports) {
    const qcNumber = text(report?.qcNumber);
    if (qcNumber) {
      reportedQcNumbers.add(qcNumber);
      const group = reportGroups.get(qcNumber) || [];
      group.push(report);
      reportGroups.set(qcNumber, group);
    } else {
      const reportNumber = text(report?.rejectionNumber);
      if (reportNumber && !reportsWithoutQc.has(reportNumber)) reportsWithoutQc.set(reportNumber, report);
    }
  }

  const selectedReports = [
    ...[...reportGroups.values()].map((group) => group.find((report) => !isCancelled(report))).filter(Boolean),
    ...[...reportsWithoutQc.values()].filter((report) => !isCancelled(report))
  ];
  const result = [];
  const includedQcNumbers = new Set();
  const includedReportNumbers = new Set();

  for (const report of selectedReports) {
    const qcNumber = text(report.qcNumber);
    const qc = qualityChecksByNumber.get(qcNumber);
    if (qcNumber && includedQcNumbers.has(qcNumber)) continue;

    if (qc?.receiptNumber) {
      const receipt = receiptsByNumber.get(text(qc.receiptNumber));
      if (!receipt || isCancelled(qc) || !isCompletedQualityCheck(qc)) continue;
      const items = withReplacementProgress(inspectionItems(qc, receipt, report.items), qcNumber);
      if (!items.length) continue;

      const rejectionNumber = text(report.rejectionNumber) || qcReportNumber(qc);
      if (includedReportNumbers.has(rejectionNumber)) continue;
      result.push({
        ...report,
        rejectionNumber,
        qcNumber: text(qc.qcNumber),
        receiptNumber: text(receipt.receiptNumber),
        poNumber: text(receipt.poNumber || report.poNumber || qc.poNumber),
        vendor: text(receipt.vendor || report.vendor || qc.vendor),
        rejectionDate: text(report.rejectionDate || qc.inspectionDate || qc.updatedAt),
        inspectionDate: text(qc.inspectionDate || report.inspectionDate || report.rejectionDate),
        status: text(report.status) || 'Raised',
        documents: report.documents || qc.documents || [],
        items,
        replacementQty: items.reduce((sum, item) => sum + quantity(item.replacementQty), 0),
        pendingReplacementQty: items.reduce((sum, item) => sum + quantity(item.pendingReplacementQty), 0),
        readOnlyProjection: false
      });
      includedQcNumbers.add(qcNumber);
      includedReportNumbers.add(rejectionNumber);
      continue;
    }

    const items = (report.items || []).filter((item) => quantity(item.rejectedQty) > 0);
    const rejectionNumber = text(report.rejectionNumber);
    if (!items.length || !rejectionNumber || includedReportNumbers.has(rejectionNumber)) continue;
    result.push({ ...report, items, readOnlyProjection: false });
    if (qcNumber) includedQcNumbers.add(qcNumber);
    includedReportNumbers.add(rejectionNumber);
  }

  const seenQcNumbers = new Set();
  for (const qc of qualityChecks) {
    const qcNumber = text(qc?.qcNumber);
    if (!qcNumber || seenQcNumbers.has(qcNumber)) continue;
    seenQcNumbers.add(qcNumber);
    if (reportedQcNumbers.has(qcNumber) || includedQcNumbers.has(qcNumber)) continue;
    if (isCancelled(qc) || !isCompletedQualityCheck(qc)) continue;

    const receipt = receiptsByNumber.get(text(qc.receiptNumber));
    if (!receipt || isCancelled(receipt)) continue;
    const items = withReplacementProgress(inspectionItems(qc, receipt), qcNumber);
    if (!items.length) continue;

    const rejectionNumber = qcReportNumber(qc);
    if (includedReportNumbers.has(rejectionNumber)) continue;
    result.push({
      rejectionNumber,
      rejectionDate: text(qc.inspectionDate || qc.updatedAt),
      inspectionDate: text(qc.inspectionDate || qc.updatedAt),
      qcNumber,
      receiptNumber: text(receipt.receiptNumber),
      poNumber: text(receipt.poNumber || qc.poNumber),
      vendor: text(receipt.vendor || qc.vendor),
      status: 'Raised',
      inspector: text(qc.inspector),
      qualityRemarks: text(qc.remarks),
      documents: qc.documents || [],
      items,
      replacementQty: items.reduce((sum, item) => sum + quantity(item.replacementQty), 0),
      pendingReplacementQty: items.reduce((sum, item) => sum + quantity(item.pendingReplacementQty), 0),
      readOnlyProjection: true
    });
    includedQcNumbers.add(qcNumber);
    includedReportNumbers.add(rejectionNumber);
  }

  return result.sort((left, right) =>
    text(right.rejectionDate || right.inspectionDate).localeCompare(text(left.rejectionDate || left.inspectionDate))
  );
};

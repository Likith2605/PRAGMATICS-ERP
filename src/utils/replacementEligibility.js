const text = (value) => String(value ?? '').trim();
const quantity = (value) => Number(value) || 0;
const isCancelled = (record) => /cancel|void|deleted/i.test(text(record?.status));
const isCompletedQualityCheck = (record) =>
  ['approved', 'partially approved', 'rejected'].includes(text(record?.status).toLowerCase());
const isReplacementReceipt = (record) =>
  Boolean(record?.isReplacement) ||
  text(record?.receiptType) === 'Replacement Receipt' ||
  Boolean(record?.replacementForQc || record?.originalQcNumber || record?.rejectionNumber);
const qcReference = (receipt) =>
  text(receipt?.replacementForQc || receipt?.replacementForQC || receipt?.originalQcNumber);
const sourceReceiptReference = (receipt) =>
  text(receipt?.replacementForReceiptNumber || receipt?.sourceReceiptNumber);
const sourceLineReference = (line) =>
  Number(line?.replacementForReceiptLineNumber || line?.sourceReceiptLineNumber) || 0;
const receiptLineNumber = (line, index) => Number(line?.receiptLineNumber) || index + 1;

const rootSourceForReplacementLine = ({
  receipt,
  line,
  index,
  receiptsByNumber,
  qualityChecks,
  visited = new Set()
}) => {
  const receiptNumber = text(receipt?.receiptNumber);
  const lineNumber = receiptLineNumber(line, index);
  const key = `${receiptNumber}:${lineNumber}`;
  if (!receiptNumber || visited.has(key)) return null;
  visited.add(key);

  const sourceQcNumber = qcReference(receipt);
  const sourceQc = qualityChecks.find((check) => text(check?.qcNumber) === sourceQcNumber);
  const sourceReceiptNumber = sourceReceiptReference(receipt) || text(sourceQc?.receiptNumber);
  const sourceLineNumber = sourceLineReference(line);
  const sourceReceipt = receiptsByNumber.get(sourceReceiptNumber);
  if (!sourceQc || !sourceReceipt || !sourceLineNumber) return null;
  if (!isReplacementReceipt(sourceReceipt)) {
    return { qcNumber: sourceQcNumber, receiptLineNumber: sourceLineNumber };
  }

  const parentLine = (sourceReceipt.items || []).find(
    (item, parentIndex) => receiptLineNumber(item, parentIndex) === sourceLineNumber
  );
  if (!parentLine) return null;
  return rootSourceForReplacementLine({
    receipt: sourceReceipt,
    line: parentLine,
    index: (sourceReceipt.items || []).indexOf(parentLine),
    receiptsByNumber,
    qualityChecks,
    visited
  });
};

const replacementTotalsForLine = ({
  sourceQc,
  sourceLine,
  receipts,
  qualityChecks,
  receiptsByNumber
}) => {
  let received = 0;
  let accepted = 0;
  let awaitingQC = 0;
  let subsequentRejected = 0;

  for (const receipt of receipts) {
    if (!isReplacementReceipt(receipt) || isCancelled(receipt)) continue;
    const qc = qualityChecks.find((check) => text(check?.receiptNumber) === text(receipt.receiptNumber));
    for (const [index, line] of (receipt.items || []).entries()) {
      const root = rootSourceForReplacementLine({
        receipt,
        line,
        index,
        receiptsByNumber,
        qualityChecks
      });
      if (
        !root ||
        root.qcNumber !== text(sourceQc.qcNumber) ||
        root.receiptLineNumber !== Number(sourceLine.receiptLineNumber) ||
        (sourceLine.materialCode && line.materialCode &&
          text(sourceLine.materialCode).toLowerCase() !== text(line.materialCode).toLowerCase())
      ) continue;

      const lineReceived = quantity(line.receivedQty);
      received += lineReceived;
      if (!qc || isCancelled(qc) || !isCompletedQualityCheck(qc)) {
        awaitingQC += lineReceived;
        continue;
      }

      const qcLine = (qc.items || []).find(
        (item, qcIndex) => receiptLineNumber(item, qcIndex) === receiptLineNumber(line, index)
      );
      const lineAccepted = quantity(qcLine?.acceptedQty);
      const lineRejected = quantity(qcLine?.rejectedQty);
      accepted += lineAccepted;
      subsequentRejected += lineRejected;
      awaitingQC += Math.max(0, lineReceived - lineAccepted - lineRejected);
    }
  }

  const rejected = quantity(sourceLine.rejectedQty) + subsequentRejected;
  return {
    received,
    accepted,
    rejected,
    awaitingQC,
    pending: Math.max(0, rejected - accepted - awaitingQC)
  };
};

const isValidSource = (qc, receipt, poNumber) =>
  qc &&
  receipt &&
  (!text(poNumber) || text(receipt.poNumber) === text(poNumber)) &&
  text(qc.receiptNumber) === text(receipt.receiptNumber) &&
  isCompletedQualityCheck(qc) &&
  !isCancelled(qc) &&
  !isCancelled(receipt);

export const buildReplacementOptions = ({
  reports = [],
  receipts = [],
  qualityChecks = [],
  poNumber = '',
  includeCompleted = false
} = {}) => {
  const receiptsByNumber = new Map(
    receipts.map((receipt) => [text(receipt?.receiptNumber), receipt])
  );
  const reportsByQc = new Map(
    reports
      .filter((report) => !isCancelled(report))
      .map((report) => [text(report?.qcNumber), report])
      .filter(([qcNumber]) => qcNumber)
  );

  return qualityChecks.flatMap((qc) => {
    const receipt = receiptsByNumber.get(text(qc?.receiptNumber));
    if (!text(qc?.qcNumber) || !isValidSource(qc, receipt, poNumber)) return [];
    if (isReplacementReceipt(receipt)) return [];

    const report = reportsByQc.get(text(qc.qcNumber));
    const items = (qc.items || [])
      .filter((line) => quantity(line?.rejectedQty) > 0)
      .map((line) => {
        const receiptLine = (receipt.items || []).find(
          (item) => Number(item?.receiptLineNumber) === Number(line.receiptLineNumber)
        );
        if (
          !receiptLine ||
          (line.materialCode && receiptLine.materialCode &&
            text(line.materialCode).toLowerCase() !== text(receiptLine.materialCode).toLowerCase())
        ) return null;

        const totals = replacementTotalsForLine({
          sourceQc: qc,
          sourceLine: line,
          receipts,
          qualityChecks,
          receiptsByNumber
        });
        const qcLineNumber = Number(line.qcLineNumber) || (qc.items || []).indexOf(line) + 1;
        return {
          ...receiptLine,
          ...line,
          batchNumber: text(line.batchNumber || receiptLine.batchNumber),
          internalBatchId: text(line.internalBatchId || receiptLine.internalBatchId),
          lotNumber: text(line.lotNumber || receiptLine.lotNumber),
          purchaseOrderId: line.purchaseOrderId || receiptLine.purchaseOrderId || text(receipt.poNumber),
          purchaseOrderLineId: text(
            line.purchaseOrderLineId ||
            receiptLine.purchaseOrderLineId ||
            ((Number(line.poLineNumber || receiptLine.poLineNumber) > 0)
              ? `${receipt.poNumber}:${Number(line.poLineNumber || receiptLine.poLineNumber)}`
              : '')
          ),
          poLineNumber: Number(line.poLineNumber || receiptLine.poLineNumber) || 0,
          materialId: text(line.materialId || receiptLine.materialId || line.itemId || receiptLine.itemId ||
            line.materialCode || receiptLine.materialCode),
          receiptLineNumber: Number(line.receiptLineNumber),
          originalReceiptNumber: text(receipt.receiptNumber),
          qualityCheckId: text(qc.qcNumber),
          qualityCheckLineId: text(line.qualityCheckLineId || `${qc.qcNumber}:${qcLineNumber}`),
          qcLineNumber,
          rejectedQty: quantity(line.rejectedQty),
          replacementQty: totals.received,
          replacementReceivedQty: totals.received,
          replacementAcceptedQty: totals.accepted,
          totalRejectedQty: totals.rejected,
          replacementAwaitingQCQty: totals.awaitingQC,
          pendingReplacementQty: totals.pending
        };
      })
      .filter((line) => line && (includeCompleted || line.pendingReplacementQty > 0));

    if (!items.length) return [];
    return [{
      ...(report || {}),
      rejectionNumber: text(report?.rejectionNumber || qc.rejectionNumber || qc.rejectionReportNumber) || `RRN-${text(qc.qcNumber)}`,
      qcNumber: text(qc.qcNumber),
      qualityCheckStatus: text(qc.status),
      receiptNumber: text(receipt.receiptNumber),
      poNumber: text(receipt.poNumber),
      vendor: text(receipt.vendor || qc.vendor),
      status: text(report?.status || 'Raised'),
      readOnlyProjection: !report,
      items,
      rejectedTotal: items.reduce((sum, line) => sum + line.rejectedQty, 0),
      replacementQty: items.reduce((sum, line) => sum + line.replacementReceivedQty, 0),
      replacementAcceptedQty: items.reduce((sum, line) => sum + line.replacementAcceptedQty, 0),
      totalRejectedQty: items.reduce((sum, line) => sum + line.totalRejectedQty, 0),
      replacementAwaitingQCQty: items.reduce((sum, line) => sum + line.replacementAwaitingQCQty, 0),
      pendingReplacementQty: items.reduce((sum, line) => sum + line.pendingReplacementQty, 0)
    }];
  });
};

export const getReceiptTypeOptions = (originalPendingQty, replacementOptions = []) => {
  const options = [];
  if (quantity(originalPendingQty) > 0) {
    options.push({ value: 'original', type: 'original', label: 'Original delivery' });
  }
  for (const report of replacementOptions) {
    const source = report.qcNumber || report.rejectionNumber;
    options.push({
      value: report.rejectionNumber,
      type: 'replacement',
      label: `Replacement delivery — ${source} (${quantity(report.pendingReplacementQty)} outstanding)`
    });
  }
  return options.length
    ? options
    : [{ value: 'none', type: 'none', label: 'No original or replacement quantity pending', disabled: true }];
};

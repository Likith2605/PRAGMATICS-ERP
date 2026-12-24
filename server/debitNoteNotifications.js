import { createHash } from 'node:crypto';
import { buildDebitNoteContext } from './debitNoteSource.js';

const text = (value) => String(value ?? '').trim();
const notificationId = (eventKey) => `dn-${createHash('sha256').update(eventKey).digest('hex').slice(0, 40)}`;
const notificationLink = (context, line) => {
  const query = new URLSearchParams({
    qc: context.qcNumber || '',
    receipt: context.receiptNumber || '',
    po: context.poNumber || '',
    invoice: context.invoiceNumber || '',
    receiptLine: String(line.receiptLineNumber || ''),
    material: line.materialCode || line.materialName || ''
  });
  return `/debit-notes?${query.toString()}`;
};

const saveNotification = async (executor, {
  eventKey, department, type, title, message, qcNumber, link, actorEmail,
  category = 'approvals', severity = 'warning', action = '', actionRequired = '', metadata = {}
}) => executor.query(
  `INSERT INTO erp_notifications(
     id,event_key,target_department,notification_type,title,message,reference_id,navigation_path,created_by,
     category,severity,source_department,document_type,document_number,action,action_required,initiator_email,metadata
   ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'Store Department','Debit Note',$7,$12,$13,$9,$14::jsonb)
   ON CONFLICT(event_key) DO UPDATE SET
     notification_type=EXCLUDED.notification_type,
     title=EXCLUDED.title,
     message=EXCLUDED.message,
     navigation_path=EXCLUDED.navigation_path,
     category=EXCLUDED.category,
     severity=EXCLUDED.severity,
     action=EXCLUDED.action,
     action_required=EXCLUDED.action_required,
     metadata=EXCLUDED.metadata`,
  [notificationId(eventKey), eventKey, department, type, title, message, qcNumber, link, actorEmail || '',
    category, severity, action, actionRequired, JSON.stringify(metadata)]
);

export const reconcileDebitNoteNotifications = async (executor, {
  qcNumber: requestedQcNumber = '',
  receiptNumber: requestedReceiptNumber = '',
  actorEmail = ''
} = {}) => {
  const qcRows = await executor.query(
    `SELECT DISTINCT q.qc_number
       FROM material_receipt_inspections q
       JOIN material_receipt_inspection_items qi ON qi.qc_number=q.qc_number
       JOIN material_receipts r ON r.receipt_number=q.receipt_number
      WHERE qi.rejected_qty>0 AND r.deleted_at IS NULL
        AND ($1='' OR q.qc_number=$1)
        AND ($2='' OR q.receipt_number=$2)
        AND (($1<>'' OR $2<>'') OR NOT EXISTS (
          SELECT 1 FROM erp_notifications n
           WHERE n.event_key LIKE 'debit-note:' || q.qc_number || ':' || q.receipt_number || ':%'
        ))
      ORDER BY q.qc_number`,
    [text(requestedQcNumber), text(requestedReceiptNumber)]
  );
  const updated = [];
  for (const row of qcRows.rows) {
    const qc = await buildDebitNoteContext(executor, row.qc_number, { requireSource: false, requirePO: false });
    if (!qc.lines.length) continue;
    for (const line of qc.lines) {
      if (!line.receiptLineNumber) continue;
      const base = `debit-note:${qc.qcNumber}:${qc.receiptNumber}:${line.receiptLineNumber}`;
      const pendingEvent = `${base}:invoice-pending`;
      const eligibleEvent = `${base}:eligible:${qc.invoiceNumber || 'unlinked'}`;
      if (!qc.invoiceLinked) {
        await executor.query(
          `UPDATE erp_notifications
              SET notification_type='debit_note_invoice_pending',
                  title='Supplier Tax Invoice Required',
                  message=$2,
                  navigation_path=$3
            WHERE event_key LIKE $1 AND notification_type='debit_note_eligibility'`,
          [`${base}:eligible:%`, `The tax invoice for QC ${qc.qcNumber} is not linked. ${line.rejectedQty} rejected ${line.materialName} cannot be claimed yet.`,
            `/debit-notes?qc=${encodeURIComponent(qc.qcNumber)}&receiptLine=${line.receiptLineNumber}`]
        );
        await saveNotification(executor, {
          eventKey: pendingEvent,
          department: 'Store Department',
          type: 'debit_note_invoice_pending',
          title: 'Supplier Tax Invoice Required',
          message: `QC ${qc.qcNumber} · PO ${qc.poNumber || '—'} · ${qc.vendor || 'Supplier'} · ${line.materialName}: ${line.rejectedQty} rejected. Link the supplier tax invoice before creating a Debit Note.`,
          qcNumber: qc.qcNumber,
          link: `/debit-notes?qc=${encodeURIComponent(qc.qcNumber)}&receiptLine=${line.receiptLineNumber}`,
          actorEmail,
          action: 'Link supplier tax invoice',
          actionRequired: 'Link the supplier tax invoice before creating a Debit Note',
          metadata: { qcNumber: qc.qcNumber, receiptLineNumber: line.receiptLineNumber, rejectedQty: line.rejectedQty, invoiceLinked: false }
        });
        updated.push({ qcNumber: qc.qcNumber, receiptLineNumber: line.receiptLineNumber, availableQty: 0, invoiceLinked: false });
        continue;
      }

      await executor.query(
        `UPDATE erp_notifications
            SET notification_type='debit_note_claim_closed',
                title='Debit Note Eligibility Updated',
                message=$2,
                navigation_path='/debit-notes'
          WHERE event_key LIKE $1 AND event_key<>$3`,
        [`${base}:eligible:%`, `Supplier tax invoice ${qc.invoiceNumber} is linked to QC ${qc.qcNumber}.`,
          eligibleEvent]
      );
      await executor.query(
        `UPDATE erp_notifications
            SET notification_type='debit_note_claim_closed',
                title='Debit Note Eligibility Updated',
                message=$2,
                navigation_path='/debit-notes'
          WHERE event_key=$1`,
        [pendingEvent, `Supplier tax invoice ${qc.invoiceNumber} is linked to QC ${qc.qcNumber}.`]
      );
      if (line.remainingQty > 0) {
        await saveNotification(executor, {
          eventKey: eligibleEvent,
          department: 'Store Department',
          type: 'debit_note_eligibility',
          title: 'Debit Note Creation Required',
          message: `QC ${qc.qcNumber} · PO ${qc.poNumber || '—'} · ${qc.vendor || 'Supplier'} · Invoice ${qc.invoiceNumber} · ${line.materialName}: ${line.rejectedQty} rejected; ${line.remainingQty} available for a Debit Note.`,
          qcNumber: qc.qcNumber,
          link: notificationLink(qc, line),
          actorEmail,
          action: 'Create Debit Note',
          actionRequired: 'Create a Debit Note for the rejected quantity',
          metadata: { qcNumber: qc.qcNumber, invoiceNumber: qc.invoiceNumber || '', materialName: line.materialName, rejectedQty: line.rejectedQty, remainingQty: line.remainingQty }
        });
      } else {
        await executor.query(
          `UPDATE erp_notifications
              SET notification_type='debit_note_claim_closed',
                  title='Rejected Quantity Fully Claimed',
                  message=$2,
                  navigation_path='/debit-notes'
            WHERE event_key=$1`,
          [eligibleEvent, `All ${line.rejectedQty} rejected ${line.materialName} on QC ${qc.qcNumber} has been claimed.`]
        );
      }
      updated.push({ qcNumber: qc.qcNumber, receiptLineNumber: line.receiptLineNumber, availableQty: line.remainingQty, invoiceLinked: true });
    }
  }
  return updated;
};

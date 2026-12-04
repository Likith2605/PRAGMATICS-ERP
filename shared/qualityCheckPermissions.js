const PENDING_QC_STATUSES = new Set([
  'pending',
  'pending qc',
  'pending quality check',
  'awaiting qc',
  'awaiting quality check',
  'received / awaiting qc',
  'received / awaiting quality check',
  'under inspection'
]);

const QC_APPROVAL_FIELDS = new Set([
  'acceptedqty', 'acceptedquantity', 'rejectedqty', 'rejectedquantity',
  'reworkqty', 'approvedqty', 'approvedquantity', 'passedqty', 'passedquantity',
  'result', 'qcresult', 'inspectionresult', 'approval', 'approvalstatus',
  'approvaldecision', 'decision', 'decisionreason', 'approved', 'isapproved',
  'qcapproved', 'approvedby', 'approvedat', 'decisionby', 'decisionat',
  'rejectedby', 'rejectedat', 'rejectionreason',
  'postedtoinventory', 'inventoryposted', 'stockposted', 'postedat'
]);

const collectApprovalFields = (value, path = '', result = new Map()) => {
  if (!value || typeof value !== 'object') return result;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path ? `${path}.${key}` : key;
    if (QC_APPROVAL_FIELDS.has(key.toLowerCase())) {
      const serialized = JSON.stringify(child);
      if (serialized !== undefined) result.set(childPath, serialized);
    } else {
      collectApprovalFields(child, childPath, result);
    }
  }
  return result;
};

const hasApprovalValue = (fieldPath, serializedValue) => {
  const field = fieldPath.split('.').at(-1).toLowerCase();
  const value = JSON.parse(serializedValue);
  if (value == null || value === false || value === 0 || value === '') return false;
  if (['acceptedqty', 'acceptedquantity', 'rejectedqty', 'rejectedquantity', 'reworkqty', 'approvedqty', 'approvedquantity', 'passedqty', 'passedquantity'].includes(field)) return Number(value) > 0;
  if (['result', 'qcresult', 'inspectionresult'].includes(field)) return !/^(pending|awaiting|not inspected)$/i.test(String(value));
  return true;
};

export const isPendingQualityCheckData = (data) => {
  const statuses = [data?.status, data?.qcStatus].filter((value) => value != null && String(value).trim());
  return statuses.length > 0 && statuses.every((value) => PENDING_QC_STATUSES.has(String(value).trim().toLowerCase()));
};

export const hasQualityCheckApprovalChanges = (before, after) => {
  const beforeFields = collectApprovalFields(before);
  const afterFields = collectApprovalFields(after);
  const paths = new Set([...beforeFields.keys(), ...afterFields.keys()]);
  return [...paths].some((path) => beforeFields.get(path) !== afterFields.get(path));
};

export const hasInitialQualityCheckApprovalValues = (data) =>
  [...collectApprovalFields(data)].some(([path, value]) => hasApprovalValue(path, value));

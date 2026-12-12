const normalize = (value) => String(value ?? '').trim();
const keyOf = (value) => normalize(value).toLowerCase();
const numeric = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const getMrNumber = (row) => normalize(row?.mrNumber || row?.mr_number);
const getSalesOrder = (row) => normalize(row?.salesOrderRef || row?.sales_order_ref || row?.soNumber);
const getJobCard = (row) => normalize(row?.jobCardNumber || row?.job_card_number);
const getMaterialId = (row) => normalize(
  row?.materialId || row?.material_id || row?.itemCode || row?.materialCode
);
const getQuantity = (row) => numeric(row?.requiredQty ?? row?.required_qty ?? row?.quantity);
const getIssueQuantity = (row) => numeric(
  row?.currentIssueQty ?? row?.current_issue_qty ?? row?.quantity ?? row?.issueQty
);
const getLineIds = (row) => {
  const values = Array.isArray(row?.termsRequirementItemIds)
    ? row.termsRequirementItemIds
    : [row?.termsRequirementItemId];
  return values.map(normalize).filter(Boolean);
};

const isDeleted = (row) => Boolean(row?.deletedAt || row?.deleted_at);
const reservationStatuses = new Set([
  'draft',
  'submitted',
  'approved',
  'pending store',
  'partially issued',
  'pending approval',
  'partially approved'
]);

export const isMaterialRequestReservationStatus = (status) =>
  reservationStatuses.has(normalize(status).toLowerCase());

const requestLineIsInScope = (request, item, materialId, scope) => {
  const salesOrderRef = normalize(scope.salesOrderRef);
  const jobCardNumber = normalize(scope.jobCardNumber);
  const requestSalesOrder = getSalesOrder(request);
  const requestJobCard = getJobCard(request);

  if (jobCardNumber && requestJobCard === jobCardNumber) return true;

  const sourceIds = scope.requirementLineIdsByMaterial?.[keyOf(materialId)] || [];
  const requestIds = getLineIds(item);
  if (sourceIds.length && requestIds.length) {
    const requestIdSet = new Set(requestIds.map(keyOf));
    if (sourceIds.some((id) => requestIdSet.has(keyOf(id)))) return true;
    return false;
  }

  return Boolean(
    salesOrderRef &&
    requestSalesOrder.toLowerCase() === salesOrderRef.toLowerCase() &&
    !requestJobCard
  );
};

const issueIsInFallbackScope = (issue, scope) => {
  const salesOrderRef = normalize(scope.salesOrderRef);
  const jobCardNumber = normalize(scope.jobCardNumber);
  const issueJobCard = getJobCard(issue);
  if (jobCardNumber && issueJobCard === jobCardNumber) return true;
  return Boolean(
    salesOrderRef &&
    getSalesOrder(issue).toLowerCase() === salesOrderRef.toLowerCase() &&
    !issueJobCard
  );
};

const requestItemLines = (request) => Array.isArray(request?.items) ? request.items : [];
const issueItemLines = (issue) => Array.isArray(issue?.items) ? issue.items : [];

const approvedReservation = (request, quantity) => {
  const status = normalize(request?.status).toLowerCase();
  if (status !== 'partially approved') return quantity;
  const item = request?.item || {};
  const explicit = item.approvedQty ?? item.approved_qty ?? item.reservedQty ?? item.reserved_qty;
  return explicit == null ? quantity : Math.min(quantity, Math.max(0, numeric(explicit)));
};

export const getMaterialRequestMapQuantity = (map, materialId) =>
  numeric(map?.[keyOf(materialId)]);

/**
 * Counts unissued active requests and actual Store Issue lines exactly once.
 * Draft requests reserve their full quantity; cancelled/rejected/deleted
 * requests do not reserve, while any issued quantity remains accounted for.
 */
export const calculateMaterialRequestScopeQuantities = ({
  requests = [],
  issues = [],
  salesOrderRef = '',
  jobCardNumber = '',
  excludeMrNumber = '',
  requirementLineIdsByMaterial = {}
} = {}) => {
  const scope = {
    salesOrderRef: normalize(salesOrderRef),
    jobCardNumber: normalize(jobCardNumber),
    requirementLineIdsByMaterial
  };
  if (!scope.salesOrderRef && !scope.jobCardNumber) {
    return { requested: {}, issued: {}, requestReferences: {} };
  }

  const requestRows = (Array.isArray(requests) ? requests : []).filter((row) => row && !isDeleted(row));
  const requestByNumber = new Map(requestRows.map((row) => [getMrNumber(row), row]).filter(([number]) => number));
  const issuedByMrMaterial = new Map();
  const issued = {};

  (Array.isArray(issues) ? issues : []).filter((row) => row && !isDeleted(row)).forEach((issue) => {
    const mrNumber = getMrNumber(issue);
    const linkedRequest = requestByNumber.get(mrNumber);
    issueItemLines(issue).forEach((item) => {
      const materialId = getMaterialId(item);
      const materialKey = keyOf(materialId);
      const quantity = getIssueQuantity(item);
      if (!materialKey || quantity <= 0) return;

      const linkedLines = linkedRequest
        ? requestItemLines(linkedRequest).filter((line) => keyOf(getMaterialId(line)) === materialKey)
        : [];
      const inScope = linkedLines.length
        ? linkedLines.some((line) => requestLineIsInScope(linkedRequest, line, materialId, scope))
        : issueIsInFallbackScope(issue, scope);
      if (!inScope) return;

      issued[materialKey] = (issued[materialKey] || 0) + quantity;
      if (mrNumber) {
        const key = `${mrNumber.toLowerCase()}::${materialKey}`;
        issuedByMrMaterial.set(key, (issuedByMrMaterial.get(key) || 0) + quantity);
      }
    });
  });

  const requested = {};
  const requestReferences = {};
  const excludedMrNumber = normalize(excludeMrNumber).toLowerCase();
  requestRows.forEach((request) => {
    const mrNumber = getMrNumber(request);
    if (mrNumber.toLowerCase() === excludedMrNumber || !isMaterialRequestReservationStatus(request.status)) return;

    const reservedByMaterial = new Map();
    requestItemLines(request).forEach((item) => {
      const materialId = getMaterialId(item);
      const materialKey = keyOf(materialId);
      if (!materialKey || !requestLineIsInScope(request, item, materialId, scope)) return;
      const quantity = Math.max(0, approvedReservation({ ...request, item }, getQuantity(item)));
      reservedByMaterial.set(materialKey, Math.max(reservedByMaterial.get(materialKey) || 0, quantity));
    });

    reservedByMaterial.forEach((reserved, materialKey) => {
      const issuedForRequest = issuedByMrMaterial.get(`${mrNumber.toLowerCase()}::${materialKey}`) || 0;
      const pending = Math.max(0, reserved - issuedForRequest);
      if (pending > 0) {
        requested[materialKey] = (requested[materialKey] || 0) + pending;
        if (!requestReferences[materialKey]) requestReferences[materialKey] = [];
        requestReferences[materialKey].push({
          mrNumber,
          status: request.status,
          quantity: pending
        });
      }
    });
  });

  return { requested, issued, requestReferences };
};

export const calculateRemainingMaterialQty = (requiredQty, previouslyCommittedQty, issuedQty) =>
  Math.max(0, numeric(requiredQty) - numeric(previouslyCommittedQty) - numeric(issuedQty));

export const calculateMaxMaterialRequestQty = (remainingRequirementQty, eligibleAvailableQty) =>
  Math.min(Math.max(0, numeric(remainingRequirementQty)), Math.max(0, numeric(eligibleAvailableQty)));

export const isValidMaterialRequestQuantity = (value) => {
  const quantity = Number(value);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 9999999999.9999) return false;
  return Math.abs(quantity * 10000 - Math.round(quantity * 10000)) < 1e-6;
};

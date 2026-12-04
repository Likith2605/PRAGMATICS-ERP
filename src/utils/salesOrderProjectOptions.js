/*
 * Project ID choices for quotations and New Inspection Project are derived
 * only from active PostgreSQL Sales Orders. This helper never reads enquiries,
 * legacy purchase-order snapshots, LocalStorage or IndexedDB.
 */

const text = (value) => String(value ?? '').trim();
const keyOf = (value) => text(value).toUpperCase();
const cancelledStatuses = new Set(['cancelled', 'canceled', 'void', 'voided']);

const statusKey = (value) => text(value).toLowerCase().replace(/[\s_-]+/g, '');

const isDeletedOrder = (order) => Boolean(
  order?.deletedAt || order?.deleted_at || order?.isDeleted === true
);

const isCancelledOrder = (order) => [
  order?.status,
  order?.payload?.status,
  order?.payload?.orderStatus,
  order?.payload?.soDetails?.status,
  order?.payload?.soDetails?.orderStatus
].some((status) => cancelledStatuses.has(statusKey(status)));

const projectIdOf = (order) => text(
  order?.payload?.soDetails?.projectId ||
  order?.projectId ||
  order?.payload?.projectId
);

const drawingNumberOf = (item) => {
  const value = text(item?.drawingNo || item?.drawingNumber || item?.drawing_no);
  return value === '-' ? '' : value;
};

const uniqueDrawings = (items) => {
  const seen = new Set();
  return items.map(drawingNumberOf).filter((value) => {
    if (!value) return false;
    const key = keyOf(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const customerNameOf = (order) => text(
  order?.payload?.customerDetails?.companyName ||
  order?.payload?.customerDetails?.customerName ||
  order?.company ||
  order?.customerName
);

const customerDetailsOf = (order) => {
  const source = order?.payload?.customerDetails && typeof order.payload.customerDetails === 'object'
    ? order.payload.customerDetails
    : {};
  const customerName = text(source.customerName || order?.customerName || source.companyName || order?.company);
  const companyName = text(source.companyName || order?.company || customerName);
  return {
    ...source,
    customerName: customerName || companyName,
    companyName: companyName || customerName,
    address: text(source.address),
    contactNumber: text(source.contactNumber || source.phone || source.mobile),
    email: text(source.email),
    gstNumber: text(source.gstNumber || source.gstin),
    state: text(source.state)
  };
};

const customerPoOf = (order) => text(
  order?.payload?.soDetails?.customerPoNumber ||
  order?.payload?.soDetails?.customerPO ||
  order?.payload?.customerPoNumber ||
  order?.customerPoNumber
);

const soNumberOf = (order) => text(
  order?.reference ||
  order?.payload?.soDetails?.soNumber ||
  order?.soNumber
);

const itemsOf = (order) => Array.isArray(order?.payload?.items) ? order.payload.items : [];

/**
 * Build one option per distinct Project ID linked to an active Sales Order.
 * Drawing numbers and item details come only from those Sales Orders; customer
 * and PO details come from the first eligible order seen for that Project ID.
 */
export const buildSalesOrderProjectOptions = (salesOrders) => {
  const byProjectId = new Map();
  for (const order of Array.isArray(salesOrders) ? salesOrders : []) {
    if (!order || isDeletedOrder(order) || isCancelledOrder(order)) continue;

    const projectId = projectIdOf(order);
    if (!projectId) continue;

    const key = keyOf(projectId);
    const items = itemsOf(order);
    const drawingNumbers = uniqueDrawings(items);
    const customerName = customerNameOf(order);
    const customerPO = customerPoOf(order);
    const soNumber = soNumberOf(order);
    const existing = byProjectId.get(key);

    if (!existing) {
      byProjectId.set(key, {
        projectId,
        drawingNumbers,
        customerName,
        customerDetails: customerDetailsOf(order),
        customerPO,
        soNumbers: soNumber ? [soNumber] : [],
        items
      });
      continue;
    }

    existing.items = [...existing.items, ...items];
    existing.drawingNumbers = uniqueDrawings(existing.items);
    if (soNumber && !existing.soNumbers.includes(soNumber)) existing.soNumbers.push(soNumber);
    if (!existing.customerName && customerName) {
      existing.customerName = customerName;
      existing.customerDetails = customerDetailsOf(order);
    }
    if (!existing.customerPO && customerPO) existing.customerPO = customerPO;
  }

  return Array.from(byProjectId.values());
};

export const searchSalesOrderProjectOptions = (options, query) => {
  const projectOptions = Array.isArray(options) ? options : [];
  const searchTerm = text(query).toUpperCase();
  return projectOptions
    .filter((option) => !searchTerm || keyOf(option?.projectId).includes(searchTerm))
    .slice(0, 50);
};

export const findSalesOrderProjectOption = (options, projectId) => {
  const key = keyOf(projectId);
  if (!key) return null;
  return (Array.isArray(options) ? options : []).find((option) => keyOf(option?.projectId) === key) || null;
};

export const findSalesOrderDrawingItem = (option, drawingNumber) => {
  const key = keyOf(drawingNumber);
  if (!key) return null;
  return (option?.items || []).find((item) => keyOf(drawingNumberOf(item)) === key) || null;
};

/**
 * Apply a typed or selected Project ID without ever rewriting the user's text.
 * Sales Order details are added only for an exact matching option; leaving a
 * matched option clears previously auto-filled details so stale data is not
 * attributed to a manually entered ID.
 */
export const applySalesOrderProjectSelection = (form, options, enteredProjectId) => {
  const projectId = String(enteredProjectId ?? '');
  const option = findSalesOrderProjectOption(options, projectId);
  const previousOption = findSalesOrderProjectOption(options, form?.projectId);
  const leavingMatchedOrder = Boolean(previousOption) && !option;
  const firstItem = option?.items?.[0] || null;

  if (option) {
    return {
      ...(form || {}),
      projectId,
      drawingNumber: '',
      partName: firstItem?.itemName || '',
      material: firstItem?.materialSpec || firstItem?.material || '',
      customerName: option.customerName || '',
      customerPO: option.customerPO || ''
    };
  }

  if (leavingMatchedOrder) {
    return {
      ...(form || {}),
      projectId,
      drawingNumber: '',
      partName: '',
      material: '',
      customerName: '',
      customerPO: ''
    };
  }

  /* Manual IDs keep the user's typed value and any details entered by hand. */
  return { ...(form || {}), projectId, drawingNumber: '' };
};

/**
 * Drawing choices enrich the form only when the current Project ID matches a
 * Sales Order. Manual Project IDs can still use a manually typed Drawing No.
 */
export const applySalesOrderDrawingSelection = (form, options, enteredDrawingNumber) => {
  const drawingNumber = String(enteredDrawingNumber ?? '');
  const next = { ...(form || {}), drawingNumber };
  const option = findSalesOrderProjectOption(options, next.projectId);
  if (!option) return next;

  const matchedItem = findSalesOrderDrawingItem(option, drawingNumber);
  if (matchedItem) {
    return {
      ...next,
      partName: matchedItem.itemName || next.partName,
      material: matchedItem.materialSpec || matchedItem.material || next.material
    };
  }

  if (!drawingNumber) {
    const firstItem = option.items?.[0] || null;
    return {
      ...next,
      partName: firstItem?.itemName || '',
      material: firstItem?.materialSpec || firstItem?.material || ''
    };
  }

  return next;
};

export const hasInspectionProjectForProjectId = (projects, projectId) => {
  const key = keyOf(projectId);
  if (!key) return false;
  return (Array.isArray(projects) ? projects : []).some(
    (project) => keyOf(project?.projectId) === key
  );
};

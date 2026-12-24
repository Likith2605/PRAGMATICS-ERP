export const matchesMaterialRequestFilters = (request, filters = {}) => {
  const status = filters.status || 'All';
  const project = filters.project || 'All';
  const storeType = filters.storeType || 'All';
  if (status !== 'All' && request?.status !== status) return false;
  if (project !== 'All' && (request?.projectId || '') !== project) return false;
  if (storeType !== 'All' && (request?.store_type || '') !== storeType) return false;
  const query = String(filters.search || '').trim().toLowerCase();
  if (!query) return true;
  return [
    request?.mrNumber, request?.jobCardNumber, request?.salesOrderRef,
    request?.projectId, request?.projectName, request?.partName,
    request?.customer, request?.requestedBy, request?.store_type,
    ...(Array.isArray(request?.items) ? request.items.flatMap((item) => [
      item?.partNumber, item?.itemCode, item?.materialName, item?.description
    ]) : [])
  ].some((value) => String(value || '').toLowerCase().includes(query));
};

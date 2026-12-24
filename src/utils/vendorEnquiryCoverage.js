const normalized = (value) => String(value || '').trim().toLowerCase();

const quoteStatusesFor = (enquiry, quotations) => (quotations || [])
  .filter((quote) => String(quote.enquiryNumber || '') === String(enquiry.enquiryNumber || ''))
  .map((quote) => String(quote.status || '').trim());

export const isVendorEnquiryCoverageActive = (enquiry, quotations = []) => {
  const status = String(enquiry?.status || '').trim().toLowerCase();
  if (['cancelled', 'canceled', 'rejected', 'deleted'].includes(status)) return false;
  const quoteStatuses = quoteStatusesFor(enquiry || {}, quotations);
  return !quoteStatuses.length || quoteStatuses.some((value) => value.toLowerCase() !== 'rejected');
};

export const getIndentVendorMaterialCoverage = (indent, enquiries = [], quotations = []) => {
  const indentNumber = String(indent?.indentNumber || '').trim().toLowerCase();
  const lines = (Array.isArray(indent?.items) ? indent.items : []).map((item, index) => ({
    ...item,
    sourceLineNumber: Number(item?.sourceLineNumber || item?.indentLineNumber || index + 1)
  }));
  const pairs = new Map();
  for (const enquiry of enquiries) {
    if (String(enquiry?.indentNumber || '').trim().toLowerCase() !== indentNumber ||
        !isVendorEnquiryCoverageActive(enquiry, quotations)) continue;
    const vendor = enquiry.vendors?.[0] || {};
    const vendorId = normalized(enquiry.vendorId || vendor.vendorId || vendor.vendorMasterId || vendor.seq);
    const vendorName = normalized(enquiry.vendorName || vendor.name || vendor.vendorName);
    const vendorKey = vendorId || vendorName;
    if (!vendorKey) continue;
    const statuses = quoteStatusesFor(enquiry, quotations).map((value) => value.toLowerCase());
    const approved = statuses.some((value) => ['accepted', 'approved', 'po created', 'ordered'].includes(value));
    for (const [itemIndex, item] of (enquiry.items || []).entries()) {
      const lineNumber = Number(item?.sourceLineNumber || item?.indentLineNumber || itemIndex + 1);
      if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > lines.length) continue;
      const key = `${vendorKey}::${lineNumber}`;
      const previous = pairs.get(key);
      pairs.set(key, {
        key,
        vendor: enquiry.vendorName || vendor.name || vendor.vendorName || 'Vendor',
        material: lines[lineNumber - 1]?.materialName || lines[lineNumber - 1]?.partName || lines[lineNumber - 1]?.materialCode || `Line ${lineNumber}`,
        lineNumber,
        approved: Boolean(previous?.approved || approved)
      });
    }
  }
  const coveredLineNumbers = new Set([...pairs.values()].map((pair) => pair.lineNumber));
  const pendingMaterials = lines.filter((item) => !coveredLineNumbers.has(item.sourceLineNumber));
  const pairRows = [...pairs.values()];
  return {
    coveredPairs: pairRows,
    coveredCount: pairRows.length,
    pendingMaterials,
    pendingCount: pendingMaterials.length,
    approvedCount: pairRows.filter((pair) => pair.approved).length,
    complete: pendingMaterials.length === 0
  };
};

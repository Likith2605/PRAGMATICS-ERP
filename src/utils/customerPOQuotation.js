const normalize = (value) => String(value ?? '').trim().toLowerCase();

export const isEligibleCustomerPOQuotation = (quotation) => {
  const status = String(quotation?.balanceStatus || quotation?.payload?.balanceStatus || '').trim();
  return !/^(converted|invoiced)\b/i.test(status);
};

export const getEligibleQuotationsForProject = (quotations, projectId) => {
  const targetProjectId = normalize(projectId);
  if (!targetProjectId || !Array.isArray(quotations)) return [];

  return quotations.filter((quotation) => {
    const linkedProjectId = quotation?.payload?.quotationDetails?.projectId || quotation?.projectId;
    return normalize(linkedProjectId) === targetProjectId && isEligibleCustomerPOQuotation(quotation);
  });
};

export const resolveCustomerPOQuotation = (quotations, projectId, preferredReference = '') => {
  const eligible = getEligibleQuotationsForProject(quotations, projectId);
  const preferred = normalize(preferredReference);
  if (preferred) {
    const match = eligible.find((quotation) => normalize(
      quotation?.reference || quotation?.payload?.quotationDetails?.quotationNumber
    ) === preferred);
    if (match) return { status: 'selected', quotation: match };
  }
  if (eligible.length === 1) return { status: 'selected', quotation: eligible[0] };
  if (eligible.length > 1) return { status: 'ambiguous', quotations: eligible };
  return { status: 'none', quotations: [] };
};

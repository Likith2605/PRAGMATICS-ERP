export const filterProjectStoreIssues = (issues, query) => {
  const rows = Array.isArray(issues) ? issues : [];
  const queryText = String(query || '').trim().toLowerCase();
  if (!queryText) return rows;
  return rows.filter((issue) => [
    issue?.issue_number,
    issue?.project_id,
    issue?.project_name,
    issue?.job_card_number,
    issue?.receiver_name,
    issue?.receiver_employee_id,
    ...(Array.isArray(issue?.items) ? issue.items.flatMap((item) => [item?.materialName, item?.itemCode]) : [])
  ].some((value) => String(value || '').toLowerCase().includes(queryText)));
};

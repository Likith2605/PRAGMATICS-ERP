#!/usr/bin/env python3
import sys

with open('server/projectStoreRoutes.js', 'r') as f:
    c = f.read()

# Find the position after the last route handler, before "export default router"
# Look for "export default router" at the end
idx = c.rfind('export default router')
if idx >= 0:
    insert_code = '''

// NEW: Get project material issues for Production & QC sidebar
router.get('/production/project-material-issues', requireIssueRead, handle(async (req, res) => {
  const projectId = text(req.query.projectId);
  const jobCardNumber = text(req.query.jobCardNumber);
  const result = await getPool().query(
    "SELECT issue.*,project.project_name,card.part_name AS job_card_part_name,"
    " COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'lineNumber',line.line_number,'itemCode',line.item_code,
    'materialName',line.material_name,'unit',line.unit,
    'issuedQty',line.issued_qty,'returnedQty',line.returned_qty,
    'balanceBefore',line.balance_before,'balanceAfter',line.balance_after"
    ) ORDER BY line.line_number)"
    " FROM project_store_issue_lines line WHERE line.issue_number=issue.issue_number"
    " ),'[]'::jsonb) AS items"
    " FROM project_store_issues issue"
    " JOIN project_store_projects project ON project.project_id=issue.project_id"
    " JOIN job_cards card ON card.job_card_number=issue.job_card_number"
    " WHERE ($1='' OR lower(issue.project_id)=lower($1))"
    + (jobCardNumber ? " AND lower(issue.job_card_number)=lower($2)" : '')
    + " ORDER BY issue_date DESC,created_at DESC,issue_number",
    [projectId, jobCardNumber]
  );
  const records = [];
  for (const row of result.rows) records.push(await issueView(getPool(), row.issue_number));
  res.json({ records });
});
''';

    new_c = c[:idx] + insert_code + c[idx:]
    with open('server/projectStoreRoutes.js', 'w') as f:
        f.write(new_c)
    print("Successfully inserted route")
else:
    print("Could not find insertion point - using alternative method")
    # Try finding "router.post('/issues'" instead
    idx2 = c.find("router.post('/issues'")
    if idx2 >= 0:
        print(f"Found router.post at {idx2}, length {len(c)}")
    else:
        print("Alternative pattern not found either")

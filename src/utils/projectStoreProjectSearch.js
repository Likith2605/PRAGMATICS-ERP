const normalize = (value) => String(value || '').trim().toLocaleLowerCase();

export const searchProjectStoreProjects = (projects, query) => {
  const term = normalize(query);
  if (!term || !Array.isArray(projects)) return [];
  return projects.filter((project) => [
    project.project_id,
    project.project_name,
    project.customer_name,
    project.sales_order_number
  ].some((field) => normalize(field).includes(term)));
};

export const consumablesEmployeeRecordId = (employee) => String(employee?.employee_id || employee?.employeeId || '');

export const filterConsumablesEmployees = (employees, query = '') => {
  const term = String(query || '').trim().toLowerCase();
  return (Array.isArray(employees) ? employees : []).filter((employee) => {
    if (employee?.active === false || !consumablesEmployeeRecordId(employee)) return false;
    if (!term) return true;
    return `${employee?.name || employee?.employeeName || ''} ${consumablesEmployeeRecordId(employee)}`
      .toLowerCase().includes(term);
  });
};

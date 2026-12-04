import * as XLSX from 'xlsx';
import { DEPARTMENTS, normalizeDepartment } from './permissions.js';

export const MACHINE_EXCEL_COLUMNS = [
  'Machine ID',
  'Machine Name',
  'Machine Type',
  'Work Center',
  'Department',
  'Location',
  'Capacity',
  'Status',
  'Remarks'
];

export const isMachineExcelFile = (fileName) => /\.(xlsx|xls)$/i.test(String(fileName || ''));
const normalizeHeading = (value) => String(value ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
const cellText = (value) => String(value ?? '').trim();
const isEmptyRow = (row) => row.every((cell) => cell == null || String(cell).trim() === '');
const parseCapacity = (value) => {
  if (value == null || String(value).trim() === '') return null;
  const parsed = Number(String(value).trim().replace(/,/g, ''));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : NaN;
};

export const buildMachineImportTemplateWorkbook = () => {
  const workbook = XLSX.utils.book_new();
  const machines = XLSX.utils.aoa_to_sheet([
    MACHINE_EXCEL_COLUMNS,
    ['MC-EXAMPLE-001', 'Example CNC Machine', 'CNC', 'Turning', 'Production Department', 'Shop Floor 1', 10, 'Active', 'Replace or remove this example row before import.']
  ]);
  machines['!cols'] = [20, 28, 20, 22, 24, 22, 14, 14, 44].map((wch) => ({ wch }));
  XLSX.utils.book_append_sheet(workbook, machines, 'Machines');

  const instructions = XLSX.utils.aoa_to_sheet([
    ['Machine Master Excel Import - Instructions'],
    ['Use the Machines worksheet. Keep its nine column headings unchanged.'],
    ['Machine Name is required. Other fields may be blank; a blank Machine ID is generated using the existing Add Machine ID rule.'],
    ['Machine Type, Work Center, Location, and Remarks are free text, matching the Machine Master form.'],
    ['Department must match an active ERP department. A blank department defaults to Production Department.'],
    ['Capacity may be blank or a non-negative number. Status must be Active or Inactive; a blank status defaults to Active.'],
    ['Remove the example row before importing your actual machine records. Existing Machine IDs are never overwritten.'],
    ['Only valid rows are submitted. Invalid rows are shown with their spreadsheet row numbers and are skipped.']
  ]);
  instructions['!cols'] = [{ wch: 110 }];
  XLSX.utils.book_append_sheet(workbook, instructions, 'Instructions');
  return workbook;
};

export const parseMachineImportWorkbook = (
  workbook,
  {
    existingMachines = [],
    departments = [],
    generateMachineId = () => ''
  } = {}
) => {
  const sheetName = (workbook?.SheetNames || []).find((name) => normalizeHeading(name) === 'machines')
    || (workbook?.SheetNames || []).find((name) => normalizeHeading(name) !== 'instructions');
  const sheet = sheetName ? workbook.Sheets?.[sheetName] : null;
  if (!sheet) return { fileError: 'The workbook must contain a Machines worksheet with the machine columns.' };

  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false, blankrows: true });
  const headerIndex = matrix.findIndex((row) => !isEmptyRow(row));
  if (headerIndex < 0) return { fileError: 'The selected worksheet is empty.' };

  const header = matrix[headerIndex].map(normalizeHeading);
  const expected = MACHINE_EXCEL_COLUMNS.map(normalizeHeading);
  if (
    header.length !== expected.length ||
    expected.some((column) => header.filter((value) => value === column).length !== 1)
  ) {
    return { fileError: `The first non-empty row must contain exactly these columns: ${MACHINE_EXCEL_COLUMNS.join(', ')}.` };
  }

  const positions = Object.fromEntries(expected.map((heading, index) => [heading, header.indexOf(heading)]));
  const existingIds = new Set(existingMachines
    .map((machine) => String(machine.machineId || machine.id || '').trim().toUpperCase())
    .filter(Boolean));
  const uploadedIds = new Map();
  const departmentNames = [
    ...DEPARTMENTS,
    ...departments.map((department) => typeof department === 'string' ? department : department?.name || '')
  ].map((department) => normalizeDepartment(String(department || '').trim())).filter(Boolean);
  const validDepartments = new Set(departmentNames.map((department) => department.toLowerCase()));
  const rows = [];

  for (let index = headerIndex + 1; index < matrix.length; index += 1) {
    const source = matrix[index] || [];
    if (isEmptyRow(source)) continue;
    const errors = [];
    if (source.slice(MACHINE_EXCEL_COLUMNS.length).some((cell) => cell != null && String(cell).trim() !== '')) {
      errors.push('Data found outside the nine Machine Master columns.');
    }

    const value = (column) => source[positions[normalizeHeading(column)]] ?? '';
    let machineId = cellText(value('Machine ID')).toUpperCase();
    if (!machineId) {
      let attempts = 0;
      do {
        machineId = String(generateMachineId() || '').trim().toUpperCase();
        attempts += 1;
      } while (machineId && (existingIds.has(machineId) || uploadedIds.has(machineId)) && attempts < 10);
      if (!machineId || existingIds.has(machineId) || uploadedIds.has(machineId)) {
        errors.push('A unique Machine ID could not be generated.');
      }
    }

    if (!cellText(value('Machine Name'))) errors.push('Machine Name is required.');
    if (machineId && !/^[A-Za-z0-9._:-]{1,160}$/.test(machineId)) {
      errors.push('Machine ID may contain only letters, numbers, period, underscore, colon, and hyphen.');
    }
    if (machineId && existingIds.has(machineId)) errors.push(`Machine ID "${machineId}" already exists in PostgreSQL.`);
    const sourceDepartment = cellText(value('Department'));
    const normalizedDepartment = sourceDepartment ? normalizeDepartment(sourceDepartment) : 'Production Department';
    const department = departmentNames
      .find((entry) => entry.toLowerCase() === normalizedDepartment.toLowerCase()) || normalizedDepartment;
    if (!validDepartments.has(department.toLowerCase())) {
      errors.push(`Department "${sourceDepartment}" is not an active ERP department.`);
    }

    const rawCapacity = value('Capacity');
    const capacityNumber = parseCapacity(rawCapacity);
    if (rawCapacity != null && String(rawCapacity).trim() !== '' && Number.isNaN(capacityNumber)) {
      errors.push('Capacity must be a non-negative number or blank.');
    }

    const rawStatus = cellText(value('Status'));
    const status = rawStatus
      ? (rawStatus.toLowerCase() === 'active' ? 'Active' : rawStatus.toLowerCase() === 'inactive' ? 'Inactive' : '')
      : 'Active';
    if (!status) errors.push('Status must be Active or Inactive.');

    const parsedRow = {
      rowNumber: index + 1,
      errors,
      data: {
        machineId,
        name: cellText(value('Machine Name')),
        type: cellText(value('Machine Type')),
        workCenter: cellText(value('Work Center')),
        department,
        location: cellText(value('Location')),
        capacity: rawCapacity == null || String(rawCapacity).trim() === '' || Number.isNaN(capacityNumber)
          ? String(rawCapacity ?? '').trim()
          : String(capacityNumber),
        status: status || rawStatus,
        remarks: cellText(value('Remarks'))
      }
    };
    if (machineId) {
      const previousRows = uploadedIds.get(machineId) || [];
      if (previousRows.length) {
        const duplicateError = `Machine ID "${machineId}" is duplicated in this Excel file.`;
        parsedRow.errors.push(duplicateError);
        previousRows.forEach((previousRow) => previousRow.errors.push(duplicateError));
      }
      uploadedIds.set(machineId, [...previousRows, parsedRow]);
    }
    rows.push(parsedRow);
  }

  if (!rows.length) return { fileError: 'No machine data rows were found below the column headings.' };
  return {
    rows,
    total: rows.length,
    valid: rows.filter((row) => row.errors.length === 0).length,
    duplicates: rows.filter((row) => row.errors.some((error) =>
      error.includes('already exists in PostgreSQL') || error.includes('duplicated in this Excel file')
    )).length
  };
};

export const submitMachineImport = async (rows, createMachineBatch) => {
  const validRows = rows.filter((row) => row.errors.length === 0);
  const invalidRows = rows.filter((row) => row.errors.length > 0);
  const summary = {
    total: rows.length,
    imported: 0,
    skipped: invalidRows.length,
    failed: 0,
    duplicates: rows.filter((row) => row.errors.some((error) =>
      error.includes('already exists in PostgreSQL') || error.includes('duplicated in this Excel file')
    )).length,
    issues: invalidRows.map((row) => ({
      rowNumber: row.rowNumber,
      status: 'Skipped',
      reason: row.errors.join(' ')
    }))
  };
  if (!validRows.length) return summary;

  try {
    await createMachineBatch(validRows.map((row) => ({ rowNumber: row.rowNumber, data: row.data })));
    summary.imported = validRows.length;
  } catch (error) {
    summary.failed = validRows.length;
    validRows.forEach((row) => summary.issues.push({
      rowNumber: row.rowNumber,
      status: 'Failed (batch rolled back)',
      reason: error.message || 'The machine import transaction was rolled back.'
    }));
  }
  return summary;
};

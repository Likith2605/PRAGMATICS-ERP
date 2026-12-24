import { useEffect, useMemo, useState } from 'react';
import {
  deleteEmployeeDocument,
  getEmployeeDocument,
  getEmployeeProfile,
  listEmployeeDocuments,
  saveEmployeeProfile,
  uploadEmployeeDocument
} from '../services/employeeApi.js';
import { SKILL_ASSESSMENT_RATINGS } from '../../shared/skillAssessmentRatings.js';
import './employee-profile-form.css';
import ButtonLoader from './loading/ButtonLoader.jsx';
import DeleteIconButton from './DeleteIconButton.jsx';

const TABS = ['Personal Details', 'Professional Details', 'Bank & Salary Details', 'Skill Matrix'];
const GENDERS = [
  ['female', 'Female'], ['male', 'Male'], ['non-binary', 'Non-binary'],
  ['self-described', 'Self-described'], ['prefer not to say', 'Prefer not to say']
];
const QUALIFICATIONS = ['Secondary', 'Higher Secondary', 'Diploma', "Bachelor's", "Master's", 'Doctorate', 'Other'];
const EMPLOYMENT_TYPES = [['permanent', 'Permanent'], ['contract', 'Contract'], ['temporary', 'Temporary'], ['intern', 'Intern']];
const EMPLOYMENT_STATUSES = [['active', 'Active'], ['inactive', 'Inactive'], ['on_leave', 'On Leave']];
const SKILL_CATEGORIES = ['Production', 'Quality', 'Safety', 'Computer', 'Product', 'Technical', 'Soft Skills', 'Other'];
const DOCUMENT_CATEGORIES = [
  ['employee_photograph', 'Employee Photograph'], ['resume', 'Resume'], ['identity_proof', 'Identity Proof'],
  ['address_proof', 'Address Proof'], ['educational_certificate', 'Educational Certificate'],
  ['experience_certificate', 'Experience Certificate'], ['appointment_letter', 'Appointment Letter'], ['other', 'Other']
];
const WORK_LOCATIONS = ['Office', 'Factory', 'Remote', 'Field', 'Other'];

const emptyAssessment = () => ({
  year: new Date().getFullYear(),
  category: 'Production',
  isoKnowledge: 'N/A',
  computerSkills: 'N/A',
  productKnowledge: 'N/A',
  qualityActivity: 'N/A'
});

const skillAssessmentOptions = (value) => [
  ...SKILL_ASSESSMENT_RATINGS,
  ...(value && !SKILL_ASSESSMENT_RATINGS.includes(value) ? [value] : [])
];

const emptyProfile = () => ({
  version: null,
  name: '',
  employeeId: '',
  companyEmail: '',
  dateOfBirth: '',
  gender: '',
  bloodGroup: '',
  aadhaarNumber: '',
  panNumber: '',
  personalContact: '',
  mobile: '',
  personalEmail: '',
  highestQualification: '',
  currentAddress: '',
  permanentAddress: '',
  hobbies: '',
  departmentId: '',
  employmentStatus: 'active',
  designation: '',
  designationOther: '',
  joinedDate: '',
  employmentType: 'permanent',
  workLocation: '',
  workLocationOther: '',
  reportingManagerId: '',
  emergencyContactPerson: '',
  emergencyRelationship: '',
  emergencyContactNumber: '',
  emergencyAddress: '',
  bankName: '',
  accountNumber: '',
  ifscCode: '',
  pfNumber: '',
  esiNumber: '',
  customFields: [],
  skillAssessments: []
});

const calculateAge = (value) => {
  if (!value) return '';
  const dob = new Date(`${value}T00:00:00`);
  if (Number.isNaN(dob.getTime())) return '';
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  if (today.getMonth() < dob.getMonth() || (today.getMonth() === dob.getMonth() && today.getDate() < dob.getDate())) age -= 1;
  return age >= 0 ? age : '';
};

const asDateInput = (value) => String(value || '').slice(0, 10);

const EmployeeProfileForm = ({ open, initialEmployee, employees, onClose, onSaved }) => {
  const [selectedEmployeeId, setSelectedEmployeeId] = useState('');
  const [employee, setEmployee] = useState(null);
  const [departments, setDepartments] = useState([]);
  const [form, setForm] = useState(emptyProfile());
  const [documents, setDocuments] = useState([]);
  const [documentCategory, setDocumentCategory] = useState('other');
  const [selectedFile, setSelectedFile] = useState(null);
  const [tab, setTab] = useState(0);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const designations = useMemo(() => [...new Set(employees.map((item) => item.designation).filter(Boolean))].sort(), [employees]);
  const managerOptions = useMemo(
    () => employees.filter((item) => item.id !== employee?.id && (
      (!item.deletedAt && item.active !== false) || item.id === form.reportingManagerId
    )),
    [employees, employee?.id, form.reportingManagerId]
  );

  useEffect(() => {
    if (!open) return;
    setTab(0);
    setError('');
    setNotice('');
    setDirty(false);
    if (initialEmployee?.id) {
      loadEmployee(initialEmployee.id);
    } else {
      setSelectedEmployeeId('');
      setEmployee(null);
      setDepartments([]);
      setDocuments([]);
      setForm(emptyProfile());
    }
  }, [open, initialEmployee?.id]);

  const loadEmployee = async (id) => {
    setLoading(true);
    setError('');
    setNotice('');
    try {
      const [profileResult, documentRows] = await Promise.all([
        getEmployeeProfile(id),
        listEmployeeDocuments(id)
      ]);
      const currentEmployee = profileResult.employee;
      const profile = profileResult.profile || {};
      const departmentRows = profileResult.departments || [];
      const assigned = currentEmployee.departmentAssignments?.find((item) => item.departmentId)?.departmentId;
      const assignedName = currentEmployee.departmentAssignments?.[0]?.department || currentEmployee.department || '';
      const existingDepartment = departmentRows.find((item) => item.id === assigned) ||
        departmentRows.find((item) => item.name.toLowerCase() === String(assignedName).toLowerCase());
      const designation = profile.designation || currentEmployee.designation || '';
      const workLocation = profile.workLocation || '';
      setSelectedEmployeeId(currentEmployee.id);
      setEmployee(currentEmployee);
      setDepartments(departmentRows);
      setDocuments(documentRows);
      setForm({
        ...emptyProfile(),
        ...profile,
        employeeId: currentEmployee.employeeId,
        companyEmail: currentEmployee.companyEmail || '',
        name: currentEmployee.name || '',
        mobile: currentEmployee.mobile || '',
        designation: designations.includes(designation) || !designation ? designation : 'Other',
        designationOther: designations.includes(designation) ? '' : designation,
        joinedDate: asDateInput(profile.joinedDate || currentEmployee.joinedDate),
        dateOfBirth: asDateInput(profile.dateOfBirth),
        departmentId: profile.departmentId || existingDepartment?.id || assigned || '',
        workLocation: WORK_LOCATIONS.includes(workLocation) ? workLocation : workLocation ? 'Other' : '',
        workLocationOther: WORK_LOCATIONS.includes(workLocation) ? '' : workLocation,
        customFields: Array.isArray(profile.customFields) ? profile.customFields : [],
        skillAssessments: Array.isArray(profile.skillAssessments) ? profile.skillAssessments.map((assessment) => ({
          ...emptyAssessment(),
          ...assessment,
          isoKnowledge: assessment.isoKnowledge || 'N/A',
          computerSkills: assessment.computerSkills || 'N/A',
          productKnowledge: assessment.productKnowledge || 'N/A',
          qualityActivity: assessment.qualityActivity || 'N/A',
          year: Number(assessment.year || assessment.assessmentYear || new Date().getFullYear()),
          category: assessment.category || assessment.skillCategory || 'Production'
        })) : []
      });
      setDirty(false);
    } catch (loadError) {
      setError(loadError.message || 'Employee profile could not be loaded.');
    } finally {
      setLoading(false);
    }
  };

  const update = (key, value) => {
    setForm((current) => ({ ...current, [key]: value }));
    setDirty(true);
    setError('');
  };

  const addCustomField = () => {
    setForm((current) => ({
      ...current,
      customFields: [...current.customFields, {
        id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: '',
        value: ''
      }]
    }));
    setDirty(true);
  };
  const updateCustomField = (id, key, value) => {
    setForm((current) => ({
      ...current,
      customFields: current.customFields.map((field) => field.id === id ? { ...field, [key]: value } : field)
    }));
    setDirty(true);
  };
  const removeCustomField = (id) => {
    setForm((current) => ({ ...current, customFields: current.customFields.filter((field) => field.id !== id) }));
    setDirty(true);
  };
  const updateAssessment = (index, key, value) => {
    setForm((current) => ({
      ...current,
      skillAssessments: current.skillAssessments.map((assessment, itemIndex) =>
        itemIndex === index ? { ...assessment, [key]: value } : assessment
      )
    }));
    setDirty(true);
  };
  const addAssessment = () => {
    const years = new Set(form.skillAssessments.map((item) => Number(item.year)));
    let year = new Date().getFullYear();
    while (years.has(year)) year -= 1;
    setForm((current) => ({ ...current, skillAssessments: [...current.skillAssessments, { ...emptyAssessment(), year }] }));
    setDirty(true);
  };
  const removeAssessment = (index) => {
    setForm((current) => ({ ...current, skillAssessments: current.skillAssessments.filter((_, itemIndex) => itemIndex !== index) }));
    setDirty(true);
  };

  const close = () => {
    if (working) return;
    if (dirty && !window.confirm('Discard unsaved employee profile changes?')) return;
    onClose();
  };

  const persist = async (finalSave) => {
    if (!employee) {
      setError('Select an existing Employee Master record first.');
      return false;
    }
    if (!form.departmentId) {
      setError('Select a department from Department Master.');
      setTab(1);
      return false;
    }
    if (form.workLocation === 'Other' && !form.workLocationOther.trim()) {
      setError('Enter the employee work location.');
      setTab(1);
      return false;
    }
    setWorking(true);
    setError('');
    setNotice('');
    try {
      const saved = await saveEmployeeProfile(employee.id, {
        ...form,
        designation: form.designation === 'Other' && form.designationOther ? form.designationOther.trim() : form.designation,
        workLocation: form.workLocation === 'Other' ? form.workLocationOther.trim() : form.workLocation
      });
      setEmployee(saved.employee);
      setForm((current) => ({
        ...current,
        ...saved.profile,
        employeeId: saved.employee.employeeId,
        companyEmail: saved.employee.companyEmail || '',
        name: saved.employee.name,
        mobile: saved.employee.mobile || '',
        designation: designations.includes(saved.profile.designation) || !saved.profile.designation ? saved.profile.designation : 'Other',
        designationOther: designations.includes(saved.profile.designation) ? '' : saved.profile.designation,
        joinedDate: asDateInput(saved.profile.joinedDate),
        dateOfBirth: asDateInput(saved.profile.dateOfBirth),
        workLocation: WORK_LOCATIONS.includes(saved.profile.workLocation) ? saved.profile.workLocation : saved.profile.workLocation ? 'Other' : '',
        workLocationOther: WORK_LOCATIONS.includes(saved.profile.workLocation) ? '' : saved.profile.workLocation,
        customFields: saved.profile.customFields || [],
        skillAssessments: saved.profile.skillAssessments || []
      }));
      setDirty(false);
      if (finalSave) {
        setNotice('Employee profile saved successfully.');
        onSaved();
        window.setTimeout(onClose, 600);
      } else {
        setTab((current) => Math.min(current + 1, TABS.length - 1));
        setNotice('Section saved.');
      }
      return true;
    } catch (saveError) {
      setError(saveError.message || 'Employee profile could not be saved.');
      return false;
    } finally {
      setWorking(false);
    }
  };

  const uploadDocument = async () => {
    if (!employee || !selectedFile) {
      setError('Choose an employee attachment first.');
      return;
    }
    if (selectedFile.size > 100 * 1024 * 1024) {
      setError('Employee attachment cannot exceed 100 MB.');
      return;
    }
    setWorking(true);
    setError('');
    try {
      await uploadEmployeeDocument(employee.id, documentCategory, selectedFile);
      setDocuments(await listEmployeeDocuments(employee.id));
      setSelectedFile(null);
      setNotice('Employee attachment uploaded.');
    } catch (uploadError) {
      setError(uploadError.message || 'Employee attachment could not be uploaded.');
    } finally {
      setWorking(false);
    }
  };

  const openDocument = async (document) => {
    if (!employee) return;
    setWorking(true);
    try {
      const blob = await getEmployeeDocument(employee.id, document.id);
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement('a');
      link.href = url;
      link.target = /^(application\/pdf|image\/)/i.test(document.mimeType) ? '_blank' : '';
      link.rel = 'noopener noreferrer';
      if (!link.target) link.download = document.fileName;
      window.document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (downloadError) {
      setError(downloadError.message || 'Employee attachment could not be opened.');
    } finally {
      setWorking(false);
    }
  };

  const removeDocument = async (document) => {
    if (!employee || !window.confirm(`Delete employee attachment "${document.fileName}"?`)) return;
    setWorking(true);
    try {
      await deleteEmployeeDocument(employee.id, document.id);
      setDocuments(await listEmployeeDocuments(employee.id));
      setNotice('Employee attachment deleted.');
    } catch (deleteError) {
      setError(deleteError.message || 'Employee attachment could not be deleted.');
    } finally {
      setWorking(false);
    }
  };

  const renderDocuments = () => (
    <section className="employee-profile-subsection">
      <h4>Employee Attachments</h4>
      <div className="employee-profile-document-upload">
        <select aria-label="Attachment category" value={documentCategory} onChange={(event) => setDocumentCategory(event.target.value)}>
          {DOCUMENT_CATEGORIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <input type="file" accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.doc,.docx,.xls,.xlsx,.csv" onChange={(event) => setSelectedFile(event.target.files?.[0] || null)} />
        <button type="button" className="button-secondary button-small" disabled={working || !selectedFile} onClick={uploadDocument}>Upload</button>
      </div>
      <p className="muted-text">PDF, images, Word, Excel and CSV files up to 100 MB. Stored in the ERP file service.</p>
      {documents.length > 0 ? <ul className="employee-profile-document-list">{documents.map((document) => (
        <li key={document.id}>
          <span>{document.fileName} <small>{DOCUMENT_CATEGORIES.find(([key]) => key === document.category)?.[1] || document.category}</small></span>
          <span><button type="button" className="button-secondary button-small" disabled={working} onClick={() => openDocument(document)}>Open</button> <DeleteIconButton type="button" className="button-secondary button-small" disabled={working} onClick={() => removeDocument(document)} /></span>
        </li>
      ))}</ul> : <p className="muted-text">No employee attachments.</p>}
    </section>
  );

  const renderCustomFields = () => (
    <section className="employee-profile-subsection">
      <div className="employee-profile-section-heading"><h4>Additional Employee Fields</h4><button type="button" className="button-secondary button-small" onClick={addCustomField}>+ Add Field</button></div>
      {form.customFields.map((field) => <div className="employee-profile-custom-row" key={field.id}>
        <input aria-label="Custom field name" maxLength="120" placeholder="Field name" value={field.name} onChange={(event) => updateCustomField(field.id, 'name', event.target.value)} />
        <input aria-label="Custom field value" maxLength="4000" placeholder="Field value" value={field.value} onChange={(event) => updateCustomField(field.id, 'value', event.target.value)} />
        <button type="button" className="employee-profile-remove" aria-label="Remove custom field" onClick={() => removeCustomField(field.id)}>×</button>
      </div>)}
    </section>
  );

  if (!open) return null;

  return (
    <div className="employee-profile-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <section className="employee-profile-modal" role="dialog" aria-modal="true" aria-labelledby="employee-profile-title">
        <header className="employee-profile-header">
          <div><h2 id="employee-profile-title">{form.version ? 'Edit Employee Profile' : 'Add Employee'}</h2><p>Profile details are linked to an existing Employee Master record.</p></div>
          <button type="button" className="template-modal-close" onClick={close} aria-label="Close">×</button>
        </header>
        <nav className="employee-profile-tabs" aria-label="Employee profile sections">
          {TABS.map((label, index) => <button key={label} type="button" className={index === tab ? 'active' : ''} aria-current={index === tab ? 'step' : undefined} onClick={() => setTab(index)}>{label}</button>)}
        </nav>
        {error && <div className="form-error" role="alert">{error}</div>}
        {notice && <div className="employee-profile-notice" role="status">{notice}</div>}
        {loading ? <div className="muted-text" role="status"><span className="erp-skeleton erp-skeleton--line" style={{ display: 'block', width: 'min(340px, 85%)' }} aria-hidden="true" /></div> : (
          <div className="employee-profile-content">
            {!employee ? (
              <div className="employee-profile-grid">
                <label className="employee-profile-field employee-profile-wide">Employee ID *<select value={selectedEmployeeId} onChange={(event) => loadEmployee(event.target.value)}><option value="">Select an existing employee</option>{employees.filter((item) => !item.deletedAt && item.active !== false).map((item) => <option key={item.id} value={item.id}>{item.employeeId} · {item.name}</option>)}</select></label>
                <p className="muted-text employee-profile-wide">Profiles are added to existing Employee Master records. This form does not create login accounts or change passwords, roles, or ERP department assignments.</p>
              </div>
            ) : (
              <>
                <div className="employee-profile-grid">
                  {tab === 0 && <>
                    <label className="employee-profile-field">Employee ID<input value={form.employeeId} readOnly /></label>
                    <label className="employee-profile-field">Name *<input maxLength="240" required value={form.name} readOnly /></label>
                    <label className="employee-profile-field">Date of Birth<input type="date" value={form.dateOfBirth || ''} onChange={(event) => update('dateOfBirth', event.target.value)} /></label>
                    <label className="employee-profile-field">Age<input value={calculateAge(form.dateOfBirth)} readOnly /></label>
                    <label className="employee-profile-field">Gender<select value={form.gender} onChange={(event) => update('gender', event.target.value)}><option value="">Select Gender</option>{GENDERS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
                    <label className="employee-profile-field">Blood Group<select value={form.bloodGroup} onChange={(event) => update('bloodGroup', event.target.value)}><option value="">Select Blood Group</option>{['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'].map((value) => <option key={value}>{value}</option>)}</select></label>
                    <label className="employee-profile-field">Aadhaar Number<input inputMode="numeric" maxLength="12" value={form.aadhaarNumber} onChange={(event) => update('aadhaarNumber', event.target.value.replace(/\D/g, '').slice(0, 12))} /></label>
                    <label className="employee-profile-field">PAN Number<input maxLength="10" value={form.panNumber} onChange={(event) => update('panNumber', event.target.value.toUpperCase())} /></label>
                    <label className="employee-profile-field">Employee Master Contact<input type="tel" maxLength="40" value={form.mobile} readOnly /></label>
                    <label className="employee-profile-field">Personal Contact Number<input type="tel" maxLength="40" value={form.personalContact} onChange={(event) => update('personalContact', event.target.value)} /></label>
                    <label className="employee-profile-field">Personal Email ID<input type="email" maxLength="320" value={form.personalEmail} onChange={(event) => update('personalEmail', event.target.value)} /></label>
                    <label className="employee-profile-field">Company Email ID<input type="email" value={form.companyEmail} readOnly /></label>
                    <label className="employee-profile-field">Highest Qualification<select value={form.highestQualification} onChange={(event) => update('highestQualification', event.target.value)}><option value="">Select Qualification</option>{QUALIFICATIONS.map((value) => <option key={value}>{value}</option>)}</select></label>
                    <label className="employee-profile-field employee-profile-wide">Current Address<textarea rows="3" maxLength="3000" value={form.currentAddress} onChange={(event) => update('currentAddress', event.target.value)} /></label>
                    <label className="employee-profile-field employee-profile-wide">Permanent Address<textarea rows="3" maxLength="3000" value={form.permanentAddress} onChange={(event) => update('permanentAddress', event.target.value)} /></label>
                    <label className="employee-profile-field employee-profile-wide">Hobbies<textarea rows="2" maxLength="2000" value={form.hobbies} onChange={(event) => update('hobbies', event.target.value)} /></label>
                    <label className="employee-profile-field">Emergency Contact Person<input maxLength="160" value={form.emergencyContactPerson} onChange={(event) => update('emergencyContactPerson', event.target.value)} /></label>
                    <label className="employee-profile-field">Emergency Relationship<input maxLength="80" value={form.emergencyRelationship} onChange={(event) => update('emergencyRelationship', event.target.value)} /></label>
                    <label className="employee-profile-field">Emergency Contact Number<input type="tel" maxLength="40" value={form.emergencyContactNumber} onChange={(event) => update('emergencyContactNumber', event.target.value)} /></label>
                    <label className="employee-profile-field employee-profile-wide">Emergency Address<textarea rows="2" maxLength="1000" value={form.emergencyAddress} onChange={(event) => update('emergencyAddress', event.target.value)} /></label>
                  </>}
                  {tab === 1 && <>
                    <label className="employee-profile-field">Department *<select value={form.departmentId} onChange={(event) => update('departmentId', event.target.value)}><option value="">Select Department</option>{departments.map((item) => <option key={item.id} value={item.id} disabled={!item.active}>{item.name}{item.active ? '' : ' (Inactive)'}</option>)}</select></label>
                    <label className="employee-profile-field">Employee Status<select value={form.employmentStatus} onChange={(event) => update('employmentStatus', event.target.value)}>{EMPLOYMENT_STATUSES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
                    <label className="employee-profile-field">Designation<input value={form.designation === 'Other' ? form.designationOther : form.designation} readOnly /></label>
                    <label className="employee-profile-field">Date of Joining<input type="date" value={form.joinedDate || ''} readOnly /></label>
                    <label className="employee-profile-field">Employee Type<select value={form.employmentType} onChange={(event) => update('employmentType', event.target.value)}>{EMPLOYMENT_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
                    <label className="employee-profile-field">Work Location<select value={form.workLocation} onChange={(event) => update('workLocation', event.target.value)}><option value="">Select Work Location</option>{WORK_LOCATIONS.map((value) => <option key={value}>{value}</option>)}</select>{form.workLocation === 'Other' && <input aria-label="Other work location" maxLength="200" placeholder="Enter work location" value={form.workLocationOther} onChange={(event) => update('workLocationOther', event.target.value)} />}</label>
                    <label className="employee-profile-field">Reporting Manager<select value={form.reportingManagerId} onChange={(event) => update('reportingManagerId', event.target.value)}><option value="">Select Reporting Manager</option>{managerOptions.map((item) => <option key={item.id} value={item.id}>{item.employeeId} · {item.name}{item.deletedAt ? ' (Deleted)' : item.active === false ? ' (Inactive)' : ''}</option>)}</select></label>
                  </>}
                  {tab === 2 && <>
                    <label className="employee-profile-field">Bank Name<input maxLength="160" value={form.bankName} onChange={(event) => update('bankName', event.target.value)} /></label>
                    <label className="employee-profile-field">Account Number<input inputMode="numeric" maxLength="32" value={form.accountNumber} onChange={(event) => update('accountNumber', event.target.value.replace(/\D/g, '').slice(0, 32))} /></label>
                    <label className="employee-profile-field">IFSC Code<input maxLength="11" value={form.ifscCode} onChange={(event) => update('ifscCode', event.target.value.toUpperCase())} /></label>
                    <label className="employee-profile-field">PF Number<input maxLength="40" value={form.pfNumber} onChange={(event) => update('pfNumber', event.target.value.toUpperCase())} /></label>
                    <label className="employee-profile-field">ESI Number<input maxLength="40" value={form.esiNumber} onChange={(event) => update('esiNumber', event.target.value.toUpperCase())} /></label>
                    <p className="muted-text employee-profile-wide">Aadhaar, PAN and bank identifiers are encrypted at rest. Access is restricted to administrators.</p>
                  </>}
                  {tab === 3 && <>
                    <div className="employee-profile-wide employee-profile-section-heading"><h4>Yearly Skill Assessments</h4><button type="button" className="button-secondary button-small" onClick={addAssessment}>+ Add Another Year Assessment</button></div>
                    {form.skillAssessments.map((assessment, index) => <section className="employee-profile-assessment employee-profile-wide" key={`${assessment.year}-${index}`}>
                      <div className="employee-profile-assessment-heading"><strong>Assessment {index + 1}</strong><button type="button" className="employee-profile-remove" aria-label="Remove assessment" onClick={() => removeAssessment(index)}>×</button></div>
                      <div className="employee-profile-grid">
                        <label className="employee-profile-field">Skill Category<select value={assessment.category} onChange={(event) => updateAssessment(index, 'category', event.target.value)}>{SKILL_CATEGORIES.map((value) => <option key={value}>{value}</option>)}</select></label>
                        <label className="employee-profile-field">Assessment Year<input type="number" min="1900" max="2200" value={assessment.year} onChange={(event) => updateAssessment(index, 'year', event.target.value)} /></label>
                        {[
                          ['isoKnowledge', 'ISO Knowledge'], ['computerSkills', 'Computer Skills'],
                          ['productKnowledge', 'Product Knowledge'], ['qualityActivity', 'Quality Activity']
                        ].map(([key, label]) => <label className="employee-profile-field" key={key}>{label}<select value={assessment[key] || 'N/A'} onChange={(event) => updateAssessment(index, key, event.target.value)}>{skillAssessmentOptions(assessment[key]).map((value) => <option key={value || 'legacy-empty'} value={value}>{value || 'Unrated (existing)'}</option>)}</select></label>)}
                      </div>
                    </section>)}
                  </>}
                </div>
                {tab === 0 && <>{renderDocuments()}{renderCustomFields()}</>}
              </>
            )}
          </div>
        )}
        <footer className="employee-profile-footer">
          <button type="button" className="button-secondary" onClick={close}>Close</button>
          <button type="button" className="button-secondary" onClick={close}>Back to List</button>
          {tab > 0 && <button type="button" className="button-secondary" disabled={working || loading} onClick={() => setTab((current) => Math.max(0, current - 1))}>Previous</button>}
          {tab < TABS.length - 1
            ? <button type="button" className="button-primary" disabled={working || loading || !employee} onClick={() => persist(false)}>{(working) && <ButtonLoader />}{working ? 'Saving' : 'Save & Next'}</button>
            : <button type="button" className="button-primary" disabled={working || loading || !employee} onClick={() => persist(true)}>{(working) && <ButtonLoader />}{working ? 'Saving' : 'Final Save'}</button>}
        </footer>
      </section>
    </div>
  );
};

export default EmployeeProfileForm;

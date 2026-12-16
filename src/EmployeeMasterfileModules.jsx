import { useEffect, useMemo, useState } from 'react';
import { activeCurrencies } from './currencyReference.js';
import { referenceValues } from './ReferenceTables.jsx';
import { MASTERFILE_FIELD_DEFINITIONS } from './masterfileFieldDefinitions.js';
import { MWE_COLUMNS, MWE_RATE_ROWS, mweRegionWageLabel } from './mweRates.js';
import { readRegisterRows } from './OperationalWorkspaces';
import {
  CaretDown,
  CaretUp,
  DownloadSimple,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  Trash,
  UploadSimple,
  UserCircle,
  X,
} from '@phosphor-icons/react';
import { AccountFilterModal, EMPTY_ACCOUNT_FILTER, accountFilterIsActive, matchesAccountFilter, BulkActionsMenu, BulkHistoryModal, EMPTY_FILTER, EmployeeBulkWizard, ExportMenu, FilterButton, FilterModal, exportAccounts, exportEmployees, filterIsActive, matchesFilter } from './EmployeeBulkModals.jsx';

const moneyKeys = ['amount', 'creditAmount', 'approvedAmount', 'remainingBalance', 'salaryAmount'];
const display = (key, value) => moneyKeys.includes(key) ? `₱ ${Number(value || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}` : value || '—';

function usePersistentState(key, seed) {
  const [value, setValue] = useState(() => {
    try { return JSON.parse(localStorage.getItem(key)) || seed; } catch { return seed; }
  });
  useEffect(() => localStorage.setItem(key, JSON.stringify(value)), [key, value]);
  return [value, setValue];
}

function download(filename, content, type = 'text/csv') {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a'); link.href = url; link.download = filename; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/*
 * A field is [key, label, type, options, meta]. `options` may be a function (a Reference Table read).
 * meta: { required } for a field Atlas always requires, { readOnly } for a shown-only value,
 * { maxLength }, or { configLabel } when the Masterfile Configuration names the field differently.
 * Every other field is Required or Optional as Masterfile Configuration says (Atlas: optional unless configured).
 */
const ref = (id, fallback = []) => () => { const values = referenceValues(id); return values.length ? values : fallback; };
const optionsOf = options => (typeof options === 'function' ? options() : options) || [];
const metaOf = field => field[4] || {};
const normal = text => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function readMasterfileConfiguration() {
  try { return JSON.parse(localStorage.getItem('atlas-masterfile-configuration-v1')) || MASTERFILE_FIELD_DEFINITIONS; } catch { return MASTERFILE_FIELD_DEFINITIONS; }
}
function isRequired(field, section) {
  const meta = metaOf(field);
  if (meta.readOnly) return false;
  if (meta.required != null) return meta.required;
  const row = readMasterfileConfiguration().find(item => normal(item.section) === normal(section) && normal(item.field) === normal(meta.configLabel || field[1]));
  return Boolean(row?.required);
}
function missingRequired(fields, value, section) {
  return fields.find(field => isRequired(field, section) && (value[field[0]] == null || value[field[0]] === '' || (Array.isArray(value[field[0]]) && !value[field[0]].length)));
}
const ageFrom = birthdate => { if (!birthdate) return ''; const born = new Date(`${String(birthdate).slice(0, 10)}T00:00:00`); if (Number.isNaN(born.getTime())) return ''; const now = new Date(); let age = now.getFullYear() - born.getFullYear(); if (now.getMonth() < born.getMonth() || (now.getMonth() === born.getMonth() && now.getDate() < born.getDate())) age -= 1; return String(Math.max(0, age)); };

function FormInput({ field, value, onChange, required = false }) {
  const [key, label, type = 'text', options = [], meta = {}] = field;
  if (meta.readOnly) return <input value={value ?? ''} readOnly disabled placeholder="—" />;
  if (type === 'file') return <div><input type="file" accept={meta.accept || '.png,.jpg,.jpeg,.pdf'} onChange={event => { const file = event.target.files?.[0]; if (file) onChange(file.name); }} /><small>{value ? `Uploaded: ${value}` : `Maximum file size ${meta.maxMb || 10}MB.`}</small></div>;
  // Chips (Atlas AtlasChip): pick one or more from the list; each picked value shows as a chip with a remove button.
  if (type === 'chips') {
    const picked = Array.isArray(value) ? value : [];
    const choices = (typeof options === 'function' ? options() : options).filter(option => !picked.includes(option));
    return <div className="chip-box">
      {picked.map(item => <span key={item} className="chip-box-chip">{item}<button type="button" onClick={() => onChange(picked.filter(entry => entry !== item))} aria-label={`Remove ${item}`}>×</button></span>)}
      {choices.length > 0 && <select aria-label={label} value="" onChange={event => event.target.value && onChange([...picked, event.target.value])}><option value="">{picked.length ? '' : 'Please select'}</option>{choices.map(option => <option key={option}>{option}</option>)}</select>}
    </div>;
  }
  if (type === 'select') return <select required={required} value={value ?? ''} onChange={event => onChange(event.target.value)}><option value="">Please select</option>{optionsOf(options).map(option => <option key={option}>{option}</option>)}</select>;
  if (type === 'textarea') return <textarea required={required} maxLength={meta.maxLength} value={value ?? ''} onChange={event => onChange(event.target.value)} placeholder={`Input ${label.toLowerCase()}`} />;
  return <input required={required} type={type} maxLength={meta.maxLength} step={type === 'number' ? '0.01' : undefined} min={type === 'number' ? '0' : undefined} value={value ?? ''} onChange={event => onChange(event.target.value)} placeholder={type === 'number' ? '0.00' : `Input ${label.toLowerCase()}`} />;
}

function RecordModal({ definition, record, onClose, onSave }) {
  const [draft, setDraft] = useState(() => ({ ...(definition.defaults || {}), ...(record || {}) }));
  const section = definition.configSection || definition.title;
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal employee-entry-modal profile-entry-modal" role="dialog" aria-modal="true" aria-label={`${record?.id ? 'Edit' : 'Add'} ${definition.singular || definition.title}`}>
      <header><h2>{record?.id ? 'Edit' : 'Add'} {definition.singular || definition.title}</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header>
      <form onSubmit={event => { event.preventDefault(); onSave(draft); }}><div className="employee-form-grid">{definition.fields.filter(field => !metaOf(field).showIf || metaOf(field).showIf(draft)).map(field => { const required = isRequired(field, section); return <label key={field[0]}>{field[1]}{required && <> <span className="required">*</span></>}<FormInput field={field} required={required} value={draft[field[0]]} onChange={value => setDraft(previous => ({ ...previous, [field[0]]: value }))} /></label>; })}</div><footer className="modal-actions sticky-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button className="button primary">{record?.id ? 'Save' : 'Add'}</button></footer></form>
    </section>
  </div>;
}

function DeleteModal({ label, onClose, onDelete }) {
  return <div className="modal-backdrop"><section className="modal delete-modal" role="dialog" aria-modal="true" aria-label="Delete item"><header><h2>Delete Item</h2><button className="icon-button" onClick={onClose}><X /></button></header><div className="modal-body"><p>Are you sure you want to delete “{label}”? This action is irreversible.</p><div className="modal-actions"><button className="button secondary" onClick={onClose}>Cancel</button><button className="button danger" onClick={onDelete}>Delete</button></div></div></section></div>;
}

function RecordSection({ definition, rows, setRows, notify, initiallyOpen = true }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [editing, setEditing] = useState(undefined);
  const [deleting, setDeleting] = useState(null);
  const save = input => {
    const section = definition.configSection || definition.title;
    const missing = missingRequired(definition.fields.filter(field => !metaOf(field).showIf || metaOf(field).showIf(input)), input, section);
    if (missing) return notify({ type: 'error', message: `${missing[1]} is required.` });
    const draft = definition.stamp ? { ...input, lastModifiedOn: new Date().toISOString().slice(0, 10), lastModifiedBy: 'Client Admin' } : input;
    if (draft.id) setRows(rows.map(row => row.id === draft.id ? draft : row));
    else setRows([...rows, { ...draft, id: Date.now() }]);
    setEditing(undefined); notify({ type: 'success', message: `${definition.title} entry ${draft.id ? 'updated' : 'added'} successfully.` });
  };
  return <section className="employee-data-section compact-record-section">
    <button className="employee-section-heading" onClick={() => setOpen(value => !value)}><span>{definition.title}</span>{open ? <CaretUp /> : <CaretDown />}</button>
    {open && <div className="employee-section-body">{!definition.viewOnly && <div className="employee-section-actions"><button className="button secondary" onClick={() => setEditing(null)}><Plus /> Add entry</button></div>}{definition.note && <p className="page-description">{definition.note}</p>}<div className="employee-table-wrap"><table className="employee-table"><thead><tr>{definition.columns.map(([, label]) => <th key={label}>{label}</th>)}<th>Action</th></tr></thead><tbody>{rows.length ? rows.map(row => <tr key={row.id}>{definition.columns.map(([key]) => <td key={key}>{display(key, row[key])}</td>)}<td>{definition.viewOnly ? '—' : <div className="row-actions always"><button onClick={() => setEditing(row)} aria-label="Edit"><PencilSimple /></button><button onClick={() => setDeleting(row)} aria-label="Delete"><Trash /></button></div>}</td></tr>) : <tr><td colSpan={definition.columns.length + 1}><div className="empty-state compact"><h3>No entries yet</h3><p>Add the employee record when available.</p></div></td></tr>}</tbody></table></div></div>}
    {editing !== undefined && <RecordModal definition={definition} record={editing || null} onClose={() => setEditing(undefined)} onSave={save} />}
    {deleting && <DeleteModal label={deleting[definition.columns[0][0]] || definition.title} onClose={() => setDeleting(null)} onDelete={() => { setRows(rows.filter(row => row.id !== deleting.id)); setDeleting(null); notify({ type: 'success', message: `${definition.title} entry deleted.` }); }} />}
  </section>;
}

/** Atlas Add New Employee: the code is generated, the government ID and birthdate are checked, the picture is optional. */
const directoryDefinition = {
  title: 'New Employee', singular: 'New Employee', fields: [
    ['employeeCode', 'Employee Code', 'text', [], { readOnly: true }], ['firstName', 'First Name', 'text', [], { required: true, maxLength: 50 }], ['middleName', 'Middle Name', 'text', [], { required: false, maxLength: 50 }], ['lastName', 'Last Name', 'text', [], { required: true, maxLength: 50 }],
    ['status', 'Employment Status', 'select', ref('employment-status', ['Full-time', 'Part-time', 'Probationary', 'Project-based']), { required: true }], ['hireDate', 'Hire Date', 'date', [], { required: false }],
    ['origin', 'Origin', 'select', ['Philippines', 'Singapore', 'United States'], { required: true }], ['email', 'Primary Email Address', 'email', [], { required: true }],
    ['govIdType', 'Government ID Type', 'select', ['SSS', 'TIN', 'N/A'], { required: true }], ['govIdNumber', 'TIN/SSS Number', 'text', [], { required: true, showIf: draft => draft.govIdType && draft.govIdType !== 'N/A' }],
    ['verifyBirthdate', 'Verify Birthdate', 'date', [], { required: true }], ['profilePicture', 'Profile Picture', 'file', [], { required: false, accept: '.png,.jpg,.jpeg' }],
  ],
};
const nextEmployeeCode = employees => String(Math.max(112344, ...employees.map(item => Number(String(item.id).replace(/\D/g, '')) || 0)) + 1).padStart(10, '0');

export function EmployeeDirectory({ employees, setEmployees, onSelect, notify }) {
  const [bulk, setBulk] = useState(null);
  const [filter, setFilter] = useState(EMPTY_FILTER); const [filterOpen, setFilterOpen] = useState(false);
  const [query, setQuery] = useState(''); const [editing, setEditing] = useState(undefined); const [deleting, setDeleting] = useState(null);
  const filtered = useMemo(() => employees.filter(item => `${item.id} ${item.name} ${item.role} ${item.origin || ''} ${item.status || ''}`.toLowerCase().includes(query.toLowerCase()) && matchesFilter(item, filter)), [employees, query, filter]);
  const save = draft => {
    if (draft.govIdType && draft.govIdType !== 'N/A' && !String(draft.govIdNumber || '').trim()) return notify({ type: 'error', message: 'TIN/SSS Number is required.' });
    if (employees.some(item => item.id !== draft.id && item.email && item.email.toLowerCase() === String(draft.email || '').toLowerCase())) return notify({ type: 'error', message: 'Primary Email Address / Username already exists on another employee record.' });
    const normalized = { ...draft, employeeCode: draft.employeeCode || nextEmployeeCode(employees), id: draft.id || draft.employeeCode || nextEmployeeCode(employees), name: `${draft.firstName} ${draft.middleName || ''} ${draft.lastName}`.replace(/\s+/g, ' ').trim(), initials: `${draft.firstName?.[0] || ''}${draft.lastName?.[0] || ''}`.toUpperCase(), location: draft.location || 'PBS | Makati' };
    if (employees.some(item => item.id === normalized.id)) setEmployees(employees.map(item => item.id === normalized.id ? normalized : item)); else setEmployees([normalized, ...employees]);
    setEditing(undefined); notify({ type: 'success', message: `Employee ${draft.id ? 'updated' : 'added'} successfully.` });
  };
  const runExport = format => { exportEmployees(employees, format); notify({ type: 'success', message: `Employee Masterfile ${format === 'docx' ? 'Word' : format.toUpperCase()} export downloaded.` }); };
  return <section className="employee-directory">
    <div className="page-heading"><div><p className="breadcrumb">Core / Employee Masterfile</p><h1>Employee Information</h1><p className="page-description">Maintain personal, employment, benefit, time-off, payroll, and contact records in one employee profile.</p></div></div>
    <div className="employee-directory-toolbar"><div className="search-box"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search..." /></div><FilterButton active={filterIsActive(filter)} onClick={() => setFilterOpen(true)} /><div className="toolbar-spacer" /><button className="button primary" onClick={() => setEditing(null)}><Plus /> Add</button><BulkActionsMenu onPick={setBulk} /><ExportMenu onPick={runExport} /></div>
    <div className="table-card employee-directory-card"><table><thead><tr><th>Profile</th><th>Employee Code</th><th>First Name</th><th>Last Name</th><th>Origin</th><th>Employment Status</th><th>Action</th></tr></thead><tbody>{filtered.map(item => <tr key={item.id}><td><span className="directory-avatar">{item.initials}</span></td><td><button className="table-link" onClick={() => onSelect(item)}>{item.id}</button></td><td>{item.firstName || item.name.split(' ')[0]}</td><td>{item.lastName || item.name.split(' ').slice(-1)[0]}</td><td>{item.origin || 'Philippines'}</td><td>{item.status || 'Full-time'}</td><td><div className="row-actions always"><button onClick={() => setEditing({ ...item, employeeCode: item.id, firstName: item.firstName || item.name.split(' ')[0], lastName: item.lastName || item.name.split(' ').slice(-1)[0] })}><PencilSimple /></button><button onClick={() => setDeleting(item)}><Trash /></button></div></td></tr>)}</tbody></table></div>
    <div className="pagination"><span>Displaying <strong>{filtered.length}</strong> of {employees.length} employees</span><div><button disabled>«</button><strong>1</strong><span>of 1</span><button disabled>»</button></div></div>
    {(bulk === 'import' || bulk === 'update') && <EmployeeBulkWizard mode={bulk} employees={employees} setEmployees={setEmployees} notify={notify} onClose={() => setBulk(null)} />}
    {filterOpen && <FilterModal applied={filter} onApply={next => { setFilter(next); setFilterOpen(false); }} onClose={() => setFilterOpen(false)} />}
    {bulk === 'history' && <BulkHistoryModal onClose={() => setBulk(null)} />}
    {editing !== undefined && <RecordModal definition={directoryDefinition} record={editing || null} onClose={() => setEditing(undefined)} onSave={save} />}
    {deleting && <DeleteModal label={deleting.name} onClose={() => setDeleting(null)} onDelete={() => { setEmployees(employees.filter(item => item.id !== deleting.id)); setDeleting(null); notify({ type: 'success', message: 'Employee deleted.' }); }} />}
  </section>;
}

const personalBaseSeed = {
  employeeCode: '0000112345', prefix: 'Mr.', firstName: 'John', middleName: 'Michael', lastName: 'Doe', displayName: 'John Doe', gender: 'Male', weight: '70', height: '5.8', employerType: 'Private', civilStatus: 'Married', birthdate: '1989-04-12', birthplace: 'Makati City', nationality: 'Filipino', ethnicity: 'Filipino', origin: 'Philippines', religion: 'Catholic', primaryLanguage: 'English', secondaryLanguage: 'Filipino', hobbies: 'Cycling, reading', dependents: '2', sssNumber: '34-1234567-8', sssWisp: 'WISP-000123', philhealthNumber: '12-345678901-2', tin: '123-456-789-000', birRdo: '047', peraCredit: '0', hdmfNumber: '1234-5678-9012', hdmfMp2: 'MP2-00421',
};
const personalFields = [
  ['employeeCode', 'Employee Code', 'text', [], { readOnly: true }], ['eSignature', 'Employee E-Signature', 'file', [], { configLabel: 'Employee eSignature', accept: '.png,.jpg,.jpeg', maxMb: 10 }], ['prefix', 'Prefix', 'select', ['Mr.', 'Ms.', 'Mrs.', 'Dr.', 'Engr.', 'Atty.']], ['firstName', 'First Name', 'text', [], { maxLength: 50 }], ['middleName', 'Middle Name', 'text', [], { maxLength: 50 }], ['lastName', 'Last Name', 'text', [], { maxLength: 50 }], ['suffix', 'Suffix', 'text', [], { maxLength: 10 }], ['displayName', 'Display Name', 'text', [], { configLabel: 'Nickname/Display Name', maxLength: 50 }], ['gender', 'Gender', 'select', ref('gender', ['Male', 'Female'])], ['civilStatus', 'Civil Status', 'select', ref('civil-status', ['Single', 'Married', 'Widowed', 'Separated'])], ['birthdate', 'Birth Date', 'date', [], { configLabel: 'Birthdate' }], ['birthplace', 'Birth Place', 'text', [], { maxLength: 30 }], ['age', 'Age', 'text', [], { readOnly: true }], ['weight', 'Weight (kg)', 'number'], ['height', 'Height (ft)', 'number'], ['nationality', 'Nationality', 'select', ref('nationality', ['Filipino'])], ['ethnicity', 'Ethnicity'], ['origin', 'Origin', 'select', ['Philippines', 'Singapore', 'United States']], ['religion', 'Religion', 'select', ref('religions', ['Roman Catholic'])], ['primaryLanguage', 'Primary Language', 'select', ref('language', ['English', 'Filipino'])], ['secondaryLanguage', 'Secondary Language', 'select', ref('language', ['English', 'Filipino'])], ['hobbies', 'Hobbies/Interests'], ['employerType', 'Employer Type', 'select', ['Private', 'Government', 'Household', 'Self-employed']], ['dependents', 'No. of Dependents', 'text', [], { readOnly: true }],
];
/** Atlas keeps government numbers in their own section, with the branch codes, Tax Type and ATC Code. Shown and saved with the profile; payroll reads its own setup. */
const PERA_YEARS = Array.from({ length: 6 }, (_, index) => String(new Date().getFullYear() - index));
const governmentFields = [
  ['sssBranch', 'SSS Branch Code'], ['sssNumber', 'SSS Number', 'text', [], { maxLength: 13 }], ['sssWisp', 'SSS WISP Plus Number'], ['sssLoanLocator', 'SSS Loan Locator', 'select', ['01 - Salary Loan', '02 - Calamity Loan', '03 - Emergency Loan']], ['pensionBooster', 'MySSS Pension Booster', 'select', ['Yes', 'No']],
  ['phicBranch', 'PHIC Branch Code'], ['philhealthNumber', 'PhilHealth Number', 'text', [], { maxLength: 12 }],
  ['birBranch', 'BIR Branch Code'], ['tin', 'BIR TIN', 'text', [], { maxLength: 15 }], ['birRdo', 'BIR RDO'], ['peraCredit', 'PERA Tax Credit Certificate Reference Number'], ['peraYear', 'PERA Year', 'select', PERA_YEARS], ['peraAmount', 'PERA Amount', 'number'],
  ['hdmfBranch', 'HDMF Branch Code'], ['hdmfNumber', 'HDMF Number', 'text', [], { maxLength: 12 }],
  ['taxType', 'Tax Type', 'select', ref('tax-type', ['Compensation', 'Expanded', 'Final'])], ['atcCode', 'ATC Code', 'select', ref('atc-code', ['WC010', 'WI010'])],
];
const mp2Definition = { key: 'mp2', title: 'HDMF MP2', singular: 'HDMF MP2 Number', configSection: 'Government Information', columns: [['number', 'HDMF MP2 Number']], fields: [['number', 'HDMF MP2 Number', 'text', [], { required: true }]] };

const personalDefinitions = [
  { key: 'dependents', title: 'Dependent Information', singular: 'Dependent', columns: [['name', 'Dependent Name'], ['relationship', 'Relationship'], ['birthdate', 'Birthdate'], ['taxQualified', 'Tax Qualified']], fields: [['name', 'Dependent Name'], ['relationship', 'Relationship', 'select', ['Spouse', 'Child', 'Parent', 'Other']], ['birthdate', 'Birthdate', 'date'], ['taxQualified', 'Qualified Tax Dependent', 'select', ['Yes', 'No']], ['healthCoverage', 'Included in Health Coverage', 'select', ['Yes', 'No']]] },
  { key: 'identification', title: 'Valid Identification Cards', singular: 'Valid Identification Card', columns: [['type', 'ID Type'], ['number', 'ID Number'], ['issuedDate', 'Issued Date'], ['expirationDate', 'Expiration Date']], fields: [['type', 'ID Type'], ['number', 'ID Number'], ['issuedDate', 'Issued Date', 'date'], ['expirationDate', 'Expiration Date', 'date']] },
  { key: 'passport', title: 'Passport Information', columns: [['name', 'Passport Name'], ['number', 'Passport No.'], ['country', 'Issuing Country'], ['expirationDate', 'Expiration Date']], fields: [['name', 'Passport Name'], ['number', 'Passport Number'], ['country', 'Issuing Country'], ['issuedDate', 'Issued Date', 'date'], ['expirationDate', 'Expiration Date', 'date']] },
  { key: 'familyBackground', title: 'Family Background', singular: 'Family Member', columns: [['firstName', 'First Name'], ['lastName', 'Last Name'], ['relationship', 'Relationship'], ['birthdate', 'Birthdate'], ['dependent', "Employee's dependent?"]], fields: [['firstName', 'First Name'], ['middleName', 'Middle Name'], ['lastName', 'Last Name'], ['suffix', 'Suffix'], ['birthdate', 'Birthdate', 'date'], ['gender', 'Gender', 'select', ref('gender', ['Male', 'Female'])], ['homeAddress', 'Home Address'], ['mobile', 'Personal Mobile No.'], ['employerName', 'Employer Name'], ['jobTitle', 'Job Title'], ['workAddress', 'Work Address'], ['relationship', 'Relationship', 'select', ref('relationships', ['Spouse', 'Child', 'Parent', 'Sibling'])], ['dependent', "Employee's dependent?", 'select', ['Yes', 'No']]] },
  { key: 'visa', title: 'Visa Information', columns: [['number', 'Visa Number'], ['country', 'Issuing Country'], ['issuedDate', 'Issued Date'], ['expirationDate', 'Expiration Date'], ['remarks', 'Remarks']], fields: [['number', 'Visa Number'], ['country', 'Issuing Country'], ['issuedDate', 'Issued Date', 'date'], ['expirationDate', 'Expiration Date', 'date'], ['remarks', 'Remarks', 'textarea']] },
  { key: 'education', title: 'Education Background', columns: [['school', 'Name of School'], ['address', 'School Address'], ['course', 'Course / Program'], ['level', 'Educational Level']], fields: [['school', 'Name of School', 'select', ref('school', ['University of the Philippines'])], ['address', 'School Address'], ['course', 'Course/Special Program'], ['level', 'Educational Level'], ['degree', 'Degree/Major'], ['dateFrom', 'Date From', 'date'], ['dateTo', 'Date To', 'date'], ['recognitions', 'Number of Recognitions', 'number'], ['scholar', 'Scholar', 'select', ['Yes', 'No']], ['remarks', 'Remarks', 'textarea']] },
  { key: 'employmentHistory', title: 'Employment Record', configSection: 'Employment Record', columns: [['company', 'Company'], ['address', 'Address'], ['contact', 'Contact'], ['jobTitle', 'Job Title'], ['supervisor', 'Immediate Supervisor']], fields: [['company', 'Previous Employer Name'], ['address', 'Previous Employer Address'], ['contact', 'Contact Information'], ['jobTitle', 'Previous Job Title'], ['description', 'Previous Job Description', 'textarea'], ['dateFrom', 'Date From', 'date'], ['dateTo', 'Date To', 'date'], ['salaryAmount', 'Previous Monthly Salary', 'number'], ['reason', 'Reason for Leaving'], ['supervisor', 'Immediate Supervisor'], ['remarks', 'Remarks', 'textarea']] },
  { key: 'organizations', title: 'Professional Organization', columns: [['name', 'Organization Name'], ['dateJoined', 'Date Joined'], ['status', 'Status'], ['position', 'Organization Position']], fields: [['name', 'Organization Name'], ['dateJoined', 'Date Joined', 'date'], ['status', 'Status', 'select', ['Active', 'Inactive']], ['position', 'Organization Position'], ['remarks', 'Remarks']] },
  { key: 'socialLinks', title: 'Social Links', columns: [['name', 'Link Name'], ['url', 'URL']], fields: [['name', 'Link Name'], ['url', 'URL', 'url']] },
];

const seedPersonalRows = {
  dependents: [{ id: 1, name: 'Jamie Doe', relationship: 'Child', birthdate: '2017-06-12', taxQualified: 'Yes', healthCoverage: 'Yes' }],
  familyBackground: [{ id: 1, firstName: 'Jamie', lastName: 'Doe', relationship: 'Child', birthdate: '2017-06-12', gender: 'Female', dependent: 'Yes' }, { id: 2, firstName: 'Jane', lastName: 'Doe', relationship: 'Spouse', birthdate: '1990-02-20', gender: 'Female', dependent: 'Yes' }],
  identification: [{ id: 1, type: 'Solo Parent ID', number: 'A1234567812', issuedDate: '2025-11-15', expirationDate: '2030-11-16' }],
  passport: [{ id: 1, name: 'John Doe', number: 'P1234567', country: 'Philippines', expirationDate: '2030-11-16' }],
  visa: [{ id: 1, number: 'VISA-1234', country: 'Singapore', issuedDate: '2025-11-15', expirationDate: '2030-11-16' }],
  education: [{ id: 1, school: 'Shiz University', address: 'Makati City', course: 'BS Information Technology', level: 'College' }],
  employmentHistory: [{ id: 1, company: 'ABC Company', address: 'Makati City', contact: '+63 919 234 5678', jobTitle: 'Developer' }],
  organizations: [{ id: 1, name: 'ABC Organization', dateJoined: '2024-11-10', status: 'Active', position: 'President' }],
  socialLinks: [{ id: 1, name: 'LinkedIn', url: 'https://linkedin.com' }],
};

function BaseForm({ title, fields, value, setValue, notify, sections = [], onValidate, configSection }) {
  const section = configSection || title;
  const save = () => {
    const missing = missingRequired(fields, value, section);
    if (missing) return notify({ type: 'error', message: `${missing[1]} is required.` });
    if (onValidate && !onValidate(value)) return;
    notify({ type: 'success', message: `${title} saved successfully.` });
  };
  return <div className="profile-module"><section className="profile-form-card"><h2>{title}</h2><div className="profile-field-grid">{fields.map(field => { const required = field[2] === 'chips' || isRequired(field, section); return <label key={field[0]} className={field[2] === 'chips' ? 'wide-field' : undefined}>{field[1]}{required && <span className="required"> *</span>}<FormInput field={field} required={required} value={value[field[0]]} onChange={next => setValue(previous => ({ ...previous, [field[0]]: next }))} /></label>; })}</div><div className="module-save-row"><button className="button secondary" type="button">Cancel</button><button className="button primary" onClick={save}>Save</button></div></section>{sections}</div>;
}

export function PersonalDetails({ employee, notify }) {
  const [base, setBase] = usePersistentState(`atlas-personal-${employee.id}-v2`, { ...personalBaseSeed, employeeCode: employee.id, firstName: employee.firstName || employee.name.split(' ')[0], lastName: employee.lastName || employee.name.split(' ').slice(-1)[0] });
  const [rows, setRows] = usePersistentState(`atlas-personal-rows-${employee.id}-v3`, seedPersonalRows);
  const sections = personalDefinitions.map((definition, index) => <RecordSection key={definition.key} definition={definition} rows={rows[definition.key] || []} setRows={next => setRows(previous => ({ ...previous, [definition.key]: next }))} notify={notify} initiallyOpen={index < 3} />);
  const validateTin = value => {
    if (!value.tin) return true;
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith('atlas-personal-') || key.includes(employee.id) || key.includes('-rows-')) continue;
      try { if (JSON.parse(localStorage.getItem(key))?.tin === value.tin) { notify({ type: 'error', message: 'This TIN is already assigned to another employee.' }); return false; } } catch { /* ignore unrelated saved data */ }
    }
    return true;
  };
  // Age is worked out from the birth date and No. of Dependents from Family Background, both read-only as in Atlas.
  const shown = { ...base, age: ageFrom(base.birthdate), dependents: String((rows.familyBackground || []).filter(row => row.dependent === 'Yes').length) };
  const mp2Rows = rows.mp2 || (base.hdmfMp2 ? [{ id: 1, number: base.hdmfMp2 }] : []);
  const government = <BaseForm title="Government Information" fields={governmentFields} value={base} setValue={setBase} notify={notify} onValidate={validateTin} sections={<div className="record-data-stack"><RecordSection definition={mp2Definition} rows={mp2Rows} setRows={next => setRows(previous => ({ ...previous, mp2: next }))} notify={notify} /></div>} />;
  return <BaseForm title="Personal Details" configSection="Basic Information" fields={personalFields} value={shown} setValue={setBase} notify={notify} sections={<div className="record-data-stack">{government}{sections}</div>} />;
}

// A currency as the Multi-Currency chip shows it: "Philippine Peso (PHP)".
export const currencyLabel = row => `${row.name} (${row.code})`;
const PHP_LABEL = 'Philippine Peso (PHP)';

/** The currencies an employee's Employee Record allows (Multi-Currency), as "Name (CODE)"; Philippine Peso when none is saved. */
export function employeeCurrencies(employeeId) {
  const labels = activeCurrencies().map(currencyLabel);
  let saved;
  try { saved = JSON.parse(localStorage.getItem(`atlas-record-${employeeId}-v2`) || 'null')?.multiCurrency; } catch { saved = undefined; }
  const picked = (Array.isArray(saved) ? saved : [PHP_LABEL]).map(item => labels.find(entry => entry === item || entry.startsWith(`${item} (`)) || item);
  return picked.length ? picked : [PHP_LABEL];
}

/** The symbol of a "Name (CODE)" currency, for showing an amount. */
export function currencySymbol(label) {
  const code = /\(([A-Z]{3})\)$/.exec(String(label || ''))?.[1] || 'PHP';
  return activeCurrencies().find(row => row.code === code)?.symbol || code;
}
// Atlas Employment Information (required as Atlas marks them).
const employmentFields = [
  ['workPermit', 'Work Permit Number'], ['multiCurrency', 'Multi-Currency', 'chips', () => activeCurrencies().map(currencyLabel)],
  ['employmentType', 'Employment Type', 'select', ref('employment-type', ['Regular', 'Probationary', 'Project-based', 'Consultant']), { required: true }], ['employmentStatus', 'Employment Status', 'select', ref('employment-status', ['Full-time', 'Part-time', 'Probationary', 'Project-based', 'Separated']), { required: true }],
  ['incomeType', 'Income Type', 'select', ref('income-type', ['Compensation', 'Professional Fee']), { required: true }], ['employeeCategory', 'Employee Category', 'text', [], { required: true }],
  ['employeeTagging', 'Employee Tagging', 'select', ['Employee', 'Consultant', 'Intern', 'Project-based'], { required: true }], ['paymentType', 'Payment Type', 'select', ref('payment-type', ['Bank Transfer', 'Cash', 'Check']), { required: true }], ['paymentMode', 'Payment Mode', 'select', ['Bank Transfer', 'Cash', 'Check']],
  ['dateHired', 'Date Hired', 'date'], ['jobTenure', 'Job Tenure', 'text', [], { readOnly: true }], ['regularizationDate', 'Regularization date', 'date', [], { required: true }],
  ['dateHold', 'Date Hold', 'date'], ['holdReason', 'Reason why on hold', 'select', ref('reason-on-hold', ['Maternity', 'Administrative'])], ['continueContributions', 'Agreed to continue statutory contributions', 'select', ['Yes', 'No']], ['continueLoans', 'Agreed to continue statutory loans until the hold end date', 'select', ['Yes', 'No']],
  ['holdEndDate', 'Hold End Date', 'date', [], { required: true }], ['holdRemarks', 'Date Hold Remarks', 'textarea'], ['reasonResignation', 'Reason of Resignation', 'select', ref('reason-of-resignation', ['Career Growth'])], ['reasonSeparation', 'Reason of Separation (BIR)', 'select', ref('reason-separation-bir', ['Resigned'])],
];
// Atlas Work Assignment. The deduction switches and overtime limits are kept with the record; payroll takes statutory
// deductions from Payroll Items and overtime from Timekeeping, so these do not change a payroll.
const yesNoSelect = ['Yes', 'No'];
const regionWageChoices = () => {
  let rows = [];
  try { rows = readRegisterRows('mweRates'); } catch { rows = []; }
  if (!rows.length) rows = MWE_RATE_ROWS.map(row => Object.fromEntries(MWE_COLUMNS.map((key, index) => [key, row[index]])));
  return rows.filter(row => (row.status || 'Active') === 'Active').map(mweRegionWageLabel);
};
const workAssignmentFields = [
  ['chargeCodes', 'Employee Charge Codes'], ['site', 'Site', 'select', ref('sites', ['Head Office'])], ['shiftSchedule', 'Shift Schedule (default)'], ['timezone', 'Timezone', 'select', ref('timezone', ['Asia/Manila'])],
  ['workDays', 'Work Days', 'select', ref('work-days-per-year', ['261', '313', '365']), { required: true }], ['division', 'Division', 'select', ref('divisions', ['Product Development']), { required: true }], ['department', 'Department', 'select', ref('departments', ['IT Department']), { required: true }], ['section', 'Section', 'select', ref('sections', ['Engineering']), { required: true }],
  ['jobTitle', 'Job Title', 'select', ref('job-titles', ['Software Engineer']), { required: true }], ['jobLevel', 'Job Level', 'select', ref('job-levels', ['Rank and File']), { required: true }], ['jobGrade', 'Job Grade', 'select', ref('job-grades', ['JG-1']), { required: true }], ['costCenter', 'Cost Center', 'select', ref('cost-centers', ['CC-IT']), { required: true }],
  ['officeLocation', 'Office Location', 'select', ref('office-location', ['Makati Head Office']), { required: true }],
  // Region Wage (14 Dec 2026): the minimum wage rate of the office's region. For an employee who is not a minimum wage
  // earner on Basic Pay, payroll uses it as the wage basis of a % of Minimum Wage De Minimis threshold (OT meal).
  ['regionWage', 'Region Wage (Basis for OT Meal Threshold)', 'select', regionWageChoices], ['officeLocationDate', 'Office Location Effective Date', 'date', [], { required: true }],
  ['maxOtDay', 'Maximum Number of Overtime Hours Per Day', 'number'], ['maxOtWeek', 'Maximum Number of Overtime Hours Per Week', 'number'], ['maxOtMonth', 'Maximum Number of Overtime Hours Per Month', 'number'], ['maxOtCutoff', 'Maximum Number of Overtime Hours Per Timekeeping CutOff', 'number'],
  ['bankCompanyCode', 'Company Bank / Bank Company Code', 'text', [], { required: true }], ['holidayGroupCountry', 'Holiday Group - Country', 'select', ['Philippines', 'Singapore', 'United States'], { required: true }], ['holidayGroupProvince', 'Holiday Group - Province', 'select', ['Metro Manila', 'Cebu', 'Davao del Sur'], { required: true }],
  ['withTax', 'With Withholding Tax Deduction', 'select', yesNoSelect, { required: true }], ['withSss', 'With SSS Contribution Deduction', 'select', yesNoSelect, { required: true }], ['withPhilhealth', 'With PhilHealth Tax Deduction', 'select', yesNoSelect, { required: true }], ['withHdmf', 'With HDMF Contribution Deduction', 'select', yesNoSelect, { required: true }],
];
// Mock-up payroll and timekeeping setup (Phase 2 design), kept as its own card.
const setupFields = [
  ['rehireDate', 'Date Re-hired', 'date'], ['employmentHold', 'Employment Hold', 'select', ['No', 'Maternity', 'Administrative']], ['dateSeparated', 'Date Separated', 'date'],
  ['leaveApprover', 'Authorized to Approve Leave', 'select', ['Yes', 'No']], ['timesheetApprover', 'Authorized to Approve Timesheets', 'select', ['Yes', 'No']],
  ['currency', 'Payroll Currency', 'select', ['PHP', 'USD', 'SGD']], ['employeeGroup', 'Payroll Employee Group'], ['payFrequency', 'Pay Frequency', 'select', ['Weekly', 'Semi-monthly', 'Monthly']], ['payType', 'Pay Type', 'select', ['Monthly', 'Daily', 'Hourly']], ['minimumWage', 'Minimum Wage Earner', 'select', ['Yes', 'No']], ['ecolaEligible', 'ECOLA Eligible', 'select', ['Yes', 'No']],
  ['directTaxRate', 'Direct Tax Rate (%)', 'number'], ['taxTable', 'Withholding Tax Table'], ['takeHomePolicy', 'Take-Home Pay Policy Code'], ['deductionHierarchy', 'Deduction Hierarchy'], ['overtimeRate', 'Overtime Related Area'],
  ['absenceClass', 'Absence Classification'], ['tardinessClass', 'Tardiness Classification'], ['undertimeClass', 'Undertime Classification'], ['overtimeClass', 'Overtime Classification'], ['timekeepingExempt', 'Timekeeping Exempt', 'select', ['No', 'Yes']],
  // Retirement inputs required by the Retirement Pay workbook (Possible Employee Set Up).
  ['retirementDate', 'Date of Retirement', 'date'], ['retirementPlanType', 'Retirement Plan Type', 'select', ['RA 7641 statutory plan member', 'RA 4917 company plan member']], ['dailyRateDivisor', 'Daily Rate Divisor', 'number'],
];
const employeeRecordFields = [...employmentFields, ...workAssignmentFields, ...setupFields];
const employeeRecordSeed = Object.fromEntries(employeeRecordFields.map(([key, , type, options, meta]) => {
  if (type === 'chips') return [key, [PHP_LABEL]];
  if (type === 'date') return [key, '2026-01-01'];
  if (type === 'select') return [key, Array.isArray(options) ? options[0] : key === 'employmentStatus' ? 'Full-time' : ''];
  if (key === 'dateHold') return [key, ''];
  if (type === 'number') return [key, key === 'dailyRateDivisor' ? '30' : '0'];
  if (meta?.readOnly) return [key, ''];
  return [key, key.includes('Status') ? 'Full-time' : 'Configured'];
}));
const employeeRecordDefinitions = [
  { key: 'contracts', title: 'Employment Contract', columns: [['number', 'Contract No.'], ['dateCreated', 'Date Created'], ['dateSigned', 'Date Signed'], ['name', 'Contract Name']], fields: [['number', 'Employment Contract Number'], ['dateCreated', 'Date Created', 'date'], ['dateSigned', 'Date Signed', 'date'], ['name', 'Contract Name'], ['remarks', 'Remarks']] },
  { key: 'officeLocations', title: 'Office Location Record', viewOnly: true, note: 'Built from changes to the Office Location and Site.', columns: [['office', 'Present Office Location'], ['site', 'Present Site'], ['effectiveDate', 'Date Changed']], fields: [['office', 'Present Office Location'], ['site', 'Present Site'], ['effectiveDate', 'Effective Date', 'date']] },
  { key: 'departments', title: 'Department and Cost Center History', columns: [['department', 'Department'], ['costCenter', 'Cost Center'], ['effectiveDate', 'Effective Date'], ['status', 'Status']], fields: [['department', 'Department'], ['division', 'Division'], ['section', 'Section'], ['costCenter', 'Cost Center'], ['effectiveDate', 'Effective Date', 'date'], ['status', 'Status', 'select', ['Active', 'Historical']]] },
  { key: 'shifts', title: 'Shift Schedule History', columns: [['shift', 'Shift Schedule'], ['effectiveDate', 'Effective Date'], ['endDate', 'End Date'], ['timezone', 'Timezone']], fields: [['shift', 'Shift Schedule'], ['effectiveDate', 'Effective Date', 'date'], ['endDate', 'End Date', 'date'], ['timezone', 'Timezone'], ['workHours', 'Work Hours', 'number'], ['restDay', 'Rest Day']] },
  { key: 'loanProfile', title: 'Loan Profile', columns: [['reference', 'Loan Reference'], ['type', 'Loan Type'], ['amortization', 'Amortization'], ['balance', 'Balance']], fields: [['reference', 'Loan Reference'], ['type', 'Loan Type', 'select', ['SSS', 'HDMF', 'Company']], ['dateGranted', 'Date Granted', 'date'], ['principal', 'Principal', 'number'], ['interest', 'Interest', 'number'], ['amortization', 'Amortization', 'number'], ['balance', 'Balance', 'number']] },
  { key: 'currencyHistory', title: 'Multi-Currency History', columns: [['currency', 'Currency'], ['rate', 'Exchange Rate'], ['effectiveDate', 'Effective Date'], ['status', 'Status']], fields: [['currency', 'Currency', 'select', ['PHP', 'USD', 'SGD']], ['rate', 'Exchange Rate', 'number'], ['effectiveDate', 'Effective Date', 'date'], ['status', 'Status', 'select', ['Active', 'Historical']]] },
  { key: 'jobTitles', title: 'Job Title Record', viewOnly: true, note: 'Built from changes to the Job Title, Job Level and Job Grade.', columns: [['jobTitle', 'Present Job Title'], ['jobLevel', 'Present Job Level'], ['jobGrade', 'Present Job Grade'], ['effectiveDate', 'Date Changed']], fields: [['jobTitle', 'Present Job Title'], ['jobLevel', 'Present Job Level'], ['jobGrade', 'Present Job Grade'], ['effectiveDate', 'Date Changed', 'date'], ['manager', 'Present Reporting Manager'], ['directReports', 'Present Direct Reports']] },
  { key: 'promotions', title: 'Promotion Record', columns: [['date', 'Date'], ['jobTitle', 'Job Title'], ['salaryAmount', 'Salary Amount'], ['percentage', 'Salary Change %'], ['effectiveDate', 'Effective Date'], ['status', 'Status']], fields: [['date', 'Date of Promotion', 'date', [], { required: true }], ['jobTitle', 'New Job Title', 'select', ref('job-titles', ['Software Engineer']), { required: true }], ['salaryAmount', 'New Salary Amount', 'number', [], { required: true }], ['percentage', 'Salary Percentage of Change', 'number', [], { required: true }], ['effectiveDate', 'Effective From', 'date', [], { required: true }], ['status', 'Status', 'select', ['Pending', 'Approved', 'Effective']], ['remarks', 'Remarks', 'textarea']] },
  { key: 'performance', title: 'Performance Record', columns: [['cycle', 'Performance Review Cycle'], ['startDate', 'Start Date'], ['endDate', 'End Date'], ['status', 'Review Status'], ['lastModifiedOn', 'Last Modified On']], fields: [['cycle', 'Performance Review Cycle'], ['startDate', 'Start Date', 'date'], ['endDate', 'End Date', 'date'], ['lastModifiedOn', 'Last Modified On', 'text', [], { readOnly: true }], ['lastModifiedBy', 'Last Modified By', 'text', [], { readOnly: true }], ['goals', 'Goals'], ['competency', 'Competency Name'], ['competencyGroup', 'Competency Group'], ['feedback', 'Feedback Received'], ['status', 'Performance Review Status', 'select', ['Open', 'Closed']], ['reportingManager', 'Reporting Manager'], ['oneOnOneDate', '1-on-1 Date', 'date']], stamp: true },
  { key: 'recognitions', title: 'Recognition/s', columns: [['title', 'Recognition Title'], ['date', 'Awarded On'], ['recognizedBy', 'Recognized By'], ['remarks', 'Remarks']], fields: [['title', 'Recognition Title'], ['date', 'Awarded / Recognized On', 'date'], ['recognizedBy', 'Recognized By'], ['remarks', 'Remarks']] },
  { key: 'training', title: 'Training Record', columns: [['date', 'Date Taken'], ['name', 'Training Name'], ['remarks', 'Remarks']], fields: [['name', 'Training Name'], ['date', 'Date Taken', 'date'], ['remarks', 'Remarks']] },
  { key: 'licenses', title: 'Professional License', columns: [['type', 'Examination Type'], ['rating', 'Rating'], ['date', 'Examination Date'], ['number', 'License Number']], fields: [['type', 'Examination Type', 'select', ref('examination-type', ['Board Examination'])], ['rating', 'Rating', 'number'], ['date', 'Examination Date', 'date'], ['number', 'License Number'], ['releaseDate', 'Date Released', 'date'], ['expirationDate', 'Expiration Date', 'date'], ['remarks', 'Remarks', 'textarea']] },
  { key: 'certifications', title: 'Certifications', columns: [['name', 'Certificate Name'], ['number', 'License Number'], ['date', 'Date Taken'], ['releaseDate', 'Date Released']], fields: [['name', 'Certificate Name'], ['number', 'Certificate Number'], ['date', 'Date Taken', 'date'], ['releaseDate', 'Date Released', 'date'], ['expirationDate', 'Expiration Date', 'date'], ['remarks', 'Remarks']] },
  { key: 'medical', title: 'Medical Record', columns: [['bloodType', 'Blood Type'], ['date', 'Date Recorded'], ['condition', 'Medical Condition'], ['diagnosis', 'Current Diagnosis']], fields: [['bloodType', 'Blood type on display', 'select', ref('blood-type', ['A+', 'B+', 'O+', 'AB+']), { required: true }], ['date', 'Date Recorded', 'date', [], { required: true }], ['condition', 'Medical Condition', 'text', [], { required: true }], ['diagnosis', 'Current Diagnosis', 'text', [], { required: true }], ['contactName', 'Medical Care Contact Name', 'text', [], { required: true }], ['profession', 'Profession', 'text', [], { required: true }], ['contact', 'Contact Information', 'text', [], { required: true }], ['dietary', 'Dietary Restrictions', 'text', [], { required: true }], ['remarks', 'Remarks', 'textarea', [], { required: true }]] },
  { key: 'disciplinary', title: 'Disciplinary Record', columns: [['date', 'Incident Date'], ['summary', 'Summary of Issue or Event'], ['witnesses', 'Witnesses'], ['action', 'Disciplinary Action']], fields: [['date', 'Incident Date', 'date', [], { required: true }], ['summary', 'Summary of the Issue or Event', 'textarea', [], { required: true }], ['witnesses', 'Witnesses', 'text', [], { required: true }], ['location', 'Location', 'text', [], { required: true }], ['time', 'Time', 'time', [], { required: true }], ['recordDate', 'Date', 'date', [], { required: true }], ['violation', 'Violation', 'select', ref('violation', ['Tardiness']), { required: true }], ['comments', 'Employee Comments', 'textarea', [], { required: true }], ['action', 'Disciplinary Actions', 'select', ref('disciplinary-action', ['Verbal Warning']), { required: true }], ['actionFrom', 'Disciplinary Dates From', 'date', [], { required: true }], ['actionTo', 'Disciplinary Dates To', 'date'], ['reportingManager', 'Reporting Manager', 'text', [], { required: true }], ['remarks', 'Remarks', 'textarea', [], { required: false }]] },
  { key: 'accountability', title: 'Accountability Record', viewOnly: true, note: 'From the roles assigned in Access Right Configuration.', columns: [['roleCode', 'Role Code'], ['role', 'Role Name'], ['accessSummary', 'Access Summary']], fields: [['roleCode', 'Role Code'], ['role', 'Role Name'], ['accessSummary', 'Access Summary']] },
  { key: 'exitInformation', title: 'Exit Information', columns: [['dateSeparated', 'Date Separated'], ['resignationReason', 'Reason of Resignation'], ['birReason', 'Reason of Separation (BIR)'], ['remarks', 'Separation Remarks']], fields: [['dateSeparated', 'Date Separated', 'date', [], { required: true }], ['remarks', 'Separation Remarks', 'textarea', [], { required: false }], ['resignationReason', 'Reason of Resignation', 'select', ref('reason-of-resignation', ['Career Growth']), { required: true }], ['birReason', 'Reason of Separation (BIR)', 'select', ref('reason-separation-bir', ['Resigned']), { required: true }]], note: 'Kept with the employee record. Payroll reads the separation date from the payroll setup, not from here.' },
  { key: 'managementReporting', title: 'Management and Reporting', singular: 'Reporting Line', columns: [['type', 'Type'], ['name', 'Name'], ['jobTitle', 'Job Title']], fields: [['type', 'Type', 'select', ['Reporting Manager', 'Direct Report', 'Dotted Line Manager', 'Dotted Line Reportee'], { required: true }], ['name', 'Name', 'text', [], { required: true }], ['jobTitle', 'Job Title', 'text', [], { required: true }]] },
  { key: 'academicAffiliation', title: 'Academic Affiliation', columns: [['campus', 'Campus'], ['college', 'College'], ['program', 'Program']], fields: [['campus', 'Campus', 'select', ref('campus', ['Main Campus']), { required: true }], ['college', 'College', 'select', ref('college', ['College of Engineering']), { required: true }], ['program', 'Program', 'select', ref('program', ['BS Computer Science']), { required: true }]] },
  { key: 'rehireHistory', title: 'Re-hire History', columns: [['date', 'Date Re-hired'], ['remarks', 'Remarks']], fields: [['date', 'Date Re-hired', 'date', [], { required: true }], ['remarks', 'Remarks', 'textarea', [], { required: false }]] },
  { key: 'notes', title: 'Employee Notes and Milestones', columns: [['date', 'Date'], ['time', 'Time'], ['user', 'Recorded By'], ['note', 'Note']], fields: [['date', 'Date', 'date'], ['time', 'Time'], ['user', 'Recorded By'], ['note', 'Note', 'textarea']] },
];
const seedRecordRows = { ...Object.fromEntries(employeeRecordDefinitions.map((definition, index) => [definition.key, index < 4 ? [{ id: 1, ...Object.fromEntries(definition.fields.map(field => [field[0], field[2] === 'date' ? '2026-01-01' : field[2] === 'number' ? '100' : `${field[1]} 1`])) }] : []])), accountability: [{ id: 1, roleCode: 'ESS-001', role: 'ESS Leave Application', accessSummary: 'View, Add, Edit' }] };

export function EmployeeRecord({ employee, notify }) {
  const [base, setBase] = usePersistentState(`atlas-record-${employee.id}-v2`, employeeRecordSeed);
  const [stored, setRows] = usePersistentState(`atlas-record-rows-${employee.id}-v3`, seedRecordRows);
  const rows = { ...seedRecordRows, ...stored };
  const sections = employeeRecordDefinitions.map((definition, index) => <RecordSection key={definition.key} definition={definition} rows={rows[definition.key] || []} setRows={next => setRows(previous => ({ ...previous, [definition.key]: next }))} notify={notify} initiallyOpen={index < 3} />);
  // A record saved before Multi-Currency existed starts with Philippine Peso.
  // Earlier saves kept the name only ("Philippine Peso"); they are shown as "Philippine Peso (PHP)".
  const labels = activeCurrencies().map(currencyLabel);
  const record = 'multiCurrency' in base ? { ...base, multiCurrency: (base.multiCurrency || []).map(item => labels.find(entry => entry.startsWith(`${item} (`)) || item) } : { ...base, multiCurrency: [PHP_LABEL] };
  const requireCurrency = value => { if ((value.multiCurrency || []).length) return true; notify({ type: 'error', message: 'Multi-Currency is required.' }); return false; };
  const tenure = (() => { if (!record.dateHired) return ''; const hired = new Date(`${String(record.dateHired).slice(0, 10)}T00:00:00`); if (Number.isNaN(hired.getTime())) return ''; const months = Math.max(0, (new Date().getFullYear() - hired.getFullYear()) * 12 + new Date().getMonth() - hired.getMonth()); return `${Math.floor(months / 12)} yr ${months % 12} mo`; })();
  const employment = { ...record, jobTenure: tenure };
  // Hold End Date is required only once the employee is on hold.
  const employmentShown = record.dateHold ? employmentFields : employmentFields.map(field => field[0] === 'holdEndDate' ? [field[0], field[1], field[2], field[3], { required: false }] : field);
  const cards = <>
    <BaseForm title="Work Assignment" fields={workAssignmentFields} value={record} setValue={setBase} notify={notify} />
    <BaseForm title="Payroll and Timekeeping Setup" fields={setupFields} value={record} setValue={setBase} notify={notify} />
  </>;
  return <BaseForm title="Employment Information" fields={employmentShown} value={employment} setValue={setBase} notify={notify} onValidate={requireCurrency} sections={<div className="record-data-stack">{cards}{sections}</div>} />;
}

const benefitDefinitions = [
  { key: 'overview', title: 'Benefits Overview', singular: 'Benefit', columns: [['name', 'Benefit Name'], ['amount', 'Benefit Amount'], ['startDate', 'Benefit Start Date'], ['endDate', 'Benefit End Date']], fields: [['name', 'Benefit Name'], ['amount', 'Benefit Amount', 'number'], ['startDate', 'Benefit Start Date', 'date'], ['endDate', 'Benefit End Date', 'date']] },
  { key: 'history', title: 'Benefits History', viewOnly: true, columns: [['year', 'Applicable Year'], ['dateCreated', 'Date Credited'], ['creditAmount', 'Credit Amount'], ['approvedAmount', 'Total Approved Amount'], ['remainingBalance', 'Total Remaining Balance']], fields: [['year', 'Applicable Year', 'number'], ['dateCreated', 'Date Credited', 'date'], ['creditAmount', 'Credit Amount', 'number'], ['approvedAmount', 'Total Approved Amount', 'number'], ['remainingBalance', 'Total Remaining Balance', 'number']] },
];
benefitDefinitions.splice(1, 0, { key: 'dependents', title: 'Dependents Details', singular: 'Dependent', columns: [['firstName', 'First Name'], ['lastName', 'Last Name'], ['gender', 'Gender'], ['birthdate', 'Birthdate'], ['relationship', 'Relationship']], fields: [['firstName', 'First Name', 'text', [], { required: true }], ['middleName', 'Middle Name', 'text', [], { required: true }], ['lastName', 'Last Name', 'text', [], { required: true }], ['suffix', 'Suffix', 'text', [], { required: true }], ['gender', 'Gender', 'select', ref('gender', ['Male', 'Female']), { required: true }], ['birthdate', 'Birthdate', 'date', [], { required: true }], ['relationship', 'Relationship', 'select', ref('relationships', ['Spouse', 'Child', 'Parent']), { required: true }]] });
const seedBenefits = { dependents: [], overview: [{ id: 1, name: 'Medical Allowance', amount: '35000', startDate: '2026-01-01', endDate: '2026-12-31' }], history: [{ id: 1, year: '2026', dateCreated: '2026-11-01', creditAmount: '2000', approvedAmount: '1000', remainingBalance: '1000' }] };
export function Benefits({ employee, notify }) { const [rows, setRows] = usePersistentState(`atlas-benefits-${employee.id}-v2`, seedBenefits); return <div className="profile-module record-data-stack">{benefitDefinitions.map(definition => <RecordSection key={definition.key} definition={definition} rows={rows[definition.key] || []} setRows={next => setRows(previous => ({ ...previous, [definition.key]: next }))} notify={notify} />)}</div>; }

// Atlas Time Off Overview: credits, unit and dates are entered; the as-of-today figures are worked out from the requests.
const timeOffDefinitions = [
  { key: 'overview', title: 'Time Off Overview', singular: 'Time Off', columns: [['credits', 'Time Off Credits'], ['unit', 'Unit'], ['startDate', 'Start Date'], ['endDate', 'End Date'], ['balance', 'Balance as of Today'], ['approved', 'Approved as of Today'], ['forApproval', 'For Approval as of Today'], ['forfeited', 'Forfeited as of Today']], fields: [['credits', 'Time Off Credits', 'number', [], { required: true }], ['unit', 'Unit', 'select', ['Hours', 'Days'], { required: true }], ['startDate', 'Start Date', 'date', [], { required: false }], ['endDate', 'End Date', 'date', [], { required: false }], ['approved', 'Approved as of Today', 'number', [], { readOnly: true }], ['forApproval', 'For Approval as of Today', 'number', [], { readOnly: true }], ['forfeited', 'Forfeited as of Today', 'number', [], { readOnly: true }]] },
];
const seedTimeOff = { overview: [{ id: 1, credits: '40', unit: 'Hours', startDate: '2026-01-01', endDate: '2026-12-31', approved: '16', forApproval: '4', forfeited: '0' }] };
const withTimeOffBalance = rows => rows.map(row => ({ ...row, balance: String(Math.max(0, Number(row.credits || 0) - Number(row.approved || 0) - Number(row.forApproval || 0) - Number(row.forfeited || 0))) }));
export function TimeOff({ employee, notify }) { const [rows, setRows] = usePersistentState(`atlas-timeoff-${employee.id}-v4`, seedTimeOff); return <div className="profile-module record-data-stack">{timeOffDefinitions.map(definition => <RecordSection key={definition.key} definition={definition} rows={withTimeOffBalance(rows[definition.key] || [])} setRows={next => setRows(previous => ({ ...previous, [definition.key]: next.map(({ balance, ...row }) => row) }))} notify={notify} />)}</div>; }

const addressParts = (prefix, label) => [[`${prefix}Block`, `${label}: Block/Lot/Phase/Floor/House #`, 'text', [], { configLabel: label }], [`${prefix}Building`, `${label}: Building/Apartment`, 'text', [], { configLabel: label, required: false }], [`${prefix}Subdivision`, `${label}: Subdivision/Village`, 'text', [], { configLabel: label, required: false }], [`${prefix}Street`, `${label}: Street`, 'text', [], { configLabel: label }], [`${prefix}Country`, `${label}: Country`, 'select', ['Philippines', 'Singapore', 'United States'], { configLabel: label }], [`${prefix}Region`, `${label}: Region`, 'select', ['NCR', 'Region III', 'Region IV-A', 'Region VII', 'Region XI'], { configLabel: label }], [`${prefix}Province`, `${label}: Province`, 'select', ['Metro Manila', 'Bulacan', 'Cavite', 'Cebu', 'Davao del Sur'], { configLabel: label }], [`${prefix}City`, `${label}: City/Municipality`, 'select', ['Makati City', 'Manila', 'Quezon City', 'Taguig City', 'Cebu City', 'Davao City'], { configLabel: label }], [`${prefix}Barangay`, `${label}: Barangay`, 'text', [], { configLabel: label }], [`${prefix}Zip`, `${label}: Zip Code`, 'text', [], { configLabel: label, maxLength: 6 }]];
const contactFields = [
  ...addressParts('present', 'Present Home Address'), ...addressParts('permanent', 'Permanent Home Address'), ['foreignAddress', 'Foreign Home Address', 'textarea', [], { configLabel: 'Foreign Address' }],
  ['telephone', 'Personal Tel No. 1', 'text', [], { configLabel: 'Home Tel. No.' }], ['telephone2', 'Personal Tel No. 2', 'text', [], { configLabel: 'Home Tel. No.', required: false }], ['mobile', 'Personal Mobile No.'], ['alternateMobile', 'Alternative Mobile No.'],
  ['email', 'Primary Email Address / Username', 'email', [], { configLabel: 'Primary Email Address/Username' }], ['alternateEmail', 'Alternative Personal Email Address', 'email'], ['companyEmail', 'Company Email Address', 'email'],
  ['workPhone', 'Work Phone 1', 'text', [], { configLabel: 'Work/Company Phone No.' }], ['workPhoneExt', 'Ext. 1', 'text', [], { configLabel: 'Extension Number' }], ['workPhone2', 'Work Phone 2', 'text', [], { configLabel: 'Work/Company Phone No.', required: false }], ['workPhone2Ext', 'Ext. 2', 'text', [], { configLabel: 'Extension Number', required: false }],
];
const contactSeed = { presentBlock: 'Unit 12B', presentStreet: 'Ayala Avenue', presentCountry: 'Philippines', presentRegion: 'NCR', presentProvince: 'Metro Manila', presentCity: 'Makati City', presentBarangay: 'San Lorenzo', presentZip: '1223', permanentBlock: '45', permanentStreet: 'Taft Avenue', permanentCountry: 'Philippines', permanentRegion: 'NCR', permanentProvince: 'Metro Manila', permanentCity: 'Manila', permanentBarangay: 'Malate', permanentZip: '1004', foreignAddress: '', workPhoneExt: '101', telephone: '+63 2 8000 0000', mobile: '+63 917 000 0000', alternateMobile: '+63 918 000 0000', email: 'john.doe@email.com', alternateEmail: 'jdoe@email.com', workPhone: '+63 2 8123 4567', companyEmail: 'john.doe@abccompany.ph' };
const emergencyDefinition = { key: 'emergency', title: 'Emergency Contact', columns: [['name', 'Emergency Contact Person'], ['relationship', 'Relationship'], ['mobile', 'Mobile Number'], ['address', 'Address']], fields: [['name', 'Emergency Contact Person', 'text', [], { required: true }], ['relationship', 'Relationship', 'select', ref('relationships', ['Spouse', 'Parent', 'Sibling', 'Friend']), { required: false }], ['mobile', 'Personal Mobile No.', 'text', [], { required: false, configLabel: 'Mobile Number' }], ['address', 'Address', 'text', [], { required: false }]] };
export function Contacts({ employee, notify }) { const [base, setBase] = usePersistentState(`atlas-contact-${employee.id}-v2`, contactSeed); const [rows, setRows] = usePersistentState(`atlas-emergency-${employee.id}-v2`, [{ id: 1, name: 'Rachel Doe', relationship: 'Mother', mobile: '+63 900 000 0000', address: 'Manila, Philippines' }]); return <BaseForm title="Contacts" configSection="Contact Information" fields={contactFields} value={base} setValue={setBase} notify={notify} sections={<div className="record-data-stack"><RecordSection definition={emergencyDefinition} rows={rows} setRows={setRows} notify={notify} /></div>} />; }

const accountDefinition = { title: 'Account Settings Information', singular: 'Account Settings Information', columns: [['username', 'Username'], ['locked', 'Account is Locked'], ['status', 'Status of Access'], ['ssoStatus', 'Single Sign-on Status'], ['ssoUsername', 'Single Sign-on Username'], ['lastReset', 'Last Reset']], fields: [['username', 'Username', 'text', [], { required: true }], ['locked', 'Account is Locked', 'select', ['Yes', 'No'], { required: true }], ['status', 'Status of Access', 'select', ['Enabled', 'Disabled'], { required: true }], ['ssoStatus', 'Single Sign-on Status', 'select', ['Enabled', 'Disabled'], { required: true }], ['ssoUsername', 'Single Sign-on Username', 'text', [], { required: false }]] };
const seedAccounts = Array.from({ length: 10 }, (_, index) => ({ id: index + 1, username: ['EACarter', 'LBJohnson', 'SCBennett', 'ODSmith', 'NEBrown', 'AFDavis', 'JGWilson', 'MHAnderson', 'LIMoore', 'EJMillar'][index], password: '************', locked: index % 3 === 0 ? 'Yes' : 'No', status: index % 4 === 1 ? 'Disabled' : 'Enabled', ssoStatus: index % 5 === 4 ? 'Disabled' : 'Enabled', ssoUsername: `sso-${index + 1}`, lastReset: index % 2 ? '2026-10-15' : '' }));
export function AccountSettings({ notify }) {
  const [rows, setRows] = usePersistentState('atlas-account-settings-v2', seedAccounts); const [query, setQuery] = useState(''); const [editing, setEditing] = useState(undefined); const [deleting, setDeleting] = useState(null);
  const [filter, setFilter] = useState(EMPTY_ACCOUNT_FILTER); const [filterOpen, setFilterOpen] = useState(false);
  const filtered = rows.filter(row => `${row.username} ${row.status} ${row.ssoStatus}`.toLowerCase().includes(query.toLowerCase()) && matchesAccountFilter(row, filter));
  const save = draft => { if (draft.id) setRows(rows.map(row => row.id === draft.id ? draft : row)); else setRows([{ ...draft, id: Date.now() }, ...rows]); setEditing(undefined); notify({ type: 'success', message: `Account ${draft.id ? 'updated' : 'added'} successfully.` }); };
  return <section className="employee-directory account-settings-page"><div className="page-heading"><div><p className="breadcrumb">Core / Employee Masterfile / Account Settings</p><h1>Account Settings Information</h1><p className="page-description">Manage access, lock status and single sign-on credentials for employee accounts.</p></div></div><div className="employee-directory-toolbar"><div className="search-box"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search..." /></div><FilterButton active={accountFilterIsActive(filter)} onClick={() => setFilterOpen(true)} /><div className="toolbar-spacer" /><button className="button primary" onClick={() => setEditing(null)}><Plus /> Add</button><ExportMenu onPick={format => { exportAccounts(rows, format); notify({ type: 'success', message: `Account Settings ${format === 'docx' ? 'Word' : format.toUpperCase()} export downloaded.` }); }} /></div><div className="table-card employee-directory-card"><table><thead><tr>{accountDefinition.columns.map(([, label]) => <th key={label}>{label}</th>)}<th>Action</th></tr></thead><tbody>{filtered.map(row => <tr key={row.id}>{accountDefinition.columns.map(([key]) => <td key={key}>{key === 'status' || key === 'ssoStatus' ? <span className={`status-pill ${String(row[key]).toLowerCase()}`}>{row[key]}</span> : row[key]}</td>)}<td><div className="row-actions always"><button onClick={() => setEditing(row)} aria-label="Edit"><PencilSimple /></button><button onClick={() => setDeleting(row)} aria-label="Delete"><Trash /></button>{row.locked === 'Yes' && <button className="button secondary" onClick={() => { setRows(rows.map(item => item.id === row.id ? { ...item, locked: 'No' } : item)); notify({ type: 'success', message: `${row.username} unlocked.` }); }}>Unlock</button>}<button className="button secondary" onClick={() => { setRows(rows.map(item => item.id === row.id ? { ...item, lastReset: new Date().toISOString().slice(0, 10) } : item)); notify({ type: 'success', message: `Password reset link sent to ${row.username}.` }); }}>Reset Password</button></div></td></tr>)}</tbody></table></div><div className="pagination"><span>Displaying <strong>{filtered.length}</strong> accounts</span><div><button disabled>«</button><strong>1</strong><span>of 1</span><button disabled>»</button></div></div>{filterOpen && <AccountFilterModal applied={filter} onApply={next => { setFilter(next); setFilterOpen(false); }} onClose={() => setFilterOpen(false)} />}{editing !== undefined && <RecordModal definition={accountDefinition} record={editing || null} onClose={() => setEditing(undefined)} onSave={save} />}{deleting && <DeleteModal label={deleting.username} onClose={() => setDeleting(null)} onDelete={() => { setRows(rows.filter(row => row.id !== deleting.id)); setDeleting(null); notify({ type: 'success', message: 'Account deleted.' }); }} />}</section>;
}

/* Leaves, Documents and Custom Fields tabs, and Masterfile Configuration, as in Atlas Core. */

const leaveDefinitions = [
  { key: 'overview', title: 'Leaves Overview', singular: 'Leave Information', columns: [['leaveType', 'Leave Type'], ['credit', 'Credit'], ['opening', 'Opening Balance'], ['approved', 'Approved Leave'], ['forApproval', 'Leave for Approval'], ['converted', 'Leave Converted'], ['forfeited', 'Forfeited Leave'], ['balance', 'Leave Balance as of Today']], fields: [['leaveType', 'Leave Type', 'select', ref('leave-type', ['Vacation Leave', 'Sick Leave', 'Emergency Leave', 'Maternity Leave', 'Paternity Leave', 'Solo Parent Leave', 'Bereavement Leave']), { required: true }], ['credit', 'Credit', 'number', [], { required: false }], ['opening', 'Opening Balance', 'number', [], { required: false }], ['approved', 'Approved Leave', 'number', [], { required: false }], ['forApproval', 'Leave for Approval', 'number', [], { required: false }], ['converted', 'Leave Converted', 'number', [], { required: true }], ['forfeited', 'Forfeited Leave', 'number', [], { required: false }], ['balance', 'Leave Balance as of Today', 'number', [], { required: false }]] },
  { key: 'history', title: 'Leaves History', singular: 'Leave Applicable Year', columns: [['year', 'Applicable Year'], ['approved', 'Approved Leave'], ['converted', 'Leave Converted'], ['forfeited', 'Forfeited Leave']], fields: [['year', 'Applicable Year', 'select', ['2024', '2025', '2026'], { required: false }], ['approved', 'Approved Leave for the Applicable Year', 'number', [], { required: false }], ['converted', 'Leave converted for the Applicable Year', 'number', [], { required: false }], ['forfeited', 'Forfeited leave for the Applicable Year', 'number', [], { required: false }]] },
];
const seedLeaves = {
  overview: [
    { id: 1, leaveType: 'Vacation Leave', opening: '5', credit: '15', approved: '8', forApproval: '1', converted: '0', forfeited: '0', balance: '11' },
    { id: 2, leaveType: 'Sick Leave', opening: '3', credit: '15', approved: '4', forApproval: '0', converted: '5', forfeited: '0', balance: '9' },
  ],
  history: [{ id: 1, year: '2025', approved: '18', converted: '5', forfeited: '2' }],
};
export function Leaves({ employee, notify }) { const [rows, setRows] = usePersistentState(`atlas-leaves-${employee.id}-v1`, seedLeaves); return <div className="profile-module record-data-stack">{leaveDefinitions.map(definition => <RecordSection key={definition.key} definition={definition} rows={rows[definition.key]} setRows={next => setRows(previous => ({ ...previous, [definition.key]: next }))} notify={notify} />)}</div>; }

const MAX_DOCUMENT_MB = 5;
const fileSizeLabel = bytes => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(2)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const seedDocuments = [
  { id: 1, title: 'Certificate of Employment', fileName: 'COE_2025.pdf', fileType: 'PDF', fileSize: '182 KB', uploadedBy: 'Client Admin', dateUploaded: '2025-11-03', dateCreated: '2025-11-03' },
  { id: 2, title: 'Signed Employment Contract', fileName: 'Contract_JDoe.docx', fileType: 'DOCX', fileSize: '96 KB', uploadedBy: 'Client Admin', dateUploaded: '2024-02-01', dateCreated: '2024-02-01' },
];
export function Documents({ employee, notify }) {
  const [rows, setRows] = usePersistentState(`atlas-employee-documents-${employee.id}-v1`, seedDocuments);
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState(undefined);
  const [deleting, setDeleting] = useState(null);
  const [docFilter, setDocFilter] = useState({}); const [docFilterOpen, setDocFilterOpen] = useState(false);
  const DOC_FILTERS = [['title', 'Title'], ['fileName', 'File Name'], ['fileType', 'Type'], ['dateCreated', 'Date Created', 'date'], ['dateUploaded', 'Date Uploaded', 'date'], ['uploadedBy', 'Uploaded By']];
  const filtered = rows.filter(row => `${row.title} ${row.fileName} ${row.fileType}`.toLowerCase().includes(query.toLowerCase()) && DOC_FILTERS.every(([key]) => !docFilter[key] || String(row[key] || '').toLowerCase().includes(String(docFilter[key]).toLowerCase())));
  const save = event => {
    event.preventDefault();
    const draft = editing;
    if (!draft.title?.trim()) return notify({ type: 'error', message: 'Document Title is required.' });
    if (!draft.fileName) return notify({ type: 'error', message: 'Upload a file for this document.' });
    const today = new Date().toISOString().slice(0, 10);
    if (draft.id) setRows(rows.map(row => row.id === draft.id ? { ...draft, title: draft.title.trim() } : row));
    else setRows([{ ...draft, title: draft.title.trim(), id: Date.now(), uploadedBy: 'Client Admin', dateUploaded: today, dateCreated: today }, ...rows]);
    setEditing(undefined);
    notify({ type: 'success', message: `Document ${draft.id ? 'updated' : 'uploaded'} successfully.` });
  };
  const pickFile = file => {
    if (!file) return;
    if (file.size > MAX_DOCUMENT_MB * 1048576) return notify({ type: 'error', message: `The file is larger than ${MAX_DOCUMENT_MB} MB.` });
    setEditing(previous => ({ ...previous, fileName: file.name, fileType: (file.name.split('.').pop() || '').toUpperCase(), fileSize: fileSizeLabel(file.size), dateUploaded: new Date().toISOString().slice(0, 10) }));
  };
  return <div className="profile-module record-data-stack">
    <section className="employee-data-section compact-record-section">
      <div className="employee-section-heading"><span>Documents</span></div>
      <div className="employee-section-body">
        <div className="employee-directory-toolbar"><div className="search-box"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search document title or file name..." /><MagnifyingGlass /></div><FilterButton active={Object.values(docFilter).some(Boolean)} onClick={() => setDocFilterOpen(true)} /><div className="toolbar-spacer" /><button className="button primary" onClick={() => setEditing({ title: '' })}><UploadSimple /> Upload Document</button></div>
        <div className="employee-table-wrap"><table className="employee-table"><thead><tr><th>Document Title</th><th>File Name</th><th>File Type</th><th>File Size</th><th>Uploaded By</th><th>Date Uploaded</th><th>Date Created</th><th>Action</th></tr></thead><tbody>{filtered.length ? filtered.map(row => <tr key={row.id}><td>{row.title}</td><td>{row.fileName}</td><td>{row.fileType}</td><td>{row.fileSize}</td><td>{row.uploadedBy}</td><td>{row.dateUploaded}</td><td>{row.dateCreated}</td><td><div className="row-actions always"><button onClick={() => setEditing(row)} aria-label="Edit"><PencilSimple /></button><button onClick={() => download(row.fileName, `${row.title}\n(placeholder copy of ${row.fileName})`, 'text/plain')} aria-label="Download"><DownloadSimple /></button><button onClick={() => setDeleting(row)} aria-label="Delete"><Trash /></button></div></td></tr>) : <tr><td colSpan={8}><div className="empty-state compact"><h3>No documents yet</h3><p>Upload the employee documents here.</p></div></td></tr>}</tbody></table></div>
      </div>
    </section>
    {editing !== undefined && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setEditing(undefined); }}>
      <section className="modal employee-entry-modal profile-entry-modal" role="dialog" aria-modal="true" aria-label={`${editing.id ? 'Edit' : 'Upload'} Document`}>
        <header><h2>{editing.id ? 'Edit' : 'Upload'} Document</h2><button className="icon-button" onClick={() => setEditing(undefined)} aria-label="Close"><X /></button></header>
        <form onSubmit={save}><div className="employee-form-grid">
          <label>Document Title <span className="required">*</span><input value={editing.title || ''} onChange={event => setEditing({ ...editing, title: event.target.value })} placeholder="Input Document Title" /></label>
          <label>Upload File <span className="required">*</span><input type="file" accept=".pdf,.doc,.docx,.jpg,.jpeg,.png" onChange={event => pickFile(event.target.files?.[0])} /><small>{editing.fileName ? `Current file: ${editing.fileName} (${editing.fileSize})` : `PDF, Word or image. Maximum file size ${MAX_DOCUMENT_MB} MB.`}</small></label>
        </div><footer className="modal-actions sticky-actions"><button type="button" className="button secondary" onClick={() => setEditing(undefined)}>Cancel</button><button className="button primary">Save</button></footer></form>
      </section>
    </div>}
    {deleting && <DeleteModal label={deleting.title} onClose={() => setDeleting(null)} onDelete={() => { setRows(rows.filter(row => row.id !== deleting.id)); setDeleting(null); notify({ type: 'success', message: 'Document deleted.' }); }} />}
    {docFilterOpen && <SimpleFilterModal fields={DOC_FILTERS} applied={docFilter} onApply={next => { setDocFilter(next); setDocFilterOpen(false); }} onClose={() => setDocFilterOpen(false)} />}
  </div>;
}

/** A small filter dialog: one input per column, matched as "contains". */
function SimpleFilterModal({ fields, applied, onApply, onClose }) {
  const [draft, setDraft] = useState(applied);
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal employee-entry-modal profile-entry-modal" role="dialog" aria-modal="true" aria-label="Filter">
      <header><h2>Filter</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header>
      <div className="employee-form-grid">{fields.map(([key, label, type]) => <label key={key}>{label}<input type={type || 'text'} value={draft[key] || ''} onChange={event => setDraft({ ...draft, [key]: event.target.value })} placeholder={`Input ${label.toLowerCase()}`} /></label>)}</div>
      <footer className="modal-actions sticky-actions"><button type="button" className="button secondary" onClick={() => { setDraft({}); onApply({}); }}>Clear</button><button type="button" className="button primary" onClick={() => onApply(draft)}>Apply Filter</button></footer>
    </section>
  </div>;
}

/** Field names come from Reference Table ▸ Specific ▸ Custom Fields. */
export function CustomFields({ employee, notify, fieldNames = [] }) {
  const definition = { key: 'customFields', title: 'Custom Fields', singular: 'Custom Field', columns: [['fieldName', 'Field Name'], ['fieldValue', 'Field Value']], fields: [['fieldName', 'Field Name', 'select', fieldNames, { required: true }], ['fieldValue', 'Field Value', 'text', [], { required: false }]] };
  const [fieldFilter, setFieldFilter] = useState({}); const [fieldFilterOpen, setFieldFilterOpen] = useState(false);
  const [rows, setRows] = usePersistentState(`atlas-custom-fields-${employee.id}-v1`, [{ id: 1, fieldName: fieldNames[0] || 'T-Shirt Size', fieldValue: 'L', dateCreated: '2026-01-15' }]);
  const setDated = next => {
    const today = new Date().toISOString().slice(0, 10);
    const names = next.map(row => row.fieldName);
    if (names.some((name, index) => names.indexOf(name) !== index)) return notify({ type: 'error', message: 'Each custom field can be set once per employee. Edit the existing value instead.' });
    setRows(next.map(row => row.dateCreated ? row : { ...row, dateCreated: today }));
  };
  const shown = rows.filter(row => [['fieldName'], ['fieldValue']].every(([key]) => !fieldFilter[key] || String(row[key] || '').toLowerCase().includes(String(fieldFilter[key]).toLowerCase())));
  return <div className="profile-module record-data-stack">
    <div className="employee-directory-toolbar"><FilterButton active={Object.values(fieldFilter).some(Boolean)} onClick={() => setFieldFilterOpen(true)} /></div>
    <RecordSection definition={definition} rows={shown} setRows={next => setDated([...rows.filter(row => !shown.includes(row)), ...next])} notify={notify} />
    {fieldFilterOpen && <SimpleFilterModal fields={[['fieldName', 'Field Name'], ['fieldValue', 'Field Value']]} applied={fieldFilter} onApply={next => { setFieldFilter(next); setFieldFilterOpen(false); }} onClose={() => setFieldFilterOpen(false)} />}
  </div>;
}

export function MasterfileConfiguration({ notify, definitions }) {
  const [rows, setRows] = usePersistentState('atlas-masterfile-configuration-v1', definitions.map((row, index) => ({ id: index + 1, ...row })));
  const [draft, setDraft] = useState(rows);
  const [tab, setTab] = useState('personal');
  const [query, setQuery] = useState('');
  useEffect(() => setDraft(rows), [rows]);
  const sections = [...new Set(draft.filter(row => row.tab === tab).map(row => row.section))];
  const matches = row => `${row.section} ${row.field}`.toLowerCase().includes(query.toLowerCase());
  const change = (id, patch) => setDraft(previous => previous.map(row => row.id === id ? { ...row, ...patch } : row));
  const dirty = JSON.stringify(draft) !== JSON.stringify(rows);
  const save = () => { setRows(draft); notify({ type: 'success', message: 'Employee Masterfile Configuration saved.' }); };
  return <section className="employee-directory masterfile-configuration-page">
    <div className="page-heading"><div><p className="breadcrumb">Core / Employee Masterfile / Masterfile Configuration</p><h1>Employee Masterfile Configuration</h1><p className="page-description">Choose which employee fields are required and which the employee may edit in self-service.</p></div></div>
    <nav className="employee-tabs">{[['personal', 'Personal Details'], ['record', 'Employee Record'], ['contacts', 'Contacts']].map(([key, label]) => <button key={key} className={key === tab ? 'active' : ''} onClick={() => setTab(key)}>{label}</button>)}</nav>
    <div className="employee-directory-toolbar"><div className="search-box"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search section or form name..." /><MagnifyingGlass /></div><div className="toolbar-spacer" /><button className="button secondary" disabled={!dirty} onClick={() => setDraft(rows)}>Cancel</button><button className="button primary" disabled={!dirty} onClick={save}>Save</button></div>
    <div className="record-data-stack">{sections.map(section => {
      const fields = draft.filter(row => row.tab === tab && row.section === section && matches(row));
      if (!fields.length) return null;
      return <section key={section} className="employee-data-section compact-record-section">
        <div className="employee-section-heading"><span>{section}</span></div>
        <div className="employee-section-body"><div className="employee-table-wrap"><table className="employee-table"><thead><tr><th>Form Name</th><th style={{ width: 200 }}>Requirement</th><th style={{ width: 220 }}>Editable by Employee?</th></tr></thead><tbody>{fields.map(row => <tr key={row.id}><td>{row.field}</td><td><select value={row.required ? 'Required' : 'Optional'} onChange={event => change(row.id, { required: event.target.value === 'Required' })}><option>Optional</option><option>Required</option></select></td><td><input type="checkbox" checked={row.editable} onChange={event => change(row.id, { editable: event.target.checked })} aria-label={`${row.field} editable by employee`} /></td></tr>)}</tbody></table></div></div>
      </section>;
    })}</div>
  </section>;
}

/**
 * Settings ▸ Session Timeout and Settings ▸ Employee Carry-Over, as in Atlas
 * (added there Oct and Nov 2026). Both are P&A-wide settings, saved once for
 * every company. Neither is read by payroll.
 */
import { useState } from 'react';
import { appendAuditEvent } from '../companyRepository';
import { useRole } from '../RoleContext';
import { AtlasPage, readScoped, writeScoped } from './AtlasTable.jsx';

export const SESSION_TIMEOUT_KEY = 'atlas-settings-session-timeout-v1';
export const CARRY_OVER_KEY = 'atlas-settings-employee-carry-over-v1';

const FILE_TRANSFER_RULES = [
  'Pause the idle timer and warning countdown while an upload or download is actively running.',
  'Restart the configured idle timer after completion, failure, or cancellation.',
  'Support multiple simultaneous transfers; resume only after all finish.',
];

export function SessionTimeoutScreen({ onBack, notify }) {
  const { actor } = useRole();
  const [values, setValues] = useState(() => ({ idleMinutes: '30', warningSeconds: '60', ...readScoped(SESSION_TIMEOUT_KEY, {}, 'global') }));
  const save = () => {
    const idle = Number(values.idleMinutes); const warning = Number(values.warningSeconds);
    if (!Number.isInteger(idle) || idle < 1) return notify({ type: 'error', message: 'Idle Time (minutes) must be a whole number of at least 1.' });
    if (!Number.isInteger(warning) || warning < 1) return notify({ type: 'error', message: 'Warning Countdown (seconds) must be a whole number of at least 1.' });
    if (warning >= idle * 60) return notify({ type: 'error', message: 'The Warning Countdown must be shorter than the Idle Time.' });
    writeScoped(SESSION_TIMEOUT_KEY, values, 'global');
    appendAuditEvent({ companyId: 'global', actor, action: 'SessionTimeoutSaved', entityType: 'Session Timeout', entityId: 'global', summary: `Idle ${idle} min, warning ${warning} s.` });
    return notify({ type: 'success', message: 'Session timeout saved.' });
  };
  return <AtlasPage title="Session Timeout" breadcrumb="Settings / Session Timeout" onBack={onBack} notify={notify} companyId="global">
    <section className="profile-form-card atlas-settings-card">
      <h2>Session Timeout</h2>
      <div className="canonical-form-grid">
        <label><span>Idle Time (minutes)<span className="required">*</span></span><input type="number" min="1" step="1" value={values.idleMinutes} onChange={event => setValues({ ...values, idleMinutes: event.target.value })} /></label>
        <label><span>Warning Countdown (seconds)<span className="required">*</span></span><input type="number" min="1" step="1" value={values.warningSeconds} onChange={event => setValues({ ...values, warningSeconds: event.target.value })} /></label>
      </div>
      <h3>File-transfer exemption</h3>
      <ul className="page-description">{FILE_TRANSFER_RULES.map(rule => <li key={rule}>{rule}</li>)}</ul>
      <div className="module-save-row"><button type="button" className="button primary" onClick={save}>Save</button></div>
    </section>
  </AtlasPage>;
}

/** The fields Atlas can carry from a verified earlier record to a rehire, by category. */
export const CARRY_OVER_FIELDS = [
  ['Personal Details', [['firstName', 'First Name'], ['middleName', 'Middle Name'], ['lastName', 'Last Name'], ['suffix', 'Suffix'], ['birthDate', 'Birthdate'], ['sex', 'Gender'], ['civilStatus', 'Civil Status'], ['nationality', 'Nationality'], ['profilePicture', 'Profile Picture']]],
  ['Contacts', [['primaryEmail', 'Primary Email Address / Username'], ['mobile', 'Mobile Number'], ['homeAddress', 'Present Address'], ['permanentAddress', 'Permanent Address']]],
  ['Emergency Contact', [['emergencyName', 'Emergency Contact Person'], ['emergencyRelationship', 'Relationship'], ['emergencyMobile', 'Emergency Contact Number']]],
  ['Government Information', [['tin', 'BIR TIN'], ['sss', 'SSS Number'], ['philHealth', 'PhilHealth Number'], ['hdmf', 'HDMF Number'], ['passport', 'Passport']]],
  ['Bank Information', [['bankName', 'Bank Name'], ['bankAccountName', 'Account Name'], ['bankAccountNumber', 'Account Number']]],
  ['Records', [['education', 'Education Background'], ['employmentHistory', 'Employment Record'], ['certifications', 'Certifications'], ['professionalOrganizations', 'Professional Organizations'], ['supportingDocuments', 'Supporting Documents']]],
];
const ALWAYS_NEW = ['Employee Code', 'Hire Date', 'Employment Status', 'Work Assignment', 'Payroll setup'];

export function EmployeeCarryOverScreen({ onBack, notify }) {
  const { actor } = useRole();
  const [selected, setSelected] = useState(() => new Set(readScoped(CARRY_OVER_KEY, { fields: ['firstName', 'middleName', 'lastName', 'birthDate', 'tin', 'sss', 'philHealth', 'hdmf'] }, 'global').fields));
  const [open, setOpen] = useState(CARRY_OVER_FIELDS[0][0]);
  const toggle = key => setSelected(previous => { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const save = () => {
    const has = key => selected.has(key);
    if ((has('emergencyName') || has('emergencyMobile')) && !has('emergencyRelationship')) return notify({ type: 'error', message: 'Select the emergency contact Relationship when carrying emergency contact details.' });
    if ((has('bankName') || has('bankAccountName') || has('bankAccountNumber')) && !(has('bankName') && has('bankAccountNumber'))) return notify({ type: 'error', message: 'Select both Bank Name and Account Number in carry-over settings when carrying bank details.' });
    writeScoped(CARRY_OVER_KEY, { fields: [...selected] }, 'global');
    appendAuditEvent({ companyId: 'global', actor, action: 'EmployeeCarryOverSaved', entityType: 'Employee Carry-Over', entityId: 'global', summary: `${selected.size} carry-over field(s) selected.` });
    return notify({ type: 'success', message: 'Employee carry-over settings saved.' });
  };
  const labelOf = key => CARRY_OVER_FIELDS.flatMap(([, fields]) => fields).find(([fieldKey]) => fieldKey === key)?.[1] || key;
  return <AtlasPage title="Employee Carry Over Config" breadcrumb="Settings / Employee Carry-Over" onBack={onBack} notify={notify} companyId="global" description="What a verified rehire brings over from the employee's earlier record.">
    <div className="atlas-ci-layout">
      <section className="profile-form-card atlas-settings-card">
        <h2>Carry-over Fields</h2>
        {CARRY_OVER_FIELDS.map(([category, fields]) => <div key={category}>
          <button type="button" className="atlas-link-row" onClick={() => setOpen(open === category ? '' : category)}><span>{category}</span><small>{fields.filter(([key]) => selected.has(key)).length} selected</small></button>
          {open === category && <div className="canonical-form-grid">{fields.map(([key, label]) => <label key={key} className="atlas-check"><input type="checkbox" checked={selected.has(key)} onChange={() => toggle(key)} /> {label}</label>)}</div>}
        </div>)}
        <div className="module-save-row"><button type="button" className="button primary" onClick={save}>Save</button></div>
      </section>
      <aside className="atlas-ci-progress">
        <h2>Review Scope</h2><p>{selected.size} selected</p>
        {selected.size ? <ul>{[...selected].map(key => <li key={key}>{labelOf(key)}</li>)}</ul> : <p className="page-description">No fields selected.</p>}
        <h3>Always configured for the new employment</h3>
        <ul>{ALWAYS_NEW.map(item => <li key={item}>{item}</li>)}</ul>
      </aside>
    </div>
  </AtlasPage>;
}

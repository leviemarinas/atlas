/**
 * User menu ▸ My Profile, the two Atlas pages the mock-up lacked: Approval
 * Delegations (hand your approvals to someone for a date range) and Security
 * (set up the authenticator app). Opened from the name in the top bar.
 * Payroll approvals do not read delegations.
 */
import { useState } from 'react';
import { appendAuditEvent, readActiveCompanyId } from '../companyRepository';
import { useRole } from '../RoleContext';
import { AtlasTable, readScoped, writeScoped } from './AtlasTable.jsx';
import { todayIso } from './dates.js';

const DELEGATES = ['John Collins Doe', 'Ethan Collins', 'Sophia Ramirez', 'Liam Johnson', 'Olivia Bennett', 'Noah Carter'];
const MODULES = ['All', 'Leave', 'Work and Shift', 'Expense', 'Time', 'Employee Requests', 'Loan Management'];

export const approvalDelegations = {
  title: 'Approval Delegations', singular: 'Approval Delegation', storageKey: 'atlas-core-approval-delegations-v1',
  columns: [{ key: 'delegate', label: 'Delegate' }, { key: 'startDate', label: 'Start date', type: 'date' }, { key: 'endDate', label: 'End date', type: 'date' }, { key: 'module', label: 'Module' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'reason', label: 'Reason' }],
  fields: [
    { key: 'delegate', label: 'Delegate', type: 'select', required: true, options: DELEGATES },
    { key: 'startDate', label: 'Start date', type: 'date', required: true, default: todayIso() },
    { key: 'endDate', label: 'End date', type: 'date', required: true },
    { key: 'module', label: 'Module', type: 'select', required: true, options: MODULES, default: 'All' },
    { key: 'enabled', label: 'Enabled', type: 'checkbox', checkLabel: 'Enabled', default: true },
    { key: 'reason', label: 'Reason (optional)', type: 'textarea' },
  ],
  filters: ['delegate', 'module'],
  beforeSave: draft => ({ ...draft, status: !draft.enabled ? 'Disabled' : draft.endDate < todayIso() ? 'Expired' : draft.startDate > todayIso() ? 'Scheduled' : 'Active' }),
  validate: draft => draft.endDate < draft.startDate ? 'End date cannot be before Start date.' : '',
  seed: [],
};

const SECRET = 'JBSW Y3DP EHPK 3PXP';

function SecurityTab({ notify, companyId }) {
  const { actor } = useRole();
  const [state, setState] = useState(() => readScoped('atlas-core-user-authenticator-v1', { enabled: false }, companyId));
  const [code, setCode] = useState('');
  const verify = () => {
    if (!/^\d{6}$/.test(code.trim())) return notify({ type: 'error', message: 'Enter the 6-digit code from your authenticator app.' });
    const next = { enabled: true, enabledOn: todayIso() };
    writeScoped('atlas-core-user-authenticator-v1', next, companyId); setState(next); setCode('');
    appendAuditEvent({ companyId, actor, action: 'AuthenticatorEnabled', entityType: 'User Security', entityId: actor, summary: 'Authenticator app set up.' });
    return notify({ type: 'success', message: 'Authenticator app set up.' });
  };
  const remove = () => { const next = { enabled: false }; writeScoped('atlas-core-user-authenticator-v1', next, companyId); setState(next); notify({ type: 'success', message: 'Authenticator app removed.' }); };
  return <section className="profile-form-card atlas-settings-card">
    <h2>Authenticator App</h2>
    {state.enabled
      ? <><p>Your authenticator app is set up (since {state.enabledOn}).</p><div className="module-save-row"><button type="button" className="button secondary" onClick={remove}>Remove</button></div></>
      : <>
        <p className="page-description">Add this setup key to Google or Microsoft Authenticator, then enter the 6-digit code the app shows: <strong>{SECRET}</strong></p>
        <div className="canonical-form-grid"><label><span>Enter Authenticator Code:</span><input value={code} inputMode="numeric" maxLength={6} placeholder="6-digit code" onChange={event => setCode(event.target.value)} /></label></div>
        <div className="module-save-row"><button type="button" className="button primary" onClick={verify}>Verify</button></div>
      </>}
  </section>;
}

export function MyProfileDialog({ onClose }) {
  const companyId = readActiveCompanyId();
  const [tab, setTab] = useState('delegations');
  const [message, setMessage] = useState(null);
  const notify = item => setMessage(item);
  return <div className="modal-backdrop"><section className="modal canonical-modal atlas-dialog wide" role="dialog" aria-label="My Profile" style={{ maxWidth: 960, width: '92vw' }}>
    <header><h2>My Profile</h2><button type="button" className="icon-button" aria-label="Close" onClick={onClose}>×</button></header>
    <div className="modal-body">
      <nav className="employee-tabs atlas-tabs">{[['delegations', 'Approval Delegations'], ['security', 'Security']].map(([key, label]) => <button key={key} type="button" className={key === tab ? 'active' : ''} onClick={() => { setTab(key); setMessage(null); }}>{label}</button>)}</nav>
      {message && <p className={message.type === 'error' ? 'form-error' : 'atlas-confirmation'}>{message.message}</p>}
      {tab === 'delegations' && <AtlasTable definition={approvalDelegations} notify={notify} companyId={companyId} />}
      {tab === 'security' && <SecurityTab notify={notify} companyId={companyId} />}
    </div>
  </section></div>;
}

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Buildings,
  Check,
  ClockCounterClockwise,
  Eye,
  Function,
  Lock,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  Prohibit,
  Trash,
  UploadSimple,
  DownloadSimple,
  X,
} from '@phosphor-icons/react';
import { FormulaEditor, ScopeChip, VersionCompare, appendCompanyHistory, computationCategoryCatalogue, readCompanyReferenceSources } from './ComputationalBasis';
import { PolicyComputations, policyEngines } from './PolicyComputations';
import { ComputationMappingSettings, EarningAssignmentField } from './serviceModules';
import { describeScope } from './applicabilityScope.js';
import { DateInput } from './DateInput.jsx';
import { localDateOf, localToday } from './formulaReplacements.js';
import { FilterControl, applyFilters } from './CbFilter.jsx';
import { formatUsDate } from './textFormat.js';
import { referenceValues } from './ReferenceTables';
import {
  FORMULA_SCOPES,
  appendVersion,
  applicabilityFor,
  companyLabel,
  computationGuards,
  computationScope,
  diffComputation,
  ensureOnboardingBaseline,
  governanceStamps,
  migrateCompanyComputations,
  moveFormulaLinksToAssignments,
  newStandardComputation,
  readApplicability,
  readStandardLibrary,
  setApplicability,
  standardUsageIndex,
  usageOf,
  versionIndex,
  writeStandardLibrary,
} from './computationGovernance';
import { categoryPrefixes } from './computationCatalog';
import { appendAuditEvent, readActiveCompanyId, readCompanies } from './companyRepository';
import { plural } from './textFormat';
import { useRole } from './RoleContext';
import { lockTestCases } from './computationInsights.js';
import { basisOf, periodLabel, versionTimeline } from './formulaVersioning.js';
import { FORMULA_APPROVAL_REQUIRED, REQUEST_KINDS, canMake, publishesDirectly, changeNote, checkDecision, decideRequest, isOpen, lifecycleStatus, openRequestFor, openRequests, personOf, readRequests, submitRequest, withdrawRequest, writeRequests } from './computationApprovals.js';
import './approvals.css';
import { ASSIGNMENT_UPLOAD_COLUMNS, FORMULA_UPLOAD_COLUMNS, amountByCode, linkableAmounts, checkAssignmentUpload, employeeGroupFromText, checkFormulaUpload, placeholderVariable, readCustomVariables, readVariables, unknownTokens, writeCustomVariables } from './formulaVariables.js';
import { VariablesTab, downloadTemplate, returnErrors } from './FormulaVariablesScreens';
import { ImportDialog } from './ImportDialog';
import { readFirstSheet } from './excelRead';
import { evaluateExpression as evaluateFormula } from './computationCatalog';

function AdminModal({ title, onClose, children, className = 'standard-computation-modal' }) {
  return <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><section className={`modal ${className}`} role="dialog" aria-modal="true" aria-label={title}><header><h2>{title}</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header>{children}</section></div>;
}

function DeleteModal({ record, onClose, onDelete }) {
  return <AdminModal title="Delete formula" onClose={onClose}><div className="modal-body"><div className="delete-copy"><div className="delete-icon"><Trash /></div><div><h3>Delete {record.code}?</h3><p>{record.name} will be removed from the central library and will no longer be available to any company. No posted payroll transaction has used it, so nothing historical depends on it.</p></div></div><div className="modal-actions"><button className="button secondary" onClick={onClose}>Cancel</button><button className="button danger" onClick={onDelete}>Delete</button></div></div></AdminModal>;
}

/**
 * Settings › Standard Computation Library › Company assignment (11 Dec 2026).
 *
 * A list of the formulas assigned to at least one company (code, name and the companies), with Add, View, Edit and
 * Delete. Add and Edit open the company table for one formula; nothing is saved until Save. Delete withdraws the
 * formula from every company no payroll transaction uses.
 *
 * Under the Controlled Hybrid approach a company sees and uses only the formulas assigned to it here. A
 * client-specific formula can only ever be assigned to the client it was built for. A company that has already run
 * payroll with the code cannot have it withdrawn or made Inactive — its historical transactions still resolve against it.
 */
function CompanyAssignmentTab({ formulas, focus, companies, usageFor, actor, onChange, notify, canEdit = true }) {
  const [map, setMap] = useState(() => readApplicability());
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState(null); // { code, mode: 'add' | 'edit' | 'view' }
  const [deleting, setDeleting] = useState(null);
  const [uploading, setUploading] = useState(false);
  const assignedTo = code => companies.filter(company => applicabilityFor(code, company.companyId, map).applied);
  // 17 Dec 2026: each company shows with the date the formula is in force from.
  const assignedText = code => assignedTo(code).map(company => { const from = applicabilityFor(code, company.companyId, map).effectivityDate; return `${companyLabel(company)}${from ? ` (from ${formatUsDate(from)})` : ''}`; });
  // Filter (17 Dec 2026): the Filter Table of Earning Configuration.
  const [filters, setFilters] = useState({});
  const scopesOf = code => assignedTo(code).map(company => applicabilityFor(code, company.companyId, map));
  const criteria = [
    { key: 'code', label: 'Formula Code', kind: 'text', get: item => item.code },
    { key: 'replaces', label: 'Replaces Built-in', kind: 'list', options: ['None', ...linkableAmounts().map(item => item.name)], get: item => (item.replaces ? amountByCode(item.replaces)?.name || item.replaces : 'None') },
    { key: 'company', label: 'Company', kind: 'list', options: companies.map(companyLabel), get: item => assignedTo(item.code).map(companyLabel) },
    { key: 'status', label: 'Status in company', kind: 'list', options: ['Active', 'Inactive'], get: item => scopesOf(item.code).map(scope => scope.status || 'Active') },
    { key: 'group', label: 'Employee Group', kind: 'list', options: ['All Employee Group', 'Filtered group'], get: item => scopesOf(item.code).map(scope => (!scope.employeeGroup || describeScope(scope.employeeGroup) === describeScope(employeeGroupFromText('')) ? 'All Employee Group' : 'Filtered group')) },
    { key: 'effectivity', label: 'Effectivity', kind: 'list', options: ['In force today', 'Starts later'], get: item => scopesOf(item.code).map(scope => (scope.effectivityDate && scope.effectivityDate > localToday() ? 'Starts later' : 'In force today')) },
  ];
  const rows = applyFilters(formulas.filter(item => assignedTo(item.code).length)
    .filter(item => `${item.code} ${item.name} ${assignedText(item.code).join(' ')}`.toLowerCase().includes(query.trim().toLowerCase())), criteria, filters);
  const unassigned = formulas.filter(item => !assignedTo(item.code).length);
  const refresh = () => { setMap(readApplicability()); onChange?.(); };
  // The Companies link on a formula row lands here on that formula's assignment.
  useEffect(() => { if (focus?.code) setEditing({ code: focus.code, mode: canEdit ? 'edit' : 'view' }); }, [focus]);

  const remove = record => {
    const used = new Set((usageFor(record.code)?.transactions || []).map(item => item.companyId));
    const kept = assignedTo(record.code).filter(company => used.has(company.companyId));
    assignedTo(record.code).filter(company => !used.has(company.companyId)).forEach(company => setApplicability(record.code, company.companyId, { applied: false }, actor));
    refresh(); setDeleting(null);
    notify(kept.length
      ? { type: 'error', message: `${record.code} was withdrawn where unused. ${kept.map(companyLabel).join(', ')} still ${kept.length === 1 ? 'has' : 'have'} payroll transactions linked to it, so it stays assigned there.` }
      : { type: 'success', message: `${record.code} is no longer assigned to any company.` });
  };

  // Upload (17 Dec 2026): one row per formula and company. Every row is checked first; if one fails nothing is saved.
  const importAssignments = async file => {
    let grid;
    try { grid = await readFirstSheet(file); } catch { const message = 'The file could not be read. Check that it is a valid Excel workbook (.xlsx).'; notify({ type: 'error', message }); return { ok: false, message }; }
    const outcome = checkAssignmentUpload(grid, { formulas, companies });
    if (!outcome.ok) {
      if (outcome.rows?.length) returnErrors(file.name, ASSIGNMENT_UPLOAD_COLUMNS, grid, outcome.rows);
      notify({ type: 'error', message: outcome.message });
      return outcome;
    }
    outcome.rows.forEach(item => setApplicability(item.code, item.companyId, item.patch, actor));
    refresh();
    const message = `${outcome.rows.length} company ${plural(outcome.rows.length, 'assignment')} saved from ${file.name}.`;
    notify({ type: 'success', message });
    return { ok: true, message };
  };
  const sampleCompany = companies[0];

  return <section className="company-assignment-tab">
    <div className="config-toolbar basis-toolbar">
      <div className="search-box"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search formula code, name or company..." aria-label="Search company assignments" /><MagnifyingGlass /></div>
      <FilterControl criteria={criteria} filters={filters} setFilters={setFilters} />
      <div className="toolbar-spacer" />
      {canEdit && <button className="button secondary" onClick={() => setUploading(true)}><UploadSimple /> Upload</button>}
      {canEdit && <button className="button primary" disabled={!unassigned.length} title={unassigned.length ? 'Assign a formula to companies' : 'Every formula is assigned to at least one company'} onClick={() => setEditing({ code: unassigned[0]?.code, mode: 'add' })}><Plus /> Add</button>}
    </div>
    <div className="table-card config-table-card"><table className="config-table"><thead><tr><th>Formula Code</th><th>Formula Name</th><th>Replaces Built-in</th><th>Companies Assigned</th><th>Action</th></tr></thead><tbody>
      {rows.map(item => <tr key={item.code}>
        <td><strong>{item.code}</strong></td>
        <td>{item.name}</td>
        <td>{amountByCode(item.replaces)?.name || '—'}</td>
        <td>{assignedText(item.code).join(', ')}</td>
        <td><div className="row-actions always">
          <button onClick={() => setEditing({ code: item.code, mode: 'view' })} aria-label={`View companies of ${item.code}`}><Eye /></button>
          {canEdit && <button onClick={() => setEditing({ code: item.code, mode: 'edit' })} aria-label={`Edit companies of ${item.code}`}><PencilSimple /></button>}
          {canEdit && <button onClick={() => setDeleting(item)} aria-label={`Delete the company assignment of ${item.code}`}><Trash /></button>}
        </div></td>
      </tr>)}
      {!rows.length && <tr><td colSpan={5} className="empty-cell">{query || Object.keys(filters).length ? 'No assignment matches the search or filter.' : 'No formula is assigned to a company yet.'}</td></tr>}
    </tbody></table></div>
    {editing && <AssignmentModal key={`${editing.mode}:${editing.code}`} mode={editing.mode} code={editing.code} formulas={editing.mode === 'add' ? unassigned : formulas}
      onPick={code => setEditing({ ...editing, code })} companies={companies} usageFor={usageFor} actor={actor} notify={notify}
      onSaved={() => { refresh(); setEditing(null); }} onClose={() => setEditing(null)} />}
    {deleting && <AdminModal title="Delete company assignment" onClose={() => setDeleting(null)}><div className="modal-body"><div className="delete-copy"><div className="delete-icon"><Trash /></div><div><h3>Withdraw {deleting.code} from every company?</h3><p>{deleting.name} is withdrawn from each company no payroll transaction uses. The formula itself stays in the library.</p></div></div></div><div className="modal-actions"><button className="button secondary" onClick={() => setDeleting(null)}>Cancel</button><button className="button danger" onClick={() => remove(deleting)}>Delete</button></div></AdminModal>}
    {uploading && <AdminModal title="Upload company assignment" onClose={() => setUploading(false)}><div className="modal-body">
      <p className="field-hint">Columns: {ASSIGNMENT_UPLOAD_COLUMNS.join(', ')}. One row per formula and company. Employee Group is All Employee Group, or the groups separated by commas (for example Rank and File, Supervisors). Employee Names is optional: employee codes separated by commas. Effectivity Date is mm/dd/yyyy. A row for a formula already assigned to that company replaces its Status, Employee Group and Effectivity Date. Every row is checked first; if one fails nothing is saved and the file comes back with an Errors column.</p>
      <button className="button secondary small" onClick={() => downloadTemplate('company-assignment-template', ASSIGNMENT_UPLOAD_COLUMNS, [formulas[0]?.code || 'BAS-001', sampleCompany?.companyCode || sampleCompany?.companyId || '', 'Active', 'All Employee Group', '', '01/01/2027'])}><DownloadSimple /> Download template</button>
      <ImportDialog historyKey="company-assignment" onImport={importAssignments} onClose={() => setUploading(false)} />
    </div></AdminModal>}
  </section>;
}

/** Add, edit or view one formula's companies. Changes stay in the dialog until Save. */
function AssignmentModal({ mode, code, formulas, onPick, companies, usageFor, actor, notify, onSaved, onClose }) {
  const record = formulas.find(item => item.code === code) || formulas[0];
  const [draft, setDraft] = useState({});
  const [groupFor, setGroupFor] = useState(null);
  const stored = useMemo(() => readApplicability(), []);
  if (!record) return null;
  const readOnly = mode === 'view';
  const today = localToday();
  const clientSpecific = computationScope(record) === 'Client-specific';
  const assignable = company => !clientSpecific || company.companyId === record.ownerCompanyId;
  const scopeFor = companyId => ({ ...applicabilityFor(record.code, companyId, stored), ...(draft[companyId] || {}) });
  scopeFor.base = companyId => applicabilityFor(record.code, companyId, stored);
  const usedBy = companyId => (usageFor(record.code)?.transactions || []).filter(item => item.companyId === companyId);
  const update = (companyId, patch) => {
    const linked = usedBy(companyId);
    if (linked.length && (patch.applied === false || patch.status === 'Inactive')) {
      notify({ type: 'error', message: `${record.code} is linked to ${linked.map(item => item.transactionNumber).join(', ')} in this company. It can only be withdrawn or deactivated while no transaction is linked to it.` });
      return;
    }
    // A company just ticked starts with today as its Effectivity Date and All Employee Group.
    const current = scopeFor(companyId);
    const start = patch.applied && !current.applied ? { effectivityDate: current.effectivityDate || today, employeeGroup: current.employeeGroup || employeeGroupFromText('') } : {};
    setDraft(previous => ({ ...previous, [companyId]: { ...(previous[companyId] || {}), ...start, ...patch } }));
  };
  // The checkbox in the first column's header assigns every company, or withdraws every one no payroll uses.
  const assignableCompanies = companies.filter(assignable);
  const allAssigned = assignableCompanies.length > 0 && assignableCompanies.every(company => scopeFor(company.companyId).applied);
  const someAssigned = assignableCompanies.some(company => scopeFor(company.companyId).applied);
  const applyToAll = applied => assignableCompanies.forEach(company => { if (!applied && usedBy(company.companyId).length) return; if (scopeFor(company.companyId).applied !== applied) update(company.companyId, { applied }); });
  const save = () => {
    if (mode === 'add' && !assignableCompanies.some(company => scopeFor(company.companyId).applied)) { notify({ type: 'error', message: 'Tick at least one company.' }); return; }
    const undated = Object.keys(draft).map(companyId => companies.find(company => company.companyId === companyId)).filter(company => company && scopeFor(company.companyId).applied && !scopeFor(company.companyId).effectivityDate);
    if (undated.length) { notify({ type: 'error', message: `Give the Effectivity Date for ${undated.map(companyLabel).join(', ')}.` }); return; }
    Object.entries(draft).forEach(([companyId, patch]) => {
      const before = scopeFor.base(companyId);
      setApplicability(record.code, companyId, patch, actor);
      // 17 Dec 2026: the History column was removed; each change goes to Core › Audit Log instead (the store keeps it too).
      const changed = Object.keys(patch).filter(field => JSON.stringify(before[field] ?? '') !== JSON.stringify(patch[field] ?? ''));
      if (changed.length) appendAuditEvent({ companyId, actor, microservice: 'Payroll', module: 'Computational Basis', action: 'FormulaAssignmentChanged', entityType: 'Company assignment', entityId: record.code,
        summary: `${record.code} ${record.name}: ${changed.map(field => `${historyField(field)} ${historyValue(before[field])} → ${historyValue(patch[field])}`).join(', ')}`,
        before: Object.fromEntries(changed.map(field => [historyField(field), historyValue(before[field])])), after: Object.fromEntries(changed.map(field => [historyField(field), historyValue(patch[field])])) });
    });
    notify({ type: 'success', message: `Company assignment of ${record.code} saved.` });
    onSaved();
  };
  const title = `${mode === 'add' ? 'Add' : mode === 'edit' ? 'Edit' : 'View'} company assignment`;
  const replaces = amountByCode(record.replaces);
  const groupCompany = groupFor && companies.find(company => company.companyId === groupFor);
  return <AdminModal title={title} onClose={onClose} className="applicability-modal">
    <div className="modal-body">
      {mode === 'add'
        ? <label className="field-label">Formula <span className="required">*</span><select value={record.code} onChange={event => { setDraft({}); setGroupFor(null); onPick(event.target.value); }}>{formulas.map(item => <option key={item.code} value={item.code}>{item.code} - {item.name}</option>)}</select></label>
        : <h3 className="policy-subheading">{record.code} - {record.name}</h3>}
      <p className="drawer-paragraph">{clientSpecific
        ? `${record.name} is a client-specific formula built for ${companyLabel(companies.find(company => company.companyId === record.ownerCompanyId)) || 'one client'}. It can only be assigned to that client.`
        : `${record.name} is defined once in the library. Tick the companies that use it — a company sees and uses only the formulas assigned to it. Status is P&A's switch for that company.`}</p>
      <p className="field-hint">{replaces
        ? `This formula replaces the built-in ${replaces.name} (${replaces.builtIn}). From the Effectivity Date, payroll and the Employee Masterfile use it instead, for the employees in the Employee Group.`
        : 'From the Effectivity Date, payroll uses this formula for the employees in the Employee Group, on every pay item it is mapped to. Before that date the pay item keeps its own amount.'}</p>
      <div className="table-wrap"><table className="config-table company-assignment-table"><thead><tr>
        <th className="select-column">{clientSpecific || readOnly ? null : <input type="checkbox" checked={allAssigned} ref={element => { if (element) element.indeterminate = someAssigned && !allAssigned; }} onChange={event => applyToAll(event.target.checked)} aria-label={allAssigned ? 'Withdraw from every company no payroll uses' : 'Assign to every company'} title={allAssigned ? 'Untick to withdraw from every company no payroll uses' : 'Tick to assign to every company'} />}</th>
        <th>Company</th><th>Status in company</th><th>Employee Group</th><th>Effectivity Date</th></tr></thead><tbody>
        {companies.map(company => {
          const scope = scopeFor(company.companyId);
          const label = companyLabel(company);
          const allowed = assignable(company) && !readOnly;
          return <tr key={company.companyId} className={groupFor === company.companyId ? 'selected' : ''}>
            <td className="select-column">{assignable(company)
              ? <input type="checkbox" checked={scope.applied} disabled={readOnly} onChange={event => update(company.companyId, { applied: event.target.checked })} aria-label={`Assign ${record.code} to ${label}`} />
              : <span className="row-lock" title="A client-specific formula is only ever assigned to its own client."><Lock weight="duotone" /></span>}</td>
            <td><strong>{label}</strong><small className="block-caption">{company.companyCode || company.companyId}</small></td>
            <td><select value={scope.status} disabled={!allowed || !scope.applied} onChange={event => update(company.companyId, { status: event.target.value })}><option>Active</option><option>Inactive</option></select></td>
            <td>{scope.applied
              ? <div className="assignment-group-cell"><span>{describeScope(scope.employeeGroup || employeeGroupFromText(''))}</span>{allowed && <button type="button" className="link-button" onClick={() => setGroupFor(groupFor === company.companyId ? null : company.companyId)}>{groupFor === company.companyId ? 'Done' : 'Change'}</button>}</div>
              : <span className="muted">—</span>}</td>
            <td>{scope.applied
              ? <DateInput aria-label={`Effectivity Date for ${label}`} value={scope.effectivityDate || ''} disabled={!allowed} onChange={value => update(company.companyId, { effectivityDate: value })} />
              : <span className="muted">—</span>}</td>
          </tr>;
        })}
      </tbody></table></div>
      {groupCompany && scopeFor(groupCompany.companyId).applied && <div className="assignment-group-editor">
        <header><h4>Employee Group · {companyLabel(groupCompany)}</h4><button type="button" className="link-button" onClick={() => setGroupFor(null)}>Done</button></header>
        <EarningAssignmentField noun="formula" value={scopeFor(groupCompany.companyId).employeeGroup || employeeGroupFromText('')} onChange={value => update(groupCompany.companyId, { employeeGroup: value })} />
      </div>}
    </div>
    <div className="modal-actions sticky-actions"><button className="button secondary" onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>{!readOnly && <button className="button primary" onClick={save}>Save</button>}</div>
  </AdminModal>;
}

/** Status history in words: the field names and values as the screen shows them. */
const HISTORY_FIELDS = Object.freeze({ applied: 'Assigned', status: 'Status', employeeGroup: 'Employee Group', effectivityDate: 'Effectivity Date', subgroup: 'Subgroup', startDate: 'Start', endDate: 'End', owner: 'Owner' });
const historyField = field => HISTORY_FIELDS[field] || field;
function historyValue(value) {
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  if (value && typeof value === 'object') return describeScope(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return formatUsDate(value);
  return String(value || '—');
}

/** Published versions of one formula, with the test evidence each one carries. */
function VersionModal({ record, versions, onClose }) {
  const todayIso = localToday();
  const periods = Object.fromEntries(versionTimeline(record, versions, todayIso).map(item => [String(item.version), item]));
  return <AdminModal title={`Version history · ${record.code}`} onClose={onClose} className="applicability-modal">
    <div className="modal-body">
      {versions.length ? <div className="version-history">{versions.map(version => <article key={version.version} className={version.version === record.version ? 'current' : ''}>
        <header><strong>Version {version.version}</strong><span>Effective {periods[String(version.version)]?.from || version.effectiveDate} {periods[String(version.version)]?.openEnded === false ? `to ${periods[String(version.version)].to}` : '· no end date'}</span>{periods[String(version.version)] && periods[String(version.version)].state !== 'In force' && <span className={`status-pill ${periods[String(version.version)].state.toLowerCase()}`}>{periods[String(version.version)].state}</span>}{version.version === record.version && <span className="version-current-chip">Current</span>}</header>
        <code className="version-expression">{version.expression}</code>
        <small>{version.note || 'No change note recorded.'} · {version.publishedBy} · {new Date(version.publishedAt).toLocaleString()} · Source: {version.source || 'Screen'}{version.approvalRef ? ` · Approval ${version.approvalRef}` : ''}{version.approvedBy ? ` · Approved by ${personOf(version.approvedBy)}${version.approvedAt ? ` on ${localDateOf(version.approvedAt)}` : ''}` : ''} · Chosen by {version.dateBasis || 'Payout date'}</small>
        {Boolean(version.changes?.length) && <ul className="version-change-list">{version.changes.map(change => <li key={change.field}><b>{change.field}</b> <code className="diff-before">{String(change.from) || '—'}</code> → <code className="diff-after">{String(change.to) || '—'}</code></li>)}</ul>}
        {version.test
          ? <p className="version-test"><Check weight="bold" /> Test {version.test.result.toLowerCase()} · expected {version.test.expected === null ? 'not stated' : Number(version.test.expected).toLocaleString()} · actual {Number(version.test.actual).toLocaleString()} · {version.test.testedBy}</p>
          : <p className="version-test none">No test evidence recorded for this version.</p>}
      </article>)}</div>
        : <p className="drawer-paragraph">No version has been published from this workspace yet. The current definition is version {record.version}.</p>}
      {versions.length > 1 && <><h3>Compare versions</h3><VersionCompare versions={versions} /></>}
    </div>
    <div className="modal-actions sticky-actions"><button className="button secondary" onClick={onClose}>Close</button></div>
  </AdminModal>;
}

/**
 * Settings › Standard Computation Library — the central formula library.
 *
 * Under the Controlled Hybrid approach this is the only place a formula is
 * authored, and only by P&A: Atlas standards and client-specific formulas
 * alike, each with the parameters a client may change and their range. A P&A
 * Admin assigns each formula to the companies that use it; a company never
 * holds its own copy. Editing and deleting stay open only while no posted
 * payroll transaction, in any company, has applied the code.
 */
function RejectModal({ request, onClose, onReject }) {
  const [reason, setReason] = useState('');
  return <AdminModal title={`Reject ${request.code}`} onClose={onClose}>
    <p>Say why this change is rejected so {personOf(request.madeBy)} can correct it. The reason is kept with the change.</p>
    <label className="approval-reason">Reason<textarea value={reason} onChange={event => setReason(event.target.value)} rows={3} autoFocus /></label>
    <div className="modal-actions"><button className="button secondary" onClick={onClose}>Cancel</button><button className="button danger" disabled={!reason.trim()} onClick={() => onReject(reason)}>Reject change</button></div>
  </AdminModal>;
}

/** The changes waiting for a decision, and the last few decisions, for the P&A roles. */
function ApprovalQueue({ requests, role, actor, onApprove, onReject, onWithdraw }) {
  const open = openRequests(requests);
  const decided = requests.filter(request => !isOpen(request)).slice(0, 5);
  if (!open.length && !decided.length) return null;
  return <section className="approval-queue" aria-label="Formula approvals">
    <header><h2>Approvals</h2><span className="approval-count">{open.length ? `${open.length} waiting` : 'Nothing waiting'}</span></header>
    {open.length > 0 && <table className="config-table"><thead><tr><th>Formula</th><th>Change</th><th>What changed</th><th>Made by</th><th>Submitted</th><th>Action</th></tr></thead><tbody>
      {open.map(request => {
        const allowed = checkDecision(request, { role, actor });
        const mine = personOf(request.madeBy) === personOf(actor);
        return <tr key={request.id}>
          <td><strong>{request.code}</strong><small>{request.name}</small></td>
          <td>{REQUEST_KINDS[request.kind]}{request.kind === 'version' ? <small>v{request.fromVersion} → v{request.toVersion}</small> : <small>Inactive → Active</small>}</td>
          <td>{(request.changes || []).slice(0, 3).map(change => <small key={change.field}>{change.field}: {String(change.from ?? '—')} → {String(change.to ?? '—')}</small>)}{request.note && <small>“{request.note}”</small>}</td>
          <td>{personOf(request.madeBy)}<small>{request.madeBy.match(/\((.*)\)/)?.[1]}</small></td>
          <td>{request.madeAt}</td>
          <td><div className="approval-actions">
            {role === 'pa_superadmin' && <>
              <button className="button primary small" onClick={() => onApprove(request)} disabled={!allowed.ok} title={allowed.ok ? 'Approve and publish' : allowed.reason}><Check /> Approve</button>
              <button className="button secondary small" onClick={() => onReject(request)} disabled={!allowed.ok} title={allowed.ok ? 'Reject with a reason' : allowed.reason}><X /> Reject</button>
            </>}
            {mine && <button className="button secondary small" onClick={() => onWithdraw(request)}>Withdraw</button>}
            {role !== 'pa_superadmin' && !mine && <small>Waiting for a P&amp;A SuperAdmin</small>}
          </div></td>
        </tr>;
      })}
    </tbody></table>}
    {decided.length > 0 && <details className="approval-history"><summary>Recent decisions ({decided.length})</summary>
      <table className="config-table"><thead><tr><th>Formula</th><th>Change</th><th>Decision</th><th>By</th><th>Reason</th></tr></thead><tbody>
        {decided.map(request => <tr key={request.id}><td><strong>{request.code}</strong></td><td>{REQUEST_KINDS[request.kind]}{request.kind === 'version' ? ` v${request.toVersion}` : ''}</td><td><span className={`status-pill ${request.status.toLowerCase()}`}>{request.status}</span></td><td>{personOf(request.decidedBy)}<small>{request.decidedAt}</small></td><td>{request.decisionReason || '—'}</td></tr>)}
      </tbody></table>
    </details>}
  </section>;
}

/**
 * Settings › Standard Computation Library › Policy engines: the Take-Home Pay, Retirement Pay, Final Pay,
 * Gross Up and Bonus engines of the company chosen in the top bar, the same screen and the same saved
 * settings as Services Information › Payroll › Policy Engines. Changes are recorded in that company's change history.
 */
function SettingsPolicyEngines({ companies, notify, actor }) {
  const companyId = readActiveCompanyId();
  const company = companies.find(item => item.companyId === companyId);
  const name = company?.displayName || company?.legalName || 'the selected company';
  return <>
    <div className="config-toolbar basis-toolbar"><div className="workspace-copy"><h2>Policy engines · {name}</h2><p>The same engines and saved settings as Core › Company Configuration › Services Information › Payroll › Policy Engines, for {name}. To work on another company, switch the company at the top of the page.</p></div></div>
    <PolicyComputations key={companyId} companyId={companyId} notify={notify} addHistory={entry => appendCompanyHistory(companyId, { user: actor, ...entry })} references={readCompanyReferenceSources(companyId)} />
  </>;
}

/**
 * Settings › Standard Computation Library › Computation mapping: which formula each pay item of the company in the
 * top bar uses, and where each variable gets its value. The same screen and saved mappings as Computational Basis ›
 * Computation mapping; P&A only.
 */
function SettingsComputationMapping({ companies, notify }) {
  const companyId = readActiveCompanyId();
  const company = companies.find(item => item.companyId === companyId);
  const name = company?.displayName || company?.legalName || 'the selected company';
  return <>
    <div className="config-toolbar basis-toolbar"><div className="workspace-copy"><h2>Computation mapping · {name}</h2><p>The same mappings as Core › Company Configuration › Services Information › Payroll › Computational Basis › Computation mapping, for {name}. A pay item with no formula mapped uses the built-in payroll treatment. To work on another company, switch the company at the top of the page.</p></div></div>
    <ComputationMappingSettings key={companyId} companyId={companyId} notify={notify} />
  </>;
}

export function StandardComputationAdmin({ onBack, notify }) {
  const todayIso = localToday();
  const { isPaAdmin, isPaSuperAdmin, role, actor } = useRole();
  // Maker-checker: a P&A Admin makes a formula change and a P&A SuperAdmin approves it.
  // A SuperAdmin is above an Admin: can make every change too, and it is published as soon as it is made.
  const maker = canMake(role);
  const direct = publishesDirectly(role);
  const companies = useMemo(() => readCompanies(), []);
  // The formula library, or the Policy engines of the company in the top bar.
  // 16 Dec 2026: tabs run Variables, Formulas, Company assignment, Computation mapping, Policy engines (Payroll amounts
  // retired 17 Dec 2026: a formula's "Replaces built-in computation" with Company assignment does its job);
  // the library opens on Variables.
  const [view, setView] = useState('variables');
  const [computations, setComputations] = useState(() => {
    // Every company's own formulas and onboarding baseline are brought into the
    // central library before it is shown, so this list is complete even for a
    // company nobody has opened since the Controlled Hybrid change.
    companies.forEach(company => {
      migrateCompanyComputations(company.companyId);
      ensureOnboardingBaseline(company.companyId);
      moveFormulaLinksToAssignments(company.companyId);
    });
    return readStandardLibrary();
  });
  const [query, setQuery] = useState('');
  // Filter (17 Dec 2026): the Filter Table of Earning Configuration instead of three dropdowns.
  const [formulaFilters, setFormulaFilters] = useState({});
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [scoping, setScoping] = useState(null);
  const [viewingVersions, setViewingVersions] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [applicabilityVersion, setApplicabilityVersion] = useState(0);
  const [requests, setRequests] = useState(readRequests);
  const requestsRef = useRef(requests);
  const [rejecting, setRejecting] = useState(null);
  const commitRequests = list => { requestsRef.current = list; setRequests(list); };

  useEffect(() => { writeStandardLibrary(computations); }, [computations]);
  useEffect(() => { writeRequests(requests); }, [requests]);

  const categories = useMemo(() => computationCategoryCatalogue(), []);
  const usage = useMemo(() => standardUsageIndex(companies), [companies]);
  const versions = useMemo(() => versionIndex('standard', { standardOnly: true }), [computations]);
  const applicability = useMemo(() => readApplicability(), [applicabilityVersion]);
  const appliedCount = code => companies.filter(company => applicabilityFor(code, company.companyId, applicability).applied).length;
  const ownerOf = record => companies.find(company => company.companyId === record.ownerCompanyId);
  const guardFor = record => computationGuards(record, {
    context: 'standard',
    isPaAdmin: true,
    usage: usageOf(record.code, usage),
    versions: versions[String(record.code).toUpperCase()] || [],
  });

  const formulaCriteria = [
    { key: 'code', label: 'Formula Code', kind: 'text', get: item => item.code },
    { key: 'category', label: 'Category', kind: 'list', options: [...new Set(computations.map(item => item.category))], get: item => item.category },
    { key: 'scope', label: 'Scope', kind: 'list', options: [...FORMULA_SCOPES], get: item => computationScope(item) },
    { key: 'status', label: 'Status', kind: 'list', options: ['Draft', 'For Approval', 'Active', 'Inactive', 'Rejected'], get: item => lifecycleStatus(item, requests) },
    { key: 'replaces', label: 'Replaces built-in', kind: 'list', options: ['None', ...linkableAmounts().map(item => item.name)], get: item => (item.replaces ? amountByCode(item.replaces)?.name || item.replaces : 'None') },
    { key: 'assigned', label: 'Assigned to', kind: 'list', options: companies.map(companyLabel), get: item => companies.filter(company => applicabilityFor(item.code, company.companyId, applicability).applied).map(companyLabel) },
    { key: 'usage', label: 'Payroll usage', kind: 'list', options: ['Used', 'Not used yet'], get: item => (usageOf(item.code, usage).transactions.length ? 'Used' : 'Not used yet') },
  ];
  const visible = useMemo(() => applyFilters(computations.filter(item => `${item.code} ${item.name} ${item.description || ''}`.toLowerCase().includes(query.toLowerCase())), formulaCriteria, formulaFilters),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [computations, query, formulaFilters, requests, applicability, usage]);

  const allFilteredSelected = Boolean(visible.length) && visible.every(item => selected.has(item.code));
  const toggleSelected = code => setSelected(previous => {
    const next = new Set(previous);
    if (next.has(code)) next.delete(code); else next.add(code);
    return next;
  });
  const toggleAllFiltered = () => setSelected(previous => {
    const next = new Set(previous);
    if (allFilteredSelected) visible.forEach(item => next.delete(item.code));
    else visible.forEach(item => next.add(item.code));
    return next;
  });

  const defaultCategory = categories.find(([name]) => name === 'Earnings')?.[0] || categories[0]?.[0] || 'Earnings';
  const addFormula = () => setEditing(newStandardComputation({ category: defaultCategory, library: computations, catalogue: categories.length ? categories : categoryPrefixes, actor }));

  // Every change a P&A Admin makes waits here until a P&A SuperAdmin decides it. A SuperAdmin's own change is
  // approved by them in the same step, so it is published at once and the audit trail still shows both steps.
  const submitChange = (change, summary) => {
    const outcome = submitRequest(requestsRef.current, change, { role, actor });
    if (!outcome.ok) return outcome;
    commitRequests(outcome.list);
    appendAuditEvent({ companyId: 'central', actor, action: 'FormulaChangeSubmitted', entityType: 'Computation', entityId: change.record.code, summary: direct ? summary.replace(' submitted for approval', ' made').replace(' submitted for activation', ' activation made') : summary, changes: change.changes, reason: change.note });
    if (!direct) return outcome;
    const decided = decideRequest(requestsRef.current, outcome.request.id, 'approve', { role, actor, own: true });
    if (!decided.ok) return decided;
    commitRequests(decided.list);
    applyApproved(decided.request);
    appendAuditEvent({ companyId: 'central', actor, action: 'FormulaChangeApproved', entityType: 'Computation', entityId: change.record.code, summary: `${change.record.code} ${REQUEST_KINDS[change.kind].toLowerCase()} approved — made and approved by ${actor}`, changes: change.changes, reason: change.note });
    return { ...decided, published: true };
  };

  // A {{name}} no variable has yet is added to Variables as a Fixed value (0) for P&A to set (16 Dec 2026).
  const addNewNames = (expression, origin) => {
    const added = unknownTokens(expression, readVariables()).map(code => placeholderVariable(code, actor, origin));
    if (!added.length) return '';
    const stamp = new Date().toISOString();
    writeCustomVariables([...readCustomVariables(), ...added.map((item, index) => ({ ...item, id: `var-${Date.now()}-${index}`, createdAt: stamp, updatedBy: actor, updatedAt: stamp }))]);
    return ` New ${added.length === 1 ? 'variable' : 'variables'} ${added.map(item => item.code).join(', ')} added to Variables with value 0; set ${added.length === 1 ? 'its' : 'their'} value or source there.`;
  };
  const [uploading, setUploading] = useState(false);
  const importFormulas = async file => {
    let grid;
    try { grid = await readFirstSheet(file); } catch { const message = 'The file could not be read. Check that it is a valid Excel workbook (.xlsx).'; notify({ type: 'error', message }); return { ok: false, message }; }
    const catalogue = categories.length ? categories : categoryPrefixes;
    const outcome = checkFormulaUpload(grid, {
      library: computations, variables: readVariables(), categories: catalogue, companies, actor,
      makeDraft: (category, taken) => newStandardComputation({ category, library: taken, catalogue, actor }),
      evaluate: (expression, values, taken) => evaluateFormula(expression, values, { library: taken }),
    });
    if (!outcome.ok) {
      if (outcome.rows?.length) returnErrors(file.name, FORMULA_UPLOAD_COLUMNS, grid, outcome.rows);
      notify({ type: 'error', message: outcome.message });
      return outcome;
    }
    const stamp = governanceStamps.displayDate();
    const saved = outcome.rows.map((item, index) => {
      const record = { ...item.record, id: Date.now() + index, status: 'Inactive', version: '1.0', isBuiltIn: true, updatedBy: actor, updatedAt: stamp, approval: { state: 'Draft', madeBy: actor } };
      delete record.isNew;
      appendVersion('standard', record, { note: `Uploaded from ${file.name}.`, actor, source: 'Upload' });
      if (computationScope(record) === 'Client-specific') setApplicability(record.code, record.ownerCompanyId, { applied: true, status: 'Active' }, actor);
      return record;
    });
    setComputations(list => [...saved, ...list]);
    setApplicabilityVersion(value => value + 1);
    if (outcome.newVariables.length) {
      const now = new Date().toISOString();
      writeCustomVariables([...readCustomVariables(), ...outcome.newVariables.map((item, index) => ({ ...item, id: `var-${Date.now()}-${index}`, createdAt: now, updatedBy: actor, updatedAt: now }))]);
    }
    appendAuditEvent({ companyId: 'central', actor, action: 'FormulasUploaded', entityType: 'Computation', entityId: file.name, summary: `${saved.length} formulas uploaded as Draft: ${saved.map(item => item.code).join(', ')}` });
    notify({ type: 'success', message: `${outcome.message} Codes: ${saved.map(item => item.code).join(', ')}.` });
    return outcome;
  };

  const save = draft => {
    if (!maker) return;
    if (draft.isNew) {
      if (computations.some(item => item.code === draft.code)) { notify({ type: 'error', message: `${draft.code} already exists in the library. Change the category so a free code is generated.` }); return; }
      const saved = { ...draft, id: Date.now(), status: 'Inactive', version: '1.0', isBuiltIn: true, testCases: lockTestCases(draft.testCases, '1.0'), updatedBy: actor, updatedAt: governanceStamps.displayDate(), approval: { state: 'Draft', madeBy: actor } };
      delete saved.changeNote;
      delete saved.changeSource;
      delete saved.approvalRef;
      delete saved.isNew;
      setComputations(list => [saved, ...list]);
      appendVersion('standard', saved, { test: saved.lastTest, note: draft.changeNote, actor, source: draft.changeSource, approvalRef: draft.approvalRef });
      const namesAdded = addNewNames(saved.expression, saved.code);
      if (namesAdded) notify({ type: 'info', message: namesAdded.trim() });
      if (computationScope(saved) === 'Client-specific') {
        // A client-specific formula is assigned to its own client as it is
        // created — nobody else may ever be given it.
        setApplicability(saved.code, saved.ownerCompanyId, { applied: true, status: 'Active' }, actor);
        setApplicabilityVersion(value => value + 1);
        notify({ type: 'success', message: `${saved.code} added for ${companyLabel(ownerOf(saved))} as a Draft (version 1.0) and assigned to that client only. ${direct ? 'Activate it when it is ready.' : 'Submit it for activation when it is ready; a P&A SuperAdmin has to approve it.'}` });
      } else {
        notify({ type: 'success', message: `${saved.code} added as a Draft (version 1.0). ${direct ? 'Assign it to the companies that use it, then activate it.' : 'Assign it to the companies that use it, then submit it for activation; a P&A SuperAdmin has to approve it.'}` });
      }
      setEditing(null);
      return;
    }
    const previous = computations.find(item => item.code === draft.code);
    const guard = guardFor(previous);
    if (!guard.canEdit) { notify({ type: 'error', message: guard.editReason }); return; }
    const version = (Number(draft.version) + 0.1).toFixed(1);
    const changes = diffComputation(previous, draft);
    const saved = { ...previous, ...draft, version, testCases: lockTestCases(draft.testCases, version), updatedBy: actor, updatedAt: governanceStamps.displayDate() };
    const { changeNote: note, changeSource: source, approvalRef } = draft;
    delete saved.changeNote;
    delete saved.changeSource;
    delete saved.approvalRef;
    // Maker-checker: the new version waits for a P&A SuperAdmin. The version already in force keeps being used until then.
    const outcome = submitChange({ kind: 'version', record: saved, previous, changes, note, source, approvalRef }, `${saved.code} version ${version} submitted for approval`);
    if (!outcome.ok) { notify({ type: 'error', message: outcome.reason }); return; }
    const namesAddedOnEdit = addNewNames(saved.expression, saved.code);
    if (namesAddedOnEdit) notify({ type: 'info', message: namesAddedOnEdit.trim() });
    notify({ type: 'success', message: outcome.published
      ? `${saved.code} version ${version} is published. You are a P&A SuperAdmin, so your own change needs no further approval.`
      : `${saved.code} version ${version} was submitted for approval. Payroll keeps using version ${previous.version} until a P&A SuperAdmin approves it.` });
    setEditing(null);
  };

  /** What an approval does to the library, using the same steps publishing used before maker-checker. */
  const applyApproved = request => {
    const approval = { state: 'Approved', by: request.decidedBy, at: request.decidedAt, ref: request.id };
    if (request.kind === 'version') {
      // A formula that began as part of the Atlas baseline has no stored version yet. Keep the one being replaced
      // before the new one is published, so payroll dated before the new version starts can still use it.
      const replaced = computations.find(item => item.code === request.code);
      const kept = versions[String(request.code).toUpperCase()] || [];
      if (replaced && !kept.some(item => String(item.version) === String(replaced.version))) {
        appendVersion('standard', replaced, { test: replaced.lastTest, note: `Version ${replaced.version} kept when version ${request.toVersion} replaced it.`, actor: replaced.updatedBy || 'Atlas baseline', source: 'Screen' });
      }
      const saved = { ...request.payload, approval };
      setComputations(list => list.map(item => (item.code === saved.code ? saved : item)));
      appendVersion('standard', saved, { test: saved.lastTest, changes: request.changes, note: request.note, actor: request.madeBy, source: request.source, approvalRef: request.approvalRef || request.id, approvedBy: request.decidedBy, approvedAt: request.decidedAt });
    } else {
      setComputations(list => list.map(item => (item.code === request.code ? { ...item, status: 'Active', approval, updatedBy: request.madeBy, updatedAt: governanceStamps.displayDate() } : item)));
    }
  };

  const decide = (request, decision, reason = '') => {
    const outcome = decideRequest(requestsRef.current, request.id, decision, { role, actor, reason });
    if (!outcome.ok) { notify({ type: 'error', message: outcome.reason }); return false; }
    commitRequests(outcome.list);
    if (decision === 'approve') applyApproved(outcome.request);
    const kind = REQUEST_KINDS[request.kind].toLowerCase();
    appendAuditEvent({ companyId: 'central', actor, action: decision === 'approve' ? 'FormulaChangeApproved' : 'FormulaChangeRejected', entityType: 'Computation', entityId: request.code, summary: `${request.code} ${kind} ${decision === 'approve' ? 'approved' : 'rejected'} — made by ${request.madeBy}`, changes: request.changes, reason });
    notify({ type: 'success', message: decision === 'approve'
      ? `${request.code} ${kind} approved${request.kind === 'version' ? ` — version ${request.toVersion} is now published` : ' — the formula is Active'}.`
      : `${request.code} ${kind} rejected. ${personOf(request.madeBy)} can correct it and submit again.` });
    return true;
  };

  const withdraw = request => {
    const outcome = withdrawRequest(requestsRef.current, request.id, { actor });
    if (!outcome.ok) { notify({ type: 'error', message: outcome.reason }); return; }
    commitRequests(outcome.list);
    notify({ type: 'success', message: `${request.code} change withdrawn.` });
  };

  const remove = record => {
    const guard = guardFor(record);
    if (!guard.canDelete) { notify({ type: 'error', message: guard.deleteReason }); setDeleting(null); return; }
    setComputations(previous => previous.filter(item => item.code !== record.code));
    setDeleting(null);
    notify({ type: 'success', message: `${record.code} deleted from the central library.` });
  };

  const setStatusFor = (record, nextStatus) => {
    const guard = guardFor(record);
    if (nextStatus === 'Inactive' && !guard.canDeactivate) return { ok: false, reason: guard.deactivateReason };
    if (nextStatus === 'Active') {
      // Switching a formula on is a change a P&A SuperAdmin has to approve; a SuperAdmin's own is approved as it is made.
      if (!maker) return { ok: false, reason: 'Only P&A can switch a formula on.' };
      const outcome = submitChange({ kind: 'activate', record, previous: record, changes: [{ field: 'Status', from: record.status, to: 'Active' }], note: '', source: 'Screen' }, `${record.code} submitted for activation`);
      return outcome.ok ? { ok: true, pending: !outcome.published } : { ok: false, reason: outcome.reason };
    }
    setComputations(previous => previous.map(item => item.code === record.code ? { ...item, status: nextStatus, updatedBy: actor, updatedAt: governanceStamps.displayDate() } : item));
    return { ok: true };
  };

  const bulkStatus = nextStatus => {
    const targets = computations.filter(item => selected.has(item.code) && item.status !== nextStatus);
    const applied = [];
    const blocked = [];
    targets.forEach(record => { (setStatusFor(record, nextStatus).ok ? applied : blocked).push(record.code); });
    setSelected(new Set());
    notify({
      type: applied.length ? 'success' : 'error',
      message: applied.length
        ? `${applied.length} ${plural(applied.length, 'formula')} ${nextStatus === 'Active' ? (direct ? 'switched on' : 'submitted for activation') : 'set to Inactive'}.${blocked.length ? ` ${blocked.length} left unchanged — could not be changed: ${blocked.join(', ')}.` : ''}`
        : `Nothing changed. ${blocked.length ? `${blocked.join(', ')} ${blocked.length === 1 ? 'is' : 'are'} linked to a payroll transaction.` : `Every selected formula is already ${nextStatus}.`}`,
    });
  };

  const exportCsv = () => {
    const header = 'Code,Name,Scope,Formula Owner,Client,Category,Expression,Version,Status,Effective From,Effective To,Version Chosen By,Last Approved By,Last Approved Date,Companies Assigned,Payroll Transactions';
    const rows = visible.map(item => [item.code, item.name, computationScope(item), 'P&A', companyLabel(ownerOf(item)), item.category, item.expression, item.version, lifecycleStatus(item, requests), item.effectiveDate, item.effectiveTo || '', basisOf(item), item.approval?.by ? personOf(item.approval.by) : '', localDateOf(item.approval?.at), appliedCount(item.code), usageOf(item.code, usage).transactions.length]
      .map(value => `"${String(value ?? '').replaceAll('"', '""')}"`).join(','));
    const url = URL.createObjectURL(new Blob([[header, ...rows].join('\n')], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'atlas-central-formula-library.csv';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    notify({ type: 'success', message: 'Formula library export prepared.' });
  };

  return <div className="page-content standard-computation-admin">
    <button className="inline-back" onClick={onBack}><ArrowLeft /> Settings</button>
    <div className="page-heading basis-heading"><div><p className="breadcrumb">Settings / Standard Computation Library</p><h1>Standard Computation Library</h1><p className="page-description">The one place every formula is defined — Global Standard and client-specific formulas alike. P&amp;A authors each formula, sets the values a client may change and their range, and assigns it to the companies that use it. A company never holds its own copy.</p></div><span className="controlled-badge"><Function weight="duotone" /> Central formula library</span></div>
    <div className="basis-tabs" role="tablist">
      <button className={view === 'variables' ? 'active' : ''} onClick={() => setView('variables')}>Variables</button>
      <button className={view === 'formulas' ? 'active' : ''} onClick={() => setView('formulas')}>Formulas <span>{computations.length}</span></button>
      <button className={view === 'assignment' ? 'active' : ''} onClick={() => { setScoping(null); setView('assignment'); }}>Company assignment</button>
      {isPaAdmin && <button className={view === 'mapping' ? 'active' : ''} onClick={() => setView('mapping')}>Computation mapping</button>}
      <button className={view === 'policies' ? 'active' : ''} onClick={() => setView('policies')}>Policy engines <span>{policyEngines.length}</span></button>
    </div>
    {view === 'variables' && <VariablesTab library={computations} notify={notify} canEdit={isPaAdmin} actor={actor} />}
    {view === 'policies' && <SettingsPolicyEngines companies={companies} notify={notify} actor={actor} />}
    {view === 'mapping' && isPaAdmin && <SettingsComputationMapping companies={companies} notify={notify} />}
    {view === 'assignment' && <CompanyAssignmentTab formulas={computations} focus={scoping} companies={companies} usageFor={code => usageOf(code, usage)} actor={actor} notify={notify} canEdit={isPaAdmin} onChange={() => setApplicabilityVersion(value => value + 1)} />}
    {view === 'formulas' && <>
    <div className="library-admin-notice">{isPaAdmin ? <Function weight="duotone" /> : <Lock weight="duotone" />}<span>{isPaSuperAdmin && FORMULA_APPROVAL_REQUIRED
      ? <><strong>P&amp;A SuperAdmin — you can do everything a P&amp;A Admin can, and you approve their changes</strong><small>What you add, edit or switch on is published at once and recorded as approved by you. What a P&amp;A Admin submits waits in Approvals until you decide it; payroll keeps using the approved version in the meantime.</small></>
      : isPaAdmin
      ? <><strong>Single source of truth for every formula</strong><small>Once a posted payroll — in any company — has used a formula, saving a change publishes a new version and those payrolls keep the version they ran on. It can then be deactivated but no longer deleted. A new formula or a logic change requested by a client after onboarding is handled as an enhancement.{FORMULA_APPROVAL_REQUIRED ? " Every new version, and switching a formula on, is submitted for a P&A SuperAdmin's approval." : ' No approval is needed: what P&A saves or switches on is published at once, and the version history records who made each change.'}</small></>
      : <><strong>Read-only in the client view</strong><small>Formulas are authored and assigned by P&amp;A. A client sees the formulas assigned to its company in Computational Basis, and changes only the approved values on its own pay items.</small></>}</span></div>
    <div className="config-toolbar basis-toolbar">
      <div className="search-box"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search code, formula, or description..." /><MagnifyingGlass /></div>
      <FilterControl criteria={formulaCriteria} filters={formulaFilters} setFilters={setFormulaFilters} />
      <div className="toolbar-spacer" />
      <button className="button secondary" onClick={exportCsv}>Export CSV</button>
      {maker && <button className="button secondary" onClick={() => setUploading(true)}><UploadSimple /> Upload</button>}
      {maker && <button className="button primary" onClick={addFormula}><Plus /> Add formula</button>}
    </div>
    {FORMULA_APPROVAL_REQUIRED && <ApprovalQueue requests={requests} role={role} actor={actor} onApprove={request => decide(request, 'approve')} onReject={setRejecting} onWithdraw={withdraw} />}
    {Boolean(selected.size) && maker && <div className="bulk-action-bar">
      <span><strong>{selected.size}</strong> selected</span>
      <button className="button secondary small" onClick={() => bulkStatus('Active')}><Check /> {direct ? 'Activate' : 'Submit for activation'}</button>
      <button className="button secondary small" onClick={() => bulkStatus('Inactive')}><Prohibit /> Deactivate</button>
      <button className="button secondary small" onClick={() => setSelected(new Set())}><X /> Clear selection</button>
    </div>}
    <div className="table-card config-table-card basis-table-card"><table className="config-table basis-table"><thead><tr>
      <th className="select-column"><input type="checkbox" checked={allFilteredSelected} onChange={toggleAllFiltered} aria-label={`Select all ${visible.length} filtered formulas`} /></th>
      <th>Code</th><th>Scope</th><th>Formula name</th><th>Category</th><th>Formula</th><th title="Version, Effective from and Effective to">Version / dates</th><th>Status</th><th>Last changed</th><th>Assigned to</th><th>Payroll usage</th><th>Action</th>
    </tr></thead><tbody>
      {visible.map(item => {
        const guard = guardFor(item);
        const used = guard.usage;
        const clientSpecific = computationScope(item) === 'Client-specific';
        const lifecycle = lifecycleStatus(item, requests);
        const waiting = openRequestFor(item.code, requests);
        const note = changeNote(item, requests);
        const period = versionTimeline(item, versions[String(item.code).toUpperCase()] || [], todayIso).pop();
        const dates = periodLabel(period);
        return <tr key={item.code} className={selected.has(item.code) ? 'row-selected' : ''}>
          <td className="select-column"><input type="checkbox" checked={selected.has(item.code)} onChange={() => toggleSelected(item.code)} aria-label={`Select ${item.code}`} /></td>
          <td><strong>{item.code}</strong></td>
          <td><ScopeChip record={item} /><small className="block-caption">Owner: P&amp;A</small></td>
          <td><div className="table-title-cell"><strong>{item.name}</strong><small>{item.description || 'No description recorded.'}</small></div></td>
          <td>{item.category}</td>
          <td><code className="table-formula">{item.expression}</code></td>
          <td><div className="effective-cell"><strong>v{item.version}</strong><span>{dates.from}</span><small>{period.openEnded ? 'No end date' : `to ${dates.to}`}</small>{period.state !== 'In force' && <span className={`status-pill ${period.state.toLowerCase()}`}>{period.state}</span>}</div></td>
          <td><span className={`status-pill ${lifecycle.toLowerCase().replace(/\s+/g, '-')}`}>{lifecycle}</span>{note && <small className="approval-note">{note}</small>}</td>
          <td>{item.approval?.by ? <div className="effective-cell"><span>{personOf(item.approval.by)}</span><small>{localDateOf(item.approval.at)}</small></div> : <div className="effective-cell"><span>—</span><small>{item.approval?.state === 'Draft' ? 'Not approved yet' : 'Atlas baseline'}</small></div>}</td>
          <td><button className="link-button" title="Open in Company assignment" onClick={() => { setScoping({ ...item }); setView('assignment'); }}><Buildings weight="duotone" /> {clientSpecific ? `${companyLabel(ownerOf(item)) || 'Its client'} only` : `${appliedCount(item.code)} of ${companies.length}`}</button></td>
          <td>{used.transactions.length
            ? <span className="usage-chip" title={used.transactions.map(row => `${row.companyName} · ${row.transactionNumber} · ${row.status}`).join('\n')}>{used.transactions.length} {plural(used.transactions.length, 'transaction')}{used.posted.length ? ` · ${used.posted.length} posted` : ''}</span>
            : <span className="usage-chip none">Not used yet</span>}</td>
          <td><div className="row-actions always">
            <button onClick={() => setViewingVersions(item)} aria-label={`Version history for ${item.name}`}><ClockCounterClockwise /></button>
            {maker ? <>
              <button
                onClick={() => { const outcome = setStatusFor(item, item.status === 'Active' ? 'Inactive' : 'Active'); if (!outcome.ok) notify({ type: 'error', message: outcome.reason }); else if (outcome.pending) notify({ type: 'success', message: `${item.code} submitted for activation. A P&A SuperAdmin has to approve it.` }); else if (item.status !== 'Active') notify({ type: 'success', message: `${item.code} is now Active.` }); }}
                disabled={(item.status === 'Active' && !guard.canDeactivate) || Boolean(waiting)}
                title={waiting ? `${item.code} has a change waiting for approval` : item.status === 'Active' ? (guard.canDeactivate ? `Deactivate ${item.code}` : guard.deactivateReason) : `Submit ${item.code} for activation`}
                aria-label={`${item.status === 'Active' ? 'Deactivate' : 'Activate'} ${item.name}`}
              >{item.status === 'Active' ? <Prohibit /> : <Check />}</button>
              {guard.canEdit && !waiting
                ? <button onClick={() => setEditing(item)} aria-label={`Edit ${item.name}`}><PencilSimple /></button>
                : <span className="row-lock" title={waiting ? `${item.code} has a change waiting for approval` : guard.editReason}><Lock weight="duotone" /></span>}
              <button onClick={() => setDeleting(item)} disabled={!guard.canDelete} title={guard.canDelete ? `Delete ${item.code}` : guard.deleteReason} aria-label={`Delete ${item.name}`}><Trash /></button>
            </> : <span className="row-lock" title="Formulas are maintained by P&A. Switch to the P&A Admin or P&A SuperAdmin experience."><Lock weight="duotone" /></span>}
          </div></td>
        </tr>;
      })}
    </tbody></table></div>
    <div className="pagination"><span>Displaying <strong>{visible.length}</strong> of {computations.length} {plural(computations.length, 'formula')}</span><span>One central definition each, assigned across {companies.length} {plural(companies.length, 'company', 'companies')}.</span></div>
    {uploading && <AdminModal title="Upload formulas" onClose={() => setUploading(false)}><div className="modal-body">
      <p className="field-hint">Columns: {FORMULA_UPLOAD_COLUMNS.join(', ')}. Codes are given by Category, as Add formula does. Each formula is added as a Draft (version 1.0); assign and activate it after. A {'{{name}}'} no variable has yet is added to Variables as a Fixed value to set. Every row is checked first; if one fails nothing is imported and the file comes back with an Errors column.</p>
      <button className="button secondary small" onClick={() => downloadTemplate('formula-upload-template', FORMULA_UPLOAD_COLUMNS, ['Hazard pay', 'Earnings', '{{monthly_basic}} * {{hazard_pct}} / 100', 'Hazard pay as a percent of monthly basic', 'Global Standard', '', '01/01/2027'])}><DownloadSimple /> Download template</button>
      <ImportDialog historyKey="formula-upload" onImport={importFormulas} onClose={() => setUploading(false)} />
    </div></AdminModal>}
    {editing && <FormulaEditor
      record={editing}
      library={computations}
      categories={categories.length ? categories : categoryPrefixes}
      guard={editing.isNew ? null : guardFor(editing)}
      actor={actor}
      companies={companies}
      versions={versions[String(editing.code).toUpperCase()] || []}
      onClose={() => setEditing(null)}
      onSave={save}
      saveLabel={direct ? 'Validate and publish' : 'Validate and submit for approval'}
    />}
    {deleting && <DeleteModal record={deleting} onClose={() => setDeleting(null)} onDelete={() => remove(deleting)} />}
    {rejecting && <RejectModal request={rejecting} onClose={() => setRejecting(null)} onReject={reason => { if (decide(rejecting, 'reject', reason)) setRejecting(null); }} />}
    {viewingVersions && <VersionModal record={viewingVersions} versions={versions[String(viewingVersions.code).toUpperCase()] || []} onClose={() => setViewingVersions(null)} />}
    </>}
  </div>;
}

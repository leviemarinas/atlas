/**
 * Settings › Standard Computation Library › Variables and Payroll amounts (16 Dec 2026).
 *
 * Variables: the values a formula may use, defined once. Payroll amounts: every amount and rate payroll computes, with
 * the formula linked to it for the company in the top bar from an effective date. Statutory contributions, tax and
 * the totals are locked. The records have the shape of the Atlas tables they become (formulaVariables.js, DB_TABLES).
 */
import { useMemo, useState } from 'react';
import { Flask, LinkSimple, Lock, MagnifyingGlass, PencilSimple, Plus, Prohibit, Check, Trash, UploadSimple, DownloadSimple, X } from '@phosphor-icons/react';
import {
  PAYROLL_AMOUNTS, PAYROLL_AMOUNT_GROUPS, SOURCE_KINDS, VARIABLE_TYPES, VARIABLE_UPLOAD_COLUMNS, FORMULA_UPLOAD_COLUMNS,
  amountByCode, checkVariableUpload, formulasUsing, linkProblem, linksInForce, newVariable, readCustomVariables, readLinks,
  readVariables, saveVariable, sourceLabel, writeCustomVariables, writeLinks,
  MODULE_GROUPS, PROJECT_USING, payItemFieldLabel, codeFromName, moduleFieldLabel, moduleFieldOptions, readModuleField,
  STATUTORY_LOOKUPS, statutoryLookup, rowRange,
} from './formulaVariables.js';
import { fieldMap } from './computationCatalog.js';
import { SearchPick } from './SearchPick.jsx';
import { referenceEntryValue } from './computationBindings.js';
import { readHrmData } from './hrmData.js';
import { payItemNumberFields, readServiceConfiguration } from './serviceModules.jsx';
import './formulaVariables.css';
import { FilterControl, applyFilters } from './CbFilter.jsx';
import { readComputationLibrary, readReferences, resolveReferenceVersion } from './computationGovernance';
import { appendAuditEvent, readActiveCompanyId, readCompanies } from './companyRepository';
import { ImportDialog } from './ImportDialog';
import { readFirstSheet } from './excelRead';
import { makeXlsx } from './ReferenceTables';
import { downloadFile } from './fileDownload';
import { buildPayrollContext, readPayrollRuns } from './payrollRuns';
import { computeEmployeeLine } from './payrollEngine';
import { employeeRoster } from './employeeRoster';

/** The company's reference sources as they stand on a date, flattened to rows, as payroll reads them. */
export function referencesOn(companyId, asOf) {
  return readReferences(companyId).filter(item => item.enabled !== false).map(item => {
    const version = resolveReferenceVersion(item, asOf || undefined) || item;
    return { code: item.code, name: item.name, version: version.version || item.version || '', entries: version.entries || item.entries || [] };
  });
}

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const peso = value => Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const todayIso = () => { const at = new Date(); return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`; };
const usDate = iso => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}` : '—');

function Modal({ title, onClose, children, wide = false }) {
  return <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className={`modal standard-computation-modal${wide ? ' formula-link-modal' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
      <header><h2>{title}</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header>{children}
    </section>
  </div>;
}

const valueOf = variable => {
  if (variable.builtIn) return variable.sourceModule;
  if (variable.sourceKind === 'fixed') return variable.fixedValue;
  if (variable.sourceKind === 'reference') return variable.referenceMode === 'range' ? `${variable.referenceCode} · the row whose range holds {{${variable.lookupToken}}}` : `${variable.referenceCode} · ${variable.referenceKey}`;
  if (variable.sourceKind === 'statutory') { const table = statutoryLookup(variable.statutoryAgency); return `${table?.label || variable.statutoryAgency} · ${table?.values.find(([key]) => key === variable.statutoryValue)?.[1] || variable.statutoryValue} · row picked by {{${variable.lookupToken}}}`; }
  if (variable.sourceKind === 'result') return `${variable.resultCode} ${amountByCode(variable.resultCode)?.name || ''}`;
  if (variable.sourceKind === 'payItem') return payItemFieldLabel(variable, payItemNumberFields());
  if (variable.sourceKind === 'module') return `${moduleFieldLabel(variable.moduleField)}${String(variable.moduleField).startsWith('forecast:') ? ` (${variable.projectUsing === 'payroll' ? "this payroll's amount" : 'from the record'})` : ''}${variable.includePreviousEmployer ? ', with previous employer' : ''}`;
  return '';
};

/** Excel helpers shared by the two uploads: a template and the rejected file returned with an Errors column. */
export function downloadTemplate(name, columns, sample) {
  downloadFile(`${name}.xlsx`, makeXlsx(name, columns, sample ? [sample] : []), XLSX);
}
function returnErrors(fileName, columns, grid, rows) {
  const at = grid.findIndex(row => row.some(value => columns.map(column => column.toLowerCase()).includes(String(value ?? '').trim().toLowerCase())));
  const headers = grid[at].map(value => String(value ?? '').trim().toLowerCase());
  const values = rows.map(item => [...columns.map(column => { const index = headers.indexOf(column.toLowerCase()); return index < 0 ? '' : String(grid[item.row - 1]?.[index] ?? ''); }), item.problems.join(' ')]);
  downloadFile(`${String(fileName).replace(/\.[^.]+$/, '')}-errors.xlsx`, makeXlsx('Errors', [...columns, 'Errors'], values), XLSX);
}
export { returnErrors };

/* ===================================================================== Variables */

export function VariablesTab({ library = [], notify, canEdit, actor }) {
  const [custom, setCustom] = useState(() => readCustomVariables());
  const all = useMemo(() => readVariables(), [custom]);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState({});
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [uploading, setUploading] = useState(false);
  const references = useMemo(() => referencesOn(readActiveCompanyId()), []);
  const commit = rows => { writeCustomVariables(rows); setCustom(rows); };

  // Filter (17 Dec 2026): the Filter Table of Earning Configuration.
  const criteria = [
    { key: 'code', label: 'Name used in formulas', kind: 'text', get: item => `${item.code} ${item.name}` },
    { key: 'dataType', label: 'Type', kind: 'list', options: [...VARIABLE_TYPES] },
    { key: 'sourceKind', label: 'Where the number comes from', kind: 'list', options: SOURCE_KINDS.map(item => item.label), get: item => sourceLabel(item.sourceKind) },
    { key: 'clientMayChange', label: 'Client may change', kind: 'list', options: ['Yes', 'No'], get: item => (item.clientMayChange ? 'Yes' : 'No') },
    { key: 'usedIn', label: 'Used in a formula', kind: 'list', options: ['Yes', 'No'], get: item => (formulasUsing(item.code, library).length ? 'Yes' : 'No') },
    { key: 'status', label: 'Status', kind: 'list', options: ['Active', 'Inactive'], get: item => item.status || 'Active' },
  ];
  const visible = applyFilters(all.filter(item => `${item.code} ${item.name} ${item.description || ''}`.toLowerCase().includes(query.toLowerCase())), criteria, filters);

  const save = draft => {
    const outcome = saveVariable(draft, { rows: custom, actor, all });
    if (!outcome.ok) return outcome.message;
    commit(outcome.rows);
    appendAuditEvent({ companyId: 'central', actor, action: draft.id ? 'FormulaVariableUpdated' : 'FormulaVariableAdded', entityType: 'FormulaVariable', entityId: outcome.record.code, summary: outcome.message });
    notify({ type: 'success', message: outcome.message });
    setEditing(null);
    return '';
  };
  const toggle = variable => {
    const next = custom.map(row => (row.id === variable.id ? { ...row, status: row.status === 'Inactive' ? 'Active' : 'Inactive', updatedBy: actor, updatedAt: new Date().toISOString() } : row));
    commit(next);
    notify({ type: 'success', message: `Variable ${variable.code} set to ${variable.status === 'Inactive' ? 'Active' : 'Inactive'}.` });
  };
  const remove = variable => {
    const users = formulasUsing(variable.code, library);
    setDeleting(null);
    if (users.length) { notify({ type: 'error', message: `${variable.code} is used by ${users.join(', ')}, so it cannot be deleted. Set it to Inactive instead.` }); return; }
    commit(custom.filter(row => row.id !== variable.id));
    notify({ type: 'success', message: `Variable ${variable.code} deleted.` });
  };
  const importFile = async file => {
    let grid;
    try { grid = await readFirstSheet(file); } catch { const message = 'The file could not be read. Check that it is a valid Excel workbook (.xlsx).'; notify({ type: 'error', message }); return { ok: false, message }; }
    const outcome = checkVariableUpload(grid, { variables: all, actor, fieldOptions: moduleFieldOptions(readHrmData(readActiveCompanyId())), payItemFields: payItemNumberFields() });
    if (!outcome.ok) {
      if (outcome.rows?.length) returnErrors(file.name, VARIABLE_UPLOAD_COLUMNS, grid, outcome.rows);
      notify({ type: 'error', message: outcome.message });
      return outcome;
    }
    let rows = custom;
    outcome.rows.forEach(item => { rows = saveVariable(item.draft, { rows, actor, all: [...all, ...rows] }).rows; });
    commit(rows);
    appendAuditEvent({ companyId: 'central', actor, action: 'FormulaVariablesUploaded', entityType: 'FormulaVariable', entityId: file.name, summary: outcome.message });
    notify({ type: 'success', message: outcome.message });
    return outcome;
  };
  const exportCsv = () => {
    const header = ['Variable Code', 'Variable Name', 'Type', 'Source', 'Value or source', 'Client May Change', 'Minimum', 'Maximum', 'Default', 'Status', 'Used in'];
    const rows = visible.map(item => [item.code, item.name, item.dataType, sourceLabel(item.sourceKind), valueOf(item), item.clientMayChange ? 'Yes' : 'No', item.minValue || '', item.maxValue || '', item.defaultValue || '', item.status, formulasUsing(item.code, library).join(' ')]);
    downloadFile('atlas-formula-variables.csv', [header, ...rows].map(row => row.map(value => `"${String(value ?? '').replaceAll('"', '""')}"`).join(',')).join('\n'), 'text/csv');
    notify({ type: 'success', message: `Variables export prepared with ${rows.length} rows.` });
  };

  return <>
    <div className="config-toolbar basis-toolbar"><div className="workspace-copy"><h2>Variables</h2><p>The numbers a formula can use. Atlas supplies some itself. Add your own: a number you type, or a number Atlas already keeps for each employee (Basic Pay, a pay item on their record, a loan, a leave balance), a reference table row, or an amount payroll has already worked out.</p></div></div>
    <div className="config-toolbar basis-toolbar">
      <div className="search-box"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search variable code or name..." /><MagnifyingGlass /></div>
      <FilterControl criteria={criteria} filters={filters} setFilters={setFilters} />
      <div className="toolbar-spacer" />
      <button className="button secondary" onClick={exportCsv}>Export CSV</button>
      {canEdit && <button className="button secondary" onClick={() => setUploading(true)}><UploadSimple /> Upload</button>}
      {canEdit && <button className="button primary" onClick={() => setEditing(newVariable(actor))}><Plus /> Add variable</button>}
    </div>
    <div className="table-card config-table-card basis-table-card"><table className="config-table basis-table"><thead><tr>
      <th>Name</th><th>Name used in formulas</th><th>Type</th><th>Where the number comes from</th><th>Value or record</th><th>Client may change</th><th>Used in</th><th>Status</th><th>Action</th>
    </tr></thead><tbody>
      {visible.map(item => {
        const users = formulasUsing(item.code, library);
        return <tr key={item.id}>
          <td><div className="table-title-cell"><strong>{item.name}</strong>{item.description && <small>{item.description}</small>}</div></td>
          <td><code className="table-formula">{`{{${item.code}}}`}</code></td>
          <td>{item.dataType}{item.unit ? <small className="block-caption">{item.unit}</small> : null}</td>
          <td>{sourceLabel(item.sourceKind)}{item.builtIn && <small className="block-caption">Atlas, read-only</small>}</td>
          <td>{valueOf(item)}</td>
          <td>{item.clientMayChange ? `Yes${item.minValue !== '' || item.maxValue !== '' ? ` (${item.minValue || '—'} to ${item.maxValue || '—'})` : ''}` : 'No'}</td>
          <td>{users.length ? <span className="usage-chip" title={users.join(', ')}>{users.length} {users.length === 1 ? 'formula' : 'formulas'}</span> : <span className="usage-chip none">Not used yet</span>}</td>
          <td><span className={`status-pill ${String(item.status).toLowerCase()}`}>{item.status}</span></td>
          <td><div className="row-actions always">{item.builtIn || !canEdit
            ? <span className="row-lock" title={item.builtIn ? 'Supplied by Atlas from the module that owns it.' : 'Variables are maintained by P&A.'}><Lock weight="duotone" /></span>
            : <>
              <button onClick={() => setEditing(item)} aria-label={`Edit ${item.code}`}><PencilSimple /></button>
              <button onClick={() => toggle(item)} aria-label={`${item.status === 'Inactive' ? 'Activate' : 'Deactivate'} ${item.code}`}>{item.status === 'Inactive' ? <Check /> : <Prohibit />}</button>
              <button onClick={() => setDeleting(item)} aria-label={`Delete ${item.code}`}><Trash /></button>
            </>}</div></td>
        </tr>;
      })}
    </tbody></table>{!visible.length && <div className="empty-state">No variable matches the search.</div>}</div>
    <div className="pagination"><span>Displaying <strong>{visible.length}</strong> of {all.length} variables ({all.length - custom.length} from Atlas, {custom.length} added by P&amp;A)</span></div>
    {editing && <VariableForm record={editing} references={references} variables={all} onClose={() => setEditing(null)} onSave={save} />}
    {deleting && <Modal title="Delete variable" onClose={() => setDeleting(null)}><div className="modal-body"><p>Delete <strong>{deleting.code}</strong>? A variable a formula uses cannot be deleted; set it to Inactive instead.</p><div className="modal-actions"><button className="button secondary" onClick={() => setDeleting(null)}>Cancel</button><button className="button danger" onClick={() => remove(deleting)}>Delete</button></div></div></Modal>}
    {uploading && <Modal title="Upload variables" onClose={() => setUploading(false)}><div className="modal-body">
      <p className="field-hint">Columns: {VARIABLE_UPLOAD_COLUMNS.join(', ')}. Source is one of: From the employee's records, Fixed Value, A reference table row, An amount in the same payroll, The pay item it is used on. Every row is checked first; if one fails nothing is imported and the file comes back with an Errors column.</p>
      <button className="button secondary small" onClick={() => downloadTemplate('formula-variables-template', VARIABLE_UPLOAD_COLUMNS, ['meal_rate', 'Meal rate', 'Amount', 'Fixed Value', '150', '', '', '', '', 'Yes', '100', '300', '150', 'Daily meal allowance rate', '', '', ''])}><DownloadSimple /> Download template</button>
      <ImportDialog historyKey="formula-variables" onImport={importFile} onClose={() => setUploading(false)} />
    </div></Modal>}
  </>;
}

/** Atlas's view of one employee on a date, as payroll builds it, for "Check on an employee". */
function employeeView(companyId, employeeCode, date = todayIso()) {
  const employee = employeeRoster.find(item => item.code === employeeCode || item.employeeId === employeeCode);
  if (!employee) return null;
  // The check runs as of the latest payroll transaction (its payroll calendar year and period), or today when there is none.
  const latest = [...readPayrollRuns(companyId)].filter(item => item.payoutDate && item.status !== 'Cancelled').sort((left, right) => right.payoutDate.localeCompare(left.payoutDate))[0];
  const run = latest
    ? { ...latest, id: 'variable-check', config: { ...(latest.config || {}), formulaChoices: [] }, result: null }
    : { id: 'variable-check', companyId, periodStart: date, periodEnd: date, payoutDate: date, config: {}, population: { mode: 'Active/Inactive in 201', included: [], excluded: [] }, overrides: {} };
  const context = buildPayrollContext({ companyId, run, computations: readComputationLibrary(companyId), references: referencesOn(companyId, date) });
  return { employee: context.employees.find(item => item.employeeId === employee.employeeId) || employee, context, transaction: run };
}

/** The amount that picks the row of a table read by range: a field Atlas supplies or another variable (17 Dec 2026). */
function LookupPick({ value, onChange, variables = [], self = '' }) {
  const options = [
    ...Object.values(fieldMap).map(field => ({ value: field.code, label: field.label, group: 'Supplied by Atlas' })),
    ...variables.filter(item => !item.builtIn && item.code !== self && item.status !== 'Inactive').map(item => ({ value: item.code, label: item.name, group: 'Variables' })),
  ];
  return <div className="field-label">Amount that picks the row <span className="required">*</span>
    <SearchPick label="Amount that picks the row" placeholder="Search, for example taxable income" value={value || ''} onChange={onChange} options={options} />
    {value && <small className="field-hint">Written <code className="table-formula">{`{{${value}}}`}</code></small>}
  </div>;
}

/**
 * Add or edit a variable, in plain steps for P&A: name it, then say where the number comes from (17 Dec 2026: the
 * "Check it on an employee" step was removed).
 * The name used in formulas is made from the name; type, limits and the client rule are under More options.
 */
function VariableForm({ record, references, variables = [], onClose, onSave }) {
  const companyId = readActiveCompanyId();
  const options = useMemo(() => moduleFieldOptions(readHrmData(companyId)), [companyId]);
  const [draft, setDraft] = useState(record);
  const [codeTouched, setCodeTouched] = useState(Boolean(record.id));
  const [error, setError] = useState('');
  const [group, setGroup] = useState(() => (record.moduleField ? (options.find(item => item.id === record.moduleField)?.group || 'employee') : 'employee'));
  const set = patch => { setDraft(previous => ({ ...previous, ...patch })); setError(''); };
  const reference = references.find(item => item.code === draft.referenceCode);
  const kinds = SOURCE_KINDS.filter(item => item.kind !== 'payroll');
  const setName = name => set({ name, ...(codeTouched ? {} : { code: codeFromName(name) }) });
  const yearGroup = group === 'ytd' || group === 'forecast';
  const payItemGroups = useMemo(() => payItemNumberFields(), []);
  const pickField = id => { const field = options.find(item => item.id === id); set({ moduleField: id, ...(field ? { dataType: field.type } : {}) }); };
  const submit = event => { event.preventDefault(); const problem = onSave(draft); if (problem) setError(problem); };
  return <Modal title={record.id ? `Edit variable · ${record.name || record.code}` : 'Add variable'} onClose={onClose}>
    <form className="modal-body variable-form" onSubmit={submit}>
      <h3 className="variable-step">1. Name it</h3>
      <label className="field-label">Variable Name <span className="required">*</span><input value={draft.name} onChange={event => setName(event.target.value)} placeholder="Rice subsidy amount" /></label>
      {/* 17 Dec 2026: the Name used in formulas is always shown. It is made from the Variable Name until P&A types over it. */}
      <label className="field-label">Name used in formulas <span className="required">*</span>
        <input value={draft.code} readOnly={Boolean(record.id)} onChange={event => { setCodeTouched(true); set({ code: event.target.value.trim() }); }} placeholder="rice_subsidy_amount" aria-label="Name used in formulas" />
        <small className="field-hint">{record.id ? 'Cannot be changed after the first save; formulas already use it.' : <>Written in a formula as <code className="table-formula">{`{{${draft.code || 'rice_subsidy_amount'}}}`}</code>. Made from the Variable Name; you can type over it (small letters, numbers and _ only).{codeTouched && <> <button type="button" className="link-button" onClick={() => { setCodeTouched(false); set({ code: codeFromName(draft.name) }); }}>Make it from the name again</button></>}</>}</small>
      </label>

      <h3 className="variable-step">2. Where does the number come from?</h3>
      <div className="variable-source-list" role="radiogroup" aria-label="Where the number comes from">
        {kinds.map(item => <label key={item.kind} className={`variable-source${draft.sourceKind === item.kind ? ' selected' : ''}`}>
          <input type="radio" name="variable-source" checked={draft.sourceKind === item.kind} onChange={() => set({ sourceKind: item.kind })} />
          <span><strong>{item.label}</strong><small>{item.hint}</small></span>
        </label>)}
      </div>
      <div className="form-grid two-column">
        {draft.sourceKind === 'fixed' && <label className="field-label">The number <span className="required">*</span><input inputMode="decimal" value={draft.fixedValue} onChange={event => set({ fixedValue: event.target.value })} placeholder="150" /></label>}
        {draft.sourceKind === 'module' && <>
          <label className="field-label">Which record <span className="required">*</span><select value={group} onChange={event => { setGroup(event.target.value); set({ moduleField: '' }); }}>{MODULE_GROUPS.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}</select><small className="field-hint">{MODULE_GROUPS.find(item => item.key === group)?.module}</small></label>
          <label className="field-label">Which value <span className="required">*</span><select value={draft.moduleField} onChange={event => pickField(event.target.value)}><option value="">Select</option>{yearGroup
            ? <><optgroup label="Totals">{options.filter(item => item.group === group && !item.id.includes(':item:')).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</optgroup>
                <optgroup label="Pay items">{options.filter(item => item.group === group && item.id.includes(':item:')).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</optgroup></>
            : options.filter(item => item.group === group).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select><small className="field-hint">{yearGroup ? 'Counts the payroll calendar year of the transaction: the opening balance on the employee record plus posted payrolls before this one.' : "Each employee's own value is used. An employee who does not have it gets the Default under More options, or 0."}</small></label>
          {group === 'forecast' && <label className="field-label">Project using<select value={draft.projectUsing || 'record'} onChange={event => set({ projectUsing: event.target.value })}>{PROJECT_USING.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}</select><small className="field-hint">Paid so far + this amount × this and the payrolls left in the year. A loan or deduction stops at its balance.</small></label>}
          {yearGroup && !String(draft.moduleField).includes(":item:") && <label className="field-label checkbox-label variable-inline-check"><input type="checkbox" checked={Boolean(draft.includePreviousEmployer)} onChange={event => set({ includePreviousEmployer: event.target.checked })} /> Include previous employer<small className="field-hint">Adds the previous employer's gross taxable income or tax withheld, for a mid-year hire.</small></label>}
        </>}
        {draft.sourceKind === 'reference' && <>
          <label className="field-label">Reference table <span className="required">*</span><select value={draft.referenceCode} onChange={event => set({ referenceCode: event.target.value, referenceKey: '' })}><option value="">Select</option>{references.map(item => <option key={item.code} value={item.code}>{item.name} ({item.code})</option>)}</select></label>
          {/* 17 Dec 2026: a table can be read row by range, so one variable serves every employee whatever range they fall in. */}
          <label className="field-label">Which row <span className="required">*</span><select value={draft.referenceMode === 'range' ? 'range' : 'row'} onChange={event => set({ referenceMode: event.target.value, ...(event.target.value === 'range' ? { referenceKey: '' } : { lookupToken: '' }) })}>
            <option value="row">One row, the same for everyone</option>
            <option value="range">The row whose range holds each employee's amount</option>
          </select></label>
          {draft.referenceMode === 'range'
            ? <><LookupPick value={draft.lookupToken} onChange={lookupToken => set({ lookupToken })} variables={variables} self={draft.code} />
              <p className="field-hint full-width">Rows are named as ranges, for example 0.00 - 20,833.00, 20,833.01 - 33,332.00, 66,666.01 and above. {reference ? `${(reference.entries || []).filter(entry => rowRange(entry.key)).length} of ${(reference.entries || []).length} rows of ${reference.code} are ranges.` : ''} Payroll uses the row in force on the payout date; only one row may cover an amount.</p></>
            : <label className="field-label">Row <span className="required">*</span><select value={draft.referenceKey} onChange={event => set({ referenceKey: event.target.value })}><option value="">Select</option>{(reference?.entries || []).map(entry => <option key={entry.key} value={entry.key}>{entry.key} ({entry.value})</option>)}</select></label>}
        </>}
        {draft.sourceKind === 'statutory' && <>
          <label className="field-label">Statutory table <span className="required">*</span><select value={draft.statutoryAgency || ''} onChange={event => { const table = statutoryLookup(event.target.value); set({ statutoryAgency: event.target.value, statutoryValue: table?.values[0][0] || '', lookupToken: draft.lookupToken || table?.lookup || '' }); }}><option value="">Select</option>{STATUTORY_LOOKUPS.map(item => <option key={item.agency} value={item.agency}>{item.label}</option>)}</select></label>
          <label className="field-label">Which value <span className="required">*</span><select value={draft.statutoryValue || ''} onChange={event => set({ statutoryValue: event.target.value })}><option value="">Select</option>{(statutoryLookup(draft.statutoryAgency)?.values || []).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
          <LookupPick value={draft.lookupToken} onChange={lookupToken => set({ lookupToken })} variables={variables} self={draft.code} />
          <p className="field-hint full-width">Uses every row of the table: for each employee payroll finds the row whose range holds the amount above, in the version in force on the payout date (Payroll › Statutory Tables or Tax Tables). The withholding tax table uses the transaction's payment mode.</p>
        </>}
        {draft.sourceKind === 'result' && <label className="field-label">Which amount <span className="required">*</span><select value={draft.resultCode} onChange={event => set({ resultCode: event.target.value })}><option value="">Select</option>{PAYROLL_AMOUNT_GROUPS.map(name => <optgroup key={name} label={name}>{PAYROLL_AMOUNTS.filter(item => item.group === name).map(item => <option key={item.code} value={item.code}>{item.name}</option>)}</optgroup>)}</select></label>}
        {draft.sourceKind === 'payItem' && <label className="field-label full-width">Which number on the pay item <span className="required">*</span>
          <select value={draft.payItemField ? `${draft.payItemModule || payItemGroups.find(group => group.fields.some(field => field.key === draft.payItemField))?.moduleKey || ''}:${draft.payItemField}` : ''} onChange={event => { const [payItemModule, payItemField] = event.target.value.split(':'); set({ payItemModule: payItemModule || '', payItemField: payItemField || '' }); }}>
            <option value="">Select</option>
            {payItemGroups.filter(group => group.fields.length).map(group => <optgroup key={group.moduleKey} label={group.label}>{group.fields.map(field => <option key={field.key} value={`${group.moduleKey}:${field.key}`}>{field.label}</option>)}</optgroup>)}
          </select>
          <small className="field-hint">When a pay item uses the formula (Computation mapping), payroll reads this number from that pay item's own setup, for example the Amount of Rice Subsidy. Deductions and loans have no number on their setup; for their amounts use From the employee's records. A pay item without this number, or a formula linked in Payroll amounts, uses the Default under More options.</small>
        </label>}
      </div>

      <details className="variable-more"><summary>More options</summary>
        <div className="form-grid two-column">
          <label className="field-label">Type<select value={draft.dataType} onChange={event => set({ dataType: event.target.value })}>{VARIABLE_TYPES.map(type => <option key={type}>{type}</option>)}</select></label>
          <label className="field-label">Default<input inputMode="decimal" value={draft.defaultValue} onChange={event => set({ defaultValue: event.target.value })} placeholder="Used when there is no value" /></label>
          <label className="field-label checkbox-label full-width"><input type="checkbox" checked={Boolean(draft.clientMayChange)} onChange={event => set({ clientMayChange: event.target.checked })} /> A client may change the number on its own pay items</label>
          {draft.clientMayChange && <>
            <label className="field-label">Lowest allowed<input inputMode="decimal" value={draft.minValue} onChange={event => set({ minValue: event.target.value })} /></label>
            <label className="field-label">Highest allowed<input inputMode="decimal" value={draft.maxValue} onChange={event => set({ maxValue: event.target.value })} /></label>
          </>}
          <label className="field-label full-width">Description<textarea rows="2" value={draft.description} onChange={event => set({ description: event.target.value })} /></label>
        </div>
      </details>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="modal-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="submit" className="button primary">Save</button></div>
    </form>
  </Modal>;
}

/* ===================================================================== Payroll amounts */

/** Built-in and linked results for one employee, as the engine computes them, for the Test on an employee panel. */
export function testLink({ companyId, link, employeeCode, storage = globalThis.localStorage }) {
  const employee = employeeRoster.find(item => item.code === employeeCode || item.employeeId === employeeCode);
  if (!employee) return { ok: false, message: 'Choose an employee.' };
  // The half-month that holds the effective date, so the test is a whole cutoff, not a single day.
  const day = link.effectiveDate || todayIso();
  const firstHalf = Number(day.slice(8, 10)) <= 15;
  const lastDay = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).getUTCDate();
  const start = `${day.slice(0, 8)}${firstHalf ? '01' : '16'}`;
  const end = `${day.slice(0, 8)}${firstHalf ? '15' : String(lastDay).padStart(2, '0')}`;
  const run = {
    id: 'formula-link-test', companyId, transactionNumber: 'TEST', payrollType: 'Regular', paymentMode: employee.payroll?.paymentMode || 'Semi-monthly',
    year: Number(end.slice(0, 4)), month: ['January','February','March','April','May','June','July','August','September','October','November','December'][Number(end.slice(5, 7)) - 1], frequency: firstHalf ? 'First Half' : 'Second Half',
    periodStart: start, periodEnd: end, timekeepingStart: start, timekeepingEnd: end, payoutDate: end,
    config: { workDaysPerYear: 261, workHoursPerDay: 8, statutoryAgencies: { sss: true, philhealth: true, pagibig: true }, statutorySchedule: 'Every payroll (split)', computeTax: true, computeOvertimeAdjustment: true, computeAttendanceAdjustment: { absences: true, late: true, undertime: true } },
    population: { mode: 'Active/Inactive in 201', includeOnHold: true, included: [], excluded: [] }, overrides: {},
  };
  const base = buildPayrollContext({ companyId, run, storage, computations: readComputationLibrary(companyId), references: referencesOn(companyId, end) });
  const person = base.employees.find(item => item.employeeId === employee.employeeId) || employee;
  const builtIn = computeEmployeeLine({ employee: person, transaction: run, context: { ...base, formulaLinks: [] } });
  const linked = computeEmployeeLine({ employee: person, transaction: run, context: { ...base, formulaLinks: [{ ...link, id: 'test', status: 'Active' }] } });
  const sumOf = (line, code) => (line.steps || []).filter(step => step.code === code).reduce((total, step) => total + Number(step.amount || 0), 0);
  const step = (linked.steps || []).find(item => item.code === link.amountCode && item.linkedFormula);
  return {
    ok: true, name: employee.name, run,
    computed: Boolean((builtIn.steps || []).some(item => item.code === link.amountCode)),
    amount: { builtIn: sumOf(builtIn, link.amountCode), linked: sumOf(linked, link.amountCode) },
    gross: { builtIn: builtIn.grossPay, linked: linked.grossPay },
    net: { builtIn: builtIn.netPay, linked: linked.netPay },
    inputs: step?.inputs || {},
    problems: (linked.exceptions || []).filter(item => /linked formula/.test(item.message)).map(item => item.message),
  };
}

export function PayrollAmountsTab({ notify, canEdit, actor }) {
  const companyId = readActiveCompanyId();
  const company = useMemo(() => readCompanies().find(item => item.companyId === companyId), [companyId]);
  const name = company?.displayName || company?.legalName || 'the selected company';
  const library = useMemo(() => readComputationLibrary(companyId), [companyId]);
  const [links, setLinks] = useState(() => readLinks(companyId));
  const [group, setGroup] = useState('All groups');
  const [editing, setEditing] = useState(null);
  const [history, setHistory] = useState(null);
  const inForce = linksInForce(links, todayIso());
  const commit = rows => { writeLinks(companyId, rows); setLinks(rows); };

  const save = draft => {
    const problem = linkProblem(draft, { library, links, variables: readVariables() });
    if (problem) return problem;
    const stamp = new Date().toISOString();
    const record = { ...draft, companyId, id: draft.id || `link-${Date.now()}`, status: draft.status || 'Active', createdBy: draft.createdBy || actor, createdAt: draft.createdAt || stamp, updatedBy: actor, updatedAt: stamp };
    commit(draft.id ? links.map(row => (row.id === draft.id ? record : row)) : [...links, record]);
    const amount = amountByCode(record.amountCode);
    appendAuditEvent({ companyId, actor, action: 'FormulaLinkSaved', entityType: 'FormulaLink', entityId: record.amountCode, summary: `${amount.name} linked to ${record.formulaCode} from ${record.effectiveDate}` });
    notify({ type: 'success', message: `${amount.name} uses ${record.formulaCode} from ${usDate(record.effectiveDate)} for ${name}. Payrolls computed from that date use it; posted payrolls do not change.` });
    setEditing(null);
    return '';
  };
  const deactivate = row => {
    commit(links.map(item => (item.id === row.id ? { ...item, status: 'Inactive', updatedBy: actor, updatedAt: new Date().toISOString() } : item)));
    notify({ type: 'success', message: `The link of ${amountByCode(row.amountCode)?.name} to ${row.formulaCode} from ${usDate(row.effectiveDate)} is Inactive. The built-in computation applies again.` });
  };

  const visible = PAYROLL_AMOUNTS.filter(item => group === 'All groups' || item.group === group);
  return <>
    <div className="config-toolbar basis-toolbar"><div className="workspace-copy"><h2>Payroll amounts · {name}</h2><p>Every amount and rate payroll computes. Link a formula to an amount from an effective date and every payroll of {name} from that date uses it, on the payslip, the Payroll Register, the journal and every report that prints the amount. Statutory contributions, tax and the totals are locked. Each earning, bonus, deduction and loan takes its formula in Computation mapping.</p></div></div>
    <div className="config-toolbar basis-toolbar">
      <select className="compact-select" value={group} onChange={event => setGroup(event.target.value)} aria-label="Group"><option>All groups</option>{PAYROLL_AMOUNT_GROUPS.map(item => <option key={item}>{item}</option>)}</select>
      <div className="toolbar-spacer" />
    </div>
    <div className="table-card config-table-card basis-table-card"><table className="config-table basis-table"><thead><tr>
      <th>Code</th><th>Payroll amount or rate</th><th>Group</th><th>Computed by</th><th>Effective</th><th>Shows in</th><th>Action</th>
    </tr></thead><tbody>
      {visible.map(item => {
        const current = inForce[item.code];
        const formula = current && library.find(row => row.code === current.formulaCode);
        const dated = links.filter(row => row.amountCode === item.code);
        const upcoming = dated.filter(row => row.status !== 'Inactive' && row.effectiveDate > todayIso());
        return <tr key={item.code}>
          <td><strong>{item.code}</strong></td>
          <td>{item.name}</td>
          <td>{item.group}</td>
          <td>{item.locked
            ? <span className="row-lock-text"><Lock weight="duotone" /> Locked<small className="block-caption">{item.locked}</small></span>
            : current ? <div className="table-title-cell"><strong>{current.formulaCode} · {formula?.name || 'not assigned'}</strong><small><code className="table-formula">{formula?.expression}</code></small></div>
            : <span className="usage-chip none">Built-in</span>}{upcoming.length ? <small className="block-caption">Next: {upcoming[0].formulaCode} from {usDate(upcoming[0].effectiveDate)}</small> : null}</td>
          <td>{current ? usDate(current.effectiveDate) : '—'}</td>
          <td><small>{item.shows || '—'}</small></td>
          <td><div className="row-actions always">
            {item.locked || !canEdit ? <span className="row-lock" title={item.locked || 'Links are maintained by P&A.'}><Lock weight="duotone" /></span>
              : <button onClick={() => setEditing({ amountCode: item.code, formulaCode: current?.formulaCode || '', effectiveDate: todayIso(), note: '' })} aria-label={`Link a formula to ${item.name}`} title="Link a formula"><LinkSimple /></button>}
            {Boolean(dated.length) && <button onClick={() => setHistory(item)} aria-label={`Links of ${item.name}`} title="Dated links"><PencilSimple /></button>}
          </div></td>
        </tr>;
      })}
    </tbody></table></div>
    {editing && <LinkForm record={editing} library={library} companyId={companyId} onClose={() => setEditing(null)} onSave={save} />}
    {history && <Modal title={`Links · ${history.name}`} onClose={() => setHistory(null)}><div className="modal-body">
      <table className="config-table"><thead><tr><th>Formula</th><th>Effective Date</th><th>Status</th><th>Last changed</th><th /></tr></thead><tbody>
        {links.filter(row => row.amountCode === history.code).sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate)).map(row => <tr key={row.id}>
          <td>{row.formulaCode}</td><td>{usDate(row.effectiveDate)}</td><td><span className={`status-pill ${String(row.status).toLowerCase()}`}>{row.status}</span></td><td><small>{row.updatedBy} · {String(row.updatedAt || '').slice(0, 10)}</small></td>
          <td>{canEdit && row.status !== 'Inactive' && <div className="row-actions always"><button onClick={() => { setHistory(null); setEditing(row); }} aria-label="Edit link"><PencilSimple /></button><button onClick={() => deactivate(row)} aria-label="Deactivate link"><Prohibit /></button></div>}</td>
        </tr>)}
      </tbody></table>
      <div className="modal-actions"><button className="button secondary" onClick={() => setHistory(null)}>Close</button></div>
    </div></Modal>}
  </>;
}

function LinkForm({ record, library, companyId, onClose, onSave }) {
  const [draft, setDraft] = useState(record);
  const [error, setError] = useState('');
  const [employeeCode, setEmployeeCode] = useState(employeeRoster[1]?.code || employeeRoster[0]?.code || '');
  const [test, setTest] = useState(null);
  const amount = amountByCode(draft.amountCode);
  const choices = library.filter(item => item.status !== 'Inactive' && item.code !== record.amountCode);
  const formula = library.find(item => item.code === draft.formulaCode);
  const set = patch => { setDraft(previous => ({ ...previous, ...patch })); setError(''); setTest(null); };
  const runTest = () => {
    const problem = linkProblem(draft, { library, links: [], variables: readVariables() });
    if (problem) { setError(problem); return; }
    try { setTest(testLink({ companyId, link: draft, employeeCode })); } catch (cause) { setError(cause.message); }
  };
  const submit = event => { event.preventDefault(); const problem = onSave(draft); if (problem) setError(problem); };
  return <Modal title={`Link a formula · ${amount?.name}`} onClose={onClose} wide>
    <form className="modal-body" onSubmit={submit}>
      <div className="form-grid two-column">
        <label className="field-label">Payroll amount<input value={`${amount?.code} · ${amount?.name}`} disabled /></label>
        <label className="field-label">Formula <span className="required">*</span><select value={draft.formulaCode} onChange={event => set({ formulaCode: event.target.value })}><option value="">Select a formula assigned to this company</option>{choices.map(item => <option key={item.code} value={item.code}>{item.code} · {item.name}</option>)}</select></label>
        <label className="field-label">Effective Date <span className="required">*</span><input type="date" value={draft.effectiveDate} onChange={event => set({ effectiveDate: event.target.value })} /><small className="field-hint">Payrolls with a payout date on or after it use the formula.</small></label>
        <label className="field-label">Note<input value={draft.note || ''} onChange={event => set({ note: event.target.value })} placeholder="Reason for the link" /></label>
      </div>
      {formula && <p className="field-hint">Formula: <code className="table-formula">{formula.expression}</code></p>}
      <section className="formula-link-test">
        <h3><Flask weight="duotone" /> Test on an employee</h3>
        <div className="config-toolbar"><select className="compact-select" value={employeeCode} onChange={event => { setEmployeeCode(event.target.value); setTest(null); }} aria-label="Employee">{employeeRoster.map(item => <option key={item.code} value={item.code}>{item.code} · {item.name}</option>)}</select><button type="button" className="button secondary small" onClick={runTest}>Run test</button></div>
        {test && test.ok && <>
          <table className="config-table"><thead><tr><th /><th>Built-in</th><th>With {draft.formulaCode}</th><th>Difference</th></tr></thead><tbody>
            {[[amount?.name, test.amount], ['Gross pay', test.gross], ['Net pay', test.net]].map(([label, pair]) => <tr key={label}><td>{label}</td><td>{peso(pair.builtIn)}</td><td>{peso(pair.linked)}</td><td>{peso(Number(pair.linked) - Number(pair.builtIn))}</td></tr>)}
          </tbody></table>
          <small className="field-hint">{test.name}, payroll {usDate(test.run.periodStart)} to {usDate(test.run.periodEnd)}. A rate changes pay through the amounts priced from it (absences, tardiness, overtime), so gross and net move only when the employee has those.{test.computed ? '' : ` ${amount?.name} is not computed for this employee in that period; pick another employee.`}{Object.keys(test.inputs).length ? ` Values used: ${Object.entries(test.inputs).map(([key, value]) => `${key} = ${value}`).join(', ')}.` : ''}</small>
          {test.problems.map(message => <p key={message} className="form-error">{message}</p>)}
        </>}
      </section>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="modal-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="submit" className="button primary">Save link</button></div>
    </form>
  </Modal>;
}

export { FORMULA_UPLOAD_COLUMNS };

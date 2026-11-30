/**
 * Core ▸ Company Configuration ▸ Company Rules, as in Atlas: five tabs of preset rules grouped by section. Each rule
 * is switched on or off (some also take a value), the tooltip explains it and More Info opens the longer note.
 *
 * Kept apart from Payroll ▸ Policy Management (the policy register), which stays where it is. These choices are
 * company settings only: payroll computations follow the policy register, so nothing here changes a payroll.
 */
import { useMemo, useState } from 'react';
import { Info } from '@phosphor-icons/react';
import { ATLAS_COMPANY_RULES } from '../atlasCompanyRules.js';
import { appendAuditEvent } from '../companyRepository';
import { useRole } from '../RoleContext';
import { AtlasPage, readScoped, writeScoped } from './AtlasTable.jsx';

const STORAGE_KEY = 'atlas-core-company-rules-v1';
const THEME_KEY = 'atlas-core-company-theme-v1';

export const COMPANY_RULE_TABS = Object.freeze([
  ['PayAndEarnings', 'Pay and Earnings'],
  ['TimeManagementAndScheduling', 'Time Management & Scheduling'],
  ['AttendanceAndTimekeeping', 'Attendance & Timekeeping'],
  ['LeaveManagement', 'Leave Management'],
  ['GovernmentAndCompanyCompliance', 'Government & Company Compliance'],
]);

const SECTION_LABELS = {
  BasicPay: 'Basic Pay', DeMinimis: 'De Minimis', DeductionGovernmentAndCompany: 'Deduction - Government and Company', EarningsAndAllowances: 'Earnings and Allowances',
  LoansGovernmentAndCompany: 'Loans - Government and Company', ReceivablesReimbursements: 'Receivables / Reimbursements', Overtime: 'Overtime', OvertimeWithEarningCondition: 'Overtime with Earning Condition',
  BonusThresholdAnd13thMonth: '13th Month and Bonus Threshold', BreakAndMealHoursPerDay: 'Break and Meal Hours Per Day', CoreHoursRequiredFixedShift: 'Core Hours/Required Fixed Shift', Holidays: 'Holidays',
  RoundingOffOTAbsences: 'Rounding Off - OT, Absences, etc.', ShiftScheduleCreation: 'Shift Schedule Creation', WorkDaysFactorDaysPerYear: 'Work Days / Factor Days per Year', WorkHoursPerDay: 'Work Hours per Day',
  FlexibleTime: 'Flexible Time', Absences: 'Absences', Tardiness: 'Tardiness', TimeOffAndOrRestDay: 'Time Off and/or Rest Day', Undertime: 'Undertime',
  ClassificationForAbsences: 'Classification For Absences', ClassificationForUndertime: 'Classification For Undertime', ClassificationForTardiness: 'Classification For Tardiness', ClassificationForOvertime: 'Classification For Overtime',
  Leave: 'Leave', LeaveConversion: 'Leave Conversion', LeaveAccrual: 'Leave Accrual', MultipleBankAccountCompany: 'Multiple Bank Account - Company', MultipleBankAccountEmployee: 'Multiple Bank Account - Employee',
  MultipleCompanyBranches: 'Multiple Company Branches for Government Filing and Payment', Geotagging: 'Geotagging', TimeOffFiling: 'Time Off Filing',
};
const SECTION_ORDER = Object.keys(SECTION_LABELS);

/** The choices each Atlas rule dropdown offers. */
const DROPDOWN_OPTIONS = {
  BiWeeklyBasisOfComputation: ['Salaried Employees', 'Part-time Employees'],
  BasisForComputation: ['Hourly rate*40 hours', 'Daily rate', 'Comptagging - monthly', 'Comptagging - hourly'],
  OvertimeAmountBasis: ['Previous Amount', 'Current Amount'],
  WorkSetup: ['Work From Home', 'On-site'],
  UnitSetup: ['Hours', 'Days', 'Minutes'],
  BasisOfLeaveConversionAmount: ['Current', 'Previous'],
};

const plainText = html => String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();

export function CompanyRulesScreen({ onBack, notify, companyId }) {
  const { actor } = useRole();
  const [tab, setTab] = useState(COMPANY_RULE_TABS[0][0]);
  const [choices, setChoices] = useState(() => readScoped(STORAGE_KEY, {}, companyId));
  const [theme, setTheme] = useState(() => readScoped(THEME_KEY, { color: '#4f2d7f' }, companyId).color);
  const [moreInfo, setMoreInfo] = useState(null);

  const sections = useMemo(() => {
    const groups = new Map();
    ATLAS_COMPANY_RULES.filter(rule => rule.tab === tab).forEach(rule => {
      if (!groups.has(rule.section)) groups.set(rule.section, []);
      groups.get(rule.section).push(rule);
    });
    return [...groups.entries()].sort((a, b) => SECTION_ORDER.indexOf(a[0]) - SECTION_ORDER.indexOf(b[0]));
  }, [tab]);
  const activeCount = useMemo(() => ATLAS_COMPANY_RULES.filter(rule => rule.tab === tab && choices[rule.id]?.isActive).length, [tab, choices]);

  // Atlas saves each rule as it is changed.
  const update = (rule, patch) => {
    const next = { ...choices, [rule.id]: { ...(choices[rule.id] || {}), ...patch } };
    setChoices(next);
    writeScoped(STORAGE_KEY, next, companyId);
    appendAuditEvent({ companyId, actor, action: 'CompanyRuleChanged', entityType: 'Company Rules', entityId: String(rule.id), summary: `${rule.name.slice(0, 120)}: ${'isActive' in patch ? (patch.isActive ? 'on' : 'off') : `set to ${patch.value ?? patch.numericValue}`}` });
  };
  const saveTheme = value => {
    setTheme(value);
    writeScoped(THEME_KEY, { color: value }, companyId);
    notify({ type: 'success', message: 'Theme color saved.' });
  };

  const control = rule => {
    const state = choices[rule.id] || {};
    const toggle = <label className="atlas-check company-rule-switch"><input type="checkbox" role="switch" checked={Boolean(state.isActive)} onChange={event => update(rule, { isActive: event.target.checked })} /> <span>{rule.name}</span></label>;
    const select = <select value={state.value || ''} onChange={event => update(rule, { value: event.target.value })} disabled={rule.type === 'CheckboxWithDropdown' && !state.isActive}><option value="" disabled>Please select</option>{(DROPDOWN_OPTIONS[rule.dropdownType] || []).map(option => <option key={option}>{option}</option>)}</select>;
    const number = suffix => <span className="company-rule-number"><input type="number" min="0" step="any" value={state.numericValue ?? ''} disabled={rule.type === 'CheckboxWithNumericValue' && !state.isActive} onChange={event => update(rule, { numericValue: event.target.value })} />{suffix && <em>{suffix}</em>}</span>;
    if (rule.type === 'Checkbox') return toggle;
    if (rule.type === 'Dropdown') return <div className="company-rule-row"><span>{rule.name}</span>{select}</div>;
    if (rule.type === 'Number') return <div className="company-rule-row"><span>{rule.name} <span className="required">*</span></span>{number()}</div>;
    if (rule.type === 'Percentage') return <div className="company-rule-row"><span>{rule.name} <span className="required">*</span></span>{number('%')}</div>;
    if (rule.type === 'CheckboxWithDropdown') return <div className="company-rule-row">{toggle}{select}</div>;
    if (rule.type === 'CheckboxWithNumericValue') return <div className="company-rule-row">{toggle}{number()}</div>;
    return toggle;
  };

  return <AtlasPage title="Company Rules" breadcrumb="Core / Company Configuration / Company Rules" onBack={onBack} notify={notify} companyId={companyId}
    description="Switch on the rules that apply to this company. Payroll computations follow Payroll › Policy Management.">
    <section className="profile-form-card atlas-settings-card">
      <div className="config-toolbar atlas-toolbar">
        <div><h2>Theme Color</h2><p className="page-description">Select or customize your preferred color scheme</p></div>
        <div className="toolbar-spacer" />
        <label className="atlas-color-chip"><input type="color" value={theme} onChange={event => saveTheme(event.target.value)} aria-label="Theme Color" /> {theme}</label>
      </div>
    </section>
    <nav className="employee-tabs atlas-tabs">{COMPANY_RULE_TABS.map(([key, label]) => <button key={key} type="button" className={key === tab ? 'active' : ''} onClick={() => setTab(key)}>{label}</button>)}</nav>
    <p className="page-description">{activeCount} of {ATLAS_COMPANY_RULES.filter(rule => rule.tab === tab).length} rules switched on in this tab.</p>
    {sections.map(([section, rules]) => <section key={section} className="profile-form-card atlas-settings-card company-rule-section">
      <h2>{SECTION_LABELS[section] || section}</h2>
      <ul className="company-rule-list">
        {rules.map(rule => <li key={rule.id} title={plainText(rule.tooltip) || undefined}>
          <div className="company-rule-body">
            {control(rule)}
            {rule.description && <small className="page-description">{rule.description}</small>}
          </div>
          {rule.modalDescription && <button type="button" className="icon-button" aria-label={`More Info: ${rule.modalTitle || rule.name}`} title="More Info" onClick={() => setMoreInfo(rule)}><Info /></button>}
        </li>)}
      </ul>
    </section>)}
    {moreInfo && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setMoreInfo(null); }}>
      <section className="modal canonical-modal atlas-dialog" role="dialog" aria-label={moreInfo.modalTitle || 'More Info'} style={{ maxWidth: 760 }}>
        <header><h2>{moreInfo.modalTitle || 'More Info'}</h2></header>
        {/* Atlas's own More Info text (HTML from the Atlas rule seed). */}
        <div className="modal-body" dangerouslySetInnerHTML={{ __html: moreInfo.modalDescription }} />
        <footer className="modal-actions"><button type="button" className="button primary" onClick={() => setMoreInfo(null)}>Ok</button></footer>
      </section>
    </div>}
  </AtlasPage>;
}

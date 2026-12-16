import { DraggableOrder } from './DraggableOrder.jsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CaretDown,
  Check,
  DownloadSimple,
  Eye,
  FileCsv,
  FilePdf,
  FileText,
  Flask,
  Function,
  Link,
  LinkBreak,
  ArrowsLeftRight,
  Lock,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  PlusSquare,
  FileXls,
  Export as ExportIcon,
  SlidersHorizontal,
  Trash,
  UploadSimple,
  Users,
  Warning,
  X,
} from '@phosphor-icons/react';
import { downloadFile } from './fileDownload';
import { configFieldProblems, maxLengthOf, payrollsUsing, usedInPayroll } from './configValidation.js';
import { appendAuditEvent, defaultCompanyRecord, readActiveCompanyId } from './companyRepository';
import { useRole } from './RoleContext';
import { effectiveReferenceRow, referenceValues } from './ReferenceTables';
import { deMinimisLeaveDays, DM_LEAVE_NAME, DM_UNIT_DAYS, DM_UNIT_PERCENT, migrateDeMinimisRow, seedVersion } from './statutorySchedules.js';
import { effectiveVersion } from './statutoryService.js';
import { rejectUpload } from './uploadErrorLog.js';
import { DateInput } from './DateInput.jsx';
import { FilterControl, applyFilters } from './CbFilter.jsx';
import { formatUsDate } from './textFormat.js';
import {
  SCOPE_KINDS,
  coveredEmployees,
  departments,
  describeScope,
  employeeDirectory,
  employeeGroups,
  DATE_HIRED_RULES,
  coversEmployee,
  normalizeScope,
  scopeFromLegacyFields,
  seedScope,
} from './applicabilityScope';
import {
  computationScope,
  historyEntry,
  readComputationLibrary,
  readHistory,
  readReferences,
  resolveReferenceVersion,
  writeHistory,
} from './computationGovernance';
import {
  fields as approvedFields,
  describeParameterRange,
  fieldMap,
  formatParameterValue,
  fromDisplayValue,
  parameterUnit,
  parameterValueProblem,
  toDisplayValue,
} from './computationCatalog';
import {
  BINDABLE_MODULES,
  BINDING_KINDS,
  bindableTokens,
  bindingProblems,
  bindingSummary,
  boundDependencies,
  computationsForModule,
  evaluateBinding,
  isBindableModule,
  isEngineSupplied,
  normalizeBindings,
  numericFromText,
  parameterValueProblems,
  withFixedValueChange,
} from './computationBindings';


/**
 * The payment cycle a recurring item follows, and the periods of that cycle it
 * falls in. The modes are P&A's Annex A list. A mode with one period a cycle
 * offers no checklist: 'Every Payroll' is the only answer it has.
 */
export const CONFIG_PAYMENT_MODES = Object.freeze(['Hourly', 'Daily', 'Weekly', 'Bi-weekly', 'Four-weekly', 'Semi-monthly', 'Monthly', 'Piece-rate', 'Fixed rate', 'Quarterly', 'Yearly', 'One-time']);
const FREQUENCY_BY_MODE = Object.freeze({
  Monthly: ['Every Payroll'],
  'Semi-monthly': ['Every Payroll', 'First Half', 'Second Half'],
  Weekly: ['Every Payroll', 'First Week', 'Second Week', 'Third Week', 'Fourth Week', 'Fifth Week'],
  'Bi-weekly': ['Every Payroll', 'First Payroll', 'Second Payroll', 'Third Payroll'],
  Daily: ['Calendar View'],
  Yearly: ['Yearly'],
  'Piece-rate': ['Per work completed'],
  'Four-weekly': ['Every Payroll'],
  Quarterly: ['Every Payroll', 'First Quarter', 'Second Quarter', 'Third Quarter', 'Fourth Quarter'],
});
export const PAYROLL_PERIODS = Object.freeze(['Every Payroll', 'First Half', 'Second Half']);

/** The frequency choices a payment mode offers. */
export function frequencyOptions(paymentMode) {
  return FREQUENCY_BY_MODE[paymentMode] || ['Every Payroll'];
}

/**
 * The frequency, kept to what the payment mode offers. 'Every Payroll' means
 * every period of the mode, so it is never kept beside a named period, and a
 * change of mode drops the periods the new mode does not have.
 */
export function normalizeFrequency(paymentMode, value) {
  const options = frequencyOptions(paymentMode);
  const picked = String(value || '').split(',').map(item => item.trim()).filter(item => options.includes(item));
  if (!picked.length) return options[0];
  const named = picked.filter(item => item !== 'Every Payroll');
  return (named.length ? named : picked).join(', ');
}

// Before Payment Mode existed, the cycle itself was stored in `frequency`.
const LEGACY_CYCLES = Object.freeze({ 'One-time': 'One-time', Weekly: 'Weekly', 'Semi-monthly': 'Semi-monthly', Monthly: 'Monthly', Quarterly: 'Quarterly', Annually: 'Yearly' });

/** A record saved before Payment Mode existed, moved onto the payment mode and frequency pair. */
export function migrateSchedule(record = {}) {
  const legacy = LEGACY_CYCLES[record.frequency];
  const paymentMode = legacy && !frequencyOptions(record.paymentMode).includes(record.frequency) ? legacy : (record.paymentMode || 'Semi-monthly');
  return { ...record, paymentMode, frequency: normalizeFrequency(paymentMode, record.frequency) };
}

const usesSchedule = def => def.steps.some(step => step.fields.some(field => field.key === 'paymentMode'));

const scheduleFields = () => [
  { key: 'paymentMode', label: 'Payment Mode', type: 'select', options: CONFIG_PAYMENT_MODES, required: true, half: true },
  { key: 'frequency', label: 'Frequency', type: 'frequency', required: true, half: true },
];

// The effectivity window every recurring item carries. End Date, Period End and Hold Date are optional.
const dateSetFields = () => [
  { key: 'effectivityDate', label: 'Effectivity Date', type: 'date', required: true, half: true },
  { key: 'startDate', label: 'Start Date', type: 'date', required: true, half: true },
  { key: 'endDate', label: 'End Date', type: 'date', half: true },
  { key: 'periodStart', label: 'Period Start', type: 'select', options: PAYROLL_PERIODS, required: true, half: true },
  { key: 'periodEnd', label: 'Period End', type: 'select', options: PAYROLL_PERIODS, half: true },
  { key: 'holdDate', label: 'Hold Date', type: 'date', half: true },
];
/** Deduction Type on Deduction Configuration (3 Dec 2026). Records saved with the older types read as Normal. */
export const DEDUCTION_TYPES = Object.freeze(['Normal', 'Allowable Deduction', 'Withholding Tax', 'MP2']);

const DATE_SET_DEFAULTS = Object.freeze({ effectivityDate: '2026-01-01', startDate: '2026-01-01', periodStart: 'Every Payroll' });

/** What is wrong with the Employee Group filter of an earning or a bonus, in the words shown on the form. */
function employeeGroupProblems(draft, noun) {
  const problems = [];
  const assigned = normalizeScope(draft.applicability);
  if (assigned.scope === 'Date Hired' && !assigned.dateHired) problems.push(`Pick the Date Hired this ${noun} applies from.`);
  if (assigned.scope === 'Criteria') {
    const picked = (assigned.groups || []).length || (assigned.hired || []).length || Object.keys(assigned.extra || {}).length;
    if (!assigned.mode) problems.push('Select All Employee Group or Filter for Employee Group.');
    else if (assigned.mode === 'filter' && !picked) problems.push('Pick at least one value under Filter, or choose All Employee Group.');
  }
  return problems;
}

// Taxability decides the classifications on offer: a non-taxable earning is a receivable, De Minimis or other non-taxable.
const EARNING_CLASSIFICATIONS = Object.freeze({
  // Variable earnings are treated as part of basic pay (Earning Classification slide).
  Taxable: ['Regular Earning', 'Variable', 'Retirement', 'Fringe Benefit'],
  'Non-taxable': ['Receivable', 'De Minimis', 'Other Non-taxable'],
});

// GL Breakdown choices, as Annex A (D1 Reference Table Updated) lists them.
const EARNING_GL_BREAKDOWNS = Object.freeze(['Total as a whole', 'Per Employee', 'Per Department', 'Per Site', 'Per Job Title', 'Per Location', 'Per Job Level', 'Per Section']);

// The bases an earning can compute from, as the Earning Setup slides list them. "Amount" is a fixed amount.
const COMPUTATION_BASES = Object.freeze([
  'Current Basic Pay', 'Previous Basic Pay',
  'Current Taxable Variable Allowance per EE 201 Setup', 'Previous Taxable Variable Allowance per EE 201 Setup', 'Amount',
]);

// De Minimis benefits and their ceilings come from the statutory De Minimis table, never from a number typed on the earning.
// The Unused Leave Conversion row (Days) belongs to the De Minimis Leave Threshold, not to an earning.
// They come from the De Minimis version in effect today in Core > Statutory Tables (10 Dec 2026; before, the built-in 2026 rows).
const deMinimisVersionNow = () => { try { return effectiveVersion('deMinimis', new Date().toISOString().slice(0, 10)); } catch { return null; } };
const deMinimisBenefits = () => { const version = deMinimisVersionNow() || seedVersion('deMinimis', 2026, 1, true); return (version.rows || []).map(row => migrateDeMinimisRow(row, version.effectiveDate)).filter(row => row.thresholdUnit !== DM_UNIT_DAYS); };
const deMinimisEffectiveDate = () => { const date = String(deMinimisVersionNow()?.effectiveDate || '2026-01-01'); return `${date.slice(5, 7)}/${date.slice(8, 10)}/${date.slice(0, 4)}`; };
/** The statutory non-taxable leave days on a date: the Unused Leave Conversion row of the De Minimis version in effect. */
const statutoryLeaveDays = date => {
  try { return deMinimisLeaveDays(effectiveVersion('deMinimis', date || new Date().toISOString().slice(0, 10))) ?? 12; } catch { return 12; }
};
const deMinimisRule = draft => deMinimisBenefits().find(row => row.benefitName === draft.deMinimisBenefit);
const pesos = value => `₱ ${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
// Threshold Splitting is a percentage (0 to 100) or a peso amount that cannot exceed the Bonus Threshold; it applies to Non-taxable bonuses only.
const thresholdSplittingProblems = draft => {
  if (draft.taxability !== 'Non-taxable') return [];
  const raw = String(draft.thresholdSplitting ?? '').trim();
  if (!raw) return [];
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return ['Threshold Splitting Value must be a number of zero or more.'];
  if ((draft.thresholdSplittingType || 'Percentage') === 'Percentage') return value > 100 ? ['A percentage cannot be more than 100.'] : [];
  const ceiling = bonusThresholdValue();
  return ceiling !== undefined && value > ceiling ? [`The amount cannot be more than the Bonus Threshold of ${pesos(ceiling)}.`] : [];
};
// The annual non-taxable bonus threshold, from the Bonus Threshold reference table (undefined until a row is set up).
const bonusThresholdValue = () => { const value = effectiveReferenceRow('bonus-ceilings')?.ceiling; return value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : undefined; };
const HIERARCHY_RANKS = Object.freeze(Array.from({ length: 30 }, (_, index) => String(index + 1)));

/** The next free "ERN - 00001" style code for this company: one more than the highest used. */
function nextEarningCode(companyId) {
  const prefix = 'ERN - ';
  const used = readServiceConfiguration('earnings', companyId)
    .map(item => String(item.code || ''))
    .filter(code => code.startsWith(prefix))
    .map(code => Number(code.slice(prefix.length)) || 0);
  return `${prefix}${String(Math.max(0, ...used) + 1).padStart(5, '0')}`;
}

/** The next free "CML - 00001" style Company Loan code for this company, as Earning Configuration numbers ERN (11 Dec 2026). */
function nextCompanyLoanCode(companyId) {
  const prefix = 'CML - ';
  const used = readServiceConfiguration('loans', companyId)
    .map(item => String(item.code || ''))
    .filter(code => code.startsWith(prefix))
    .map(code => Number(code.slice(prefix.length)) || 0);
  return `${prefix}${String(Math.max(0, ...used) + 1).padStart(5, '0')}`;
}

/** The next free "BON - 0001" style code for this company: one more than the highest used. */
function nextBonusCode(companyId) {
  const prefix = 'BON - ';
  const used = readServiceConfiguration('bonuses', companyId)
    .map(item => String(item.code || ''))
    .filter(code => code.startsWith(prefix))
    .map(code => Number(code.slice(prefix.length)) || 0);
  return `${prefix}${String(Math.max(0, ...used) + 1).padStart(4, '0')}`;
}

/** The next free "DED - 00001" style code for this company, as for earnings and bonuses: one more than the highest used. */
function nextDeductionCode(companyId) {
  const prefix = 'DED - ';
  const used = readServiceConfiguration('deductions', companyId)
    .map(item => String(item.code || ''))
    .filter(code => code.startsWith(prefix))
    .map(code => Number(code.slice(prefix.length)) || 0);
  return `${prefix}${String(Math.max(0, ...used) + 1).padStart(5, '0')}`;
}


const baseModuleDefinitions = {
  earnings: {
    title: 'Earning Configuration',
    plural: 'earnings',
    description: 'Set up fixed or one-time earnings, recurring frequency, taxability, computation rules, and accounting mappings.',
    table: [
      ['code', 'Earning Code'], ['name', 'Earning Name'], ['type', 'Earning Type'], ['applicability', 'Applies To'], ['dmLink', 'DM Link'], ['status', 'Status'],
    ],
    // Three steps: details, setup and accounting. Payment mode, frequency and the effectivity dates are not asked for
    // here; a new earning takes the defaults below (Semi-monthly, Every Payroll, in effect from 01/01/2026).
    steps: [
      {
        title: 'Earning Details', fields: [
          // New earnings are numbered ERN - 00001, 00002 … ; the code stays editable.
          { key: 'code', label: 'Earning Code', required: true, half: true, placeholder: 'ERN - 00001', suggest: ({ companyId }) => nextEarningCode(companyId) },
          { key: 'name', label: 'Earning Name', required: true, half: true },
          { key: 'type', label: 'Earning Type', type: 'select', options: () => referenceValues('earning-config-types'), required: true },
          { key: 'applicability', label: 'Applies to', type: 'applicability', variant: 'earning', hideLabel: true },
          // Stamped with today when the earning is created and never editable.
          { key: 'dateCreated', label: 'Date Created', type: 'readonly', show: draft => (draft.dateCreated ? formatUsDate(draft.dateCreated) : '—'), half: true },
        ],
      },
      {
        title: 'Earning Setup', fields: [
          { key: 'cappedEarning', label: 'Capped Earning?', type: 'boolean', required: true, half: true },
          // The Capped Amount is not set here: it is entered per employee on the Employee Masterfile (Fixed Earnings).
          { key: 'adjustIfAbsent', label: 'Adjust If Absent?', type: 'boolean', required: true, half: true, rowStart: true },
          // Adjust If Absent opens the absence rules; they are hidden when it is No.
          // When the employee's absences reach the minimum, the Adjustment Earning chosen here is deducted.
          { key: 'adjustmentEarning', label: 'Adjustment Earning', type: 'select', searchable: true, options: (draft, { companyId } = {}) => [...new Set(readServiceConfiguration('earnings', companyId).filter(item => (item.status || 'Active') === 'Active' && item.id !== draft.id && item.name !== draft.name).map(item => item.name).filter(Boolean))], required: true, half: true, visible: draft => draft.adjustIfAbsent === 'Yes' },
          { key: 'minimumAbsent', label: 'Minimum Number of Absent', type: 'number', required: true, half: true, visible: draft => draft.adjustIfAbsent === 'Yes' },
          { key: 'autoCompute', label: 'Auto-compute?', type: 'boolean', required: true },
          // Auto-compute opens everything that computes the earning; they are hidden when it is No.
          { key: 'computationBasis', label: 'Computation Basis', type: 'select', options: COMPUTATION_BASES, required: true, half: true, visible: draft => draft.autoCompute === 'Yes' },
          { key: 'variableAllowance', label: 'Variable Allowance', type: 'select', searchable: true, options: () => referenceValues('variable-allowances'), required: true, half: true, visible: draft => draft.autoCompute === 'Yes' && /Variable Allowance/.test(draft.computationBasis || '') },
          { key: 'negativeComputation', label: 'Negative Computation?', type: 'boolean', half: true, visible: draft => draft.autoCompute === 'Yes' },
          { key: 'defaultAmount', label: 'Amount', type: 'number', required: true, half: true, visible: draft => draft.autoCompute === 'Yes' && draft.computationBasis === 'Amount' },
          // Daily, Hourly or Per Minute; Daily by default (30 Oct 2026).
          { key: 'unit', label: 'Unit', type: 'select', options: ['Daily', 'Hourly', 'Per Minute'], half: true, visible: draft => draft.autoCompute === 'Yes' },
          { key: 'taxability', label: 'Taxability', type: 'select', options: ['Taxable', 'Non-taxable'], required: true, half: true, rowStart: true },
          { key: 'classification', label: 'Non-taxable Classification', type: 'select', searchable: true, half: true, options: draft => EARNING_CLASSIFICATIONS[draft.taxability] || [...EARNING_CLASSIFICATIONS.Taxable, ...EARNING_CLASSIFICATIONS['Non-taxable']], required: true, visible: draft => draft.taxability === 'Non-taxable' },
          { key: 'includedInRate', label: 'Included in computing the daily/hourly rate?', type: 'boolean', required: true, visible: draft => ['De Minimis', 'Other Non-taxable'].includes(draft.classification) },
          { key: 'deMinimisBenefit', label: 'De Minimis Benefit', type: 'select', options: draft => [...new Set([...deMinimisBenefits().map(row => row.benefitName), ...(draft?.deMinimisBenefit ? [draft.deMinimisBenefit] : [])])], required: true, half: true, visible: draft => draft.classification === 'De Minimis' },
          { key: 'deMinimisThreshold', label: 'De Minimis Threshold', type: 'readonly', show: draft => (!deMinimisRule(draft) ? (draft.deMinimisBenefit ? 'Not in the De Minimis version in effect' : 'Pick a benefit') : deMinimisRule(draft).thresholdUnit === DM_UNIT_PERCENT ? `${Number(deMinimisRule(draft).ceiling)}% of minimum wage` : pesos(deMinimisRule(draft).ceiling)), half: true, visible: draft => draft.classification === 'De Minimis' },
          { key: 'deMinimisBasis', label: 'Threshold Basis', type: 'readonly', show: draft => deMinimisRule(draft)?.frequency || '—', half: true, visible: draft => draft.classification === 'De Minimis' },
          { key: 'deMinimisEffective', label: 'Threshold Effective Date', type: 'readonly', show: () => deMinimisEffectiveDate(), half: true, visible: draft => draft.classification === 'De Minimis' },
          // Once the De Minimis threshold is used up, the excess is taken off this benefit and paid under the earning chosen here (required).
          { key: 'deMinimisAdjustment', label: 'Adjustment after Threshold', type: 'select', searchable: true, required: true, options: (draft, { companyId } = {}) => [...new Set(readServiceConfiguration('earnings', companyId).filter(item => (item.status || 'Active') === 'Active' && item.taxability === 'Taxable' && item.id !== draft.id && item.name !== draft.name).map(item => item.name).filter(Boolean))], half: true, visible: draft => draft.classification === 'De Minimis' && draft.taxability === 'Non-taxable' },
          // Which earning a "specific earning" Gross Up applies to. The Gross Up policy decides how and for whom.
          { key: 'grossUp', label: 'Gross up this earning?', type: 'boolean', required: true, visible: draft => draft.taxability === 'Taxable' },
          // The workdays a year, entered for any earning; optional.
          { key: 'workDays', label: 'Work Days', type: 'number', half: true, rowStart: true, placeholder: 'e.g. 261' },
        ],
      },
      {
        title: 'Accounting Setup', fields: [
          { key: 'glBreakdown', label: 'GL Breakdown', type: 'select', options: EARNING_GL_BREAKDOWNS },
          { key: 'glName', label: 'GL Name', type: 'select', options: ['General Ledger Name 1', 'Payroll Expense', 'Employee Benefits'] },
          { key: 'subGlName', label: 'Sub-GL Name', type: 'select', options: ['Account Name', 'Salaries and Wages', 'Allowances'] },
        ],
      },
    ],
    filterCriteria: [
      { key: 'code', label: 'Earning Code', kind: 'text' }, { key: 'type', label: 'Earning Type', kind: 'list' }, { key: 'applicability', label: 'Employee Group', kind: 'group' },
      { key: 'taxability', label: 'Taxability', kind: 'list' }, { key: 'classification', label: 'Non-taxable Classification', kind: 'list' },
      { key: 'glBreakdown', label: 'GL Breakdown', kind: 'list' }, { key: 'glName', label: 'GL Name', kind: 'list' }, { key: 'subGlName', label: 'Sub GL Name', kind: 'list' },
      { key: 'status', label: 'Status', kind: 'list', options: ['Active', 'Inactive'] },
    ],
    // The formula fields of Computation Mapping show only when Auto-compute is Yes.
    computationVisible: draft => draft.autoCompute === 'Yes',
    // Shown at the end of the last step, Computation Mapping.
    finalFields: [
          { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
          // The date the earning goes Inactive on its own and is no longer offered in the system.
          { key: 'holdDate', label: 'Hold Date', type: 'date', half: true },
          // What the Status and Hold Date add up to, in words.
          { key: 'effectiveStatus', label: 'Effective Status', type: 'readonly', half: true, show: draft => effectiveStatusText(draft) },
          { key: 'remarks', label: 'Remarks', type: 'textarea', placeholder: 'Optional' },
    ],
    /** Hierarchy and limit are refused here, at the screen, rather than discovered at payroll. */
    validate: (draft, { companyId } = {}) => {
      const problems = employeeGroupProblems(draft, 'earning');
      return problems;
    },
    // A taxability change keeps only a classification that taxability still allows.
    derive: (draft, key) => (key === 'taxability' && !(EARNING_CLASSIFICATIONS[draft.taxability] || []).includes(draft.classification)
      ? { classification: EARNING_CLASSIFICATIONS[draft.taxability]?.[0] || '' } : null),
    defaults: { type: 'Normal', paymentMode: 'Semi-monthly', frequency: 'Every Payroll', ...DATE_SET_DEFAULTS, status: 'Active', cappedEarning: 'No', adjustIfAbsent: 'No', minimumAbsent: '0', autoCompute: 'Yes', grossUp: 'No', defaultAmount: '0', eligibleForReclassification: 'No', reclassDirection: 'Taxable to non-taxable', reclassPriority: '1', reclassCapBasis: 'No limit', reclassCap: '0', computationBasis: 'Current Basic Pay', variableAllowance: '', unit: 'Daily', negativeComputation: 'No', taxability: 'Non-taxable', classification: 'De Minimis', deMinimisBenefit: 'Rice Subsidy', includedInRate: 'No', workDays: '', glBreakdown: 'Per Employee', glName: 'General Ledger Name 1', subGlName: 'Account Name' },
    rows: [
      ['47218653', 'Salary', 'Normal'], ['47218654', 'Lecture Fee', 'Normal'], ['47218655', 'Basic Pay Adjustment', 'Basic Pay Adjustment'], ['47218656', 'Clothing Allowance', 'Allowance'], ['47218657', 'Special Privilege Leave', 'Special Privilege Leave'], ['47218658', 'Transportation Reimbursement', 'Reimbursement'], ['47218659', 'Undertime Adjustment', 'Undertime'], ['47218660', 'Late Adjustment', 'Late'], ['47218661', 'Meal Allowance', 'Allowance', { defaultAmount: '1500' }], ['47218662', 'Night Differential', 'Normal'],
      // Tagged for retirement so the Retirement engine can resolve its salary
      // basis from Earning Configuration instead of redefining the earnings.
      ['47218663', 'Transportation Allowance', 'Allowance', { classification: 'Retirement', taxability: 'Taxable', defaultAmount: '2000' }],
      ['47218664', 'Communication Allowance', 'Allowance', { classification: 'Retirement', taxability: 'Taxable', defaultAmount: '1000' }],
    ],
  },
  bonuses: {
    title: 'Bonus Configuration',
    plural: 'bonuses',
    // No Taxability field: the non-taxable and taxable split is derived from the remaining ₱90,000 ceiling.
    description: 'Define fixed or scheduled bonuses, the non-taxable threshold, employee coverage, schedules and ledger mappings.',
    table: [['code', 'Bonus Code'], ['name', 'Bonus Name'], ['type', 'Bonus Type'], ['taxability', 'Taxability'], ['threshold', 'Bonus Threshold'], ['applicability', 'Applies To'], ['status', 'Status']],
    steps: [
      { title: 'Bonus Details', fields: [
        // Numbered BON - 0001, 0002 … like earning codes; the code stays editable.
        { key: 'code', label: 'Bonus Code', required: true, half: true, placeholder: 'BON - 0001', suggest: ({ companyId }) => nextBonusCode(companyId) }, { key: 'name', label: 'Bonus Name', required: true, half: true },
        { key: 'type', label: 'Bonus Type', type: 'select', options: ['13th Month Pay', 'Performance Bonus', 'Signing Bonus', 'Productivity Bonus'], required: true },
        { key: 'applicability', label: 'Applies to', type: 'applicability', variant: 'earning', hideLabel: true },
        // Stamped with today when the bonus is created and never editable.
        { key: 'dateCreated', label: 'Date Created', type: 'readonly', show: draft => (draft.dateCreated ? formatUsDate(draft.dateCreated) : '—'), half: true, rowStart: true },
        // Payment Mode, Frequency and the effectivity, start, end and period dates are not asked for here; a new bonus takes the defaults below (Yearly, in effect from 01/01/2026).
      ] },
      { title: 'Bonus Setup', fields: [
        { key: 'cappedEarning', label: 'Capped Bonus?', type: 'boolean', required: true, half: true },
        // The Capped Amount is not set here: it is entered per employee on the Employee Masterfile (Fixed Bonuses).
        { key: 'autoCompute', label: 'Auto-compute?', type: 'boolean', required: true, half: true },
        // Auto-compute opens everything that computes the bonus; they are hidden when it is No.
        { key: 'computationBasis', label: 'Computation Basis', type: 'select', options: COMPUTATION_BASES, required: true, half: true, visible: draft => draft.autoCompute === 'Yes' },
        { key: 'variableAllowance', label: 'Variable Allowance', type: 'select', searchable: true, options: () => referenceValues('variable-allowances'), required: true, half: true, visible: draft => draft.autoCompute === 'Yes' && /Variable Allowance/.test(draft.computationBasis || '') },
        { key: 'negativeComputation', label: 'Negative Computation?', type: 'boolean', half: true, visible: draft => draft.autoCompute === 'Yes' },
        { key: 'defaultAmount', label: 'Amount', type: 'number', required: true, half: true, visible: draft => draft.autoCompute === 'Yes' && draft.computationBasis === 'Amount' },
        { key: 'unit', label: 'Unit', type: 'select', options: ['Daily', 'Hourly'], half: true, visible: draft => draft.autoCompute === 'Yes' },
        // Taxability sits with them: the threshold and the adjustment bonus follow it for a Non-taxable bonus.
        { key: 'taxability', label: 'Taxability', type: 'select', options: ['Taxable', 'Non-taxable'], required: true },
        // A taxable bonus has no non-taxable threshold to split, so both fields show only for a Non-taxable bonus.
        // Filled from the Bonus Threshold reference table, like the De Minimis Threshold; it is never typed here.
        { key: 'threshold', label: 'Bonus Threshold', type: 'readonly', show: () => (bonusThresholdValue() === undefined ? '—' : pesos(bonusThresholdValue())), half: true, visible: draft => draft.taxability === 'Non-taxable' },
        { key: 'thresholdSplittingType', label: 'Threshold Splitting Type', type: 'select', options: ['Percentage', 'Amount'], half: true, visible: draft => draft.taxability === 'Non-taxable' },
        // A percentage (0 to 100, decimals allowed) of the employee's remaining threshold, or a peso amount per run that never exceeds it.
        { key: 'thresholdSplitting', label: 'Threshold Splitting Value', type: 'number', half: true, visible: draft => draft.taxability === 'Non-taxable' },
        // Once the non-taxable threshold is used up, the excess is paid under the taxable bonus chosen here.
        { key: 'adjustmentAfterThreshold', label: 'Adjustment after Threshold', type: 'select', searchable: true, required: true, options: (draft, { companyId } = {}) => [...new Set(readServiceConfiguration('bonuses', companyId).filter(item => item.taxability === 'Taxable' && item.type === draft.type && (item.status || 'Active') === 'Active' && item.id !== draft.id && item.code !== draft.code).map(item => item.name).filter(Boolean))], visible: draft => draft.taxability === 'Non-taxable' },
      ] },
      { title: 'Accounting Setup', fields: [
        { key: 'glBreakdown', label: 'GL Breakdown', type: 'select', options: ['Per Employee', 'Per Department', 'Per Cost Center'] },
        { key: 'glName', label: 'GL Name', type: 'select', options: ['Bonus Expense', 'Employee Benefits'] },
        { key: 'subGlName', label: 'Sub-GL Name', type: 'select', options: ['13th Month Pay', 'Performance Incentives'] },
      ] },
    ],
    filterCriteria: [
      { key: 'code', label: 'Bonus Code', kind: 'text' }, { key: 'name', label: 'Bonus Name', kind: 'text' }, { key: 'type', label: 'Bonus Type', kind: 'list' },
      { key: 'applicability', label: 'Employee Group', kind: 'group' }, { key: 'taxability', label: 'Taxability', kind: 'list' }, { key: 'threshold', label: 'Bonus Threshold', kind: 'text' },
      { key: 'glBreakdown', label: 'GL Breakdown', kind: 'list' }, { key: 'glName', label: 'GL Name', kind: 'list' }, { key: 'subGlName', label: 'Sub-GL Name', kind: 'list' },
    ],
    // On the last step, Computation Mapping: the Bonus Mapping shows once a Basis of Computation is assigned, then Status, Hold Date and Remarks.
    bindingsVisible: draft => Boolean(String(draft.computationCode || '').trim()),
    mappingLabel: 'Bonus Mapping',
    finalFields: [
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
      // The date the bonus goes Inactive on its own and is no longer offered in the system.
      { key: 'holdDate', label: 'Hold Date', type: 'date', half: true },
      { key: 'effectiveStatus', label: 'Effective Status', type: 'readonly', half: true, show: draft => effectiveStatusText(draft) },
      { key: 'remarks', label: 'Remarks', type: 'textarea', placeholder: 'Optional' },
    ],
    validate: draft => [...employeeGroupProblems(draft, 'bonus'), ...thresholdSplittingProblems(draft)],
    defaults: { type: 'Performance Bonus', threshold: '90000', thresholdSplittingType: 'Percentage', thresholdSplitting: '100', cappedEarning: 'No', autoCompute: 'Yes',taxability: 'Non-taxable', amount: '0', paymentMode: 'Yearly', frequency: 'Yearly', ...DATE_SET_DEFAULTS, dateStart: '2026-01-01', status: 'Active', glBreakdown: 'Per Employee', glName: 'Bonus Expense', subGlName: 'Performance Incentives' },
    rows: [['BON-001', '13th Month Pay', '13th Month Pay'], ['BON-002', 'Performance Bonus', 'Performance Bonus'], ['BON-003', 'Signing Bonus', 'Signing Bonus'], ['BON-004', 'Productivity Incentive', 'Productivity Bonus'], ['BON-005', 'Service Award', 'Performance Bonus']],
  },
  deductionHierarchy: {
    title: 'Deduction Hierarchy',
    plural: 'deduction hierarchies',
    description: 'Set up the order in which company deductions are collected when net pay is short. The Take-Home Pay policy chooses which hierarchy payroll follows.',
    table: [['code', 'Hierarchy Code'], ['name', 'Hierarchy Name'], ['rankedItems', 'Deduction Order'], ['status', 'Status']],
    steps: [{ title: 'Hierarchy Details', fields: [
      { key: 'code', label: 'Hierarchy Code', required: true, half: true }, { key: 'name', label: 'Hierarchy Name', required: true, half: true },
      { key: 'rankedItems', label: 'Deduction Order', type: 'multiselect', variant: 'ranked', noun: 'deduction', options: (draft, { companyId }) => readServiceConfiguration('deductions', companyId).filter(item => (item.status || 'Active') === 'Active').map(item => item.name), required: true, hint: 'The first one is collected first when net pay is short. One that is not listed is collected after the ones that are.' },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
    ] }],
    defaults: { status: 'Active', rankedItems: '' },
    rows: [['DHY-001', 'Standard', 'Deduction Hierarchy', { rankedItems: '' }]],
  },
  loanHierarchy: {
    title: 'Company Loan Hierarchy',
    plural: 'company loan hierarchies',
    description: 'Set up the order in which company loans are collected when net pay is short. The Take-Home Pay policy chooses which hierarchy payroll follows.',
    table: [['code', 'Hierarchy Code'], ['name', 'Hierarchy Name'], ['rankedItems', 'Company Loan Order'], ['status', 'Status']],
    steps: [{ title: 'Hierarchy Details', fields: [
      { key: 'code', label: 'Hierarchy Code', required: true, half: true }, { key: 'name', label: 'Hierarchy Name', required: true, half: true },
      { key: 'rankedItems', label: 'Company Loan Order', type: 'multiselect', variant: 'ranked', noun: 'company loan', options: (draft, { companyId }) => readServiceConfiguration('loans', companyId).filter(item => (item.status || 'Active') === 'Active').map(item => item.name), required: true, hint: 'The first one is collected first when net pay is short. One that is not listed is collected after the ones that are.' },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
    ] }],
    defaults: { status: 'Active', rankedItems: '' },
    rows: [['LHY-001', 'Standard', 'Company Loan Hierarchy', { rankedItems: '' }]],
  },

  deductions: {
    title: 'Deduction Configuration',
    plural: 'deductions',
    description: 'Configure deductions, their type, when they end, whether employees see them, and the accounting setup.',
    table: [['code', 'Deduction Code'], ['name', 'Deduction Name'], ['type', 'Deduction Type'], ['applicability', 'Employee Group'], ['endBasis', 'Ends On'], ['status', 'Status']],
    // Three steps (11 Dec 2026): the details (with Employee Group and Employee Names as on Earning Configuration), the
    // Computation Mapping (Computation Binding, Basis of Computation, Variable Mapping), then the accounting setup (GL
    // fields, optional) with Status, Hold Date, Effective Status and Remarks. Amounts, tax treatment and net-pay handling
    // are not asked here; a new deduction takes the defaults below and the employee's own deduction holds its figures.
    bindingStep: 2,
    steps: [
      { title: 'Deduction Details', fields: [
        { key: 'code', label: 'Deduction Code', required: true, half: true, placeholder: 'DED - 00001', suggest: ({ companyId }) => nextDeductionCode(companyId) }, { key: 'name', label: 'Deduction Name', required: true, half: true },
        { key: 'type', label: 'Deduction Type', type: 'select', options: DEDUCTION_TYPES, required: true },
        { key: 'applicability', label: 'Employee Group', type: 'applicability', variant: 'earning', hideLabel: true, noun: 'deduction' },
        // The deduction ends on its own when the outstanding balance reaches zero, or on the end date in the setup (3 Dec 2026).
        { key: 'endBasis', label: 'Is Based on Outstanding Balance or End Date', type: 'radio', options: ['Outstanding Balance', 'End Date'], required: true },
        // Shows the deduction in the employee's 201 record with their entitlements, for HR reference and auditing.
        { key: 'displayInEmployeeView', label: 'Display in Employee View', type: 'boolean', required: true },
      ] },
      { title: 'Accounting Setup', fields: [
        { key: 'glBreakdown', label: 'GL Breakdown', type: 'select', options: ['Per Employee', 'Per Department', 'Per Cost Center'] },
        { key: 'glName', label: 'GL Name', type: 'select', options: ['Payroll Deductions', 'Employee Receivable'] },
        { key: 'subGlName', label: 'Sub-GL Name', type: 'select', options: ['Company Deductions', 'Other Receivables'] },
      ] },
    ],
    validate: draft => employeeGroupProblems(draft, 'deduction'),
    filterCriteria: [
      { key: 'code', label: 'Deduction Code', kind: 'text' },
      { key: 'applicability', label: 'Employee Group', kind: 'group' }, { key: 'type', label: 'Deduction Type', kind: 'list', options: DEDUCTION_TYPES },
      { key: 'endBasis', label: 'Is Based on Outstanding Balance or End Date', kind: 'list', options: ['Outstanding Balance', 'End Date'] },
      { key: 'displayInEmployeeView', label: 'Display in Employee View', kind: 'list', options: ['Yes', 'No'] },
      { key: 'glBreakdown', label: 'GL Breakdown', kind: 'list' }, { key: 'glName', label: 'GL Name', kind: 'list' }, { key: 'subGlName', label: 'Sub GL Name', kind: 'list' },
      { key: 'status', label: 'Status', kind: 'list', options: ['Active', 'Inactive'] },
    ],
    // Shown at the end of the last step, as on Earning Configuration: Status, Hold Date and the Effective Status they add up to.
    finalFields: [
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
      // The date the deduction goes Inactive on its own and is no longer offered in the system.
      { key: 'holdDate', label: 'Hold Date', type: 'date', half: true },
      { key: 'effectiveStatus', label: 'Effective Status', type: 'readonly', half: true, show: draft => effectiveStatusText(draft) },
      { key: 'remarks', label: 'Remarks', type: 'textarea', placeholder: 'Optional' },
    ],
    // The number of deductions and the total belong to the employee's own deduction record, not to the company configuration.
    defaults: { type: 'Normal', endBasis: 'Outstanding Balance', displayInEmployeeView: 'No', basis: 'Fixed Amount', amount: '500', paymentMode: 'Semi-monthly', frequency: 'Every Payroll', ...DATE_SET_DEFAULTS, partOfNetPay: 'Yes', tax: 'Post-tax', takeHomeTreatment: 'Partial Deduction', status: 'Active', glBreakdown: 'Per Employee', glName: 'Payroll Deductions', subGlName: 'Company Deductions' },
    rows: [['DED-001', 'Uniform Deduction', 'Normal', { amount: '500', hierarchyPriority: '21' }], ['DED-002', 'Cooperative Dues', 'Normal', { amount: '750', hierarchyPriority: '22' }], ['DED-003', 'Cash Advance', 'Normal', { amount: '1000', hierarchyPriority: '23' }], ['DED-004', 'Equipment Charge', 'Normal', { amount: '900', endBasis: 'End Date', hierarchyPriority: '24' }], ['DED-005', 'Union Dues', 'Allowable Deduction', { amount: '350', hierarchyPriority: '25' }], ['DED-006', 'Health Insurance', 'Normal', { amount: '1200', displayInEmployeeView: 'Yes', hierarchyPriority: '26' }]],
  },
  loans: {
    title: 'Company Loan',
    plural: 'company loans',
    description: 'Set up company loan types, employee coverage, the formula that computes them, and the accounting setup.',
    table: [['code', 'Code'], ['name', 'Company Loan Name'], ['type', 'Company Loan Type'], ['applicability', 'Employee Group'], ['status', 'Status']],
    // Three steps (11 Dec 2026): the details; the Computation Mapping (Computation Binding, Basis of Computation, Variable
    // Mapping); the accounting setup (GL fields, optional) with Status, Hold Date and Effective Status, as on Earning
    // Configuration. Principal, interest, terms and amortization are the employee's own (Employee Masterfile > Loans).
    bindingStep: 2,
    steps: [
      { title: 'Company Loan Details', fields: [
        { key: 'code', label: 'Company Loan Code', required: true, half: true, placeholder: 'CML - 00001', suggest: ({ companyId }) => nextCompanyLoanCode(companyId) },
        { key: 'name', label: 'Company Loan Name', required: true, half: true },
        { key: 'type', label: 'Company Loan Type', type: 'select', options: ['Salary Loan', 'Emergency Loan', 'Educational Loan', 'Calamity Loan'], required: true },
        { key: 'applicability', label: 'Employee Group', type: 'applicability', variant: 'earning', hideLabel: true, noun: 'company loan' },
      ] },
      { title: 'Accounting Setup', fields: [
        { key: 'glBreakdown', label: 'GL Breakdown', type: 'select', options: ['Per Employee', 'Per Department', 'Per Cost Center'] },
        { key: 'glName', label: 'GL Name', type: 'select', options: ['Loans Receivable', 'Employee Receivable'] },
        { key: 'subGlName', label: 'Sub-GL Name', type: 'select', options: ['Company Loans', 'Other Receivables'] },
      ] },
    ],
    validate: draft => employeeGroupProblems(draft, 'company loan'),
    filterCriteria: [
      { key: 'code', label: 'Code', kind: 'text' }, { key: 'type', label: 'Company Loan Type', kind: 'list' },
      { key: 'applicability', label: 'Employee Group', kind: 'group' },
      { key: 'glBreakdown', label: 'GL Breakdown', kind: 'list' }, { key: 'glName', label: 'GL Name', kind: 'list' }, { key: 'subGlName', label: 'Sub GL Name', kind: 'list' },
      { key: 'status', label: 'Status', kind: 'list', options: ['Active', 'Inactive'] },
    ],
    finalFields: [
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
      // The date the company loan goes Inactive on its own and is no longer offered in the system.
      { key: 'holdDate', label: 'Hold Date', type: 'date', half: true },
      { key: 'effectiveStatus', label: 'Effective Status', type: 'readonly', half: true, show: draft => effectiveStatusText(draft) },
      // Kept on the record and written to the audit trail as the reason of the change (11 Dec 2026).
      { key: 'remarks', label: 'Remarks', type: 'textarea', placeholder: 'Optional' },
    ],
    defaults: { type: 'Salary Loan', glBreakdown: 'Per Employee', glName: 'Loans Receivable', subGlName: 'Company Loans', paymentMode: 'Monthly', frequency: 'Every Payroll', ...DATE_SET_DEFAULTS, balanceHandling: 'Partial Deduction', interestMethod: 'Simple', status: 'Active' },
    rows: [['CML - 00001', 'Employee Salary Loan', 'Salary Loan', { hierarchyPriority: '11' }], ['CML - 00002', 'Emergency Assistance', 'Emergency Loan', { hierarchyPriority: '12' }], ['CML - 00003', 'School Support Loan', 'Educational Loan', { hierarchyPriority: '13' }], ['CML - 00004', 'Calamity Assistance', 'Calamity Loan', { hierarchyPriority: '14' }]],
  },
  allowances: {
    title: 'Variable Allowance Configuration',
    plural: 'variable allowances',
    description: 'Configure allowance references, unit basis, derived rates, timekeeping inputs, effective dates, and payroll periods.',
    table: [['code', 'Allowance Code'], ['name', 'Allowance Name'], ['type', 'Unit Basis'], ['taxability', 'Taxability'], ['timekeeping', 'Timekeeping'], ['status', 'Status']],
    steps: [{ title: 'Allowance Details', fields: [
      { key: 'code', label: 'Allowance Code', required: true, half: true }, { key: 'name', label: 'Allowance Name', required: true, half: true },
      { key: 'type', label: 'Unit Basis', type: 'select', options: ['Monthly', 'Daily', 'Hourly', 'Per Minute'], required: true, half: true },
      { key: 'amount', label: 'Default Amount', type: 'number', required: true, half: true }, { key: 'factorDays', label: 'Factor Days', type: 'number', required: true, half: true },
      { key: 'workHours', label: 'Work Hours per Day', type: 'number', required: true, half: true }, { key: 'timekeeping', label: 'Use Timekeeping Units?', type: 'boolean', half: true },
      { key: 'taxability', label: 'Taxability', type: 'select', options: ['Taxable', 'Non-taxable', 'De Minimis'], required: true, half: true },
      { key: 'effectiveDate', label: 'Effective Date', type: 'date', required: true, half: true }, { key: 'period', label: 'Applicable Payroll Period', type: 'select', options: ['Every Payroll', 'First Half', 'Second Half'], required: true, half: true },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
    ] }],
    defaults: { type: 'Monthly', amount: '0', factorDays: '261', workHours: '8', timekeeping: 'No', taxability: 'Taxable', effectiveDate: '2026-01-01', period: 'Every Payroll', status: 'Active' },
    rows: [['ALL-001', 'Transportation Allowance', 'Monthly'], ['ALL-002', 'Meal Allowance', 'Daily'], ['ALL-003', 'Communication Allowance', 'Monthly'], ['ALL-004', 'Night Shift Allowance', 'Hourly']],
  },
  governmentLoans: {
    title: 'Government Loan Configuration',
    plural: 'government loans',
    description: 'Maintain government loan references, agencies, collection frequencies, effective periods, and posting priority.',
    table: [['code', 'Loan Code'], ['name', 'Loan Name'], ['type', 'Agency'], ['frequency', 'Frequency'], ['priority', 'Priority'], ['status', 'Status']],
    steps: [{ title: 'Government Loan Details', fields: [
      { key: 'code', label: 'Loan Code', required: true, half: true }, { key: 'name', label: 'Loan Name', required: true, half: true },
      { key: 'type', label: 'Agency', type: 'select', options: ['SSS', 'HDMF'], required: true, half: true },
      { key: 'frequency', label: 'Payment Frequency', type: 'select', options: ['Every Payroll', 'First Half', 'Second Half', 'Monthly'], required: true, half: true },
      { key: 'priority', label: 'Deduction Priority', type: 'number', required: true, half: true }, { key: 'balanceHandling', label: 'Insufficient Net Pay Handling', type: 'select', options: ['Defer Balance', 'Partial Deduction', 'Deduct in Full'], required: true, half: true },
      { key: 'amortization', label: 'Default Amortization', type: 'number', required: true, half: true },
      { key: 'openingBalance', label: 'Opening Balance for Simulation', type: 'number', required: true, half: true },
      { key: 'effectiveDate', label: 'Effective Date', type: 'date', required: true, half: true }, { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
    ] }],
    defaults: { type: 'SSS', frequency: 'Monthly', priority: '5', balanceHandling: 'Partial Deduction', amortization: '1000', openingBalance: '12000', effectiveDate: '2026-01-01', status: 'Active' },
    rows: [['GL-001', 'SSS Salary Loan', 'SSS', { priority: '5', amortization: '1000', openingBalance: '12000' }], ['GL-002', 'SSS Calamity Loan', 'SSS', { priority: '6', amortization: '700', openingBalance: '8400' }], ['GL-003', 'HDMF Multi-Purpose Loan', 'HDMF', { priority: '7', amortization: '800', openingBalance: '9600' }], ['GL-004', 'HDMF Calamity Loan', 'HDMF', { priority: '8', amortization: '650', openingBalance: '7800' }]],
  },
  timeAttendance: {
    title: 'Time & Attendance Configuration',
    plural: 'time and attendance policies',
    description: 'Define work hours, breaks, core hours, shift schedules, flexible time and rounding rules used by payroll and attendance integrations.',
    table: [['code', 'Policy Code'], ['name', 'Policy Name'], ['type', 'Policy Type'], ['applicability', 'Applies To'], ['effectiveDate', 'Effective Date'], ['status', 'Status']],
    steps: [
      { title: 'Time Policy Details', fields: [
        { key: 'code', label: 'Policy Code', required: true, half: true }, { key: 'name', label: 'Policy Name', required: true, half: true },
        { key: 'type', label: 'Policy Type', type: 'select', options: ['Work Hours', 'Break Hours', 'Core Hours', 'Shift Schedule', 'Flexible Time', 'Rounding'], required: true, half: true },
        { key: 'applicability', label: 'Applies to', type: 'applicability' },
        { key: 'effectiveDate', label: 'Effective Date', type: 'date', required: true, half: true },
        { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
      ] },
      { title: 'Schedule and Rounding', fields: [
        { key: 'startTime', label: 'Start Time', type: 'time', required: true, half: true }, { key: 'endTime', label: 'End Time', type: 'time', required: true, half: true },
        { key: 'breakMinutes', label: 'Break Minutes', type: 'number', required: true, half: true }, { key: 'coreHours', label: 'Core Hours', type: 'number', required: true, half: true },
        { key: 'graceMinutes', label: 'Grace Minutes', type: 'number', half: true }, { key: 'roundingRule', label: 'Rounding Rule', type: 'select', options: ['None', 'Nearest 5 minutes', 'Nearest 15 minutes', 'Round down', 'Round up'], required: true, half: true },
        { key: 'approvalRequired', label: 'Approval Required?', type: 'boolean', half: true },
      ] },
    ],
    defaults: { type: 'Work Hours', effectiveDate: '2026-01-01', status: 'Active', startTime: '08:00', endTime: '17:00', breakMinutes: '60', coreHours: '8', graceMinutes: '5', roundingRule: 'Nearest 5 minutes', approvalRequired: 'Yes' },
    rows: [['TNA-001', 'Standard Work Hours', 'Work Hours'], ['TNA-002', 'Standard Meal Break', 'Break Hours'], ['TNA-003', 'Makati Core Hours', 'Core Hours'], ['TNA-004', 'Flexible Office Schedule', 'Flexible Time'], ['TNA-005', 'Five-Minute Rounding', 'Rounding']],
  },
  overtime: {
    title: 'Overtime Rate Management',
    plural: 'overtime policies',
    description: 'Maintain effective-dated overtime codes, day-type rates, attendance conditions, approval controls and employee/group assignments.',
    table: [['code', 'OT Code'], ['name', 'OT Policy Name'], ['type', 'Day Type'], ['applicability', 'Applies To'], ['effectiveDate', 'Effective Date'], ['status', 'Status']],
    steps: [
      { title: 'Overtime Identity', fields: [
        { key: 'code', label: 'OT Code', required: true, half: true }, { key: 'name', label: 'OT Policy Name', required: true, half: true },
        { key: 'type', label: 'Day Type', type: 'select', options: ['Regular Workday', 'Rest Day', 'Special Non-working Holiday', 'Regular Holiday', 'Holiday Rest Day'], required: true, half: true },
        { key: 'applicability', label: 'Applies to', type: 'applicability' },
        { key: 'effectiveDate', label: 'Effective Date', type: 'date', required: true, half: true },
        { key: 'effectiveTo', label: 'Effective To', type: 'date', half: true }, { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
      ] },
      { title: 'Rates and Conditions', fields: [
        { key: 'workDaysPerYear', label: 'Work Days per Year', type: 'number', required: true, half: true },
        { key: 'preShift', label: 'Pre-shift Rate (%)', type: 'number', required: true, half: true }, { key: 'regularOvertime', label: 'Regular OT Rate (%)', type: 'number', required: true, half: true },
        { key: 'nightShiftDifferential', label: 'Night Shift Differential (%)', type: 'number', required: true, half: true }, { key: 'regularOTWithNSD', label: 'Regular OT with NSD (%)', type: 'number', required: true, half: true },
        { key: 'firstXHours', label: 'First X Hours Rate (%)', type: 'number', required: true, half: true }, { key: 'excessOverXHours', label: 'Excess Over X Hours Rate (%)', type: 'number', required: true, half: true },
        { key: 'attendanceCondition', label: 'Attendance Condition', type: 'select', options: ['Approved overtime only', 'Present on scheduled day', 'No condition'], required: true },
        { key: 'approvalRequired', label: 'Approval Required?', type: 'boolean', half: true }, { key: 'approvalLevel', label: 'Approval Level', type: 'select', options: ['Supervisor', 'Manager', 'Payroll Administrator'], required: true, half: true },
      ] },
    ],
    defaults: { type: 'Regular Workday', effectiveDate: '2026-01-01', status: 'Active', workDaysPerYear: '261', preShift: '125', regularOvertime: '125', nightShiftDifferential: '110', regularOTWithNSD: '137.5', firstXHours: '125', excessOverXHours: '130', attendanceCondition: 'Approved overtime only', approvalRequired: 'Yes', approvalLevel: 'Supervisor' },
    rows: [['OT-001', 'Regular Day Overtime', 'Regular Workday'], ['OT-002', 'Rest Day Overtime', 'Rest Day', { regularOvertime: '130' }], ['OT-003', 'Special Holiday Overtime', 'Special Non-working Holiday', { regularOvertime: '130' }], ['OT-004', 'Regular Holiday Overtime', 'Regular Holiday', { regularOvertime: '200' }]],
  },
  leaveBenefits: {
    title: 'Benefits & Leave Configuration',
    plural: 'leave and benefit policies',
    description: 'Configure leave types, eligibility, accrual, carryover, forfeiture, cash conversion and effective periods without duplicating statutory reference tables.',
    table: [['code', 'Policy Code'], ['name', 'Leave / Benefit Name'], ['type', 'Leave Type'], ['applicability', 'Applies To'], ['effectiveDate', 'Effective Date'], ['status', 'Status']],
    steps: [
      { title: 'Leave or Benefit Details', fields: [
        { key: 'code', label: 'Policy Code', required: true, half: true }, { key: 'name', label: 'Leave / Benefit Name', required: true, half: true },
        { key: 'type', label: 'Leave Type', type: 'select', options: ['Vacation Leave', 'Sick Leave', 'Emergency Leave', 'Maternity Leave', 'Paternity Leave', 'Service Incentive Leave', 'Company Benefit'], required: true, half: true },
        { key: 'applicability', label: 'Applies to', type: 'applicability' },
        { key: 'frequency', label: 'Credit Frequency', type: 'select', options: ['Monthly', 'Annually', 'Per Hire Anniversary', 'One-time'], required: true, half: true },
        { key: 'effectiveDate', label: 'Effective From', type: 'date', required: true, half: true }, { key: 'effectiveTo', label: 'Effective To', type: 'date', half: true },
        { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
      ] },
      { title: 'Accrual and Conversion', fields: [
        { key: 'accrualRate', label: 'Accrual / Credit', type: 'number', required: true, half: true }, { key: 'minimumCredits', label: 'Minimum Credits', type: 'number', half: true },
        { key: 'maximumCredits', label: 'Maximum Credits', type: 'number', half: true }, { key: 'carryover', label: 'Carryover', type: 'select', options: ['None', 'Full balance', 'Capped balance'], required: true, half: true },
        { key: 'carryoverCap', label: 'Carryover Cap', type: 'number', half: true }, { key: 'forfeiture', label: 'Forfeiture', type: 'select', options: ['At year end', 'At separation', 'Never'], required: true, half: true },
        { key: 'cashConvertible', label: 'Cash Convertible?', type: 'boolean', half: true }, { key: 'conversionBasis', label: 'Conversion Basis', type: 'select', options: ['Daily Basic Pay', 'Fixed Company Rate', 'Not applicable'], required: true, half: true },
        { key: 'taxTreatment', label: 'Tax Treatment', type: 'select', options: ['Taxable', 'Non-taxable', 'Per statutory reference'], required: true },
      ] },
    ],
    defaults: { type: 'Vacation Leave', frequency: 'Annually', effectiveDate: '2026-01-01', status: 'Active', accrualRate: '15', minimumCredits: '0', maximumCredits: '15', carryover: 'Capped balance', carryoverCap: '5', forfeiture: 'At year end', cashConvertible: 'Yes', conversionBasis: 'Daily Basic Pay', taxTreatment: 'Per statutory reference' },
    rows: [['LV-001', 'Vacation Leave', 'Vacation Leave'], ['LV-002', 'Sick Leave', 'Sick Leave'], ['LV-003', 'Emergency Leave', 'Emergency Leave'], ['LV-004', 'Service Incentive Leave', 'Service Incentive Leave']],
  },
  // 10 Dec 2026: the days of converted unused leave that stay non-taxable (De Minimis), per company, by effective date.
  leaveThreshold: {
    title: 'De Minimis Leave Threshold',
    plural: 'leave thresholds',
    description: 'Set how many days of converted unused leave stay non-taxable in a year (De Minimis). Payroll uses the active threshold in effect on the period end; days over it are paid as taxable.',
    table: [['code', 'Threshold Code'], ['name', 'Threshold Name'], ['days', 'Non-taxable Leave Days'], ['type', 'Threshold Basis'], ['effectiveDate', 'Effective Date'], ['status', 'Status']],
    steps: [{ title: 'Leave Threshold Details', fields: [
      { key: 'code', label: 'Threshold Code', required: true, half: true }, { key: 'name', label: 'Threshold Name', required: true, half: true },
      // Linked to Core > Statutory Tables > De Minimis (10 Dec 2026): the benefit and its statutory days are shown read-only.
      { key: 'deMinimisBenefit', label: 'De Minimis Benefit', type: 'readonly', show: () => DM_LEAVE_NAME, half: true },
      { key: 'statutoryDays', label: 'Statutory Days', type: 'readonly', half: true,
        show: draft => { const days = statutoryLeaveDays(draft.effectiveDate); return Number(draft.days) > days ? `${days} days a year. Non-taxable Leave Days is above it; check that the excess days can stay non-taxable.` : `${days} days a year (De Minimis statutory table)`; } },
      { key: 'days', label: 'Non-taxable Leave Days', type: 'number', required: true, half: true, hint: 'Days of converted unused leave that stay non-taxable in a year. Starts from the Statutory Days.' },
      { key: 'type', label: 'Threshold Basis', type: 'select', options: ['Annual'], required: true, half: true },
      { key: 'effectiveDate', label: 'Effective Date', type: 'date', required: true, half: true }, { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
      { key: 'remarks', label: 'Remarks', type: 'textarea', placeholder: 'Optional' },
    ] }],
    validate: draft => (draft.days !== '' && draft.days !== undefined && (!Number.isFinite(Number(draft.days)) || Number(draft.days) < 0 || Number(draft.days) > 365) ? ['Non-taxable Leave Days must be from 0 to 365.'] : []),
    defaults: { get days() { return String(statutoryLeaveDays()); }, type: 'Annual', effectiveDate: '2026-01-01', status: 'Active', remarks: '' },
    rows: [['DLT-001', 'Unused Leave Conversion', 'Annual']],
  },
  payrollControls: {
    title: 'Payroll Control Configuration',
    plural: 'payroll controls',
    description: 'Set up pay frequencies, payroll cutoffs, currency, deduction ordering, payslip, and approval controls.',
    table: [['code', 'Control Code'], ['name', 'Control Name'], ['type', 'Control Type'], ['frequency', 'Frequency'], ['currency', 'Currency'], ['status', 'Status']],
    steps: [{ title: 'Payroll Control Details', fields: [
      { key: 'code', label: 'Control Code', required: true, half: true }, { key: 'name', label: 'Control Name', required: true, half: true },
      { key: 'type', label: 'Control Type', type: 'select', options: ['Payroll Calendar', 'Deduction Hierarchy', 'Payslip Rule', 'Approval Hierarchy', 'Multi-Currency', 'Provident / Pension Fund'], required: true },
      { key: 'frequency', label: 'Pay Frequency', type: 'select', options: ['Weekly', 'Semi-monthly', 'Monthly'], required: true, half: true },
      { key: 'cutoff', label: 'Cutoff Schedule', type: 'select', options: ['1st–15th / 16th–End', 'Calendar Month', 'Custom'], required: true, half: true },
      { key: 'currency', label: 'Payroll Currency', type: 'select', options: ['PHP', 'USD', 'SGD'], required: true, half: true },
      { key: 'approvalLevels', label: 'Approval Levels', type: 'number', required: true, half: true }, { key: 'effectiveDate', label: 'Effective Date', type: 'date', required: true, half: true },
      { key: 'backdatedApproval', label: 'Backdated payroll needs P&A approval', type: 'boolean', half: true },
      { key: 'ecolaTreatment', label: 'ECOLA Treatment', type: 'select', options: ['Part of Basic Pay', 'Separate earning'], half: true },
      // Company defaults for the rate divisors. An employee's own pay record and assigned shift win over them.
      { key: 'factorDays', label: 'Default work days per year', type: 'number', half: true, visible: draft => draft.type === 'Payroll Calendar' },
      { key: 'workHoursPerDay', label: 'Default work hours per day', type: 'number', half: true, visible: draft => draft.type === 'Payroll Calendar' },
      { key: 'fundType', label: 'Fund Type (funds only)', type: 'select', options: ['Provident Fund', 'Pension Fund'], half: true },
      { key: 'fundBasis', label: 'Fund Basis (funds only)', type: 'select', options: ['Basic Pay', 'Gross Pay'], half: true },
      { key: 'employeeRate', label: 'Employee Share % (funds only)', type: 'number', half: true },
      { key: 'employerRate', label: 'Employer Share % (funds only)', type: 'number', half: true },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], required: true, half: true },
    ] }],
    defaults: { type: 'Payroll Calendar', frequency: 'Semi-monthly', cutoff: '1st–15th / 16th–End', currency: 'PHP', approvalLevels: '2', effectiveDate: '2026-01-01', backdatedApproval: 'Yes', ecolaTreatment: 'Part of Basic Pay', factorDays: '261', workHoursPerDay: '8', status: 'Active' },
    rows: [['PAY-001', 'Semi-monthly Payroll Calendar', 'Payroll Calendar'], ['DED-H01', 'Statutory Before Company Deductions', 'Deduction Hierarchy'], ['PSL-001', 'Standard Payslip', 'Payslip Rule'], ['APR-001', 'Payroll Two-Level Approval', 'Approval Hierarchy'],
      ['PF-001', 'Employee Provident Fund', 'Provident / Pension Fund', { fundType: 'Provident Fund', fundBasis: 'Basic Pay', employeeRate: '5', employerRate: '5' }],
      ['PEN-001', 'Company Pension Plan', 'Provident / Pension Fund', { fundType: 'Pension Fund', fundBasis: 'Basic Pay', employeeRate: '0', employerRate: '8' }]],
  },
};

/**
 * The numeric fields on a configuration a formula variable may be bound to.
 *
 * Only numbers are offered: `{{allowance_unit_rate}}` can take the allowance's
 * Default Amount, but binding it to a Taxability dropdown would produce a
 * formula that cannot be evaluated, and offering it would invite exactly that.
 */
export function bindableConfigFields(def) {
  return [...new Map(def.steps
    .flatMap(step => step.fields)
    .filter(field => field.type === 'number')
    .map(field => [field.key, { key: field.key, label: field.label }])).values()];
}

/**
 * The Computation Mapping step every module in `BINDABLE_MODULES` carries.
 *
 * It is appended here rather than typed into each definition because the step
 * is identical for all of them, and because a module becoming bindable should
 * be one entry in `BINDABLE_MODULES` rather than an edit in two files. The step
 * always comes last: a variable can only be bound once the fields it might draw
 * on have been filled in.
 */
function withComputationBinding(moduleKey, def) {
  if (!isBindableModule(moduleKey)) return def;
  const definition = BINDABLE_MODULES[moduleKey];
  const bindingFields = [
        // Always shown, to every role: whether P&A has bound a formula to this record yet.
        { key: 'bindingStatus', label: 'Computation Binding', type: 'readonly', show: draft => (String(draft.computationCode || '').trim()
          ? `Bound to ${String(draft.computationCode).trim()}`
          : 'Not bound yet. P&A binds a formula here; until then the built-in payroll treatment applies.') },
        {
          key: 'computationCode',
          label: 'Basis of Computation',
          type: 'computation',
          moduleKey,
          hint: `The published Computational Basis formula that produces ${definition.produces}. Leave it unbound to keep the built-in payroll treatment.`,
          visible: def.computationVisible,
        },
        { key: 'computationBindings', label: def.mappingLabel || 'Variable Mapping', type: 'bindings', moduleKey, visible: def.bindingsVisible || def.computationVisible },
  ];
  // Deductions and Company Loans (11 Dec 2026): the mapping is Step 2 and the last step (Accounting Setup) ends with Status.
  if (def.bindingStep === 2) {
    const [first, ...rest] = def.steps;
    const last = rest[rest.length - 1];
    return {
      ...def,
      bindable: true,
      steps: [first, { title: 'Computation Mapping', fields: bindingFields }, ...rest.slice(0, -1), { ...last, fields: [...last.fields, ...(def.finalFields || [])] }],
    };
  }
  return {
    ...def,
    bindable: true,
    steps: [...def.steps, {
      title: 'Status & Other Settings',
      fields: [...bindingFields, ...(def.finalFields || [])],
    }],
  };
}

// The standard hierarchies start with every seeded deduction and company loan, in the order their records list them.
baseModuleDefinitions.deductionHierarchy.rows[0][3].rankedItems = baseModuleDefinitions.deductions.rows.map(row => row[1]).join(', ');
baseModuleDefinitions.loanHierarchy.rows[0][3].rankedItems = baseModuleDefinitions.loans.rows.map(row => row[1]).join(', ');
const moduleDefinitions = Object.fromEntries(
  Object.entries(baseModuleDefinitions).map(([key, def]) => [key, withComputationBinding(key, def)]));

/**
 * Computational Basis › Variables (16 Dec 2026): the number fields of each kind of pay item, for a variable whose number
 * comes from "The pay item it is used on". Read only; the pay item setups themselves are unchanged.
 */
export function payItemNumberFields() {
  return MAPPING_GATED_MODULES.map(moduleKey => ({ moduleKey, label: moduleDefinitions[moduleKey]?.title || moduleKey, fields: moduleDefinitions[moduleKey] ? bindableConfigFields(moduleDefinitions[moduleKey]) : [] }));
}

/**
 * Configuration fields that decide *how* payroll computes rather than a value
 * it computes with — an item's type, its basis, its tax treatment, the
 * conditions it applies under, its place in the deduction order.
 *
 * Under the Controlled Hybrid approach those belong to P&A. A client keeps
 * every amount, rate, threshold, cap, frequency, effective date, payroll period
 * and applicability. The split is a proposal to confirm with P&A, which is why
 * it lives in this one list rather than in each screen.
 */
export const PA_OWNED_CONFIGURATION_FIELDS = Object.freeze({
  // A Client Admin sets up and edits an earning's ordinary fields; only its Basis of Computation (BINDING_FIELD_KEYS) is P&A's.
  earnings: [],
  bonuses: ['type', 'thresholdSplittingType', 'thresholdSplitting'],
  // A Client Admin sets up and edits a deduction's and a company loan's ordinary fields; only the Basis of Computation (BINDING_FIELD_KEYS) is bound by P&A.
  deductions: [],
  loans: [],
  allowances: ['type', 'timekeeping', 'taxability'],
  governmentLoans: ['type', 'priority', 'balanceHandling'],
  leaveBenefits: ['type', 'carryover', 'forfeiture', 'cashConvertible', 'conversionBasis', 'taxTreatment'],
  overtime: ['type', 'attendanceCondition'],
});

/** Which formula computes a pay item, and where its variables come from, is P&A's in every bindable module. */
const BINDING_FIELD_KEYS = ['computationCode', 'computationBindings'];

export function isPaOwnedField(moduleKey, fieldKey) {
  return BINDING_FIELD_KEYS.includes(fieldKey) || (PA_OWNED_CONFIGURATION_FIELDS[moduleKey] || []).includes(fieldKey);
}

/** The modules a Client Admin adds, edits and deletes freely until a payroll uses the record; only their Computation Mapping is P&A's. */
export const CLIENT_FREE_MODULES = Object.freeze(['earnings', 'bonuses', 'deductions', 'loans']);

/** The modules whose Computation Mapping decides whether a Client Admin may edit a record at all. */
export const MAPPING_GATED_MODULES = Object.freeze(['earnings', 'deductions', 'loans', 'bonuses']);

/**
 * A Client Admin may edit a pay item in a gated module only when its
 * Computation Mapping carries fixed parameters P&A approved for the client to
 * change. An unmapped item, or one whose values all come from payroll, another
 * field or a reference source, is read-only: there is nothing for the client
 * to set.
 */
export function clientMayEditRecord(moduleKey, def, record, library = []) {
  if (!MAPPING_GATED_MODULES.includes(moduleKey)) return true;
  const code = String(record?.computationCode || '').trim().toUpperCase();
  const computation = code ? library.find(item => item.code === code) : null;
  if (!computation) return false;
  const bindings = normalizeBindings(record, library, bindableConfigFields(def));
  // 17 Dec 2026: every value P&A mapped as a fixed value is the client's to change (within its range, when the formula gives one).
  return bindableTokens(code, library).some(token => bindings[token]?.kind === 'fixed');
}

/**
 * What an edit changed, field by field, in the form's own words — the before
 * and after an audit reviewer reads.
 */
function describeConfigurationChanges(def, before = {}, after = {}) {
  const fields = [...new Map(def.steps.flatMap(step => step.fields).map(field => [field.key, field])).values()];
  const shown = (field, record) => {
    if (field.type === 'applicability') return describeScope(record.applicability);
    if (field.type === 'bindings') {
      return Object.entries(record.computationBindings || {})
        .map(([token, binding]) => `${token} = ${binding.kind === 'fixed' ? formatParameterValue(token, numericFromText(binding.value))
          : binding.kind === 'config' ? `field ${binding.field || '—'}`
            : binding.kind === 'reference' ? `${binding.referenceCode || '—'} · ${binding.entryKey || '—'}` : 'payroll'}`)
        .sort()
        .join('; ');
    }
    return String(record[field.key] ?? '');
  };
  return fields
    .map(field => ({ field: field.label, from: shown(field, before), to: shown(field, after) }))
    .filter(change => change.from !== change.to);
}

/**
 * A fixed formula value changed on an existing pay item keeps the value it
 * replaced: the new one applies from the change's effective date, and a
 * payroll paid before that date keeps computing with the old one.
 */
function withDatedValues(before = {}, after = {}, effectiveDate = '') {
  if (!after || typeof after !== 'object') return after;
  return Object.fromEntries(Object.entries(after).map(([token, binding]) => {
    const previous = before?.[token];
    const changed = previous?.kind === 'fixed' && binding?.kind === 'fixed' && String(previous.value ?? '') !== String(binding.value ?? '');
    return [token, changed ? withFixedValueChange(previous, { value: binding.value, effectiveDate }) : binding];
  }));
}

/** Today's date from local calendar parts — `toISOString` would give yesterday east of Greenwich. */
function localToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

const serviceTabs = Object.freeze({
  HRM: [
    { key: 'leaveBenefits', short: 'Benefits & Leave', detail: 'Eligibility, accrual, carryover, forfeiture and cash conversion' },
  ],
  Timekeeping: [
    { key: 'timeAttendance', short: 'Time & Attendance', detail: 'Work hours, breaks, core hours, shifts, flexible time and rounding' },
    { key: 'overtime', short: 'Overtime', detail: 'Day-type rates, attendance conditions, approvals and effective periods' },
  ],
  Payroll: [
    { key: 'computations', short: 'Computational Basis', detail: 'Standard formulas, client assignments, test calculations and reference tables' },
    // 11 Dec 2026: Policy Engines moved out of Computational Basis to their own card; real Atlas role access stops at the Payroll tab.
    { key: 'policies', short: 'Policy Engines', detail: 'Take-Home Pay, Retirement, Gross Up and Final Pay rules: approved values, versions and test scenarios' },
    { key: 'earnings', short: 'Earning Configuration', detail: 'Earning types, taxability, computation and GL setup' },
    { key: 'bonuses', short: 'Bonus Configuration', detail: 'Bonus schedules, non-taxable thresholds and GL setup' },
    { key: 'deductions', short: 'Deduction Configuration', detail: 'Deduction basis, recurring schedules and GL setup' },
    { key: 'deductionHierarchy', short: 'Deduction Hierarchy', detail: 'Named deduction orders that decide what is collected first when net pay is short' },
    { key: 'loans', short: 'Company Loan Configuration', detail: 'Company loan types, coverage, formula and accounting setup' },
    { key: 'loanHierarchy', short: 'Company Loan Hierarchy', detail: 'Named company loan orders that decide what is collected first when net pay is short' },
    { key: 'governmentLoans', short: 'Government Loans', detail: 'SSS and HDMF loan references, collection schedules and priority' },
    { key: 'leaveThreshold', short: 'De Minimis Leave Threshold', detail: 'Days of converted unused leave that stay non-taxable each year' },
    { key: 'payrollControls', short: 'Payroll Controls', detail: 'Calendars, currencies, deduction order, approvals and payslips' },
  ],
});

export function initialRows(def) {
  return def.rows.map((row, index) => ({
    ...def.defaults,
    ...(row[3] || {}),
    id: index + 1,
    code: row[0], name: row[1], type: row[2],
    // A seeded configuration covers everybody until somebody narrows it; the
    // scope is enforced now, so seeding a restriction nobody asked for would
    // stop paying people on the first run after an upgrade.
    applicability: seedScope(),
    dateCreated: `0${(index % 8) + 1}/01/2026`,
  }));
}

export const serviceStorageKey = (moduleKey, companyId) => `atlas-service-${moduleKey}:${companyId || 'default'}`;

/**
 * One stored record, carrying the applicability the engine now enforces.
 *
 * A record saved before the scope was unified holds the old
 * `employeeGroup` / `subEmployeeGroup` / `employeeNames` triple, which nothing
 * ever read. `scopeFromLegacyFields` translates it — permissively, and keeping
 * the original text — and the legacy keys are dropped so the record has one
 * answer to "who does this cover" rather than two that can disagree.
 */
function withApplicability(record, companyId) {
  const { employeeGroup, subEmployeeGroup, employeeNames, ...rest } = record;
  return { ...rest, applicability: scopeFromLegacyFields(record), companyId };
}

/**
 * The status an earning has today. From its Hold Date an earning is Inactive and no longer offered. Before it, an
 * earning whose Status was set to Inactive stays usable until the Hold Date, then goes Inactive on that date.
 */
export function effectiveEarningStatus(record) {
  const hold = record?.holdDate ? String(record.holdDate).slice(0, 10) : '';
  if (hold && hold <= localToday()) return 'Inactive';
  if (hold && record.status === 'Inactive') return 'Active';
  return record?.status || 'Active';
}
const heldByDate = record => ({ ...record, status: effectiveEarningStatus(record) });
/** The Status and Hold Date of an earning or a bonus, in words. */
const effectiveStatusText = draft => (draft.holdDate
  ? `${draft.status === 'Inactive' && effectiveEarningStatus(draft) !== 'Inactive' ? 'Usable' : 'Active'} until ${formatUsDate(draft.holdDate)}`
  : (draft.status || 'Active'));

/** The seeded Standard of each hierarchy kind. It is required: it cannot be deleted or made inactive, so a company always has one. */
// The Bonus Hierarchy page was removed on 11 Dec 2026; bonuses go oldest first unless a payroll transaction reorders them.
export const STANDARD_HIERARCHY_CODES = Object.freeze({ deductionHierarchy: 'DHY-001', loanHierarchy: 'LHY-001' });
export const isStandardHierarchy = (moduleKey, record) => Boolean(STANDARD_HIERARCHY_CODES[moduleKey]) && record?.code === STANDARD_HIERARCHY_CODES[moduleKey];

/**
 * A Deduction or Company Loan Hierarchy lists the records by name. When a deduction or a company loan is deleted its name
 * leaves every hierarchy, and when it is renamed the new name takes its place, so the order never points at a record that is gone.
 */
const HIERARCHY_OF = Object.freeze({ deductions: 'deductionHierarchy', loans: 'loanHierarchy' });
function syncHierarchies(moduleKey, companyId, oldName, newName) {
  const hierarchyKey = HIERARCHY_OF[moduleKey];
  if (!hierarchyKey || !oldName || oldName === newName) return;
  try {
    const rows = readServiceConfiguration(hierarchyKey, companyId);
    let changed = false;
    const next = rows.map(row => {
      const items = String(row.rankedItems || '').split(',').map(item => item.trim()).filter(Boolean);
      if (!items.includes(oldName)) return row;
      changed = true;
      const updated = items.flatMap(item => (item === oldName ? (newName ? [newName] : []) : [item]));
      return { ...row, rankedItems: updated.join(', ') };
    });
    if (changed) localStorage.setItem(serviceStorageKey(hierarchyKey, companyId), JSON.stringify(next));
  } catch { /* the hierarchies are left as they were */ }
}

export function readServiceConfiguration(moduleKey, companyId = readActiveCompanyId()) {
  let rows = readSavedServiceConfiguration(moduleKey, companyId);
  const standardCode = STANDARD_HIERARCHY_CODES[moduleKey];
  if (standardCode) {
    // A company that has lost its Standard (or has it inactive) gets it back, so there is always a hierarchy to fall to.
    if (!rows.some(row => row.code === standardCode)) rows = [{ ...initialRows(moduleDefinitions[moduleKey])[0], companyId }, ...rows];
    else rows = rows.map(row => (row.code === standardCode && row.status === 'Inactive' ? { ...row, status: 'Active' } : row));
  }
  return ['earnings', 'bonuses', 'deductions'].includes(moduleKey) ? rows.map(heldByDate) : rows;
}

function readSavedServiceConfiguration(moduleKey, companyId) {
  const def = moduleDefinitions[moduleKey];
  if (!def) return [];
  try {
    const scoped = JSON.parse(localStorage.getItem(serviceStorageKey(moduleKey, companyId)));
    const legacy = companyId === defaultCompanyRecord.companyId
      ? JSON.parse(localStorage.getItem(`atlas-service-${moduleKey}`))
      : null;
    const saved = Array.isArray(scoped) ? scoped : legacy;
    const seeded = initialRows(def).map(record => ({ ...record, companyId }));
    if (!Array.isArray(saved)) return seeded;
    const savedByCode = new Map(saved.map(record => [record.code, record]));
    const reconciled = seeded.map(record => withApplicability({ ...record, ...(savedByCode.get(record.code) || {}) }, companyId));
    const seedCodes = new Set(seeded.map(record => record.code));
    // Records saved before Payment Mode existed are moved onto the payment mode and frequency pair.
    const scheduled = record => (usesSchedule(def) ? migrateSchedule(record) : record);
    const deductionFields = record => (moduleKey === 'deductions' ? { endBasis: 'Outstanding Balance', displayInEmployeeView: 'No', ...record, type: DEDUCTION_TYPES.includes(record.type) ? record.type : 'Normal' } : record);
    return [...reconciled, ...saved.filter(record => !seedCodes.has(record.code)).map(record => withApplicability({ ...def.defaults, ...record }, companyId))].map(scheduled).map(deductionFields);
  } catch { return initialRows(def).map(record => ({ ...record, companyId })); }
}

function csvEscape(value) {
  return `"${String(value ?? '').replaceAll('"', '""')}"`;
}

/**
 * One configuration value as an export cell.
 *
 * The variable binding is an object, so it is flattened to the statements a
 * reader of the CSV needs — `{{ot_hours}}=Payroll runtime` — rather than
 * printing `[object Object]` in a column nobody can then reconcile.
 */
function exportValue(field, record, library) {
  if (field.type === 'applicability') return describeScope(record.applicability);
  if (field.type === 'bindings') {
    const bindings = record.computationBindings;
    if (!bindings || typeof bindings !== 'object') return '';
    return Object.entries(bindings).map(([token, binding]) => {
      const detail = binding.kind === 'config' ? binding.field
        : binding.kind === 'reference' ? `${binding.referenceCode || ''}·${binding.entryKey || ''}`
          : binding.kind === 'fixed' ? binding.value : 'engine';
      return `{{${token}}}=${binding.kind}:${detail ?? ''}`;
    }).join(' | ');
  }
  if (field.type === 'computation') return bindingSummary(record, library);
  return String(record[field.key] ?? '');
}

function exportRecords(def, records, format, library = []) {
  const allFields = [...new Map(def.steps.flatMap(step => step.fields).map(field => [field.key, field])).values()];
  if (format === 'pdf') {
    const popup = window.open('', '_blank', 'noopener,noreferrer');
    if (!popup) return false;
    const rows = records.map(record => `<tr>${allFields.map(field => `<td>${exportValue(field, record, library)}</td>`).join('')}</tr>`).join('');
    popup.document.write(`<html><head><title>${def.title}</title><style>body{font-family:Arial;padding:24px}table{border-collapse:collapse;width:100%;font-size:11px}th,td{border:1px solid #ddd;padding:7px;text-align:left}h1{color:#54248f}</style></head><body><h1>${def.title}</h1><table><thead><tr>${allFields.map(field => `<th>${field.label}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table><script>window.onload=()=>window.print()<\/script></body></html>`);
    popup.document.close();
    return true;
  }
  const csv = [allFields.map(field => csvEscape(field.label)).join(','), ...records.map(record => allFields.map(field => csvEscape(exportValue(field, record, library))).join(','))].join('\n');
  if (format === 'word') {
    const html = `<html><body><h1>${def.title}</h1><pre>${csv}</pre></body></html>`;
    downloadFile(`${def.plural.replaceAll(' ', '-')}.doc`, html, 'application/msword');
  } else {
    downloadFile(`${def.plural.replaceAll(' ', '-')}.csv`, csv, 'text/csv');
  }
  return true;
}

// The tab the hub was last on, so coming back from a card (Rounding Off, Earning Configuration and the rest) lands on the same tab.
let lastHubTab = 'HRM';

export function ServicesHub({ onOpen, companyName = 'ABC Company Ltd', hostedCards = {}, onOpenCard, embedded = false }) {
  const [tab, setTabState] = useState(() => (serviceTabs[lastHubTab] ? lastHubTab : 'HRM'));
  const setTab = name => { lastHubTab = name; setTabState(name); };
  // Cards a host screen owns (Benefits, Leave, Time and Attendance, Overtime setup) join their tab and open through the host.
  const cardsOf = name => [...serviceTabs[name], ...(hostedCards[name] || []).map(card => ({ ...card, hosted: true }))];
  const items = cardsOf(tab);
  return (
    <div className="page-content services-hub">
      <div className="page-heading">
        {/* Embedded in Services Information, the page already carries the title and trail; only the description is added. */}
        <div>{!embedded && <><p className="breadcrumb">Company Info / Services Information</p><h1>Services Information</h1></>}<p className="page-description">Configure HRM, Timekeeping, and Payroll services for {companyName}. Each policy remains effective-dated and owned by its module.</p></div>
      </div>
      <div className="tabs service-tabs" role="tablist" aria-label="Service modules">
        {Object.keys(serviceTabs).map(name => <button type="button" role="tab" aria-selected={tab === name} key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>{name}<span>{cardsOf(name).length}</span></button>)}
      </div>
      <section className="service-grid" aria-label={`${tab} service configuration`}>
        {items.map((item, index) => {
          return (
            <button key={item.hosted ? `hosted-${item.key}` : item.key} className="service-card" onClick={() => (item.hosted ? onOpenCard?.(item.key) : onOpen(item.key))}>
              <span className="service-number">{String(index + 1).padStart(2, '0')}</span>
              <div><h2>{item.short}</h2><p>{item.detail}</p></div>
              <ArrowRight />
            </button>
          );
        })}
      </section>
    </div>
  );
}

/**
 * The Computational Basis library and reference sources this company binds
 * against, at the versions effective today.
 *
 * A reference source keeps its superseded versions, so the binding screen must
 * pick one. It picks the current effective version, which is the one a payroll
 * run today would resolve; a run with an earlier payout date resolves its own
 * version through the engine, not through this screen.
 */
function useBindingCatalog(companyId) {
  return useMemo(() => {
    const library = readComputationLibrary(companyId);
    const references = readReferences(companyId)
      .filter(item => item.enabled !== false)
      .map(item => {
        const version = resolveReferenceVersion(item) || item;
        return {
          code: item.code,
          name: item.name,
          version: version.version || item.version || '',
          entries: (version.entries || item.entries || []),
        };
      });
    return { library, references };
  }, [companyId]);
}

/** Sample values so the binding preview can run before payroll ever does. */
const sampleRuntime = Object.fromEntries(approvedFields.map(([code, , sample]) => [code, sample]));

/**
 * Who this configuration applies to.
 *
 * The same four-way model the policy engines use, edited here so a company says
 * "this earning covers Rank and File" once, in the language the rest of Atlas
 * already speaks, instead of through the dimension/value/free-text triple this
 * screen used to carry and nothing enforced.
 */
function ApplicabilityField({ value, onChange }) {
  const scope = normalizeScope(value);
  const [query, setQuery] = useState('');
  const update = (key, next) => onChange({ ...scope, [key]: next });
  const covered = coveredEmployees(scope);
  const matches = employeeDirectory.filter(employee =>
    `${employee.code} ${employee.name} ${employee.group} ${employee.department}`.toLowerCase().includes(query.toLowerCase()));
  const toggle = code => update('employees', scope.employees.includes(code)
    ? scope.employees.filter(item => item !== code)
    : [...scope.employees, code]);

  return <div className="service-applicability">
    <div className="service-applicability-row">
      <select value={scope.scope} onChange={event => update('scope', event.target.value)} aria-label="Applies to">
        {SCOPE_KINDS.map(kind => <option key={kind}>{kind}</option>)}
      </select>
      {scope.scope === 'Employee Group' && <select value={scope.group} onChange={event => update('group', event.target.value)} aria-label="Employee group">
        {employeeGroups.map(group => <option key={group}>{group}</option>)}
      </select>}
      {scope.scope === 'Department' && <select value={scope.department} onChange={event => update('department', event.target.value)} aria-label="Department">
        {departments.map(department => <option key={department}>{department}</option>)}
      </select>}
      <span className="applicability-count"><Users weight="duotone" /> {covered.length} covered</span>
    </div>
    {scope.scope === 'Specific Employees' && <div className="service-applicability-picker">
      <input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search the roster..." aria-label="Search employees" />
      <div className="service-applicability-list">
        {matches.map(employee => <label key={employee.code}>
          <input type="checkbox" checked={scope.employees.includes(employee.code)} onChange={() => toggle(employee.code)} />
          <span>{employee.name}<small>{employee.code} · {employee.group} · {employee.department}</small></span>
        </label>)}
        {!matches.length && <p className="binding-empty">No employee matches “{query}”.</p>}
      </div>
    </div>}
    <p className="field-hint">
      {describeScope(scope)}. Payroll applies this configuration only to the employees it covers.
      {scope.migratedFrom && ` Previously recorded as “${scope.migratedFrom}”, which was never enforced — set the scope deliberately.`}
    </p>
  </div>;
}

function ComputationField({ field, value, onChange, catalog }) {
  const options = computationsForModule(field.moduleKey, catalog.library);
  const selected = options.find(item => item.code === value)
    || catalog.library.find(item => item.code === value)
    || null;
  const grouped = [...new Map(options.map(item => [item.category, []])).keys()]
    .map(category => [category, options.filter(item => item.category === category)]);
  return <div className="binding-computation-field">
    <select value={value ?? ''} onChange={event => onChange(event.target.value)}>
      <option value="">Not bound — use the built-in payroll treatment</option>
      {grouped.map(([category, items]) => <optgroup key={category} label={category}>
        {items.map(item => <option key={item.code} value={item.code}>{item.code} · {item.name}</option>)}
      </optgroup>)}
    </select>
    {selected
      ? <div className="binding-formula-preview">
          <code>{selected.expression}</code>
          <small>
            <span className={`computation-source ${computationScope(selected) === 'Client-specific' ? 'client-specific' : 'built-in'}`}>
              <Function weight="duotone" />{computationScope(selected)}
            </span>
            Version {selected.version} · effective {selected.effectiveDate}
            {Boolean(boundDependencies(selected.code, catalog.library).length)
              && ` · builds on ${boundDependencies(selected.code, catalog.library).join(', ')}`}
          </small>
        </div>
      : <p className="field-hint">{field.hint}</p>}
  </div>;
}

/**
 * One variable of the bound formula, and where its value comes from.
 *
 * The Kind column is deliberately the first decision: a reviewer reading a
 * payroll line asks "where did 150 come from", and the answer is the kind
 * before it is the number.
 *
 * A fixed value is typed the way the library and the client read it — 15 %,
 * not 0.15 — and checked against the formula's approved range as it is typed,
 * so P&A sees the same range and the same warning the client does. Save still
 * refuses an out-of-range value; this only moves the warning to where it helps.
 */
function BindingRow({ token, binding, entry, definition = null, rangeProblem = '', configFields, references, onChange }) {
  const field = fieldMap[token];
  const unit = parameterUnit(token);
  const source = references.find(item => item.code === binding.referenceCode);
  const set = patch => onChange({ ...binding, ...patch });
  return <tr className={entry?.problem || rangeProblem ? 'mapping-problem' : ''}>
    <td>
      <code>{`{{${token}}}`}</code>
      <small className="block-caption">{field?.label || 'Unrecognized field'}</small>
    </td>
    <td>
      <select value={binding.kind} onChange={event => set({ kind: event.target.value })} aria-label={`Source for ${token}`}>
        {BINDING_KINDS.filter(item => item.kind !== 'reference' || binding.kind === 'reference').map(item => <option
          key={item.kind}
          value={item.kind}
          disabled={item.kind === 'runtime' && !isEngineSupplied(token)}
        >{item.label}</option>)}
      </select>
    </td>
    <td>
      {binding.kind === 'runtime' && <span className="mapping-owner">{field?.owner || 'Payroll runtime'}</span>}
      {binding.kind === 'config' && <select value={binding.field ?? ''} onChange={event => set({ field: event.target.value })} aria-label={`Configuration field for ${token}`}>
        <option value="">Please select</option>
        {configFields.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
      </select>}
      {binding.kind === 'reference' && <div className="binding-reference-pair">
        <select value={binding.referenceCode ?? ''} onChange={event => set({ referenceCode: event.target.value, entryKey: '' })} aria-label={`Reference source for ${token}`}>
          <option value="">Please select</option>
          {references.map(item => <option key={item.code} value={item.code}>{item.code} · {item.name}</option>)}
        </select>
        <select value={binding.entryKey ?? ''} onChange={event => set({ entryKey: event.target.value })} disabled={!source} aria-label={`Reference row for ${token}`}>
          <option value="">Please select</option>
          {(source?.entries || []).map(item => <option key={item.key} value={item.key}>{item.key} — {item.value}</option>)}
        </select>
      </div>}
      {binding.kind === 'fixed' && <span className="parameter-input">
        {unit.prefix && <em>{unit.prefix}</em>}
        <input
          type="number"
          step="any"
          value={toDisplayValue(token, binding.value)}
          onChange={event => set({ value: String(fromDisplayValue(token, event.target.value)) })}
          placeholder="0"
          aria-label={`Fixed value for ${token}`}
        />
        {unit.suffix && <em>{unit.suffix}</em>}
      </span>}
      {rangeProblem && <span className="binding-problem"><Warning weight="bold" /> {rangeProblem}</span>}
    </td>
    <td>
      {definition ? describeParameterRange(token, definition) : '—'}
      {definition && <small className="block-caption">{definition.clientEditable ? 'Client may change within it' : 'P&A only'}</small>}
    </td>
    <td>
      {entry?.problem
        ? <span className="binding-problem"><Warning weight="bold" /> {entry.problem}</span>
        : <span className="binding-resolved">{formatParameterValue(token, entry?.value ?? 0)}<small className="block-caption">{entry?.source}</small></span>}
    </td>
  </tr>;
}

/**
 * The variable binding table.
 *
 * It reconciles itself against whichever formula is bound: switching the
 * computation drops the variables the new one does not use and defaults the
 * ones it adds, so an admin who swaps a formula for a close relative does not
 * re-bind the inputs that did not change.
 */
function BindingField({ field, value, onChange, draft, def, catalog }) {
  const configFields = useMemo(() => bindableConfigFields(def), [def]);
  const code = String(draft.computationCode || '').trim();
  const tokens = useMemo(() => bindableTokens(code, catalog.library), [code, catalog.library]);
  const bindings = useMemo(
    () => normalizeBindings({ ...draft, computationBindings: value }, catalog.library, configFields),
    [draft, value, catalog.library, configFields]);
  const [preview, setPreview] = useState(null);

  // Reconciling in an effect rather than during render keeps the stored value
  // and the rendered table the same object: a binding the admin can see but the
  // record does not hold would be lost on save.
  useEffect(() => {
    const current = value && typeof value === 'object' ? value : {};
    const same = Object.keys(bindings).length === Object.keys(current).length
      && Object.keys(bindings).every(token => current[token] === bindings[token]);
    if (!same) onChange(bindings);
  }, [bindings, value, onChange]);

  const resolution = useMemo(() => evaluateBinding({
    record: { ...draft, computationBindings: bindings },
    library: catalog.library,
    runtime: sampleRuntime,
    references: catalog.references,
    configFields,
  }), [draft, bindings, catalog, configFields]);

  if (!code) return <p className="binding-empty"><LinkBreak weight="duotone" /> Choose a basis of computation above and its variables appear here for mapping.</p>;
  if (!tokens.length) return <p className="binding-empty"><Link weight="duotone" /> {code} takes no mapped input — it needs no variable binding.</p>;

  const entryFor = token => resolution?.entries?.find(item => item.token === token);
  // The range the client is held to, checked while P&A types rather than only
  // when Save refuses it. An empty value is already reported by the resolver.
  const parameterDefinitions = catalog.library.find(item => item.code === code.toUpperCase())?.parameters || {};
  const rangeProblemFor = token => {
    const definition = parameterDefinitions[token];
    const binding = bindings[token];
    if (!definition || !binding) return '';
    const raw = binding.kind === 'fixed' ? binding.value : binding.kind === 'config' && binding.field ? draft[binding.field] : undefined;
    if (raw === undefined || raw === null || raw === '') return '';
    return parameterValueProblem(token, definition, numericFromText(raw));
  };
  return <div className="binding-editor">
    <div className="mapping-table-wrap">
      <table className="mapping-table binding-table">
        <thead><tr><th>Variable</th><th>Source</th><th>Bound to</th><th>Allowed range</th><th>Resolved value</th></tr></thead>
        <tbody>
          {tokens.map(token => <BindingRow
            key={token}
            token={token}
            binding={bindings[token]}
            entry={entryFor(token)}
            definition={parameterDefinitions[token] || null}
            rangeProblem={rangeProblemFor(token)}
            configFields={configFields}
            references={catalog.references}
            onChange={next => onChange({ ...bindings, [token]: next })}
          />)}
        </tbody>
      </table>
    </div>
    <div className="binding-preview-row">
      <button type="button" className="button secondary" onClick={() => setPreview(evaluateBinding({
        record: { ...draft, computationBindings: bindings },
        library: catalog.library,
        runtime: sampleRuntime,
        references: catalog.references,
        configFields,
      }))}><Flask /> Preview with sample runtime values</button>
      {preview && (preview.resolved
        ? <div className="test-result passed"><Check weight="bold" /><span><small>{preview.code} resolved</small><strong>₱ {preview.amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong></span></div>
        : <div className="test-result failed"><Warning weight="bold" /><span><small>Mapping incomplete</small><strong>{preview.problem}</strong></span></div>)}
    </div>
    <p className="field-hint">A bound formula returns the amount for the payroll period being computed. The recurring frequency decides whether the item falls due — it never rescales a bound amount.</p>
  </div>;
}

/** The client's read-only view of which formula computes this pay item. */
function ComputationSummary({ value, catalog }) {
  const code = String(value || '').trim().toUpperCase();
  const selected = code ? catalog.library.find(item => item.code === code) : null;
  if (!code) return <p className="binding-empty"><LinkBreak weight="duotone" /> Not bound — the built-in payroll treatment applies. P&amp;A sets the formula a pay item uses.</p>;
  if (!selected) return <p className="binding-empty"><LinkBreak weight="duotone" /> {code} is not assigned to this company. Contact P&amp;A.</p>;
  const scope = computationScope(selected);
  return <div className="binding-formula-preview">
    <code>{selected.expression}</code>
    <small>
      <span className={`computation-source ${scope === 'Client-specific' ? 'client-specific' : 'built-in'}`}><Function weight="duotone" />{scope}</span>
      {selected.code} · {selected.name} · version {selected.version} · set by P&amp;A
    </small>
  </div>;
}

/**
 * The client's view of a bound formula: the values they may change, and the
 * rest shown read-only with where each one comes from.
 *
 * Only a variable the formula marks client-editable, and that P&A bound to a
 * fixed value on this pay item, is an input here. A value bound to another
 * field of this pay item is changed on that field, a reference row in
 * Computational Basis › Reference sources, and payroll supplies the rest.
 */
function ParameterValuesField({ value, onChange, draft, def, catalog }) {
  const configFields = useMemo(() => bindableConfigFields(def), [def]);
  const code = String(draft.computationCode || '').trim().toUpperCase();
  const computation = code ? catalog.library.find(item => item.code === code) : null;
  const bindings = useMemo(
    () => normalizeBindings({ ...draft, computationBindings: value }, catalog.library, configFields),
    [draft, value, catalog.library, configFields]);
  if (!code) return <p className="binding-empty"><LinkBreak weight="duotone" /> No formula is bound to this pay item, so there are no formula values to set here.</p>;
  if (!computation) return <p className="binding-empty"><LinkBreak weight="duotone" /> {code} is not assigned to this company. Contact P&amp;A.</p>;
  const tokens = bindableTokens(code, catalog.library);
  if (!tokens.length) return <p className="binding-empty"><Link weight="duotone" /> {code} takes no input, so there is nothing to set.</p>;
  const labelOf = key => configFields.find(field => field.key === key)?.label || key;
  const referenceValue = binding => catalog.references
    .find(item => item.code === binding.referenceCode)?.entries
    .find(entry => String(entry.key) === String(binding.entryKey))?.value;

  return <div className="binding-editor">
    <div className="mapping-table-wrap">
      <table className="mapping-table parameter-table">
        <thead><tr><th>Value</th><th>Allowed range</th><th>Current value</th><th>Where it comes from</th></tr></thead>
        <tbody>
          {tokens.map(token => {
            const field = fieldMap[token];
            const binding = bindings[token] || {};
            const definition = computation.parameters?.[token] || null;
            // 17 Dec 2026: a Client Admin may change any value mapped as a fixed value; a range the formula gives still applies.
            const editable = binding.kind === 'fixed';
            const problem = editable ? parameterValueProblem(token, definition, numericFromText(binding.value)) : '';
            const unit = parameterUnit(token);
            const shown = binding.kind === 'fixed' ? formatParameterValue(token, numericFromText(binding.value))
              : binding.kind === 'config' ? formatParameterValue(token, numericFromText(draft[binding.field]))
                : binding.kind === 'reference' ? (referenceValue(binding) ?? '—')
                  : 'Supplied at payroll';
            const source = binding.kind === 'runtime' ? `Payroll · ${field?.owner || 'runtime'}`
              : binding.kind === 'config' ? `This pay item › ${labelOf(binding.field)}${definition?.clientEditable ? ' — change it on that field' : ''}`
                : binding.kind === 'reference' ? `${binding.referenceCode || '—'} · ${binding.entryKey || '—'} — maintained in Computational Basis › Reference sources`
                  : editable ? (definition ? 'Fixed value on this pay item — you may change it within the range' : 'Fixed value on this pay item — you may change it') : 'Set by P&A';
            return <tr key={token} className={problem ? 'mapping-problem' : ''}>
              <td><code>{`{{${token}}}`}</code><small className="block-caption">{field?.label || token}</small></td>
              <td>{definition ? describeParameterRange(token, definition) : '—'}</td>
              <td>{editable
                ? <>
                    <span className="parameter-input">
                      {unit.prefix && <em>{unit.prefix}</em>}
                      <input type="number" step="any" value={toDisplayValue(token, binding.value)} onChange={event => onChange({ ...bindings, [token]: { ...binding, value: String(fromDisplayValue(token, event.target.value)) } })} aria-label={`Value for ${field?.label || token}`} />
                      {unit.suffix && <em>{unit.suffix}</em>}
                    </span>
                    {problem && <span className="binding-problem"><Warning weight="bold" /> {problem}</span>}
                  </>
                : <span className="parameter-chip locked"><Lock weight="duotone" /> {shown}</span>}</td>
              <td>{source}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
    <p className="field-hint">You can change a fixed value, inside its range when one is shown. The formula itself, and where each value comes from, are set by P&amp;A.</p>
  </div>;
}

/**
 * Frequency as a checklist of the periods the payment mode offers. 'Every
 * Payroll' is exclusive, and a mode with one period a cycle shows that period
 * instead of a checklist.
 */
function FrequencyField({ paymentMode, value, onChange }) {
  const options = frequencyOptions(paymentMode);
  const picked = normalizeFrequency(paymentMode, value).split(', ');
  if (options.length === 1) return <div className="frequency-single">{options[0]}</div>;
  const toggle = option => {
    if (option === 'Every Payroll') { onChange('Every Payroll'); return; }
    const named = picked.filter(item => item !== 'Every Payroll' && item !== option);
    const next = picked.includes(option) ? named : [...named, option];
    onChange(next.length ? options.filter(item => next.includes(item)).join(', ') : 'Every Payroll');
  };
  return <div className="frequency-checklist" role="group" aria-label="Frequency">
    {options.map(option => <label key={option}><input type="checkbox" checked={picked.includes(option)} onChange={() => toggle(option)} /> {option}</label>)}
  </div>;
}

/**
 * Employee Group filter, as the Atlas QA "Add Leave" form works it: a dropdown of All Employee Group or Filter. Filter opens a
 * list of filter categories on the left and, for the one picked, its values on the right. What is ticked stays ticked while
 * you move between categories. Annex A (D1. Reference Table Updated, Employee Group) is the category list.
 */
const GROUP_CATEGORIES = Object.freeze([
  'Absence Classification', 'Age', 'Date Hired', 'Date Hired After', 'Date Hired On and After', 'Date Hired Prior', 'Date Hired Upto',
  'Department', 'Division', 'Employee Category', 'Employment Status', 'Employment Type', 'Entitlement Date', 'Home Address City / Municipality',
  'Job Grade', 'Job Level', 'Job Title', 'Office Location', 'OT Related Area', 'Overtime Classification', 'Regularization Date',
  'Section', 'Site', 'Tardiness Classification', 'TaxType', 'Tenure', 'Undertime Classification',
]);

/** Where a category's values come from: a Reference Table, or a short list the annex gives. */
const CATEGORY_TABLES = Object.freeze({
  Department: 'departments', Division: 'divisions', 'Employment Status': 'employment-status', 'Employment Type': 'employment-type',
  'Job Grade': 'job-grades', 'Job Level': 'job-levels', 'Job Title': 'job-titles', 'Office Location': 'office-location',
  Section: 'sections', Site: 'sites', TaxType: 'tax-type',
});
const CATEGORY_LISTS = Object.freeze({
  'Absence Classification': ['Exempt', 'Non-exempt'], 'Overtime Classification': ['Exempt', 'Non-exempt'],
  'Tardiness Classification': ['Exempt', 'Non-exempt'], 'Undertime Classification': ['Exempt', 'Non-exempt'],
  'Employee Category': ['Project-based Employees', 'Retirement Eligible', 'Confidential', 'Non-Confidential'],
  'OT Related Area': ['Sampaloc', 'Bacoor', 'Mandaue', 'Region 2'],
});
const valuesOf = category => (CATEGORY_TABLES[category] ? referenceValues(CATEGORY_TABLES[category]) : CATEGORY_LISTS[category] || null);
/** The other kinds of category: a date, a range of numbers, or free text. */
const DATE_CATEGORIES = Object.freeze(['Entitlement Date', 'Regularization Date']);
const TEXT_CATEGORIES = Object.freeze(['Tenure', 'Home Address City / Municipality']);

/**
 * Earning Configuration's assignment: the Employee Group filter, then Employee Names to narrow the earning to specific people.
 * It reads and writes the same applicability scope every other configuration uses; `groups` and `hired` are what payroll
 * enforces, `filters` is every pick as the screen shows it, and `extra` holds the ones payroll has no employee data for yet.
 */
export function EarningAssignmentField({ value, onChange, noun = 'earning' }) {
  const scope = normalizeScope(value);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [category, setCategory] = useState(GROUP_CATEGORIES[0]);
  // What is chosen today, whichever way an older record stored it.
  const groups = scope.scope === 'Criteria' ? (scope.groups || []) : scope.scope === 'Employee Group' ? [scope.group] : scope.scope === 'Date Hired' ? [] : ['All Employees'];
  const hired = scope.scope === 'Criteria' ? (scope.hired || []) : scope.scope === 'Date Hired' ? [{ rule: scope.hiredRule, date: scope.dateHired || '' }] : [];
  const extra = scope.extra || {};
  const names = scope.names || [];
  const mode = scope.mode || (groups.includes('All Employees') ? 'all' : groups.length || hired.length || Object.keys(extra).length ? 'filter' : scope.scope === 'Criteria' ? '' : 'all');
  const pickedIn = cat => scope.filters?.[cat] ?? groups.filter(item => (valuesOf(cat) || []).includes(item));
  const hiredRule = DATE_HIRED_RULES[category];
  const hiredDate = hired.find(item => item.rule === hiredRule)?.date || '';
  // Saves the whole filter at once: the picked values of every list, the hire-date rules and the rest.
  const commit = ({ nextMode = mode, filters = {}, nextHired = hired, nextExtra = extra, nextNames = names } = {}) => {
    if (nextMode !== 'filter') return onChange({ ...scope, scope: 'Criteria', mode: nextMode, groups: nextMode === 'all' ? ['All Employees'] : [], hired: [], filters: {}, extra: {}, names: nextMode === 'all' ? nextNames : [] });
    const all = Object.fromEntries(GROUP_CATEGORIES.filter(cat => valuesOf(cat)).map(cat => [cat, filters[cat] ?? pickedIn(cat)]));
    const legacy = groups.filter(item => item !== 'All Employees' && !GROUP_CATEGORIES.some(cat => (valuesOf(cat) || []).includes(item)));
    return onChange({ ...scope, scope: 'Criteria', mode: 'filter', groups: [...new Set([...legacy, ...Object.values(all).flat()])], filters: all, hired: nextHired, extra: nextExtra, names: nextNames });
  };
  const setPicked = (cat, next) => commit({ filters: { [cat]: next } });
  const list = valuesOf(category);
  const picked = list ? pickedIn(category) : [];
  const toggle = item => setPicked(category, picked.includes(item) ? picked.filter(entry => entry !== item) : [...picked, item]);
  const setExtra = (key, next) => commit({ nextExtra: Object.fromEntries(Object.entries({ ...extra, [key]: next }).filter(([, entry]) => (typeof entry === 'object' ? entry.from || entry.to : entry))) });
  const setDate = date => commit({ nextHired: date ? [...hired.filter(item => item.rule !== hiredRule), { rule: hiredRule, date }] : hired.filter(item => item.rule !== hiredRule) });
  const has = cat => (valuesOf(cat) ? pickedIn(cat).length > 0 : DATE_HIRED_RULES[cat] ? hired.some(item => item.rule === DATE_HIRED_RULES[cat] && item.date) : Boolean(extra[cat]));
  // Employee Names offers the people the filter covers, minus the ones already chosen.
  const candidates = employeeDirectory.filter(employee => coversEmployee({ ...scope, scope: 'Criteria', groups, hired, names: [] }, employee) && !names.includes(employee.code));
  // Shown everywhere as "Employee Code - Employee Name".
  const nameOf = code => { const employee = employeeDirectory.find(item => item.code === code); return employee ? `${employee.code} - ${employee.name}` : code; };
  const needle = query.trim().toLowerCase();
  const matches = candidates.filter(employee => !needle || `${employee.code} ${employee.name}`.toLowerCase().includes(needle)).slice(0, 50);
  const setNames = next => commit({ nextNames: next });
  return <div className="earning-assignment">
    <label className="earning-assignment-select"><span>Employee Group<span className="required">*</span></span>
      <select value={mode} required onChange={event => commit({ nextMode: event.target.value })}>
        <option value="">Please select</option>
        <option value="all">All Employee Group</option>
        <option value="filter">Filter</option>
      </select>
    </label>
    {mode === 'filter' && <div className="earning-assignment-group">
      <div className="earning-assignment-list" role="listbox" aria-label="Filter by">
        {GROUP_CATEGORIES.map(cat => <div key={cat} role="option" aria-selected={cat === category} tabIndex={0} className={`${cat === category ? 'current' : ''}${has(cat) ? ' has-value' : ''}`}
          onClick={() => setCategory(cat)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setCategory(cat); } }}>{cat}</div>)}
      </div>
      <div className="earning-assignment-values">
        {list && <div className="earning-assignment-list checks" role="group" aria-label={`${category} values`}>
          {[{ all: true, label: 'All' }, ...list.map(item => ({ label: item }))].map(item => {
            const on = item.all ? list.length > 0 && picked.length === list.length : picked.includes(item.label);
            return <label key={item.label} className={on ? 'selected' : ''}><input type="checkbox" checked={on} onChange={() => (item.all ? setPicked(category, on ? [] : [...list]) : toggle(item.label))} /> {item.label}</label>;
          })}
          {!list.length && <div className="empty">No values set up yet in Reference Tables.</div>}
        </div>}
        {hiredRule && <label>{category}<DateInput value={hiredDate} onChange={setDate} /></label>}
        {DATE_CATEGORIES.includes(category) && <label>{category}<DateInput value={extra[category] || ''} onChange={next => setExtra(category, next)} /></label>}
        {TEXT_CATEGORIES.includes(category) && <label>{category}<input value={extra[category] || ''} onChange={event => setExtra(category, event.target.value)} /></label>}
        {category === 'Age' && <>
          <label>Age From<input type="number" min="0" value={extra.Age?.from || ''} onChange={event => setExtra('Age', { ...extra.Age, from: event.target.value })} /></label>
          <label>Age To<input type="number" min="0" value={extra.Age?.to || ''} onChange={event => setExtra('Age', { ...extra.Age, to: event.target.value })} /></label>
        </>}
      </div>
    </div>}
    {mode && <div className="earning-assignment-names">
      <span className="earning-assignment-label">Employee Names</span>
      <div className="earning-assignment-chips">
        {names.map(code => <span key={code} className="earning-assignment-chip">{nameOf(code)}<button type="button" onClick={() => setNames(names.filter(item => item !== code))} aria-label={`Remove ${nameOf(code)}`}>×</button></span>)}
        <div className="name-search">
          <input type="text" role="combobox" aria-expanded={searching} aria-label="Search employee code or name" autoComplete="off" value={query}
            placeholder={names.length ? 'Search another employee…' : 'All covered employees — search code or name to limit'}
            onChange={event => { setQuery(event.target.value); setSearching(true); }} onFocus={() => setSearching(true)} onBlur={() => setSearching(false)} />
          {searching && <ul className="name-search-list" role="listbox">
            {matches.map(employee => <li key={employee.code} role="option"
              onMouseDown={event => { event.preventDefault(); setNames([...names, employee.code]); setQuery(''); }}>{employee.code} - {employee.name}</li>)}
            {!matches.length && <li className="empty">{query.trim() ? `No employee matches “${query.trim()}”.` : 'No more employees to add.'}</li>}
          </ul>}
        </div>
      </div>
    </div>}
    {mode && <p className="field-hint">{describeScope({ ...scope, scope: 'Criteria', groups: mode === 'all' ? ['All Employees'] : groups, hired, extra, names })}. Payroll applies this {noun} only to the employees it covers.</p>}
  </div>;
}

/** Several picks shown as removable chips, with a list to add from (the approved Adjustment Earning field). */
function ChipMultiSelect({ options, value, onChange }) {
  const picked = String(value || '').split(',').map(item => item.trim()).filter(Boolean);
  const save = next => onChange(next.join(', '));
  const remaining = options.filter(option => !picked.includes(option));
  return <div className="earning-assignment-chips">
    {picked.map(name => <span key={name} className="earning-assignment-chip">{name}<button type="button" onClick={() => save(picked.filter(item => item !== name))} aria-label={`Remove ${name}`}>×</button></span>)}
    <select value="" aria-label="Add earning" onChange={event => { if (event.target.value) save([...picked, event.target.value]); }}>
      <option value="">{!options.length ? 'No other earnings yet' : picked.length ? 'Add another…' : 'Please select'}</option>
      {remaining.map(option => <option key={option} value={option}>{option}</option>)}
    </select>
  </div>;
}

/** The items of a hierarchy in order: the number is the rank; drag a row to move it (Alt + arrow keys also work). */
function RankedChipSelect({ options, value, onChange, noun = 'bonus' }) {
  const picked = String(value || '').split(',').map(item => item.trim()).filter(Boolean);
  const save = next => onChange(next.join(', '));
  const remaining = options.filter(option => !picked.includes(option));
  return <div className="ranked-bonus-list">
    {picked.length > 0 && <DraggableOrder items={picked} onChange={save} onRemove={name => save(picked.filter(item => item !== name))} label={`${noun[0].toUpperCase()}${noun.slice(1)} order`} />}
    <select value="" aria-label={`Add a ${noun} to the order`} onChange={event => { if (event.target.value) save([...picked, event.target.value]); }}>
      <option value="">{!remaining.length ? (options.length ? `Every ${noun} is ranked` : `No ${noun} has been set up yet`) : picked.length ? `Add the next ${noun}…` : 'Please select'}</option>
      {remaining.map(option => <option key={option} value={option}>{option}</option>)}
    </select>
  </div>;
}

/** A select the user can type into to narrow the list. The value is always one of the listed options. */
function SearchSelect({ options, value, onChange, required, label }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const matches = options.filter(option => option.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 50);
  return <div className="search-select">
    <input type="text" role="combobox" aria-expanded={open} aria-label={label} autoComplete="off" required={required}
      value={open ? query : (value || '')} placeholder={options.length ? 'Search or select' : 'Nothing to select yet'}
      onChange={event => { setQuery(event.target.value); setOpen(true); }}
      onFocus={() => { setQuery(''); setOpen(true); }} onBlur={() => setOpen(false)} />
    {open && <ul className="name-search-list" role="listbox">
      {matches.map(option => <li key={option} role="option" aria-selected={option === value}
        onMouseDown={event => { event.preventDefault(); onChange(option); setOpen(false); }}>{option}</li>)}
      {!matches.length && <li className="empty">{query.trim() ? `Nothing matches “${query.trim()}”.` : 'Nothing to select yet.'}</li>}
    </ul>}
  </div>;
}

function MultiSelectField({ options, value, onChange }) {
  const picked = String(value || '').split(',').map(item => item.trim()).filter(Boolean);
  if (!options.length) return <div className="frequency-single">Nothing to select yet</div>;
  const toggle = option => {
    const next = picked.includes(option) ? picked.filter(item => item !== option) : [...picked, option];
    onChange(options.filter(item => next.includes(item)).join(', '));
  };
  return <div className="frequency-checklist" role="group">
    {options.map(option => <label key={option}><input type="checkbox" checked={picked.includes(option)} onChange={() => toggle(option)} /> {option}</label>)}
  </div>;
}

function Field({ field, value, onChange, draft, def, catalog, companyId }) {
  if (field.type === 'applicability' && field.variant === 'earning') return <EarningAssignmentField value={value} onChange={onChange} noun={field.noun} />;
  const common = { value: value ?? '', onChange: event => onChange(event.target.value), required: field.required };
  // Options may depend on the rest of the record; a stored value stays selectable.
  const listed = typeof field.options === 'function' ? field.options(draft, { companyId }) : (field.options || []);
  const options = field.type === 'select' && value && !listed.includes(value) ? [...listed, value] : listed;
  if (field.type === 'frequency') return <FrequencyField paymentMode={draft.paymentMode} value={value} onChange={onChange} />;
  if (field.type === 'multiselect' && field.variant === 'ranked') return <RankedChipSelect options={options} value={value} onChange={onChange} noun={field.noun} />;
  if (field.type === 'multiselect' && field.variant === 'chips') return <ChipMultiSelect options={options} value={value} onChange={onChange} />;
  if (field.type === 'multiselect') return <MultiSelectField options={options} value={value} onChange={onChange} />;
  if (field.type === 'applicability') return <ApplicabilityField value={value} onChange={onChange} />;
  if (field.type === 'readonly') return <div className="locked-value">{field.show(draft)}</div>;
  if (field.type === 'computation') return <ComputationField field={field} value={value} onChange={onChange} catalog={catalog} />;
  if (field.type === 'bindings') return <BindingField field={field} value={value} onChange={onChange} draft={draft} def={def} catalog={catalog} />;
  if (field.type === 'select' && field.searchable) return <SearchSelect options={options} value={value} onChange={onChange} required={field.required} label={field.label} />;
  if (field.type === 'select') return <select {...common}><option value="">Please select</option>{options.map(option => <option key={option}>{option}</option>)}</select>;
  if (field.type === 'radio') return (
    <div className="radio-group">
      {(field.options || []).map(option => <label key={option}><input type="radio" name={field.key} value={option} checked={(value ?? field.options[0]) === option} onChange={() => onChange(option)} /> {option}</label>)}
    </div>
  );
  if (field.type === 'boolean') return (
    <div className="radio-group">
      {['Yes', 'No'].map(option => <label key={option}><input type="radio" name={field.key} value={option} checked={(value ?? 'No') === option} onChange={() => onChange(option)} /> {option}</label>)}
    </div>
  );
  if (field.type === 'date') return <DateInput value={value ?? ''} onChange={onChange} />;
  if (field.type === 'textarea') return <textarea rows={3} value={value ?? ''} onChange={event => onChange(event.target.value)} placeholder={field.placeholder ?? ''} />;
  return <input {...common} maxLength={(field.type ?? 'text') === 'text' ? maxLengthOf(field) : undefined} type={field.type ?? 'text'} min={field.type === 'number' ? '0' : undefined} step={field.type === 'number' ? 'any' : undefined} placeholder={field.placeholder ?? (field.type === 'number' ? '0.00' : `Input ${field.label.toLowerCase()}`)} />;
}

/**
 * `clientView` is a Client Admin in a formula-bound module: the fields P&A
 * owns and the formula binding are shown read-only, and the Computation
 * Mapping step becomes the approved values the client may change.
 */
function ConfigurationForm({ def, moduleKey, record, companyId, clientView = false, onClose, onSave }) {
  const [draft, setDraft] = useState(() => {
    // A new item that carries a Date Created is stamped with today; an existing one keeps the date it was created on.
    const stamped = !record?.id && def.steps.some(step => step.fields.some(field => field.key === 'dateCreated')) ? { dateCreated: localToday() } : {};
    // A field that can suggest a value (the next Earning Code) fills it in on a new item.
    const suggested = record?.id ? {} : Object.fromEntries(def.steps.flatMap(step => step.fields).filter(field => field.suggest).map(field => [field.key, field.suggest({ companyId })]));
    const blanks = !record?.id ? (moduleKey === 'earnings' ? { taxability: '', classification: '', computationBasis: '' } : moduleKey === 'bonuses' ? { threshold: '', thresholdSplittingType: '', thresholdSplitting: '', taxability: '' } : moduleKey === 'deductions' ? { type: '', basis: '' } : moduleKey === 'loans' ? { type: '', principal: '', interest: '', terms: '', interestAmount: '', amortization: '' } : {}) : {};
    const initial = { ...def.defaults, ...blanks, ...stamped, ...suggested, ...record };
    // An earning saved without a Unit opens on Daily.
    if (moduleKey === 'earnings' && !initial.unit) initial.unit = 'Daily';
    return usesSchedule(def) ? migrateSchedule(initial) : initial;
  });
  const [step, setStep] = useState(0);
  const [error, setError] = useState('');
  const [changeReason, setChangeReason] = useState('');
  const [changeEffective, setChangeEffective] = useState(localToday);
  const catalog = useBindingCatalog(companyId);
  const editing = Boolean(record?.id);
  // The required Standard hierarchy keeps its code, name and status; its order can still be changed.
  const locked = key => (clientView && isPaOwnedField(moduleKey, key)) || (editing && isStandardHierarchy(moduleKey, record) && ['code', 'name', 'status'].includes(key));
  // A Client Admin does not see the Basis of Computation or its mapping until P&A has bound a formula to the saved record.
  // On a deduction or company loan the "not bound yet" note goes with it, so a client sees only the steps there is something to fill in.
  const hiddenFromClient = field => clientView && CLIENT_FREE_MODULES.includes(moduleKey) && (field.type === 'computation' || field.type === 'bindings' || (['deductions', 'loans'].includes(moduleKey) && field.key === 'bindingStatus')) && !String(record?.computationCode || '').trim();
  const steps = def.steps.filter(item => item.fields.some(field => !hiddenFromClient(field) && (!field.visible || field.visible(draft))));
  const current = steps[step] || steps[steps.length - 1];
  const lastStep = step === steps.length - 1;
  const pendingChanges = editing ? describeConfigurationChanges(def, record, draft) : [];
  // Editing anything retires the refusal that was shown for the previous draft:
  // an error still on screen after the thing it complained about was fixed
  // reads as a second, unexplained problem.
  const update = (key, value) => {
    setError('');
    setDraft(previous => {
      const next = { ...previous, [key]: value };
      if (key === 'paymentMode') next.frequency = normalizeFrequency(value, previous.frequency);
      return { ...next, ...(def.derive?.(next, key) || {}) };
    });
  };
  const next = event => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    // Each step is checked as it is left: a blank-looking code, a negative amount or an end date before its start never gets to the next step.
    const stepProblems = configFieldProblems(moduleKey, draft, [current]);
    if (stepProblems.length) { setError(stepProblems[0]); return; }
    if (step < steps.length - 1) { setStep(step + 1); return; }
    // A half-bound formula is refused here rather than at payroll: an unbound
    // variable resolves to nothing, and a deduction that silently computes zero
    // is worse than one that never saved.
    const configFields = bindableConfigFields(def);
    const problems = [
      ...configFieldProblems(moduleKey, draft, def.steps),
      ...bindingProblems({ record: draft, library: catalog.library, references: catalog.references, configFields }),
      // A value outside the range P&A approved is refused for every role.
      ...parameterValueProblems({ record: draft, library: catalog.library, configFields }),
      ...(def.validate?.(draft, { companyId }) || []),
    ];
    if (problems.length) { setError(problems[0]); setStep(steps.length - 1); return; }
    setError('');
    const trimmed = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, typeof value === 'string' && def.steps.some(step => step.fields.some(field => field.key === key && (field.type ?? 'text') === 'text')) ? value.trim() : value]));
    // A bonus keeps the threshold the Bonus Threshold reference table gave it (none when it is taxable), so the list and filter can show it.
    const withThreshold = moduleKey === 'bonuses' ? { ...trimmed, threshold: trimmed.taxability === 'Non-taxable' ? String(bonusThresholdValue() ?? '') : '' } : trimmed;
    const saved = editing
      ? { ...withThreshold, computationBindings: withDatedValues(record.computationBindings, draft.computationBindings, changeEffective) }
      : withThreshold;
    onSave(saved, { changes: pendingChanges, reason: ['bonuses', 'earnings', 'deductions', 'loans'].includes(moduleKey) ? String(draft.remarks || '').trim() : changeReason.trim(), effectiveDate: changeEffective });
  };
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="modal config-modal" role="dialog" aria-modal="true" aria-label={`${record?.id ? 'Edit' : 'Add'} ${def.title}`}>
        <header><h2>{record?.id ? 'Edit' : 'Add'} {def.title}</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header>
        <form onSubmit={next}>
          {steps.length > 1 && <div className="stepper">{steps.map((item, index) => <div key={item.title} className={index <= step ? 'active' : ''}><span>{index < step ? <Check weight="bold" /> : index + 1}</span><i /></div>)}</div>}
          <div className="config-form-body">
            {clientView && step === 0 && !['deductions', 'loans'].includes(moduleKey) && <div className="linked-reference-note governed-notice"><Lock weight="duotone" /><span>Fields marked “Set by P&amp;A” and the formula this pay item uses are maintained by P&amp;A. You can change amounts, rates, thresholds, caps, frequency, effective dates, payroll period and who the item applies to — every change is recorded with your name.</span></div>}
            <h3>{current.title}</h3>
            <div className="config-form-grid">
              {current.fields.filter(field => !hiddenFromClient(field) && (!field.visible || field.visible(draft))).map(field => {
                const fieldLocked = locked(field.key);
                const bindingField = field.type === 'computation' || field.type === 'bindings';
                return <label key={field.key} className={field.half ? `half${field.rowStart ? ' row-start' : ''}` : field.type === 'bindings' || field.type === 'textarea' ? 'full' : ''}>{!field.hideLabel && field.label}{field.required && !fieldLocked && !field.hideLabel && <span className="required">*</span>}{fieldLocked && !bindingField && <span className="pa-owned-tag"><Lock weight="bold" /> Set by P&amp;A</span>}
                  {clientView && field.type === 'computation'
                    ? <ComputationSummary value={draft.computationCode} catalog={catalog} />
                    : clientView && field.type === 'bindings'
                      ? <ParameterValuesField value={draft.computationBindings} onChange={value => update('computationBindings', value)} draft={draft} def={def} catalog={catalog} />
                      : fieldLocked
                        ? <div className="locked-value">{field.type === 'applicability' ? describeScope(draft.applicability) : String(draft[field.key] ?? '') || '—'}</div>
                        : field.enabled
                          ? <fieldset className={`field-switch${field.enabled(draft) ? '' : ' off'}`} disabled={!field.enabled(draft)}><Field field={field} value={draft[field.key]} onChange={value => update(field.key, value)} draft={draft} def={def} catalog={catalog} companyId={companyId} /></fieldset>
                          : <Field field={field} value={draft[field.key]} onChange={value => update(field.key, value)} draft={draft} def={def} catalog={catalog} companyId={companyId} />}
                </label>;
              })}
            </div>
            {lastStep && editing && <div className="change-details">
              {!['earnings', 'bonuses'].includes(moduleKey) && <label>Change effective from<DateInput value={changeEffective} onChange={value => setChangeEffective(value)} /></label>}
              {!['bonuses', 'earnings', 'deductions', 'loans'].includes(moduleKey) && <label className="change-remarks">Remarks<textarea rows={3} value={changeReason} onChange={event => { setError(''); setChangeReason(event.target.value); }} placeholder="Optional" /></label>}
              <p className="field-hint">{pendingChanges.length
                ? `${pendingChanges.length} ${pendingChanges.length === 1 ? 'change' : 'changes'} will be recorded with your name, the value before and after, and this effective date. A changed formula value applies to payrolls paid from this date; earlier payrolls keep the value they used.`
                : 'Nothing has changed yet.'}</p>
            </div>}
            {error && <div className="basis-error">{error}</div>}
          </div>
          <footer className="modal-actions sticky-actions">
            <button type="button" className="button secondary" onClick={step === 0 ? onClose : () => setStep(step - 1)}>{step === 0 ? 'Cancel' : 'Back'}</button>
            <button className="button primary">{step < steps.length - 1 ? 'Next' : record?.id ? 'Save' : 'Add'}</button>
          </footer>
        </form>
      </section>
    </div>
  );
}

/**
 * The bound formula as a reviewer reads it: the expression, then every variable
 * with the value it resolves to today and the source that produced it.
 */
function BindingDetail({ def, record, catalog }) {
  const configFields = bindableConfigFields(def);
  const resolution = evaluateBinding({
    record,
    library: catalog.library,
    runtime: sampleRuntime,
    references: catalog.references,
    configFields,
  });
  if (!resolution) return <p className="binding-empty"><LinkBreak weight="duotone" /> Not bound to a computation — the built-in payroll treatment applies.</p>;
  return <>
    <div className="binding-formula-preview">
      <code>{resolution.computation?.expression || '—'}</code>
      <small>{resolution.code} · {resolution.computation?.name} · version {resolution.computation?.version}</small>
    </div>
    <div className="mapping-table-wrap">
      <table className="mapping-table binding-table">
        <thead><tr><th>Variable</th><th>Source</th><th>Bound to</th><th>Value</th></tr></thead>
        <tbody>
          {resolution.entries.map(entry => <tr key={entry.token} className={entry.problem ? 'mapping-problem' : ''}>
            <td><code>{`{{${entry.token}}}`}</code><small className="block-caption">{entry.label}</small></td>
            <td><span className="mapping-owner">{entry.kindLabel}</span></td>
            <td>{entry.source}</td>
            <td>{entry.problem ? <span className="binding-problem"><Warning weight="bold" /> {entry.problem}</span> : Number(entry.value).toLocaleString(undefined, { maximumFractionDigits: 4 })}</td>
          </tr>)}
          {!resolution.entries.length && <tr className="mapping-empty"><td colSpan={4}>This formula takes no mapped input.</td></tr>}
        </tbody>
      </table>
    </div>
  </>;
}

function ViewDrawer({ def, record, companyId, onClose, onEdit, canEdit = true }) {
  const catalog = useBindingCatalog(companyId);
  return (
    <div className="drawer-backdrop view-drawer-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <aside className="record-drawer">
        <header><div><p>View configuration</p><h2>{record.name}</h2></div><button className="icon-button" onClick={onClose}><X /></button></header>
        <div className="record-drawer-body">
          {def.steps.map(step => <section key={step.title}><h3>{step.title}</h3>
            {step.fields.some(field => field.type === 'bindings')
              ? <BindingDetail def={def} record={record} catalog={catalog} />
              : <div className="detail-grid">{step.fields.map(field => <div key={field.key}><strong>{field.label}</strong><span>{field.type === 'applicability' ? describeScope(record.applicability) : record[field.key] || '—'}</span></div>)}</div>}
          </section>)}
          <section><h3>Change history</h3>
            {record.changeLog?.length
              ? <div className="change-log">{record.changeLog.map(entry => <article key={entry.at}>
                  <strong>{entry.reason || 'Change recorded'}</strong>
                  <small>{new Date(entry.at).toLocaleString()} · {entry.by}{entry.effectiveDate ? ` · effective ${entry.effectiveDate}` : ''}</small>
                  <ul>{(entry.changes || []).map(change => <li key={change.field}><b>{change.field}</b> {change.from || '—'} → {change.to || '—'}</li>)}</ul>
                </article>)}</div>
              : <p className="field-hint">No change has been recorded on this pay item yet.</p>}
          </section>
        </div>
        <footer><button className="button secondary" onClick={onClose}>Close</button><button className="button primary" onClick={() => onEdit(record)} disabled={!canEdit} title={canEdit ? undefined : 'Read-only: this item’s Computation Mapping has no fixed parameters you can change.'}><PencilSimple /> Edit</button></footer>
      </aside>
    </div>
  );
}

/** The values a list criterion offers: the ones the form offers for that field. */
function criterionOptions(def, criterion) {
  if (criterion.options) return criterion.options;
  const field = def.steps.flatMap(step => step.fields).find(item => item.key === criterion.key);
  const options = typeof field?.options === 'function' ? field.options({}, {}) : field?.options;
  return [...new Set(options || [])];
}

/** Employee Group choices of the Filter Table: All Employee Group, then the categories of the Employee Group filter. */
const FILTER_GROUP_CHOICES = Object.freeze(['All Employee Group', ...GROUP_CATEGORIES]);

function matchesCriterion(record, criterion, value) {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) return true;
  if (criterion.kind === 'text') return String(record[criterion.key] ?? '').toLowerCase().includes(String(value).toLowerCase());
  if (criterion.kind === 'group') {
    const scope = normalizeScope(record.applicability);
    const all = scope.scope === 'All Employees' || scope.mode === 'all' || (scope.groups || []).includes('All Employees');
    return value.some(choice => (choice === 'All Employee Group' ? all
      : DATE_HIRED_RULES[choice] ? (scope.hired || []).some(item => item.rule === DATE_HIRED_RULES[choice])
        : Boolean(scope.filters?.[choice]?.length) || (scope.groups || []).some(group => (valuesOf(choice) || []).includes(group)) || Boolean(scope.extra?.[choice])));
  }
  return value.some(item => String(record[criterion.key] ?? '').toLowerCase() === String(item).toLowerCase());
}

/** The Filter Table of an earning or a bonus: one collapsible row for each criterion, applied together. */
export function FilterTableDialog({ def, filters, onApply, onClose }) {
  const [draft, setDraft] = useState(filters);
  const [open, setOpen] = useState('');
  const set = (key, value) => setDraft(previous => ({ ...previous, [key]: value }));
  return <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="modal filter-table-modal" role="dialog" aria-modal="true" aria-label="Filter Table">
      <header><h2>Filter Table</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X /></button></header>
      <div className="filter-table-body">
        <p>Choose criteria to filter the table:</p>
        {def.filterCriteria.map(criterion => {
          const choices = criterion.kind === 'group' ? FILTER_GROUP_CHOICES : criterion.kind === 'list' ? criterionOptions(def, criterion) : [];
          const value = draft[criterion.key];
          const count = Array.isArray(value) ? value.length : value ? 1 : 0;
          const isOpen = open === criterion.key;
          return <div key={criterion.key} className={`filter-criterion${isOpen ? ' open' : ''}`}>
            <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? '' : criterion.key)}><span>{criterion.label}{count > 0 && <em>{count}</em>}</span><CaretDown /></button>
            {isOpen && <div className="filter-criterion-body">
              {criterion.kind === 'text'
                ? <input value={value || ''} placeholder={`Search ${criterion.label.toLowerCase()}`} onChange={event => set(criterion.key, event.target.value)} />
                : choices.map(choice => <label key={choice}><input type="checkbox" checked={(value || []).includes(choice)} onChange={() => set(criterion.key, (value || []).includes(choice) ? value.filter(item => item !== choice) : [...(value || []), choice])} /> {choice}</label>)}
              {criterion.kind !== 'text' && !choices.length && <p className="field-hint">Nothing to choose from yet.</p>}
            </div>}
          </div>;
        })}
      </div>
      <footer className="modal-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="button" className="button primary" onClick={() => { onApply(Object.fromEntries(Object.entries(draft).filter(([, entry]) => (Array.isArray(entry) ? entry.length : entry)))); onClose(); }}>Apply Filter</button></footer>
    </section>
  </div>;
}

function FilterDrawer({ def, filters, setFilters, onClose }) {
  const filterFields = [...new Map(def.steps.flatMap(step => step.fields).filter(field => ['select', 'text'].includes(field.type ?? 'text')).map(field => [field.key, field])).values()].slice(0, 7);
  return (
    <div className="drawer-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <aside className="filter-drawer">
        <header><h2>Filter {def.plural}</h2><button className="icon-button" onClick={onClose}><X /></button></header>
        <div className="drawer-body">
          {filterFields.map(field => <label key={field.key}>{field.label}<Field field={{ ...field, required: false }} value={filters[field.key]} onChange={value => setFilters(previous => ({ ...previous, [field.key]: value }))} /></label>)}
        </div>
        <footer><button className="button secondary" onClick={() => setFilters({})}>Reset</button><button className="button primary" onClick={onClose}>Apply Filter</button></footer>
      </aside>
    </div>
  );
}

function ExportMenu({ onExport, figma = false }) {
  const [open, setOpen] = useState(false);
  return <div className="menu-anchor"><button className="button secondary" onClick={() => setOpen(!open)}>{figma ? <ExportIcon /> : <DownloadSimple />} Export <CaretDown /></button>{open && <div className="export-menu">
    <button onClick={() => { onExport('excel'); setOpen(false); }}><FileCsv /> Excel / CSV</button>
    <button onClick={() => { onExport('pdf'); setOpen(false); }}><FilePdf /> PDF / Print</button>
    <button onClick={() => { onExport('word'); setOpen(false); }}><FileText /> Word</button>
  </div>}</div>;
}

const readUsedRuns = companyId => { try { return JSON.parse(localStorage.getItem(`atlas-payroll-runs-v1:${companyId || 'default'}`) || '[]'); } catch { return []; } };

function DeleteDialog({ def, record, onClose, onDelete }) {
  return <div className="modal-backdrop" role="presentation"><section className="modal delete-modal" role="dialog" aria-modal="true"><header><h2>Delete {def.title}</h2><button className="icon-button" onClick={onClose}><X /></button></header><div className="modal-body"><div className="delete-copy"><div className="delete-icon"><Trash weight="duotone" /></div><div><h3>Delete “{record.name}”?</h3><p>This removes the configuration from the working list. This action cannot be undone.</p></div></div><div className="modal-actions"><button className="button secondary" onClick={onClose}>Cancel</button><button className="button danger" onClick={onDelete}>Delete</button></div></div></section></div>;
}

/**
 * The De Minimis links set in Earning Configuration: which earning takes the excess of each
 * De Minimis benefit (Adjustment after Threshold). Worked out from the setup, never typed.
 * Each link is kept as "code · name" so the hover can name the earning exactly.
 */
export function deMinimisLinks(earnings = []) {
  const label = name => { const found = earnings.find(item => item.name === name); return found?.code ? `${found.code} · ${name}` : name; };
  const excessOf = new Map();
  const excessTo = new Map();
  earnings.filter(item => item.classification === 'De Minimis' && item.deMinimisAdjustment && (item.status || 'Active') === 'Active').forEach(item => {
    excessTo.set(item.name, label(item.deMinimisAdjustment));
    excessOf.set(item.deMinimisAdjustment, [...(excessOf.get(item.deMinimisAdjustment) || []), label(item.name)]);
  });
  return { excessOf, excessTo };
}

/**
 * The DM Link cell: a link icon on a De Minimis earning (hover: where its excess goes) and an
 * arrows icon on the earning that takes the excess (hover: from which benefits). A dash when unlinked.
 */
export function DeMinimisLinkIcon({ name, links }) {
  const sources = (name && links?.excessOf.get(name)) || [];
  const target = name && links?.excessTo.get(name);
  if (!sources.length && !target) return <span className="dm-link none">—</span>;
  return <span className="dm-link-cell">
    {target && <span className="dm-link source" tabIndex={0} aria-label={`Excess goes to ${target}`}><Link weight="bold" /><span className="dm-link-tip" role="tooltip"><b>Excess goes to</b>{target}</span></span>}
    {sources.length > 0 && <span className="dm-link excess" tabIndex={0} aria-label={`Takes the excess of ${sources.join(', ')}`}><ArrowsLeftRight weight="bold" /><span className="dm-link-tip" role="tooltip"><b>Takes the excess of</b>{sources.map(item => <span key={item}>{item}</span>)}</span></span>}
  </span>;
}

export function ServiceConfiguration({ moduleKey, companyId = readActiveCompanyId(), onBack, notify, backLabel = 'Services Information', breadcrumb = 'Company Information / Services Information / Payroll' }) {
  const def = moduleDefinitions[moduleKey];
  const { isPaAdmin, actor } = useRole();
  // Under the Controlled Hybrid approach a pay item's formula and logic are
  // P&A's and the client maintains its values. Adding or deleting a pay item
  // changes what payroll computes, so in a formula-bound module that is P&A's too.
  const clientLocked = Boolean(def?.bindable) && !isPaAdmin;
  // A Client Admin may add, edit and delete earnings and bonuses; the Computation Mapping stays P&A's until P&A binds one.
  const clientFree = CLIENT_FREE_MODULES.includes(moduleKey);
  const clientMayAdd = !clientLocked || clientFree;
  // The Earning and Bonus lists carry the approved button design: Add, Upload and Export.
  const figmaActions = ['earnings', 'bonuses', 'deductions', 'loans'].includes(moduleKey);
  const mappingGated = clientLocked && !clientFree && MAPPING_GATED_MODULES.includes(moduleKey);
  const storageKey = serviceStorageKey(moduleKey, companyId);
  const [records, setRecords] = useState(() => readServiceConfiguration(moduleKey, companyId));
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState({});
  const [filterOpen, setFilterOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [viewing, setViewing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [page, setPage] = useState(1);
  const uploadRef = useRef(null);
  const [pageSize, setPageSize] = useState(20);
  const catalog = useBindingCatalog(companyId);
  // A record a payroll transaction already uses can be neither edited nor deleted.
  const usedRuns = useMemo(() => readUsedRuns(companyId), [companyId, records]);
  const usersOf = record => payrollsUsing(record, usedRuns).map(run => run.transactionNumber);
  const holderOf = record => (usersOf(record).length ? usedRuns.find(run => run.transactionNumber === usersOf(record)[0]) : null);
  const usedReason = record => `Already used in ${usersOf(record).join(', ')}, so it can no longer be edited or deleted.`;
  const mayEdit = record => !holderOf(record) && (!mappingGated || clientMayEditRecord(moduleKey, def, record, catalog.library));
  const lockedReason = 'Read-only: this item’s Computation Mapping has no fixed parameters you can change. Ask P&A.';
  const editTitle = record => (holderOf(record) ? usedReason(record) : mayEdit(record) ? undefined : lockedReason);
  useEffect(() => localStorage.setItem(storageKey, JSON.stringify(records)), [records, storageKey]);

  const filtered = useMemo(() => records.filter(record => {
    const queryMatch = Object.values(record).join(' ').toLowerCase().includes(query.trim().toLowerCase());
    const filterMatch = def.filterCriteria
      ? def.filterCriteria.every(criterion => matchesCriterion(record, criterion, filters[criterion.key]))
      : Object.entries(filters).every(([key, value]) => !value || String(record[key] ?? '').toLowerCase().includes(String(value).toLowerCase()));
    return queryMatch && filterMatch;
  }), [records, query, filters]);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const visible = filtered.slice((page - 1) * pageSize, page * pageSize);
  const dmLinks = useMemo(() => (moduleKey === 'earnings' ? deMinimisLinks(records) : null), [moduleKey, records]);
  useEffect(() => { if (page > pages) setPage(pages); }, [page, pages]);

  /**
   * One audit trail for a configuration change: the company's Computational
   * Basis change history (before and after, named user) and the Audit Log.
   */
  const recordChange = ({ action, summary, record, changes = [], reason = '', effectiveDate = '' }) => {
    writeHistory(companyId, [historyEntry({ item: `${record.code} · ${record.name}`, code: record.computationCode || '', type: def.title, action: summary, version: '—', user: actor, changes }), ...readHistory(companyId)]);
    appendAuditEvent({ companyId, actor, action, entityType: def.title, entityId: record.code, summary: `${record.code} · ${summary}`, changes, reason, effectiveDate });
  };

  // De Minimis (25 Nov 2026): the Adjustment after Threshold is an active taxable earning, and an earning that takes a
  // De Minimis excess cannot be made inactive, non-taxable or renamed, or deleted, while the link stands.
  const excessLinksTo = record => (moduleKey === 'earnings' ? records.filter(item => item.id !== record.id && item.classification === 'De Minimis' && (item.status || 'Active') === 'Active' && item.deMinimisAdjustment && item.deMinimisAdjustment === record.name) : []);
  const save = (draft, audit = {}) => {
    if (moduleKey === 'earnings' && draft.taxability === 'Non-taxable' && draft.classification === 'De Minimis' && draft.deMinimisAdjustment) {
      const target = records.find(item => item.name === draft.deMinimisAdjustment && item.id !== draft.id);
      if (!target || (target.status || 'Active') !== 'Active' || target.taxability !== 'Taxable') { notify({ type: 'error', message: `Adjustment after Threshold must be an active taxable earning. ${draft.deMinimisAdjustment} is not.` }); return; }
    }
    const before = records.find(record => record.id === draft.id);
    const linked = before ? excessLinksTo(before) : [];
    if (linked.length && ((draft.status || 'Active') !== 'Active' || draft.taxability !== 'Taxable' || draft.name !== before.name)) {
      notify({ type: 'error', message: `${before.name} takes the De Minimis excess of ${linked.map(item => item.name).join(', ')}. Change their Adjustment after Threshold first.` }); return;
    }
    const duplicate = records.some(record => record.id !== draft.id && record.code.toLowerCase() === draft.code.toLowerCase());
    if (duplicate) { notify({ type: 'error', message: `${draft.code} already exists. Use a unique code.` }); return; }
    const sameName = draft.name && records.find(record => record.id !== draft.id && String(record.name || '').trim().toLowerCase() === String(draft.name).trim().toLowerCase());
    // A bonus may share its name with another; its code is what must be unique.
    if (sameName && moduleKey !== 'bonuses') { notify({ type: 'error', message: `${draft.name} already exists as ${sameName.code}. Use a unique name.` }); return; }
    // The order deductions and loans are collected in is set in the Deduction Hierarchy and Company Loan Hierarchy, not on the record.
    if (['timeAttendance', 'overtime', 'leaveBenefits'].includes(moduleKey) && draft.status === 'Active') {
      const asDate = value => value ? new Date(value).getTime() : Number.POSITIVE_INFINITY;
      const start = asDate(draft.effectiveDate);
      const end = asDate(draft.effectiveTo);
      // Two policies of the same type clash only where they cover the same
      // person, so overlap is tested against the employees each one actually
      // reaches rather than against the scope fields being spelled alike.
      const draftCovers = new Set(coveredEmployees(draft.applicability).map(employee => employee.code));
      const overlap = records.some(record => {
        if (record.id === draft.id || record.status !== 'Active' || record.type !== draft.type) return false;
        if (!coveredEmployees(record.applicability).some(employee => draftCovers.has(employee.code))) return false;
        const existingStart = asDate(record.effectiveDate);
        const existingEnd = asDate(record.effectiveTo);
        return start <= existingEnd && existingStart <= end;
      });
      if (overlap) { notify({ type: 'error', message: 'This active policy overlaps an existing effective period for employees it already covers.' }); return; }
    }
    if (draft.id) {
      const entry = audit.changes?.length
        ? { at: new Date().toISOString(), by: actor, reason: audit.reason, effectiveDate: audit.effectiveDate, changes: audit.changes }
        : null;
      const stored = { ...draft, companyId, ...(entry ? { changeLog: [entry, ...(draft.changeLog || [])] } : {}) };
      const before = records.find(record => record.id === draft.id);
      setRecords(previous => previous.map(record => record.id === draft.id ? stored : record));
      if (before && before.name !== stored.name) syncHierarchies(moduleKey, companyId, before.name, stored.name);
      if (entry) recordChange({ action: 'ConfigurationUpdated', summary: [audit.reason, `effective ${audit.effectiveDate}`].filter(Boolean).join(' · '), record: stored, changes: audit.changes, reason: audit.reason, effectiveDate: audit.effectiveDate });
    } else {
      if (!clientMayAdd) { notify({ type: 'error', message: `New ${def.plural} are set up by P&A.` }); return; }
      const created = { ...draft, companyId, id: Math.max(0, ...records.map(record => record.id)) + 1, dateCreated: new Date().toLocaleDateString('en-US') };
      setRecords(previous => [created, ...previous]);
      recordChange({ action: 'ConfigurationAdded', summary: `${def.title} added`, record: created });
    }
    setEditing(null);
    notify({ type: 'success', message: `${def.title} ${draft.id ? 'updated' : 'added'} successfully.` });
  };

  const importCsv = event => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const lines = String(reader.result).split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) { rejectUpload(file.name, ['The upload needs a header row and at least one data row.'], notify); return; }
      const headers = lines[0].split(',').map(value => value.replaceAll('"', '').trim().toLowerCase());
      const expected = Object.fromEntries(def.steps.flatMap(step => step.fields).map(field => [field.label.toLowerCase(), field.key]));
      const added = lines.slice(1).map((line, index) => {
        const values = line.split(',').map(value => value.replace(/^"|"$/g, '').trim());
        const next = { ...def.defaults, id: Date.now() + index, dateCreated: new Date().toLocaleDateString('en-US') };
        headers.forEach((header, headerIndex) => { if (expected[header]) next[expected[header]] = values[headerIndex]; });
        return next;
      });
      const seen = new Map();
      // Deductions and loans share one ranking, so an uploaded rank must be free in both and in the rows above it.
      const heldRanks = new Map();
      if (['deductions', 'loans'].includes(moduleKey)) {
        [...records, ...readServiceConfiguration(moduleKey === 'deductions' ? 'loans' : 'deductions', companyId)].forEach(record => { if (record.hierarchyPriority) heldRanks.set(String(record.hierarchyPriority), `${record.code} · ${record.name}`); });
      }
      const errors = added.flatMap((row, index) => {
        const rank = String(row.hierarchyPriority || '');
        const rankHolder = rank ? heldRanks.get(rank) : '';
        if (rank && !rankHolder) heldRanks.set(rank, `${row.code || 'the row above'} · ${row.name || ''}`.trim());
        const firstRow = row.code ? seen.get(row.code.toLowerCase()) : undefined;
        if (row.code && firstRow === undefined) seen.set(row.code.toLowerCase(), index + 2);
        return [
          firstRow !== undefined && { row: index + 2, field: 'Code', value: row.code, reason: `This code is already on row ${firstRow} of the file.` },
          rankHolder && { row: index + 2, field: 'Hierarchy Rank', value: rank, reason: `Hierarchy Rank ${rank} is already held by ${rankHolder}. Two items can’t share a rank.` },
          !row.code && { row: index + 2, field: 'Code', reason: 'Code is required.' },
          !row.name && { row: index + 2, field: 'Name', reason: 'Name is required.' },
          row.code && records.some(existing => existing.code === row.code) && { row: index + 2, field: 'Code', value: row.code, reason: 'This code already exists.' },
          // An uploaded row meets the same rules as a typed one: amounts, rates and dates, and a dropdown value that is on its list.
          ...configFieldProblems(moduleKey, row, def.steps).map(reason => ({ row: index + 2, field: 'Row', reason })),
          ...def.steps.flatMap(step => step.fields)
            .filter(field => field.type === 'select' && Array.isArray(field.options) && row[field.key] && !field.options.includes(row[field.key]))
            .map(field => ({ row: index + 2, field: field.label, value: row[field.key], reason: `${field.label} must be one of: ${field.options.join(', ')}.` })),
        ].filter(Boolean);
      });
      if (errors.length) { rejectUpload(file.name, errors, notify); return; }
      setRecords(previous => [...added, ...previous]);
      notify({ type: 'success', message: `${added.length} ${def.plural} imported from ${file.name}.` });
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  return (
    <div className="page-content service-config-page">
      <button className="inline-back" onClick={onBack}><ArrowLeft /> {backLabel}</button>
      <div className="page-heading"><div><p className="breadcrumb">{breadcrumb}</p><h1>{def.title}</h1><p className="page-description">{def.description}</p></div></div>
      {clientLocked && clientFree && <div className="library-notice governed-notice"><Lock weight="duotone" /><span><strong>You can add, update and delete {def.plural}.</strong> The Computation Mapping is set up by P&amp;A: it shows on a record only once P&amp;A has bound a formula to it, and then you can enter or update a value only where its source is a fixed value.</span></div>}
      {clientLocked && !clientFree && <div className="library-notice governed-notice"><Lock weight="duotone" /><span><strong>Pay items and the formulas they use are set up by P&amp;A.</strong> You can update the approved values — amounts, rates, thresholds, caps, frequency, effective dates, payroll period and who each item applies to. A pay item is editable only when its Computation Mapping has fixed parameters; otherwise it is read-only. A new pay item, or a change in how one computes, is requested from P&amp;A.</span></div>}
      <div className={`config-toolbar${figmaActions ? ' figma-actions' : ''}`}>
        <div className="search-box"><input value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} placeholder={`Search ${def.plural}...`} /><MagnifyingGlass /></div>
        <button className={`filter-button ${Object.values(filters).some(Boolean) ? 'applied' : ''}`} onClick={() => setFilterOpen(true)}><SlidersHorizontal /> Filter</button>
        <div className="toolbar-spacer" />
        {clientMayAdd && <button className="button primary" onClick={() => setEditing({})}>{figmaActions ? <PlusSquare /> : <Plus />} Add</button>}
        {!clientLocked && <>
          <button className="button secondary" onClick={() => uploadRef.current?.click()}><UploadSimple /> Upload{figmaActions && <FileXls />}</button>
          <input ref={uploadRef} className="sr-only" type="file" accept=".csv,text/csv" onChange={importCsv} />
        </>}
        <ExportMenu figma={figmaActions} onExport={format => { if (exportRecords(def, filtered, format, catalog.library)) notify({ type: 'success', message: `${def.title} export prepared.` }); }} />
      </div>
      <div className="table-card config-table-card">
        <table className="config-table">
          <thead><tr>{def.table.map(([, label]) => <th key={label}>{label}</th>)}{def.bindable && <th>Basis of Computation</th>}<th>Payroll Transaction</th><th>Action</th></tr></thead>
          <tbody>{visible.length ? visible.map(record => <tr key={record.id}>{def.table.map(([key]) => <td key={key}>{key === 'status' ? <span className={`status-pill ${String(record[key]).toLowerCase()}`}>{record[key]}</span> : key === 'applicability' ? <span className="scope-chip"><Users weight="duotone" />{describeScope(record.applicability)}</span> : ['principal', 'amortization', 'threshold'].includes(key) ? `₱ ${Number(record[key] || 0).toLocaleString()}` : key === 'dmLink' ? <DeMinimisLinkIcon name={record.name} links={dmLinks} /> : record[key] || '—'}</td>)}
            {def.bindable && <td>{record.computationCode
              ? <span className="binding-chip" title={bindingSummary(record, catalog.library)}><Function weight="duotone" />{record.computationCode}</span>
              : <span className="binding-chip none"><LinkBreak />Not bound</span>}</td>}
            <td>{holderOf(record)
              ? <span className="binding-chip used-chip" title={usersOf(record).join(', ')}><Lock weight="duotone" /><span className="used-chip-text">{usersOf(record).join(', ')}</span></span>
              : <span className="binding-chip none">Not used</span>}</td>
            <td><div className="row-actions always"><button onClick={() => setViewing(record)} aria-label="View"><Eye /></button><button onClick={() => setEditing(record)} aria-label="Edit" disabled={!mayEdit(record)} title={editTitle(record)}><PencilSimple /></button>{(!clientLocked || clientFree) && <button onClick={() => setDeleting(record)} aria-label="Delete" disabled={Boolean(holderOf(record)) || isStandardHierarchy(moduleKey, record)} title={isStandardHierarchy(moduleKey, record) ? 'Standard is required and can’t be deleted.' : holderOf(record) ? usedReason(record) : undefined}><Trash /></button>}</div></td></tr>) : <tr><td colSpan={def.table.length + (def.bindable ? 3 : 2)}><div className="empty-state"><MagnifyingGlass /><h3>No {def.plural} found</h3><p>Try another search or add a new configuration.</p></div></td></tr>}</tbody>
        </table>
      </div>
      <div className="pagination"><span>Displaying <select className="page-size-select" aria-label="Rows per page" value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}>{[20, 50, 100].map(size => <option key={size} value={size}>{size}</option>)}</select> per page · showing <strong>{visible.length}</strong> of {filtered.length} items</span><div><button disabled={page === 1} onClick={() => setPage(1)}>«</button><button disabled={page === 1} onClick={() => setPage(value => value - 1)}>‹</button><strong>{page}</strong><span>of {pages}</span><button disabled={page === pages} onClick={() => setPage(value => value + 1)}>›</button><button disabled={page === pages} onClick={() => setPage(pages)}>»</button></div></div>
      {editing && <ConfigurationForm def={def} moduleKey={moduleKey} record={editing.id ? editing : null} companyId={companyId} clientView={clientLocked} onClose={() => setEditing(null)} onSave={save} />}
      {viewing && <ViewDrawer def={def} record={viewing} companyId={companyId} onClose={() => setViewing(null)} canEdit={mayEdit(viewing)} onEdit={record => { setViewing(null); setEditing(record); }} />}
      {deleting && (!clientLocked || clientFree) && <DeleteDialog def={def} record={deleting} onClose={() => setDeleting(null)} onDelete={() => {
        const linkedFrom = excessLinksTo(deleting);
        if (linkedFrom.length) { setDeleting(null); notify({ type: 'error', message: `${deleting.name} takes the De Minimis excess of ${linkedFrom.map(item => item.name).join(', ')}, so it cannot be deleted. Change their Adjustment after Threshold first.` }); return; }
        const holder = usedInPayroll(deleting, readUsedRuns(companyId));
        if (holder) { setDeleting(null); notify({ type: 'error', message: `${deleting.code} · ${deleting.name} is already used in ${holder.transactionNumber}, so it cannot be deleted. Set it to Inactive instead.` }); return; }
        setRecords(previous => previous.filter(record => record.id !== deleting.id)); syncHierarchies(moduleKey, companyId, deleting.name, null); recordChange({ action: 'ConfigurationDeleted', summary: `${def.title} deleted`, record: deleting }); setDeleting(null); notify({ type: 'success', message: `${def.title} deleted successfully.` }); }} />}
      {filterOpen && (def.filterCriteria
        ? <FilterTableDialog def={def} filters={filters} onApply={setFilters} onClose={() => setFilterOpen(false)} />
        : <FilterDrawer def={def} filters={filters} setFilters={setFilters} onClose={() => setFilterOpen(false)} />)}
    </div>
  );
}

/**
 * Computational Basis › Computation Mapping: P&A Admin and Super Admin map a
 * formula, and where each of its variables comes from, onto a company's
 * earnings, deductions, company loans and bonuses without leaving the
 * Computational Basis screen. It writes the same records the Services
 * Information configurations read, with the same checks and audit trail.
 */
export function ComputationMappingSettings({ companyId = readActiveCompanyId(), notify }) {
  const { isPaAdmin, actor } = useRole();
  const [moduleKey, setModuleKey] = useState(MAPPING_GATED_MODULES[0]);
  const [records, setRecords] = useState(() => readServiceConfiguration(MAPPING_GATED_MODULES[0], companyId));
  const [editing, setEditing] = useState(null);
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState('');
  const def = moduleDefinitions[moduleKey];
  const catalog = useBindingCatalog(companyId);
  const configFields = useMemo(() => bindableConfigFields(def), [def]);
  // Search and Filter (17 Dec 2026), as on Earning Configuration.
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState({});
  const criteria = [
    { key: 'code', label: 'Code', kind: 'text', get: record => `${record.code} ${record.name}` },
    { key: 'mapped', label: 'Computation Mapping', kind: 'list', options: ['Mapped', 'Not mapped'], get: record => (record.computationCode ? 'Mapped' : 'Not mapped') },
    { key: 'computationCode', label: 'Formula', kind: 'list', options: [...new Set(records.map(record => record.computationCode).filter(Boolean))].sort() },
    { key: 'fixed', label: 'Has a fixed value', kind: 'list', options: ['Yes', 'No'], get: record => (Object.values(record.computationBindings || record.bindings || {}).some(binding => binding?.kind === 'fixed') ? 'Yes' : 'No') },
    { key: 'status', label: 'Status', kind: 'list', options: ['Active', 'Inactive'], get: record => record.status || 'Active' },
  ];
  const shownRecords = applyFilters(records.filter(record => `${record.code} ${record.name} ${record.computationCode || ''}`.toLowerCase().includes(query.trim().toLowerCase())), criteria, filters);

  useEffect(() => { setRecords(readServiceConfiguration(moduleKey, companyId)); setFilters({}); }, [moduleKey, companyId]);

  const open = record => { setEditing(record); setDraft({ ...record }); setError(''); };
  const close = () => { setEditing(null); setDraft(null); setError(''); };
  const save = event => {
    event.preventDefault();
    const code = String(draft.computationCode || '').trim().toUpperCase();
    const problems = code ? [
      ...bindingProblems({ record: draft, library: catalog.library, references: catalog.references, configFields }),
      ...parameterValueProblems({ record: draft, library: catalog.library, configFields }),
    ] : [];
    if (problems.length) { setError(problems[0]); return; }
    const changes = describeConfigurationChanges(def, editing, draft);
    if (!changes.length) { close(); return; }
    const entry = { at: new Date().toISOString(), by: actor, reason: 'Computation Mapping updated', effectiveDate: localToday(), changes };
    const stored = { ...draft, changeLog: [entry, ...(draft.changeLog || [])] };
    const next = records.map(record => record.id === stored.id ? stored : record);
    localStorage.setItem(serviceStorageKey(moduleKey, companyId), JSON.stringify(next));
    setRecords(next);
    writeHistory(companyId, [historyEntry({ item: `${stored.code} · ${stored.name}`, code: stored.computationCode || '', type: def.title, action: 'Computation Mapping updated', version: '—', user: actor, changes }), ...readHistory(companyId)]);
    appendAuditEvent({ companyId, actor, action: 'ConfigurationUpdated', entityType: def.title, entityId: stored.code, summary: `${stored.code} · Computation Mapping updated`, changes, reason: 'Computation Mapping updated', effectiveDate: entry.effectiveDate });
    notify?.({ type: 'success', message: `Computation Mapping for ${stored.code} saved.` });
    close();
  };

  if (!isPaAdmin) return <div className="library-notice governed-notice"><Lock weight="duotone" /><span>Computation Mapping is set by P&amp;A.</span></div>;
  const mappingField = def.steps.flatMap(step => step.fields).find(field => field.type === 'computation');
  const bindingField = def.steps.flatMap(step => step.fields).find(field => field.type === 'bindings');
  const update = (key, value) => { setError(''); setDraft(previous => ({ ...previous, [key]: value })); };

  return <>
    <div className="library-notice"><Lock weight="duotone" /><span><strong>Computation Mapping.</strong> Choose the formula each pay item uses and where each variable gets its value. A Client Admin can change a value mapped as a fixed value; the rest of the mapping is P&amp;A's.</span></div>
    <div className="basis-tabs" role="tablist">
      {MAPPING_GATED_MODULES.map(key => <button key={key} type="button" className={moduleKey === key ? 'active' : ''} onClick={() => setModuleKey(key)}>{moduleDefinitions[key].plural}</button>)}
    </div>
    <div className="config-toolbar basis-toolbar">
      <div className="search-box"><input value={query} onChange={event => setQuery(event.target.value)} placeholder={`Search ${def.plural}...`} aria-label={`Search ${def.plural}`} /><MagnifyingGlass /></div>
      <FilterControl criteria={criteria} filters={filters} setFilters={setFilters} />
    </div>
    <div className="table-card config-table-card">
      <table className="config-table">
        <thead><tr><th>Code</th><th>Name</th><th>Computation Mapping</th><th>Action</th></tr></thead>
        <tbody>{shownRecords.length ? shownRecords.map(record => <tr key={record.id}>
          <td>{record.code}</td><td>{record.name}</td>
          <td>{record.computationCode
            ? <span className="binding-chip" title={bindingSummary(record, catalog.library)}><Function weight="duotone" />{record.computationCode}</span>
            : <span className="binding-chip none"><LinkBreak />Not mapped</span>}</td>
          <td><div className="row-actions always"><button onClick={() => open(record)} aria-label={`Edit mapping for ${record.code}`}><PencilSimple /></button></div></td>
        </tr>) : <tr><td colSpan={4}><div className="empty-state"><h3>{records.length ? `No ${def.plural} match the search or filter` : `No ${def.plural} yet`}</h3></div></td></tr>}</tbody>
      </table>
    </div>
    {draft && <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
      <section className="modal config-modal" role="dialog" aria-modal="true" aria-label={`Computation Mapping for ${draft.code}`}>
        <header><h2>Computation Mapping · {draft.code} · {draft.name}</h2><button className="icon-button" onClick={close} aria-label="Close"><X /></button></header>
        <form onSubmit={save}>
          <div className="config-form-body">
            <div className="config-form-grid">
              <label>{mappingField.label}<ComputationField field={mappingField} value={draft.computationCode} onChange={value => update('computationCode', value)} catalog={catalog} /></label>
              <label className="full">{bindingField.label}<BindingField field={bindingField} value={draft.computationBindings} onChange={value => update('computationBindings', value)} draft={draft} def={def} catalog={catalog} /></label>
            </div>
            {error && <div className="basis-error">{error}</div>}
          </div>
          <footer className="modal-actions sticky-actions">
            <button type="button" className="button secondary" onClick={close}>Cancel</button>
            <button className="button primary">Save mapping</button>
          </footer>
        </form>
      </section>
    </div>}
  </>;
}

export { moduleDefinitions };

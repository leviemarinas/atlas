/**
 * Computational Basis: Variables, Payroll amount links and formula uploads (16 Dec 2026).
 *
 * P&A asked to create formulas and variables on the front end and link them to every amount and rate payroll uses.
 * This module holds the three things that makes possible:
 *
 *   Variables        the `{{name}}` values a formula may use, defined once: type, where the value comes from,
 *                    whether a client may change it. Built-in ones are the payroll data fields Atlas already supplies.
 *   Payroll amounts  every amount and rate a payroll line computes, which of them may take a formula (statutory
 *                    contributions and tax are locked to the Statutory Tables) and the formula linked to each,
 *                    per company and effective date.
 *   Uploads          formulas and variables loaded from an Excel file, checked as a whole before anything is saved.
 *
 * ## Built for the database
 *
 * The mock-up keeps these in localStorage, but every record has the shape of a row of the table it will be in Atlas
 * (see DB_TABLES): a key, the company where it belongs, created and updated stamps, and a status instead of a hard
 * delete where a payroll may have used it. The storage calls are kept in the read and write functions below, so the
 * Atlas build replaces only those with API calls (DB_ENDPOINTS) and the screens and payroll stay the same.
 */
import { fieldMap, isComputationToken, resolvedFields, usedFields } from './computationCatalog.js';
import { referenceEntryValue } from './computationBindings.js';
import { graduatedTax, rateContribution, sssContribution } from './statutorySchedules.js';

export const VARIABLES_KEY = 'atlas-formula-variables-v1';
export const LINKS_KEY_PREFIX = 'atlas-formula-links-v1:';

export const VARIABLE_TYPES = Object.freeze(['Amount', 'Rate', 'Percent', 'Hours', 'Days', 'Minutes', 'Count', 'Number']);

/** Where a variable's value comes from. `payroll` is only for the built-in variables Atlas supplies. */
// Plain wording for P&A (16 Dec 2026): each choice says where the number comes from, without system terms.
export const SOURCE_KINDS = Object.freeze([
  { kind: 'payroll', label: 'Supplied by Atlas', hint: 'Atlas fills it in from the module that owns it. It cannot be changed here.' },
  { kind: 'module', label: "From the employee's records", hint: "A number Atlas already keeps for each employee: their Basic Pay, a pay item on their record (for example Rice Subsidy), a loan, or a leave balance. Each employee's own value is used." },
  { kind: 'fixed', label: 'Fixed Value', hint: 'The same number for everyone, for example 1.1 or 150.' },
  { kind: 'reference', label: 'A reference table', hint: 'A formula reference table: one row for everyone, or the row whose range holds each employee\'s amount. Changing the table later changes the value, from its effective date.' },
  { kind: 'statutory', label: 'A statutory table', hint: "SSS, PhilHealth, Pag-IBIG or a BIR tax table. For each employee payroll finds the row whose range holds the employee's amount, in the version in force on the payout date." },
  { kind: 'result', label: 'An amount in the same payroll', hint: 'An amount payroll has already worked out for the employee, for example the hourly rate or overtime pay.' },
  { kind: 'payItem', label: 'The pay item it is used on', hint: "A number on the setup of the earning or bonus that uses the formula, for example its Amount. Each pay item's own number is used." },
]);
// Upload files may still use the earlier names.
const OLD_SOURCE_LABELS = { 'payroll data': 'payroll', 'pay item field': 'payItem', 'reference table': 'reference', 'a reference table row': 'reference', 'statutory table': 'statutory', 'payroll result': 'result', 'fixed value': 'fixed', 'a number i type': 'fixed', 'module field': 'module' };
export const sourceLabel = kind => SOURCE_KINDS.find(item => item.kind === kind)?.label || kind;

const TYPE_OF_CATALOG = { Currency: 'Amount', Decimal: 'Number', Integer: 'Count', Percent: 'Percent' };
const text = value => String(value ?? '').trim();
const num = value => (text(value) === '' ? null : Number(String(value).replace(/[,₱%\s]/g, '')));
const nowIso = () => new Date().toISOString();

/* ----------------------------------------------------------------- payroll amounts */

/**
 * Every amount and rate a payroll line computes, by the step code the engine records it under. `locked` amounts
 * cannot take a formula: statutory contributions, tax and the minimum wage follow the law and come from the
 * Statutory Tables; the totals are sums of the line; the policy amounts are set in Policy Engines; and pay items
 * (each earning, bonus, deduction and loan) are mapped one by one in Computation mapping.
 */
export const PAYROLL_AMOUNTS = Object.freeze([
  // Annual and Monthly rate (17 Dec 2026): the Employee Masterfile Basic Pay rates. A formula replacing Annual rate (for
  // example Monthly × 13) also changes the daily, hourly and minute rates of monthly-paid employees, which come from it.
  { code: 'RTE-001', name: 'Annual rate', group: 'Rates', shows: 'Employee Masterfile › Basic Pay; the daily, hourly and minute rates of monthly-paid employees', builtIn: 'Monthly rate × 12. Daily-paid: daily rate × work days per year. Hourly-paid: hourly rate × hours per day × work days per year.', reads: 'monthly_basic, daily_rate, hourly_rate, factor_days, work_hours' },
  { code: 'RTE-002', name: 'Monthly rate', group: 'Rates', payroll: false, shows: 'Employee Masterfile › Basic Pay (payroll uses the monthly rate saved there)', builtIn: 'Monthly-paid: the Basic Pay amount. Daily- and hourly-paid: annual rate ÷ 12.', reads: 'monthly_basic, annual_rate, factor_days, work_hours' },
  { code: 'BAS-001', name: 'Daily rate', group: 'Rates', shows: 'Employee Masterfile › Basic Pay, Payslip, Payroll Register, every amount priced by day', builtIn: 'Annual rate ÷ work days per year (factor days). Daily-paid: the Basic Pay amount.', reads: 'monthly_basic, annual_rate, factor_days' },
  { code: 'BAS-002', name: 'Hourly rate', group: 'Rates', shows: 'Employee Masterfile › Basic Pay, overtime, night differential, tardiness, undertime', builtIn: 'Daily rate ÷ hours per day (from the shift, else the Basic Pay record, else the company default).', reads: 'daily_rate, work_hours' },
  { code: 'BAS-003', name: 'Minute rate', group: 'Rates', shows: 'Employee Masterfile › Basic Pay, Payroll Register', builtIn: 'Hourly rate ÷ 60.', reads: 'hourly_rate' },
  // Employee Masterfile items Atlas works out from what is typed (17 Dec 2026). Payroll reads the values the Masterfile shows.
  { code: 'ALW-001', name: 'Variable allowance annual rate', group: 'Employee Masterfile', payroll: false, shows: 'Employee Masterfile › Variable Allowances (Annual Rate)', builtIn: 'Monthly: amount × 12. Daily: amount × work days. Hourly: amount × hours per day × work days.', reads: 'allowance_amount, daily_rate, hourly_rate, factor_days, work_hours' },
  { code: 'ALW-002', name: 'Variable allowance monthly rate', group: 'Employee Masterfile', payroll: false, shows: 'Employee Masterfile › Variable Allowances (Monthly Rate)', builtIn: 'Monthly: the amount. Daily and hourly: annual rate ÷ 12.', reads: 'allowance_amount, annual_rate' },
  { code: 'ALW-003', name: 'Variable allowance daily rate', group: 'Employee Masterfile', payroll: false, shows: 'Employee Masterfile › Variable Allowances (Daily Rate)', builtIn: 'Annual rate ÷ work days. Daily: the amount.', reads: 'allowance_amount, annual_rate, factor_days' },
  { code: 'ALW-004', name: 'Variable allowance hourly rate', group: 'Employee Masterfile', payroll: false, shows: 'Employee Masterfile › Variable Allowances (Hourly Rate)', builtIn: 'Daily rate ÷ hours per day. Hourly: the amount.', reads: 'daily_rate, work_hours' },
  { code: 'ALW-005', name: 'Variable allowance minute rate', group: 'Employee Masterfile', payroll: false, shows: 'Employee Masterfile › Variable Allowances (Per Minute Rate)', builtIn: 'Hourly rate ÷ 60.', reads: 'hourly_rate' },
  { code: 'LON-001', name: 'Loan interest', group: 'Employee Masterfile', payroll: false, shows: 'Employee Masterfile › Loans (Interest), and the loan total payroll collects', builtIn: 'Principal × interest rate ÷ 100 × terms (months) ÷ 12. Used when the loan has an interest rate; a typed interest is kept.', reads: 'loan_principal, loan_interest_rate, loan_terms' },
  { code: 'ERN-001', name: 'Basic pay for the period', group: 'Basic pay', shows: 'Payslip, Payroll Register, Journal', builtIn: 'Monthly-paid: monthly rate ÷ payrolls per month (½ for semi-monthly). Daily-paid: daily rate × days worked and paid leave. Prorated for new hires and separations.', reads: 'monthly_basic, daily_rate' },
  { code: 'PRT-001', name: 'Part-time pay', group: 'Basic pay', shows: 'Payslip, Payroll Register', builtIn: 'Hourly rate × part-time hours rendered.', reads: 'hourly_rate, part_time_hours' },
  { code: 'ERN-002', name: 'Overtime pay', group: 'Time', shows: 'Payslip, Overtime report, Journal', builtIn: 'Hourly rate × overtime hours × the overtime rate of the day type (Overtime Configuration).', reads: 'hourly_rate, ot_hours, ot_rate' },
  { code: 'ERN-003', name: 'Night differential', group: 'Time', shows: 'Payslip, Overtime report, Journal', builtIn: 'Hourly rate × night hours × the night differential rate (10%).', reads: 'hourly_rate, night_hours, night_diff_rate' },
  { code: 'ERN-006', name: 'Holiday overtime pay', group: 'Time', shows: 'Payslip, Overtime report, Journal', builtIn: 'Hourly rate × holiday overtime hours × the holiday overtime rate.', reads: 'hourly_rate, holiday_hours, holiday_rate' },
  { code: 'DED-001', name: 'Absences and leave without pay', group: 'Attendance', shows: 'Payslip, Payroll Register', builtIn: 'Daily rate × days absent or on leave without pay.', reads: 'daily_rate, absent_days' },
  { code: 'DED-002', name: 'Tardiness', group: 'Attendance', shows: 'Payslip, Payroll Register', builtIn: 'Minute rate × minutes late (after the grace minutes).', reads: 'hourly_rate, late_minutes' },
  { code: 'DED-003', name: 'Undertime', group: 'Attendance', shows: 'Payslip, Payroll Register', builtIn: 'Minute rate × minutes of undertime.', reads: 'hourly_rate, undertime_minutes' },
  { code: 'ERN-005', name: 'Auto-computed allowance (units × rate)', group: 'Earnings', shows: 'Payslip, Payroll Register, Journal', builtIn: 'Units rendered (days, hours) × the allowance rate on the employee record.', reads: 'allowance_units, allowance_unit_rate' },
  { code: 'MWE-001', name: 'Minimum wage earner pay with ECOLA', group: 'Statutory and tax', locked: 'Minimum wage follows the wage order in MWE Management.', builtIn: 'Days worked × (daily minimum wage + ECOLA per day), from the wage order in force.' },
  { code: 'GOV-001', name: 'SSS contribution', group: 'Statutory and tax', locked: 'Follows the SSS table in Statutory Tables.', builtIn: 'The SSS table row for the monthly salary credit, split employee and employer.' },
  { code: 'GOV-002', name: 'PhilHealth contribution', group: 'Statutory and tax', locked: 'Follows the PhilHealth table in Statutory Tables.', builtIn: 'Monthly basic (within the floor and ceiling) × the PhilHealth rate, shared equally.' },
  { code: 'GOV-003', name: 'Pag-IBIG contribution', group: 'Statutory and tax', locked: 'Follows the Pag-IBIG table in Statutory Tables.', builtIn: 'Monthly compensation (up to the ceiling) × the Pag-IBIG rate of the bracket.' },
  { code: 'TAX-001', name: 'Taxable income', group: 'Statutory and tax', locked: 'Set by the tax law (TRAIN).', builtIn: 'Gross taxable pay less SSS, PhilHealth and Pag-IBIG employee shares and other allowable deductions.' },
  { code: 'TAX-002', name: 'Withholding tax', group: 'Statutory and tax', locked: 'Follows the BIR withholding tax table in Statutory Tables.', builtIn: 'The BIR withholding table for the pay frequency, or the transaction\'s Tax formula type (annualized, or a custom forecast formula).' },
  { code: 'DMN-001', name: 'De minimis threshold', group: 'Statutory and tax', locked: 'Follows the De Minimis table in Statutory Tables.', builtIn: 'The ceiling of each De Minimis benefit in force; the excess goes to the non-taxable bonus ceiling, then taxable.' },
  { code: 'BON-002', name: '13th month pay basis', group: 'Statutory and tax', locked: 'Set by PD 851 (basic earnings ÷ 12).', builtIn: 'Basic earnings for the year ÷ 12.' },
  { code: 'BON-004', name: 'Non-taxable bonus ceiling', group: 'Statutory and tax', locked: 'Follows the 13th Month and Bonus Threshold table.', builtIn: '₱90,000 a year (13th month and other benefits); the excess is taxable.' },
  { code: 'PAY-001', name: 'Gross pay', group: 'Totals', locked: 'A total: the sum of the line, so it always adds up.', builtIn: 'Basic pay + earnings + overtime + bonuses − absences, tardiness and undertime.' },
  { code: 'PAY-002', name: 'Net pay', group: 'Totals', locked: 'A total: gross pay less deductions, so it always adds up.', builtIn: 'Gross pay − contributions − withholding tax − deductions and loans.' },
  { code: 'THP-001', name: 'Minimum take-home pay', group: 'Policies', locked: 'Set in Policy Engines › Take-Home Pay (PE-THP-001).', builtIn: 'Deductions are deferred, by the deduction hierarchy, until net pay reaches the minimum take-home pay.' },
  { code: 'GUP-001', name: 'Gross-up', group: 'Policies', locked: 'Set in Policy Engines › Gross Up (PE-GUP-001).', builtIn: 'The gross amount whose net after tax equals the amount to be received.' },
  { code: 'FIN-001', name: 'Final pay', group: 'Policies', locked: 'Set in Policy Engines › Final Pay (PE-FIN-001).', builtIn: 'Unpaid salary + prorated 13th month + leave conversion + other final pay items − deductions.' },
]);
export const PAYROLL_AMOUNT_GROUPS = Object.freeze([...new Set(PAYROLL_AMOUNTS.map(item => item.group))]);
export const amountByCode = code => PAYROLL_AMOUNTS.find(item => item.code === code) || null;
export const linkableAmounts = () => PAYROLL_AMOUNTS.filter(item => !item.locked);

/* ----------------------------------------------------------------------- variables */

/** The variables Atlas supplies itself: the payroll data fields of the formula catalogue. Read-only. */
export function builtInVariables() {
  return Object.values(fieldMap).map(field => ({
    id: `builtin-${field.code}`,
    code: field.code,
    name: field.name,
    description: field.label,
    dataType: TYPE_OF_CATALOG[field.dataType] || 'Number',
    unit: field.unit || '',
    sourceKind: 'payroll',
    sourceModule: field.owner,
    clientMayChange: false,
    sample: field.sample,
    status: 'Active',
    builtIn: true,
  }));
}

export function readCustomVariables(storage = globalThis.localStorage) {
  try { const rows = JSON.parse(storage?.getItem(VARIABLES_KEY) || '[]'); return Array.isArray(rows) ? rows : []; } catch { return []; }
}
export function writeCustomVariables(rows, storage = globalThis.localStorage) {
  try { storage?.setItem(VARIABLES_KEY, JSON.stringify(rows)); } catch { /* the screen still shows what was entered */ }
}
/** Every variable: Atlas's own first, then those P&A added. */
export function readVariables(storage = globalThis.localStorage) {
  return [...builtInVariables(), ...readCustomVariables(storage)];
}

/** The value a variable offers a test or a payroll when nothing else is given: its fixed value, default or sample. */
export function sampleValueOf(variable) {
  if (!variable) return 1;
  for (const candidate of [variable.fixedValue, variable.defaultValue, variable.sample]) {
    const value = num(candidate);
    if (value !== null && Number.isFinite(value)) return value;
  }
  return 1;
}

/* ------------------------------------------------- tables read by range (17 Dec 2026) */

/**
 * The statutory tables a variable can read. For each employee payroll finds the row whose range holds the
 * employee's amount (the "amount that picks the row"), in the version in force on the payout date, so one
 * variable serves every employee whatever bracket they fall in.
 */
export const STATUTORY_LOOKUPS = Object.freeze([
  { agency: 'tax', label: 'BIR Compensation Tax Table (withholding tax)', lookup: 'taxable_income', values: [['tax', 'Withholding tax for the amount'], ['fixedTax', 'Fixed Tax of the row'], ['excessRate', 'Tax Rate (%) of the row'], ['minimum', 'Minimum Compensation of the row']] },
  { agency: 'annualTax', label: 'BIR Annual Tax Table', lookup: 'forecasted_annual_income', values: [['tax', 'Annual tax for the amount'], ['fixedTax', 'Fixed Tax of the row'], ['excessRate', 'Tax Rate (%) of the row'], ['minimum', 'Minimum Compensation of the row']] },
  { agency: 'sss', label: 'SSS Contribution Table', lookup: 'monthly_basic', values: [['employee', 'Employee share (Regular SS + MPF)'], ['employer', 'Employer share (with EC)'], ['ec', 'EC'], ['mscRegular', 'MSC - Regular SS/EC'], ['mscMpf', 'MSC - MPF']] },
  { agency: 'philhealth', label: 'PhilHealth Contribution Table', lookup: 'monthly_basic', values: [['employee', 'Employee share'], ['employer', 'Employer share']] },
  { agency: 'pagibig', label: 'Pag-IBIG Contribution Table', lookup: 'monthly_basic', values: [['employee', 'Employee share'], ['employer', 'Employer share']] },
]);
export const statutoryLookup = agency => STATUTORY_LOOKUPS.find(item => item.agency === agency) || null;


/** A value of a statutory table for one amount: the row whose range holds the amount, in the version given. */
export function statutoryLookupValue(variable = {}, { statutory = {}, amount = 0, frequency = 'Monthly' } = {}) {
  const table = statutoryLookup(variable.statutoryAgency);
  if (!table) return { found: false, value: null, reason: 'no statutory table is chosen' };
  const version = statutory?.[table.agency];
  if (!version) return { found: false, value: null, reason: `no ${table.label} is in force on the payout date` };
  const round = value => Math.round(Number(value || 0) * 100) / 100;
  if (table.agency === 'tax' || table.agency === 'annualTax') {
    const result = graduatedTax(version, amount, table.agency === 'annualTax' ? 'Annual' : frequency);
    const bracket = result.bracket || (result.brackets || [])[0];
    if (!bracket) return { found: false, value: null, reason: `${version.code} has no row for ${frequency}` };
    const value = variable.statutoryValue === 'tax' ? result.tax : round(bracket[variable.statutoryValue]);
    return { found: true, value, version: version.code, row: `${money(bracket.minimum)} to ${bracket.maximum === Infinity ? 'and above' : money(bracket.maximum)}` };
  }
  if (table.agency === 'sss') {
    const result = sssContribution(version, amount);
    if (!result.bracket) return { found: false, value: null, reason: `${version.code} has no rows` };
    const value = ['employee', 'employer', 'ec'].includes(variable.statutoryValue) ? result[variable.statutoryValue] : round(result.bracket[variable.statutoryValue]);
    return { found: true, value, version: version.code, row: `${money(result.bracket.minimum)} to ${result.bracket.maximum ? money(result.bracket.maximum) : 'and above'}` };
  }
  const result = rateContribution(version, amount);
  if (!result.bracket) return { found: false, value: null, reason: `${version.code} has no rows` };
  return { found: true, value: result[variable.statutoryValue], version: version.code, row: `${money(result.bracket.minimum)} to ${result.bracket.maximum ? money(result.bracket.maximum) : 'and above'}` };
}

/** The range a reference table row covers, read from its row name: "0.00 - 20,833.00", "20,833.01 to 33,332.00", "66,666.01 and above", "up to 10,000". */
export function rowRange(key) {
  const figure = raw => Number(String(raw).replace(/[₱,\s]/g, ''));
  const name = String(key ?? '').trim();
  let match = name.match(/^₱?\s*([\d,]*\.?\d+)\s*(?:-|–|—|to)\s*₱?\s*([\d,]*\.?\d+)$/i);
  if (match) return { min: figure(match[1]), max: figure(match[2]) };
  match = name.match(/^(?:over|above)?\s*₱?\s*([\d,]*\.?\d+)\s*(?:\+|and above|or more|and over|above)?$/i);
  if (match && /(\+|above|more|over)/i.test(name)) return { min: figure(match[1]), max: Infinity };
  match = name.match(/^(?:up to|below|under|not over)\s*₱?\s*([\d,]*\.?\d+)$/i);
  if (match) return { min: -Infinity, max: figure(match[1]) };
  return null;
}

/** The row of a reference table whose range holds the amount. */
export function referenceRangeValue(references = [], referenceCode, amount) {
  const source = references.find(item => String(item?.code) === String(referenceCode));
  if (!source) return { found: false, value: null, reason: `reference table ${referenceCode} is not set up for this company` };
  const rows = (source.entries || []).map(entry => ({ entry, range: rowRange(entry.key) })).filter(item => item.range && item.entry.status !== 'Inactive');
  if (!rows.length) return { found: false, value: null, reason: `${referenceCode} has no rows named as ranges (for example 0.00 - 20,833.00)` };
  const value = Number(amount || 0);
  // Ranges end at x.00 and the next starts at x.01, so an amount inside that centavo belongs to the lower row.
  const holding = rows.filter(({ range }) => value >= range.min && value < (range.max === Infinity ? Infinity : range.max + 0.01));
  if (!holding.length) return { found: false, value: null, reason: `no row of ${referenceCode} covers ${money(value)}` };
  if (holding.length > 1) return { found: false, value: null, reason: `${holding.length} rows of ${referenceCode} cover ${money(value)}; only one row may be in force for an amount` };
  const figure = Number(String(holding[0].entry.value).replace(/[₱,\s%]/g, '')) / (String(holding[0].entry.value).trim().endsWith('%') ? 100 : 1);
  if (!Number.isFinite(figure) || !/\d/.test(String(holding[0].entry.value))) return { found: false, value: null, reason: `${referenceCode} · ${holding[0].entry.key} holds “${holding[0].entry.value}”, which is not a single figure a formula can use` };
  return { found: true, value: figure, row: holding[0].entry.key, version: source.version || '' };
}

/**
 * Why the rows of a reference table cannot be saved, or '' when they can (17 Dec 2026): only one row may be in force
 * for a key or an amount, so a row name may not be repeated and two ranges may not overlap.
 */
export function referenceRowsProblem(entries = []) {
  const live = entries.filter(entry => entry && entry.status !== 'Inactive' && String(entry.key ?? '').trim());
  const seen = new Map();
  for (const entry of live) {
    const key = String(entry.key).trim().toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) return `Row “${String(entry.key).trim()}” is there twice. Only one row of the same name can be in force; change or remove one.`;
    seen.set(key, entry);
  }
  const ranged = live.map(entry => ({ entry, range: rowRange(entry.key) })).filter(item => item.range).sort((a, b) => a.range.min - b.range.min);
  for (let index = 1; index < ranged.length; index += 1) {
    const before = ranged[index - 1]; const after = ranged[index];
    if (after.range.min <= before.range.max) return `Rows “${before.entry.key}” and “${after.entry.key}” overlap. An amount can fall in only one row; make the ranges meet without overlapping (for example 0.00 - 20,833.00 then 20,833.01 - 33,332.00).`;
  }
  return '';
}

/** A blank new variable, as the Add variable form starts. */
export function newVariable(actor = 'P&A Admin') {
  return { id: null, code: '', name: '', description: '', dataType: 'Amount', unit: '', sourceKind: 'fixed', fixedValue: '', referenceCode: '', referenceKey: '', referenceMode: 'row', statutoryAgency: '', statutoryValue: '', lookupToken: '', resultCode: '', moduleField: '', payItemModule: '', includePreviousEmployer: false, projectUsing: 'record', payItemField: '', clientMayChange: false, minValue: '', maxValue: '', defaultValue: '', status: 'Active', createdBy: actor };
}

/** Why a variable cannot be saved, or '' when it can. */
export function variableProblem(draft, variables = []) {
  const code = text(draft.code);
  if (!text(draft.name)) return 'Give the variable a name.';
  if (!code) return 'Give the name used in formulas.';
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(code)) return 'The name used in formulas can only have small letters, numbers and _, and starts with a letter (for example rice_subsidy).';
  if (isComputationToken(code)) return 'The name used in formulas cannot look like a formula code (letters, a hyphen and numbers).';
  if (variables.some(item => item.code === code && item.id !== draft.id)) return `${code} is already used. Change the name, or write the name used in formulas yourself.`;
  if (!VARIABLE_TYPES.includes(draft.dataType)) return `Type must be one of ${VARIABLE_TYPES.join(', ')}.`;
  if (!SOURCE_KINDS.some(item => item.kind === draft.sourceKind) || draft.sourceKind === 'payroll') return 'Choose where the number comes from.';
  if (draft.sourceKind === 'fixed' && (num(draft.fixedValue) === null || !Number.isFinite(num(draft.fixedValue)))) return 'Type the number.';
  if (draft.sourceKind === 'reference' && !text(draft.referenceCode)) return 'Choose the reference table.';
  if (draft.sourceKind === 'reference' && draft.referenceMode !== 'range' && !text(draft.referenceKey)) return 'Choose the row of the reference table.';
  if (draft.sourceKind === 'reference' && draft.referenceMode === 'range' && !text(draft.lookupToken)) return 'Choose the amount that picks the row.';
  if (draft.sourceKind === 'statutory') {
    const table = statutoryLookup(draft.statutoryAgency);
    if (!table) return 'Choose the statutory table.';
    if (!table.values.some(([key]) => key === draft.statutoryValue)) return 'Choose which value of the statutory table.';
    if (!text(draft.lookupToken)) return 'Choose the amount that picks the row.';
  }
  if (['reference', 'statutory'].includes(draft.sourceKind) && text(draft.lookupToken) && text(draft.lookupToken) === code) return 'The amount that picks the row cannot be this variable itself.';
  if (draft.sourceKind === 'result' && !amountByCode(draft.resultCode)) return 'Choose which amount in the payroll.';
  if (draft.sourceKind === 'payItem' && !text(draft.payItemField)) return 'Choose which number on the pay item.';
  if (draft.sourceKind === 'module' && !moduleFieldLabel(draft.moduleField)) return "Choose which of the employee's records the value comes from.";
  if (draft.sourceKind === 'module' && String(draft.moduleField).startsWith('forecast:') && !String(draft.moduleField).startsWith('forecast:item:')) {
    const total = yearTotal(String(draft.moduleField).split(':')[1]);
    if (draft.projectUsing === 'payroll' && !total?.[4]) return `${total?.[1] || 'This total'} has no single amount in a payroll. Choose The amount on the employee's record.`;
    if (draft.projectUsing !== 'payroll' && !total?.[5]) return `${total?.[1] || 'This total'} is not kept on the employee's record. Choose This payroll's amount.`;
  }
  const [min, max, def] = [num(draft.minValue), num(draft.maxValue), num(draft.defaultValue)];
  if ([min, max, def].some(value => value !== null && !Number.isFinite(value))) return 'The Default and the lowest and highest allowed must be numbers.';
  if (min !== null && max !== null && min > max) return 'The lowest allowed cannot be more than the highest allowed.';
  if (def !== null && ((min !== null && def < min) || (max !== null && def > max))) return 'The Default must be between the lowest and highest allowed.';
  return '';
}

/** The formulas whose expression uses the variable, directly. */
export function formulasUsing(code, library = []) {
  return library.filter(item => usedFields(item.expression || '').includes(code)).map(item => item.code);
}

/** Saves a new or changed custom variable; returns { ok, rows, record, message }. */
export function saveVariable(draft, { rows = readCustomVariables(), actor = 'P&A Admin', all = null } = {}) {
  const problem = variableProblem(draft, all || [...builtInVariables(), ...rows]);
  if (problem) return { ok: false, message: problem };
  const stamp = nowIso();
  const record = {
    ...draft,
    code: text(draft.code), name: text(draft.name), description: text(draft.description),
    id: draft.id || `var-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdBy: draft.id ? (draft.createdBy || actor) : actor, createdAt: draft.id ? (draft.createdAt || stamp) : stamp, updatedBy: actor, updatedAt: stamp,
  };
  const next = draft.id ? rows.map(row => (row.id === draft.id ? record : row)) : [...rows, record];
  return { ok: true, rows: next, record, message: `Variable ${record.code} ${draft.id ? 'updated' : 'added'}.` };
}

/** New `{{tokens}}` in an expression that are neither a variable nor a formula code. */
export function unknownTokens(expression, variables = []) {
  const known = new Set(variables.map(item => item.code));
  return usedFields(expression || '').filter(token => !isComputationToken(token) && !known.has(token));
}

/** A variable added because a formula used a name nobody had defined: a Fixed value P&A then sets. */
export function placeholderVariable(code, actor, origin) {
  return { ...newVariable(actor), code, name: code.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase()), description: `Added from ${origin}. Set its value or source.`, fixedValue: '0' };
}

/* ----------------------------------------------------------------------- links */

export function readLinks(companyId, storage = globalThis.localStorage) {
  try { const rows = JSON.parse(storage?.getItem(`${LINKS_KEY_PREFIX}${companyId}`) || '[]'); return Array.isArray(rows) ? rows : []; } catch { return []; }
}
export function writeLinks(companyId, rows, storage = globalThis.localStorage) {
  try { storage?.setItem(`${LINKS_KEY_PREFIX}${companyId}`, JSON.stringify(rows)); } catch { /* kept on screen */ }
}

/** Why a link cannot be saved, or ''. `library` is the company's formulas. */
export function linkProblem(draft, { library = [], links = [], variables = [] } = {}) {
  const amount = amountByCode(draft.amountCode);
  if (!amount) return 'Choose the payroll amount.';
  if (amount.locked) return `${amount.name} cannot take a formula. ${amount.locked}`;
  if (!text(draft.formulaCode)) return 'Choose the formula.';
  const formula = library.find(item => item.code === draft.formulaCode);
  if (!formula) return `${draft.formulaCode} is not assigned to this company.`;
  if (formula.status === 'Inactive') return `${draft.formulaCode} is inactive. Activate it first.`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text(draft.effectiveDate))) return 'Effective Date is required.';
  const order = code => PAYROLL_AMOUNTS.findIndex(item => item.code === code);
  const late = variables.find(item => { const needs = variableNeedsAmount(item); return needs && formula.expression.includes(`{{${item.code}}}`) && order(needs) >= order(amount.code); });
  if (late) {
    const needs = amountByCode(variableNeedsAmount(late));
    return `${draft.formulaCode} reads ${late.name || late.code}, which needs ${needs?.name || variableNeedsAmount(late)} of this payroll. Payroll works that out ${needs?.code === amount.code ? 'with' : 'after'} ${amount.name}, so this formula cannot be used here. Use the Year to date value, or The amount on the employee's record.`;
  }
  if (links.some(row => row.id !== draft.id && row.amountCode === draft.amountCode && row.effectiveDate === draft.effectiveDate && row.status !== 'Inactive')) return `${amount.name} already has a link from ${draft.effectiveDate}. Edit that one or pick another date.`;
  return '';
}

/** The formula linked to each amount on a date: the active link with the latest Effective Date on or before it. */
export function linksInForce(links = [], asOf = '') {
  const day = text(asOf).slice(0, 10) || (at => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`)(new Date());
  const map = {};
  links
    .filter(row => row.status !== 'Inactive' && row.effectiveDate <= day && !amountByCode(row.amountCode)?.locked)
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
    .forEach(row => { map[row.amountCode] = row; });
  return map;
}

/**
 * The values a linked formula needs beyond what the payroll step supplies: each custom variable from its source.
 * Returns { values, problems }. `steps` are the steps this line already computed (for Payroll result variables).
 */
export function variableValuesFor(expression, { variables = [], library = [], references = [], steps = [], supplied = {}, employee = null, context = {}, transaction = {}, depth = 0 } = {}) {
  const values = {};
  const problems = [];
  // The amount that picks the row of a table read by range: a value payroll supplies, or another variable.
  const amountFor = token => {
    if (token in supplied) return { found: true, value: Number(supplied[token]) };
    if (token in values) return { found: true, value: values[token] };
    if (depth > 4) return { found: false, reason: `${token} leads back to itself` };
    const inner = variableValuesFor(`{{${token}}}`, { variables, library, references, steps, supplied, employee, context, transaction, depth: depth + 1 });
    if (token in inner.values) return { found: true, value: inner.values[token] };
    return { found: false, reason: inner.problems[0] || `${token} has no value for this employee` };
  };
  let tokens;
  try { tokens = resolvedFields(expression || '', library); } catch { tokens = usedFields(expression || ''); }
  tokens.forEach(token => {
    if (token in supplied) return;
    const variable = variables.find(item => item.code === token);
    if (!variable || variable.builtIn) return;
    if (variable.status === 'Inactive') { problems.push(`Variable ${token} is inactive.`); return; }
    if (variable.sourceKind === 'fixed') { values[token] = sampleValueOf(variable); return; }
    if (variable.sourceKind === 'statutory' || (variable.sourceKind === 'reference' && variable.referenceMode === 'range')) {
      // Without an employee (the formula test) the sample value stands in.
      if (!employee && !(variable.lookupToken in supplied)) { values[token] = sampleValueOf(variable); return; }
      const amount = amountFor(variable.lookupToken);
      if (!amount.found) { problems.push(`Variable ${token}: ${amount.reason}`); return; }
      const found = variable.sourceKind === 'statutory'
        ? statutoryLookupValue(variable, { statutory: context.statutory || {}, amount: amount.value, frequency: transaction.paymentMode || transaction.payFrequency || 'Monthly' })
        : referenceRangeValue(references, variable.referenceCode, amount.value);
      if (found.found) values[token] = found.value; else problems.push(`Variable ${token}: ${found.reason}`);
      return;
    }
    if (variable.sourceKind === 'reference') {
      const found = referenceEntryValue(references, variable.referenceCode, variable.referenceKey);
      if (found.found) values[token] = found.value; else problems.push(`Variable ${token}: ${found.reason}`);
      return;
    }
    if (variable.sourceKind === 'result') {
      const matching = steps.filter(step => step.code === variable.resultCode);
      if (matching.length) values[token] = Math.round(matching.reduce((total, step) => total + Number(step.amount || 0), 0) * 100) / 100;
      else problems.push(`Variable ${token} reads ${amountByCode(variable.resultCode)?.name || variable.resultCode}, which this line has not computed yet.`);
      return;
    }
    if (variable.sourceKind === 'module') {
      if (!employee) { values[token] = sampleValueOf(variable); return; }
      const found = readModuleField(variable.moduleField, { employee, context: { ...context, steps }, transaction, options: variable });
      if (!found.found && found.needs) { problems.push(`Variable ${token}: ${found.reason}`); return; }
      if (found.found) values[token] = found.value;
      else if (num(variable.defaultValue) !== null) values[token] = num(variable.defaultValue);
      else values[token] = 0;
      return;
    }
    if (variable.sourceKind === 'payItem') {
      const fallback = num(variable.defaultValue);
      if (fallback !== null) values[token] = fallback;
      else problems.push(`Variable ${token} reads a number on the pay item the formula is mapped to, and this amount is not a pay item. Give the variable a Default.`);
    }
  });
  return { values, problems };
}

/* ----------------------------------------------------------------------- uploads */

export const FORMULA_UPLOAD_COLUMNS = Object.freeze(['Name', 'Category', 'Formula', 'Description', 'Scope', 'Client', 'Effective Date', 'Replaces Built-in']);
export const VARIABLE_UPLOAD_COLUMNS = Object.freeze(['Variable Code', 'Variable Name', 'Type', 'Source', 'Value', 'Reference Source', 'Reference Row', 'Payroll Amount', 'Employee Record', 'Client May Change', 'Minimum', 'Maximum', 'Default', 'Description', 'Include Previous Employer', 'Project Using', 'Pay Item Number', 'Statutory Table', 'Statutory Value', 'Row Picked By']);

const cell = value => text(value);
function headerRow(grid, columns) {
  const wanted = columns.map(column => column.toLowerCase());
  const at = grid.findIndex((row, index) => index < 10 && row.some(value => wanted.includes(cell(value).toLowerCase())));
  if (at < 0) return null;
  return { at, headers: grid[at].map(value => cell(value).toLowerCase()) };
}
const pick = (headers, cells, column) => { const index = headers.indexOf(column.toLowerCase()); return index < 0 ? '' : cell(cells[index]); };
const isoDate = value => {
  const raw = text(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  if (/^\d{5}$/.test(raw)) return new Date(Date.UTC(1899, 11, 30) + Number(raw) * 86400000).toISOString().slice(0, 10);
  return '';
};

/**
 * Checks an uploaded formula sheet. Every row becomes a new Draft formula; nothing is saved when any row fails.
 * New `{{names}}` become Fixed value variables (value 0) that P&A then sets. Returns { ok, message, rows, newVariables }.
 * `makeDraft(category, codesTaken)` gives the next code and the defaults of a new formula, as Add formula does.
 */
export function checkFormulaUpload(grid, { library = [], variables = [], categories = [], companies = [], makeDraft, evaluate, actor = 'P&A Admin' } = {}) {
  const header = headerRow(grid, FORMULA_UPLOAD_COLUMNS);
  if (!header) return { ok: false, message: `No column headers were found. Use these columns: ${FORMULA_UPLOAD_COLUMNS.join(', ')}.`, rows: [] };
  const data = grid.slice(header.at + 1).map((cells, offset) => ({ cells, row: header.at + offset + 2 })).filter(item => item.cells.some(value => cell(value)));
  if (!data.length) return { ok: false, message: 'The file has no rows to import.', rows: [] };
  const categoryNames = categories.map(item => (Array.isArray(item) ? item[0] : item.name || item));
  const taken = [...library];
  const known = [...variables];
  const newVariables = [];
  const names = new Set();
  const rows = data.map(({ cells, row }) => {
    const get = column => pick(header.headers, cells, column);
    const problems = [];
    const name = get('Name');
    const category = get('Category');
    const expression = get('Formula');
    const scopeText = get('Scope') || 'Global Standard';
    // 17 Dec 2026: Atlas standard was renamed Global Standard; old files still load.
    const scope = /^atlas standard$/i.test(scopeText) || /^global standard$/i.test(scopeText) ? 'Global Standard' : scopeText;
    const clientText = get('Client');
    const effectiveDate = get('Effective Date') ? isoDate(get('Effective Date')) : '';
    if (!name) problems.push('Name is required.');
    else if (names.has(name.toLowerCase()) || library.some(item => text(item.name).toLowerCase() === name.toLowerCase())) problems.push(`A formula named ${name} already exists.`);
    names.add(name.toLowerCase());
    if (!categoryNames.includes(category)) problems.push(`Category must be one of ${categoryNames.join(', ')}.`);
    if (!expression) problems.push('Formula is required.');
    if (!['Global Standard', 'Client-specific'].includes(scope)) problems.push('Scope must be Global Standard or Client-specific.');
    const company = clientText ? companies.find(item => [item.companyId, item.companyCode, item.displayName, item.legalName].map(text).map(value => value.toLowerCase()).includes(clientText.toLowerCase())) : null;
    if (scope === 'Client-specific' && !company) problems.push(clientText ? `Client ${clientText} was not found.` : 'Client is required for a Client-specific formula.');
    if (get('Effective Date') && !effectiveDate) problems.push('Effective Date must be a date (mm/dd/yyyy).');
    const replacesText = get('Replaces Built-in');
    const replaces = replacesText ? (linkableAmounts().find(item => [item.code.toLowerCase(), item.name.toLowerCase()].includes(replacesText.toLowerCase()))?.code || '') : '';
    if (replacesText && !replaces) problems.push(`Replaces Built-in "${replacesText}" is not a built-in computation a formula can replace.`);
    let added = [];
    if (expression) {
      added = unknownTokens(expression, known);
      const samples = Object.fromEntries([...known.map(item => [item.code, sampleValueOf(item)]), ...added.map(code => [code, 1])]);
      try { evaluate?.(expression, samples, taken); } catch (error) { problems.push(error.message); }
    }
    let record = null;
    if (!problems.length && makeDraft) {
      const draft = makeDraft(category, taken);
      record = { ...draft, name, expression, description: get('Description'), scope, ownerCompanyId: company?.companyId || '', ...(effectiveDate ? { effectiveDate } : {}), ...(replaces ? { replaces } : {}) };
      taken.push(record);
      added.forEach(code => { const variable = placeholderVariable(code, actor, `the upload (${record.code})`); known.push(variable); newVariables.push(variable); });
    }
    return { row, name, category, problems, record, newVariables: added };
  });
  const failed = rows.filter(item => item.problems.length).length;
  return failed
    ? { ok: false, rows, newVariables: [], message: `Failed to import ${failed} of ${rows.length} ${rows.length === 1 ? 'formula' : 'formulas'}, so nothing was imported. Check the downloaded file for details.` }
    : { ok: true, rows, newVariables, message: `${rows.length} ${rows.length === 1 ? 'formula' : 'formulas'} imported as Draft${newVariables.length ? `, and ${newVariables.length} new ${newVariables.length === 1 ? 'variable' : 'variables'} added (${newVariables.map(item => item.code).join(', ')}); set their values in Variables` : ''}.` };
}

/** A statutory table and value named in an upload, by its label or key. */
function statutoryFromText(tableText, valueText) {
  const lower = value => text(value).toLowerCase();
  const table = STATUTORY_LOOKUPS.find(item => [item.agency, item.label].map(lower).includes(lower(tableText)) || lower(item.label).startsWith(lower(tableText)) && lower(tableText).length > 2);
  const value = table?.values.find(([key, label]) => [key, label].map(lower).includes(lower(valueText)));
  return { statutoryAgency: table?.agency || '', statutoryValue: value?.[0] || '' };
}

const SOURCE_BY_LABEL = { ...OLD_SOURCE_LABELS, ...Object.fromEntries(SOURCE_KINDS.map(item => [item.label.toLowerCase(), item.kind])) };
/** Checks an uploaded variable sheet; nothing is saved when any row fails. Returns { ok, message, rows }. */
export function checkVariableUpload(grid, { variables = [], actor = 'P&A Admin', fieldOptions = [], payItemFields = [] } = {}) {
  const header = headerRow(grid, VARIABLE_UPLOAD_COLUMNS);
  if (!header) return { ok: false, message: `No column headers were found. Use these columns: ${VARIABLE_UPLOAD_COLUMNS.join(', ')}.`, rows: [] };
  const data = grid.slice(header.at + 1).map((cells, offset) => ({ cells, row: header.at + offset + 2 })).filter(item => item.cells.some(value => cell(value)));
  if (!data.length) return { ok: false, message: 'The file has no rows to import.', rows: [] };
  const all = [...variables];
  const rows = data.map(({ cells, row }) => {
    const get = column => pick(header.headers, cells, column);
    const sourceKind = SOURCE_BY_LABEL[get('Source').toLowerCase()] || '';
    const draft = {
      ...newVariable(actor),
      code: get('Variable Code'), name: get('Variable Name'), dataType: get('Type') || 'Amount', sourceKind,
      fixedValue: sourceKind === 'fixed' ? get('Value') : '', referenceCode: get('Reference Source'), referenceKey: get('Reference Row'),
      resultCode: get('Payroll Amount').split(' ')[0], moduleField: moduleFieldId(get('Employee Record'), fieldOptions), clientMayChange: /^y/i.test(get('Client May Change')),
      minValue: get('Minimum'), maxValue: get('Maximum'), defaultValue: get('Default'), description: get('Description'),
      includePreviousEmployer: /^y/i.test(get('Include Previous Employer')), projectUsing: /payroll/i.test(get('Project Using')) ? 'payroll' : 'record',
      ...payItemFieldFrom(get('Pay Item Number'), payItemFields),
      // 17 Dec 2026: a table read by range. Row Picked By is the name used in formulas of the amount that picks the row.
      lookupToken: get('Row Picked By').replace(/[{}\s]/g, ''),
      referenceMode: sourceKind === 'reference' && !get('Reference Row') && get('Row Picked By') ? 'range' : 'row',
      ...(sourceKind === 'statutory' ? statutoryFromText(get('Statutory Table'), get('Statutory Value')) : {}),
    };
    const problem = variableProblem(draft, all);
    if (!problem) all.push({ ...draft, id: `pending-${row}` });
    return { row, draft, problems: problem ? [problem] : [] };
  });
  const failed = rows.filter(item => item.problems.length).length;
  return failed
    ? { ok: false, rows, message: `Failed to import ${failed} of ${rows.length} ${rows.length === 1 ? 'variable' : 'variables'}, so nothing was imported. Check the downloaded file for details.` }
    : { ok: true, rows, message: `${rows.length} ${rows.length === 1 ? 'variable' : 'variables'} imported.` };
}

/* ----------------------------------------------------------------------- database */

/** The tables these records become in Atlas. Column lists follow the mock-up records field for field. */
export const DB_TABLES = Object.freeze([
  { table: 'FormulaVariable', scope: 'Central (P&A), like the formula library', columns: [
    ['Id', 'bigint, identity, key'], ['Code', 'nvarchar(41), unique, the {{name}} in a formula'], ['Name', 'nvarchar(200)'], ['Description', 'nvarchar(500), null'],
    ['DataType', 'nvarchar(20): Amount, Rate, Percent, Hours, Days, Minutes, Count, Number'], ['Unit', 'nvarchar(40), null'],
    ['SourceKind', 'nvarchar(20): Payroll, Module, PayItem, Reference, Statutory, Result, Fixed'], ['SourceModule', 'nvarchar(100), null (Payroll data only)'],
    ['FixedValue', 'decimal(18,6), null'], ['ReferenceCode', 'nvarchar(50), null'], ['ReferenceKey', 'nvarchar(200), null: the row, when ReferenceMode is Row'], ['ReferenceMode', 'nvarchar(10): Row (one row for everyone) or Range (the row whose range holds LookupCode)'], ['StatutoryAgency', 'nvarchar(20), null: Tax, AnnualTax, SSS, PhilHealth, PagIBIG'], ['StatutoryValue', 'nvarchar(20), null: for example Tax, FixedTax, ExcessRate, Employee, Employer, EC'], ['LookupCode', 'nvarchar(41), null: the {{name}} of the amount that picks the row (Range and Statutory)'], ['ResultCode', 'nvarchar(20), null: a PayrollAmount code'], ['PayItemModule', 'nvarchar(20), null: Earnings or Bonuses (The pay item it is used on)'], ['PayItemField', 'nvarchar(50), null: the number field of the pay item setup, for example DefaultAmount'], ['ModuleField', "nvarchar(300), null: the employee record read (From the employee's records), for example earning:Rice Subsidy, ytd:basic, forecast:item:loan:Company Emergency Loan"], ['IncludePreviousEmployer', 'bit: Year to date and Projected only'], ['ProjectUsing', 'nvarchar(10), null: Record or Payroll (Projected only)'],
    ['ClientMayChange', 'bit'], ['MinValue', 'decimal(18,6), null'], ['MaxValue', 'decimal(18,6), null'], ['DefaultValue', 'decimal(18,6), null'],
    ['IsBuiltIn', 'bit: Atlas-supplied payroll data, read-only'], ['Status', 'nvarchar(10): Active, Inactive'],
    ['CreatedBy', 'nvarchar(100)'], ['CreatedAt', 'datetime2'], ['UpdatedBy', 'nvarchar(100)'], ['UpdatedAt', 'datetime2'],
  ] },
  { table: 'PayrollAmount', scope: 'Central, seeded by Atlas (the list in PAYROLL_AMOUNTS)', columns: [
    ['Code', 'nvarchar(20), key: the step code payroll records (BAS-001, ERN-002, ...)'], ['Name', 'nvarchar(200)'], ['GroupName', 'nvarchar(50)'],
    ['IsLocked', 'bit'], ['LockReason', 'nvarchar(300), null'], ['ShownIn', 'nvarchar(300): payslip and reports that print it'],
  ] },
  // 17 Dec 2026: a formula says which built-in it replaces, and Company assignment says from when and for whom.
  { table: 'Formula (existing formula library, column added)', scope: 'Central (P&A)', columns: [
    ['ReplacesAmountCode', 'nvarchar(20), null, FK PayrollAmount (not locked): the built-in computation this formula replaces, for example RTE-001 Annual rate'],
  ] },
  { table: 'FormulaCompanyAssignment (existing assignment, columns changed)', scope: 'Per formula and company', columns: [
    ['FormulaCode', 'nvarchar(20), FK Formula'], ['CompanyId', 'bigint, FK Company'], ['Status', 'nvarchar(10): Active, Inactive'],
    ['EmployeeGroup', 'nvarchar(max), JSON: the Employee Group filter as Earning Configuration saves it (All Employee Group or the filter values, hire-date rules and Employee Names)'],
    ['EffectivityDate', 'date: payroll and the Employee Masterfile use the formula from this date'],
    ['(removed)', 'Subgroup, Owner, StartDate, EndDate (17 Dec 2026). Payroll usage is shown from the payroll results, not stored.'],
    ['(history)', 'Each change kept with who, when, and the before and after of each field'],
  ] },
  { table: 'FormulaLink (retired 17 Dec 2026)', scope: 'Per company. Replaced by Formula.ReplacesAmountCode with FormulaCompanyAssignment; links saved before are moved over once', columns: [
    ['Id', 'bigint, identity, key'], ['CompanyId', 'bigint, FK Company'], ['AmountCode', 'nvarchar(20), FK PayrollAmount (not locked)'],
    ['FormulaCode', 'nvarchar(20), FK Formula (assigned to the company, Active)'], ['EffectiveDate', 'date'], ['Note', 'nvarchar(500), null'],
    ['Status', 'nvarchar(10): Active, Inactive (never deleted once a payroll used it)'], ['CreatedBy', 'nvarchar(100)'], ['CreatedAt', 'datetime2'], ['UpdatedBy', 'nvarchar(100)'], ['UpdatedAt', 'datetime2'],
    ['(unique)', 'CompanyId + AmountCode + EffectiveDate among Active rows'],
  ] },
  { table: 'PayrollRunFormulaChoice', scope: 'Per payroll transaction (Formulas in this run)', columns: [
    ['Id', 'bigint, identity, key'], ['RunId', 'bigint, FK PayrollRun'], ['AmountCode', 'nvarchar(20), FK PayrollAmount (not locked)'],
    ['FormulaCode', 'nvarchar(20), FK Formula (Active, assigned to the company)'], ['Reason', 'nvarchar(500)'], ['ChosenBy', 'nvarchar(100)'], ['ChosenAt', 'datetime2'],
    ['(unique)', 'RunId + AmountCode. Editable only while the transaction is Open; kept with the posted transaction.'],
  ] },
  { table: 'FormulaUploadBatch', scope: 'Central', columns: [
    ['Id', 'bigint, identity, key'], ['Kind', 'nvarchar(20): Formula, Variable'], ['FileName', 'nvarchar(260)'], ['RowCount', 'int'], ['Result', 'nvarchar(20): Imported, Rejected'],
    ['ErrorFile', 'varbinary(max), null: the file returned with an Errors column'], ['CreatedBy', 'nvarchar(100)'], ['CreatedAt', 'datetime2'],
  ] },
  { table: 'PayrollLineStep (existing payroll result, columns added)', scope: 'Per payroll line', columns: [
    ['LinkedFormulaCode', 'nvarchar(20), null: the company formula that replaced the built-in (or the one chosen for the transaction)'], ['LinkedFormulaVersion', 'nvarchar(10), null'],
    ['ForecastFormulaCode', 'nvarchar(20), null: the custom forecast formula the tax step used'], ['ForecastFormulaVersion', 'nvarchar(10), null'],
  ] },
  { table: 'PayrollRun (existing transaction, columns added)', scope: 'Per payroll transaction (Annex C 3.i-j)', columns: [
    ['TaxFormulaType', 'nvarchar(30): Government Table (default) or Custom Forecast Formula'],
    ['ForecastFormulaCode', 'nvarchar(20), null, FK Formula (Active, assigned to the company): required for Custom Forecast Formula'],
    ['Year', 'int (existing): the payroll calendar year; year to date and the payrolls left are counted in it'],
  ] },
]);

/** The API the Atlas build adds, in the same pattern as the existing reference table endpoints (MapGet, MapPost, MapPut, MapDelete). */
export const DB_ENDPOINTS = Object.freeze([
  ['GET', '/formula-variables', 'All variables (built-in and P&A), with Search and paging'],
  ['POST', '/formula-variables', 'Add a variable'], ['PUT', '/formula-variables', 'Change a variable'],
  ['DELETE', '/formula-variables/{id}', 'Delete a variable no formula uses; otherwise refused (set it Inactive)'],
  ['POST', '/formula-variables/import', 'Upload variables (whole file checked; rejected file returned with errors)'],
  ['POST', '/formulas/import', 'Upload formulas as Draft (whole file checked; new {{names}} added as variables)'],
  ['GET', '/payroll-amounts', 'The payroll amounts and which are locked'],
  ['GET', '/formula-assignments?companyId=', 'Company assignment: formulas, companies, Status, Employee Group and Effectivity Date'],
  ['PUT', '/formula-assignments', 'Save the assignment of a formula to companies (Status, Employee Group, Effectivity Date)'],
  ['POST', '/formula-assignments/import', 'Upload company assignment (whole file checked; rejected file returned with errors)'],
  ['PUT', '/payroll-runs/{runId}/formula-choices', 'Choose formulas for one Open transaction (P&A), with the reason; recalculates the transaction'],
  ['GET', '/built-in-computations', 'The built-in computations, their default, and whether a formula may replace each'],
]);

/* ----------------------------------------------------------------------- choice on a transaction */

/**
 * Formulas in this run (16 Dec 2026): on an Open transaction P&A may choose another formula for a linkable amount,
 * for that transaction only, with a reason. Stored on the transaction as config.formulaChoices
 * ([{ amountCode, formulaCode, reason, by, at }]) and audited. In Atlas: a PayrollRunFormulaChoice table
 * (RunId, AmountCode, FormulaCode, Reason, ChosenBy, ChosenAt). Locked amounts are never taken.
 * Returns the choices as links keyed by amount code, for the payroll engine.
 */
export function runFormulaChoices(transaction) {
  const map = {};
  (transaction?.config?.formulaChoices || []).forEach(choice => {
    const amount = amountByCode(choice.amountCode);
    if (!amount || amount.locked || !text(choice.formulaCode)) return;
    map[choice.amountCode] = { ...choice, id: `run-${choice.amountCode}`, effectiveDate: transaction.periodStart || '', status: 'Active', chosenForRun: true };
  });
  return map;
}

/** Why a set of choices cannot be saved, or ''. `library` is the company's formulas. */
/** The day a company's formula starts to apply: as effectivityOf in formulaReplacements.js (kept here to avoid a circular import). */
function formulaStartsOn(formula = {}) {
  const assigned = text(formula.assignment?.effectivityDate).slice(0, 10);
  const own = text(formula.firstEffectiveDate || formula.effectiveDate).slice(0, 10);
  if (!assigned) return Boolean(formula.approval) || formula.origin === 'P&A' ? own : '';
  return (Boolean(formula.approval) || formula.origin === 'P&A') && own > assigned ? own : assigned;
}

export function runChoiceProblem(choices = [], { library = [], reason = '', variables = [], asOf = '' } = {}) {
  const day = text(asOf).slice(0, 10);
  for (const choice of choices) {
    const amount = amountByCode(choice.amountCode);
    if (!amount) return `${choice.amountCode} is not a payroll amount.`;
    if (amount.locked) return `${amount.name} cannot take a formula. ${amount.locked}`;
    const formula = library.find(item => item.code === choice.formulaCode);
    if (!formula) return `${choice.formulaCode} is not assigned to this company.`;
    if (formula.status === 'Inactive') return `${choice.formulaCode} is inactive.`;
    // 17 Dec 2026: a formula is only used from its Effectivity Date (and never before its first version).
    const from = formulaStartsOn(formula);
    if (day && from && from > day) return `${choice.formulaCode} takes effect on ${from.slice(5, 7)}/${from.slice(8, 10)}/${from.slice(0, 4)}, after this transaction's payout date, so it cannot be used here.`;
    const order = linkProblem({ ...choice, effectiveDate: '2000-01-01' }, { library, variables });
    if (order) return order;
  }
  if (!text(reason)) return 'Give the reason for changing the formulas of this transaction.';
  return '';
}

/* ----------------------------------------------------------------------- from the employee's records */

/**
 * "From the employee's records" (16 Dec 2026): a variable may read a number Atlas already keeps for each employee in
 * another module. Payroll reads it for the employee being paid; the other modules are only read, never changed.
 * A field is stored as a plain id (moduleField), for example 'employee.monthlyBasic', 'earning:Rice Subsidy',
 * 'loan:Company Emergency Loan:balance' or 'leave:Vacation:available'. In Atlas: FormulaVariable.ModuleField.
 */
const EMPLOYEE_FIELDS = [
  ['employee.monthlyBasic', 'Monthly basic pay', 'Amount', employee => employee.payroll?.monthlyRate ?? employee.monthlyBasic],
  ['employee.dailyRate', 'Daily rate (Basic Pay)', 'Rate', employee => employee.payroll?.dailyRate],
  ['employee.hourlyRate', 'Hourly rate (Basic Pay)', 'Rate', employee => employee.payroll?.hourlyRate],
  ['employee.annualRate', 'Annual rate (Basic Pay)', 'Amount', employee => employee.payroll?.annualRate],
  ['employee.factorDays', 'Work days per year (Basic Pay)', 'Days', employee => employee.payroll?.factorDays],
  ['employee.workHours', 'Work hours per day (Basic Pay)', 'Hours', employee => employee.payroll?.workHoursPerDay],
  ['employee.ecolaPerDay', 'ECOLA per day', 'Amount', employee => employee.payroll?.ecolaPerDay],
  ['employee.yearsOfService', 'Years of service (on the payout date)', 'Number', (employee, ctx) => {
    const hired = Date.parse(employee.dateHired || ''); const on = Date.parse(ctx.transaction?.payoutDate || ctx.transaction?.periodEnd || '');
    return Number.isFinite(hired) && Number.isFinite(on) ? Math.floor(((on - hired) / (365.25 * 86400000)) * 100) / 100 : null;
  }],
  ['employee.priorServiceYears', 'Prior service years', 'Number', employee => employee.priorServiceYears],
];
export const MODULE_GROUPS = Object.freeze([
  { key: 'employee', label: 'Basic Pay and employee details', module: 'Employee Masterfile' },
  { key: 'earning', label: 'Earnings on the employee record', module: 'Employee Masterfile › Payroll Entries' },
  { key: 'deduction', label: 'Deductions on the employee record', module: 'Employee Masterfile › Payroll Entries' },
  { key: 'loan', label: 'Loans of the employee', module: 'Employee Masterfile › Payroll Entries' },
  { key: 'bonus', label: 'Bonuses on the employee record', module: 'Employee Masterfile › Payroll Entries' },
  { key: 'leave', label: 'Leave balances', module: 'HRM › Leave' },
  { key: 'ytd', label: 'Year to date (paid so far this payroll calendar year)', module: "The employee's opening balance plus posted payrolls of the payroll calendar year before this one" },
  { key: 'forecast', label: 'Projected for the year', module: 'Paid so far plus this and the payrolls left in the payroll calendar year' },
]);

/* Year to date and Projected for the year (16 Dec 2026). Totals read the employee's year-to-date record (its opening
   balance plus posted payrolls of the payroll calendar year); pay items add up the posted payroll lines. */
const YEAR_TOTALS = [
  // key, label, the employee.ytd keys added, previous employer key, payroll amount this payroll, per payroll from the record
  ['basic', 'Basic pay', ['basicEarnings'], '', 'ERN-001', (employee, perYear) => Number(employee.payroll?.monthlyRate ?? employee.monthlyBasic) * 12 / perYear],
  ['gross', 'Gross pay', ['taxableEarnings', 'nonTaxableEarnings'], 'grossTaxableIncome', 'PAY-001', null],
  ['taxable', 'Taxable earnings', ['taxableEarnings'], 'grossTaxableIncome', 'TAX-001', null],
  ['nonTaxable', 'Non-taxable earnings', ['nonTaxableEarnings'], '', '', null],
  ['bonuses', '13th month and bonuses', ['bonusPaid'], '', '', null],
  ['tax', 'Withholding tax', ['taxWithheld'], 'taxWithheld', 'TAX-002', null],
  ['sss', 'SSS contribution', ['sss'], '', 'GOV-001', null],
  ['philhealth', 'PhilHealth contribution', ['philhealth'], '', 'GOV-002', null],
  ['hdmf', 'Pag-IBIG contribution', ['hdmf'], '', 'GOV-003', null],
];
const ITEM_KINDS = { earning: 'earnings', deduction: 'deductions', loan: 'loans', bonus: 'bonuses' };
export const PROJECT_USING = Object.freeze([
  { key: 'record', label: "The amount on the employee's record" },
  { key: 'payroll', label: "This payroll's amount" },
]);
const PERIODS_IN_YEAR = { Daily: 313, Weekly: 52, 'Bi-weekly': 26, 'Four-weekly': 13, 'Semi-monthly': 24, Monthly: 12 };
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** This payroll and the payrolls left in its payroll calendar year (this one counted). */
export function payrollsLeftInYear(transaction = {}) {
  const perYear = PERIODS_IN_YEAR[transaction.paymentMode] || 24;
  const end = String(transaction.periodEnd || transaction.payoutDate || '').slice(0, 10);
  const named = MONTHS.indexOf(String(transaction.month || '').toLowerCase()) + 1;
  const month = named || Number(end.slice(5, 7)) || 1;
  let position;
  if (transaction.paymentMode === 'Monthly') position = month;
  else if (!transaction.paymentMode || transaction.paymentMode === 'Semi-monthly') position = month * 2 - (/first/i.test(transaction.frequency || '') || (!/second/i.test(transaction.frequency || '') && Number(end.slice(8, 10)) <= 15) ? 1 : 0);
  else {
    const day = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${end.slice(0, 4)}-01-01T00:00:00Z`)) / 86400000) + 1;
    position = Math.min(perYear, Math.max(1, Math.ceil(day / 365 * perYear)));
  }
  return { left: Math.max(1, perYear - position + 1), perYear };
}
const money = value => Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const yearTotal = key => YEAR_TOTALS.find(row => row[0] === key);
function itemLabel(kind, name) {
  return { earning: `${name} (earning)`, deduction: `${name} (deduction)`, loan: `${name} (loan)`, bonus: `${name} (bonus)` }[kind] || '';
}

const salaryOf = (employee, context) => (context?.salaryInformation || []).find(row => row.employeeId === employee.employeeId) || {};
const same = (left, right) => String(left || '').trim().toLowerCase() === String(right || '').trim().toLowerCase();

/** Every field P&A can choose, as { id, group, label, type }. `hrm` is the company's HR data (salaryInformation, leaveBalances). */
export function moduleFieldOptions(hrm = {}) {
  const rows = hrm.salaryInformation || [];
  const names = list => [...new Set(list.filter(Boolean).map(value => String(value).trim()))].sort((a, b) => a.localeCompare(b));
  return [
    ...EMPLOYEE_FIELDS.map(([id, label, type]) => ({ id, group: 'employee', label, type })),
    ...names(rows.flatMap(row => (row.earnings || []).map(item => item.earningName))).map(name => ({ id: `earning:${name}`, group: 'earning', label: `${name} (amount)`, type: 'Amount' })),
    ...names(rows.flatMap(row => (row.companyDeductions || []).map(item => item.deductionName))).flatMap(name => [
      { id: `deduction:${name}:amount`, group: 'deduction', label: `${name} (amount per payroll)`, type: 'Amount' },
      { id: `deduction:${name}:balance`, group: 'deduction', label: `${name} (balance)`, type: 'Amount' }]),
    ...names(rows.flatMap(row => (row.loans || []).map(item => item.payItem))).flatMap(name => [
      { id: `loan:${name}:amount`, group: 'loan', label: `${name} (amortization)`, type: 'Amount' },
      { id: `loan:${name}:balance`, group: 'loan', label: `${name} (balance)`, type: 'Amount' },
      { id: `loan:${name}:principal`, group: 'loan', label: `${name} (principal)`, type: 'Amount' }]),
    ...names(rows.flatMap(row => (row.bonuses || []).map(item => item.name))).map(name => ({ id: `bonus:${name}`, group: 'bonus', label: `${name} (amount)`, type: 'Amount' })),
    ...['ytd', 'forecast'].flatMap(group => [
      ...YEAR_TOTALS.map(([key, label]) => ({ id: `${group}:${key}`, group, label, type: 'Amount' })),
      ...names(rows.flatMap(row => (row.earnings || []).map(item => item.earningName))).map(name => ({ id: `${group}:item:earning:${name}`, group, label: itemLabel('earning', name), type: 'Amount' })),
      ...names(rows.flatMap(row => (row.companyDeductions || []).map(item => item.deductionName))).map(name => ({ id: `${group}:item:deduction:${name}`, group, label: itemLabel('deduction', name), type: 'Amount' })),
      ...names(rows.flatMap(row => (row.loans || []).map(item => item.payItem))).map(name => ({ id: `${group}:item:loan:${name}`, group, label: itemLabel('loan', name), type: 'Amount' })),
      ...names(rows.flatMap(row => (row.bonuses || []).map(item => item.name))).map(name => ({ id: `${group}:item:bonus:${name}`, group, label: itemLabel('bonus', name), type: 'Amount' })),
    ]),
    ...names((hrm.leaveBalances || []).map(item => item.leaveType)).flatMap(type => [
      { id: `leave:${type}:available`, group: 'leave', label: `${type} leave (days available)`, type: 'Days' },
      { id: `leave:${type}:used`, group: 'leave', label: `${type} leave (days used)`, type: 'Days' }]),
  ];
}

/** The plain label of a field id, or '' when the id is not one Atlas can read. */
export function moduleFieldLabel(id) {
  const text = String(id || '');
  const employee = EMPLOYEE_FIELDS.find(([key]) => key === text);
  if (employee) return employee[1];
  const [kind, name, part] = text.split(':');
  if (kind === 'ytd' || kind === 'forecast') {
    const head = kind === 'ytd' ? 'Year to date' : 'Projected for the year';
    if (name === 'item') { const [, , itemKind, ...rest] = text.split(':'); const label = itemLabel(itemKind, rest.join(':')); return label && rest.length ? `${head} › ${label}` : ''; }
    return yearTotal(name) ? `${head} › ${yearTotal(name)[1]}` : '';
  }
  if (!name) return '';
  if (kind === 'earning') return `${name} (amount)`;
  if (kind === 'bonus') return `${name} (amount)`;
  if (kind === 'deduction') return { amount: `${name} (amount per payroll)`, balance: `${name} (balance)` }[part] || '';
  if (kind === 'loan') return { amount: `${name} (amortization)`, balance: `${name} (balance)`, principal: `${name} (principal)` }[part] || '';
  if (kind === 'leave') return { available: `${name} leave (days available)`, used: `${name} leave (days used)` }[part] || '';
  return '';
}
/** The id of a field from its label (for uploads), or ''. */
export function moduleFieldId(label, options = []) {
  const wanted = String(label || '').trim().toLowerCase();
  if (!wanted) return '';
  return options.find(item => item.id.toLowerCase() === wanted || moduleFieldLabel(item.id).toLowerCase() === wanted)?.id
    || options.find(item => item.label.toLowerCase() === wanted && !['ytd', 'forecast'].includes(item.group))?.id || '';
}

/**
 * The employee's own value of a field: { found, value, reason }. An employee who does not have the pay item, loan or
 * leave type is not found (the variable's Default, or 0, is used).
 */
export function readModuleField(id, { employee, context = {}, transaction = {}, options = {} } = {}) {
  const missing = reason => ({ found: false, value: null, reason });
  if (!employee) return missing('No employee.');
  const text = String(id || '');
  const field = EMPLOYEE_FIELDS.find(([key]) => key === text);
  const number = value => { const n = Number(value); return Number.isFinite(n) && value !== null && value !== '' ? { found: true, value: n, reason: '' } : null; };
  if (field) return number(field[3](employee, { context, transaction })) || missing(`${field[1]} is not set for ${employee.name}.`);
  const [kind, name, part] = text.split(':');
  const salary = salaryOf(employee, context);
  if (kind === 'ytd' || kind === 'forecast') return readYearValue(kind, text, { employee, context, transaction, salary, options });
  if (kind === 'earning') {
    const rows = (salary.earnings || []).filter(item => same(item.earningName, name));
    return rows.length ? { found: true, value: rows.reduce((total, item) => total + (Number(item.earningsAmount) || 0), 0), reason: '' } : missing(`${employee.name} has no ${name}.`);
  }
  if (kind === 'bonus') {
    const rows = (salary.bonuses || []).filter(item => same(item.name, name));
    return rows.length ? { found: true, value: rows.reduce((total, item) => total + (Number(item.amount) || 0), 0), reason: '' } : missing(`${employee.name} has no ${name}.`);
  }
  if (kind === 'deduction') {
    const row = (salary.companyDeductions || []).find(item => same(item.deductionName, name));
    if (!row) return missing(`${employee.name} has no ${name}.`);
    return number(part === 'balance' ? row.totalBalance : row.amountOfDeduction) || missing(`${name} has no ${part}.`);
  }
  if (kind === 'loan') {
    const row = (salary.loans || []).find(item => same(item.payItem, name)) || (context.loanSchedules || []).find(item => item.employeeId === employee.employeeId && same(item.loanName || item.payItem, name));
    if (!row) return missing(`${employee.name} has no ${name}.`);
    const value = part === 'balance' ? row.balance : part === 'principal' ? (row.principal ?? row.principalAmount) : (row.amount ?? row.amortization);
    return number(value) || missing(`${name} has no ${part}.`);
  }
  if (kind === 'leave') {
    const row = (context.leaveBalances || []).find(item => item.employeeId === employee.employeeId && same(item.leaveType, name));
    if (!row) return missing(`${employee.name} has no ${name} leave balance.`);
    return number(part === 'used' ? row.used : row.available) || missing(`${name} leave has no ${part} days.`);
  }
  return missing(`${text} is not a record Atlas can read.`);
}

/** A name for formulas made from the variable's name: "Rice subsidy amount" → rice_subsidy_amount. */
export function codeFromName(name) {
  const base = String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'v_$1').slice(0, 41);
  return base.length >= 2 ? base : '';
}

/**
 * Year to date or Projected for the year for one employee: { found, value, reason, explain }.
 * options: includePreviousEmployer (adds the previous employer's amounts where Atlas keeps them) and projectUsing
 * ('record' = the amount on the employee's record per payroll; 'payroll' = this payroll's amount, read from `context.steps`).
 */
function readYearValue(kind, id, { employee, context, transaction, salary, options = {} }) {
  const parts = id.split(':');
  const isItem = parts[1] === 'item';
  const ytdRecord = employee.ytd || {};
  let paid = 0;
  let previous = 0;
  let label = '';
  let total = null;
  let itemKind = '';
  let itemName = '';
  if (isItem) {
    itemKind = parts[2]; itemName = parts.slice(3).join(':');
    label = itemLabel(itemKind, itemName);
    const posted = (context.ytdItems && (context.ytdItems[employee.employeeId] || {})) || {};
    paid = Number(posted[`${itemKind}:${itemName.toLowerCase()}`] || 0);
  } else {
    total = yearTotal(parts[1]);
    if (!total) return { found: false, value: null, reason: `${id} is not a record Atlas can read.` };
    label = total[1];
    paid = total[2].reduce((sum, key) => sum + (Number(ytdRecord[key]) || 0), 0);
    if (options.includePreviousEmployer && total[3]) previous = Number(employee.previousEmployer?.[total[3]]) || 0;
  }
  paid = Math.round((paid + previous) * 100) / 100;
  const paidText = `Paid this year ${money(paid)}${previous ? ` (with ${money(previous)} from the previous employer)` : ''}`;
  if (kind === 'ytd') return { found: true, value: paid, reason: '', explain: paidText };
  const { left, perYear } = payrollsLeftInYear(transaction);
  const using = options.projectUsing === 'payroll' ? 'payroll' : 'record';
  let perPayroll = null;
  let cap = Infinity;
  if (using === 'payroll') {
    const code = total ? total[4] : '';
    if (!code) return { found: false, value: null, reason: `${label} has no single amount in a payroll. Use The amount on the employee's record.` };
    const matching = (context.steps || []).filter(step => step.code === code);
    if (!matching.length) return { found: false, value: null, reason: `${label} for this payroll is not worked out yet when this formula runs.`, needs: code };
    perPayroll = matching.reduce((sum, step) => sum + Number(step.amount || 0), 0);
  } else if (total) {
    if (!total[5]) return { found: false, value: null, reason: `${label} is not kept on the employee's record. Use This payroll's amount.` };
    perPayroll = total[5](employee, perYear);
  } else {
    const rows = (salary[ITEM_KINDS[itemKind]] || salary[itemKind === 'deduction' ? 'companyDeductions' : ''] || []);
    const nameOf = row => row.earningName || row.deductionName || row.payItem || row.name;
    const own = (itemKind === 'deduction' ? (salary.companyDeductions || []) : rows).filter(row => same(nameOf(row), itemName));
    if (itemKind === 'bonus') {
      const yearly = own.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
      const value = Math.round(Math.max(paid, yearly) * 100) / 100;
      return { found: true, value, reason: '', explain: `${paidText}; the bonus on the record for the year is ${money(yearly)} = ${money(value)}` };
    }
    perPayroll = own.reduce((sum, row) => {
      if (itemKind === 'earning') {
        const amount = Number(row.earningsAmount) || 0;
        return sum + (/monthly/i.test(row.frequency || '') && !/semi/i.test(row.frequency || '') ? amount * 12 / perYear : amount);
      }
      return sum + (Number(itemKind === 'deduction' ? row.amountOfDeduction : row.amount) || 0);
    }, 0);
    if (itemKind === 'loan' || itemKind === 'deduction') cap = own.reduce((sum, row) => sum + (Number(itemKind === 'loan' ? row.balance : row.totalBalance) || 0), 0);
  }
  perPayroll = Math.round(perPayroll * 100) / 100;
  const ahead = Math.min(perPayroll * left, cap);
  const value = Math.round((paid + ahead) * 100) / 100;
  const capped = ahead < perPayroll * left ? ` (stops at the balance ${money(cap)})` : '';
  return { found: true, value, reason: '', explain: `${paidText} + ${money(perPayroll)} × ${left} ${left === 1 ? 'payroll' : 'payrolls'}${capped} = ${money(value)}` };
}

/** The payroll amount a variable needs this payroll to have worked out first, or ''. */
export function variableNeedsAmount(variable = {}) {
  if (variable.sourceKind === 'result') return variable.resultCode || '';
  if (variable.sourceKind === 'module' && String(variable.moduleField || '').startsWith('forecast:') && variable.projectUsing === 'payroll') {
    return yearTotal(String(variable.moduleField).split(':')[1])?.[4] || '';
  }
  return '';
}

/** Posted payroll lines added up per pay item, per employee: { employeeId: { 'earning:rice subsidy': 4000 } }. */
export function postedItemTotals(runs = []) {
  const totals = {};
  runs.forEach(run => ((run.result && run.result.lines) || []).filter(line => line.status === 'Computed').forEach(line => {
    const mine = totals[line.employeeId] || (totals[line.employeeId] = {});
    [['earning', line.earnings], ['deduction', line.deductions], ['loan', line.loans], ['bonus', line.bonuses]].forEach(([kind, items]) => (items || []).forEach(item => {
      const name = String(item.name || item.label || item.payItem || '').trim().toLowerCase();
      if (!name) return;
      const key = `${kind}:${name}`;
      mine[key] = Math.round(((mine[key] || 0) + (Number(item.amount ?? item.applied ?? 0) || 0)) * 100) / 100;
    }));
  }));
  return totals;
}

/**
 * "The pay item it is used on" (16 Dec 2026): the number fields of the pay item setups a formula can be mapped to.
 * `groups` is payItemNumberFields() from the pay item setups: [{ moduleKey, label, fields: [{ key, label }] }].
 */
export function payItemFieldLabel(variable = {}, groups = []) {
  const group = groups.find(item => item.moduleKey === variable.payItemModule) || groups.find(item => item.fields.some(field => field.key === variable.payItemField));
  const field = group?.fields.find(item => item.key === variable.payItemField);
  return field ? `${field.label} (${group.label.replace(/ Configuration$/, '')})` : (variable.payItemField || '');
}
/** Reads "Amount (Earning)" or a field key from an upload into { payItemModule, payItemField }. */
function payItemFieldFrom(value, groups = []) {
  const wanted = String(value || '').trim().toLowerCase();
  if (!wanted) return {};
  for (const group of groups) for (const field of group.fields) {
    if ([field.key.toLowerCase(), `${field.label} (${group.label.replace(/ Configuration$/, '')})`.toLowerCase()].includes(wanted)) return { payItemModule: group.moduleKey, payItemField: field.key };
  }
  return { payItemField: String(value).trim() };
}

/* ------------------------------------------------------------- company assignment upload (17 Dec 2026) */

/** Company assignment upload: one row per formula and company. */
export const ASSIGNMENT_UPLOAD_COLUMNS = Object.freeze(['Formula Code', 'Company Code', 'Status', 'Employee Group', 'Employee Names', 'Effectivity Date']);

/**
 * The Employee Group of an assignment, from the upload: "All Employee Group" (or blank) for everyone, or the values to
 * filter on separated by commas (for example "Rank and File, Supervisors"). Employee Names are employee codes, separated
 * by commas, to narrow it to those people. The same shape Earning Configuration saves.
 */
export function employeeGroupFromText(groupText = '', namesText = '') {
  const names = String(namesText || '').split(/[,;]/).map(item => item.trim()).filter(Boolean);
  const values = String(groupText || '').split(/[,;]/).map(item => item.trim()).filter(Boolean);
  const all = !values.length || values.some(value => /^all( employee(s)?( group)?)?$/i.test(value));
  return all
    ? { scope: 'Criteria', mode: 'all', groups: ['All Employees'], hired: [], filters: {}, extra: {}, names }
    : { scope: 'Criteria', mode: 'filter', groups: values, hired: [], filters: {}, extra: {}, names };
}

/** The Employee Group as the upload and the list show it. */
export function employeeGroupText(scope) {
  if (!scope || scope.mode === 'all' || (scope.groups || []).includes('All Employees') || (!scope.groups?.length && !scope.hired?.length)) return 'All Employee Group';
  return (scope.groups || []).join(', ');
}

/**
 * Checks a Company assignment upload. Every row is checked first; if one fails nothing is saved.
 * `formulas` is the central library, `companies` the companies. Gives { ok, rows: [{ row, code, companyId, patch }] }
 * or { ok: false, message, rows: [{ row, problems }] }.
 */
export function checkAssignmentUpload(grid, { formulas = [], companies = [], employeeCodes = null } = {}) {
  const at = (grid || []).findIndex(row => row.some(value => /^formula code$/i.test(String(value ?? '').trim())));
  if (at < 0) return { ok: false, message: `The file has no header row. Use the template: ${ASSIGNMENT_UPLOAD_COLUMNS.join(', ')}.`, rows: [] };
  const headers = grid[at].map(value => String(value ?? '').trim().toLowerCase());
  const missing = ASSIGNMENT_UPLOAD_COLUMNS.filter(column => !headers.includes(column.toLowerCase()) && column !== 'Employee Names');
  if (missing.length) return { ok: false, message: `Columns missing: ${missing.join(', ')}.`, rows: [] };
  const seen = new Set();
  const checked = grid.slice(at + 1).map((cells, index) => ({ cells, row: at + 2 + index }))
    .filter(({ cells }) => cells.some(value => String(value ?? '').trim()))
    .map(({ cells, row }) => {
      const get = column => String(cells[headers.indexOf(column.toLowerCase())] ?? '').trim();
      const problems = [];
      const code = get('Formula Code').toUpperCase();
      const formula = formulas.find(item => String(item.code).toUpperCase() === code);
      const companyText = get('Company Code');
      const company = companies.find(item => [item.companyCode, item.companyId, item.companyName, item.name].filter(Boolean).some(value => String(value).toLowerCase() === companyText.toLowerCase()));
      if (!code) problems.push('Formula Code is required.');
      else if (!formula) problems.push(`${code} is not a formula in the library.`);
      if (!companyText) problems.push('Company Code is required.');
      else if (!company) problems.push(`${companyText} is not a company.`);
      if (formula && company && formula.scope === 'Client-specific' && formula.ownerCompanyId !== company.companyId) problems.push(`${code} is client-specific to another client, so it cannot be assigned to ${companyText}.`);
      const status = get('Status') || 'Active';
      if (!['Active', 'Inactive'].includes(status)) problems.push('Status must be Active or Inactive.');
      const dateText = get('Effectivity Date');
      const effectivityDate = isoDate(dateText);
      if (!dateText) problems.push('Effectivity Date is required.');
      else if (!effectivityDate) problems.push('Effectivity Date must be a date (mm/dd/yyyy).');
      const employeeGroup = employeeGroupFromText(get('Employee Group'), get('Employee Names'));
      if (employeeCodes) {
        const unknown = employeeGroup.names.filter(name => !employeeCodes.includes(name));
        if (unknown.length) problems.push(`Employee Names not found: ${unknown.join(', ')}.`);
      }
      const key = `${code}|${company?.companyId}`;
      if (formula && company && seen.has(key)) problems.push(`${code} is already given for ${companyText} on an earlier row.`);
      seen.add(key);
      return { row, code: formula?.code || code, companyId: company?.companyId || '', patch: { applied: true, status, effectivityDate, employeeGroup }, problems };
    });
  if (!checked.length) return { ok: false, message: 'The file has no rows under the header.', rows: [] };
  const failed = checked.filter(item => item.problems.length);
  if (failed.length) return { ok: false, message: `${failed.length} of ${checked.length} ${checked.length === 1 ? 'row has' : 'rows have'} problems; nothing was saved. The file comes back with an Errors column.`, rows: failed.map(({ row, problems }) => ({ row, problems })) };
  return { ok: true, rows: checked };
}

/**
 * Company formulas that replace a built-in computation (17 Dec 2026).
 *
 * A formula can say which built-in computation it replaces (Formulas › "Replaces built-in computation", for example
 * Annual rate). Company assignment puts it in force for a company from its Effectivity Date, for the Employee Group it
 * names. From that date payroll, the Employee Masterfile Basic Pay rates and every pay item mapped to the formula use it
 * instead of the built-in; before that date, or for an employee outside the group, the built-in still applies.
 * This replaced the separate Payroll amounts tab (P&A, 17 Dec 2026).
 *
 * Pure: the screens and payroll pass the company's library in (readComputationLibrary, whose applied standards carry
 * their `assignment`), so nothing here reads storage.
 */
import { coversEmployee } from './applicabilityScope.js';
import { evaluateExpression } from './computationCatalog.js';
import { amountByCode } from './formulaVariables.js';

const text = value => String(value ?? '').trim();
const iso = value => {
  const raw = text(value);
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  return raw.slice(0, 10);
};
/** Today in the user's own time zone (an ISO date from UTC would still be yesterday in Manila before 8 am). */
export function localToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
const today = localToday;
/** The local calendar day of a saved time stamp (2026-12-17T01:00Z is 17 Dec in Manila), or a date as it is. */
export function localDateOf(value) {
  const raw = text(value);
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  // Approval stamps are saved as UTC without a zone ('2026-12-16 21:13:55', computationApprovals.js), so read them as UTC.
  const at = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
  if (Number.isNaN(at.getTime())) return iso(raw);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

/** A formula P&A made or uploaded (it has an approval record), as against the Atlas baseline formulas. */
export function madeByPa(formula = {}) {
  return Boolean(formula.approval) || formula.origin === 'P&A';
}

/**
 * When a formula is in force for a company: the later of its assignment's Effectivity Date and, for a formula P&A
 * made, the day its first version took effect (a formula is never used before it existed). An older assignment
 * without a date uses the formula's own Effective Date. Atlas baseline formulas keep their assignment date only, so
 * payrolls dated before the baseline's own date still compute.
 */
export function effectivityOf(formula = {}) {
  const assigned = iso(formula.assignment?.effectivityDate);
  const own = iso(formula.firstEffectiveDate) || iso(formula.effectiveDate);
  if (!assigned) return own || '';
  return madeByPa(formula) && own > assigned ? own : assigned;
}

/**
 * Whether a company's formula applies on a date to an employee: Active, in force by its Effectivity Date, and the
 * employee is in its Employee Group. Gives { inForce, reason }.
 */
export function formulaInForce(formula, { asOf = '', employee = null } = {}) {
  if (!formula) return { inForce: false, reason: 'not assigned to this company' };
  if (formula.status === 'Inactive') return { inForce: false, reason: `${formula.code} is inactive` };
  const day = iso(asOf) || today();
  const from = effectivityOf(formula);
  if (from && from > day) return { inForce: false, reason: `${formula.code} takes effect on ${from}` };
  const group = formula.assignment?.employeeGroup;
  if (employee && group && !coversEmployee(group, employee)) return { inForce: false, reason: `${formula.code} does not cover ${employee.name || employee.code}'s Employee Group` };
  return { inForce: true, reason: '' };
}

/** The company's replacing formulas, one row each: { amountCode, formulaCode, effectiveDate, employeeGroup, status }. */
export function replacementRows(library = []) {
  return library
    .filter(item => text(item.replaces) && !amountByCode(item.replaces)?.locked)
    .map(item => ({ id: `replace:${item.code}`, amountCode: item.replaces, formulaCode: item.code, effectiveDate: effectivityOf(item), employeeGroup: item.assignment?.employeeGroup || null, status: item.status === 'Inactive' ? 'Inactive' : 'Active' }));
}

/**
 * The formula replacing each built-in for one employee on a date: the active row with the latest Effectivity Date on
 * or before it whose Employee Group covers the employee. Without an employee every group counts (company-wide view).
 */
export function replacementsInForce(rows = [], asOf = '', employee = null) {
  const day = iso(asOf) || today();
  const map = {};
  rows
    .filter(row => row.status !== 'Inactive' && (!row.effectiveDate || row.effectiveDate <= day))
    .filter(row => !employee || !row.employeeGroup || coversEmployee(row.employeeGroup, employee))
    .sort((a, b) => (a.effectiveDate || '').localeCompare(b.effectiveDate || '') || a.formulaCode.localeCompare(b.formulaCode))
    .forEach(row => { map[row.amountCode] = row; });
  return map;
}

/**
 * The Basic Pay rates of the Employee Masterfile, with any replacing formula in force (Annual rate, Monthly rate, Daily
 * rate, Hourly rate, Minute rate). The built-ins are the ones the Masterfile always used. A replacing formula reads
 * monthly_basic, annual_rate, daily_rate, hourly_rate, factor_days and work_hours. A daily- or hourly-paid employee's
 * own rate is what was typed, so a replacing Daily or Hourly rate formula only changes it for monthly-paid employees.
 * Gives { annualRate, monthlyRate, dailyRate, hourlyRate, minuteRate, replaced: [{ code, formulaCode, name }], problems }.
 */
export function basicPayRates(input = {}, options = {}) {
  return rateChain(input, options, { annual: 'RTE-001', monthly: 'RTE-002', daily: 'BAS-001', hourly: 'BAS-002', minute: 'BAS-003' }, 'monthly_basic');
}

/**
 * Employee Masterfile › Variable Allowances rates (17 Dec 2026): the same rules as Basic Pay, on the allowance's own
 * amount and Unit Basis, replaceable by ALW-001 to ALW-005. A formula reads allowance_amount (the monthly amount),
 * annual_rate, daily_rate, hourly_rate, factor_days and work_hours.
 */
export function allowanceRates({ amount, unitBasis = 'Monthly', workDays = 261, workHours = 8 } = {}, options = {}) {
  return rateChain({ amount, payType: unitBasis, workDays, workHours }, options, { annual: 'ALW-001', monthly: 'ALW-002', daily: 'ALW-003', hourly: 'ALW-004', minute: 'ALW-005' }, 'allowance_amount');
}

/**
 * Employee Masterfile › Loans interest (17 Dec 2026): principal × rate ÷ 100 × terms ÷ 12, replaceable by LON-001.
 * The date that picks the formula is the loan's Start Date, so a loan keeps the interest of the day it started.
 * Gives { interest, replaced, problems }.
 */
export function loanInterest({ principal = 0, rate = 0, terms = 0 } = {}, { library = [], asOf = '', employee = null } = {}) {
  const values = { loan_principal: Number(principal) || 0, loan_interest_rate: Number(rate) || 0, loan_terms: Number(terms) || 0 };
  const builtIn = values.loan_principal * values.loan_interest_rate / 100 * values.loan_terms / 12;
  const row = replacementsInForce(replacementRows(library), asOf, employee)['LON-001'];
  const formula = row ? library.find(item => item.code === row.formulaCode) : null;
  if (!formula?.expression) return { interest: builtIn, replaced: [], problems: [] };
  try {
    return { interest: evaluateExpression(formula.expression, values, { library }), replaced: [{ code: 'LON-001', formulaCode: formula.code, name: formula.name, effectiveDate: row.effectiveDate }], problems: [] };
  } catch (cause) {
    return { interest: builtIn, replaced: [], problems: [`Loan interest: ${formula.code} could not be used (${cause.message}), so the built-in was used.`] };
  }
}

function rateChain({ amount, payType = 'Monthly', workDays = 261, workHours = 8 } = {}, { library = [], asOf = '', employee = null, extraValues = {} } = {}, codes, amountToken) {
  const pay = Number(amount) || 0;
  const days = Math.max(1, Number(workDays) || 261);
  const hours = Math.max(1, Number(workHours) || 8);
  const rows = replacementRows(library);
  const inForce = replacementsInForce(rows, asOf, employee);
  const replaced = [];
  const problems = [];
  const apply = (code, builtIn, values) => {
    const row = inForce[code];
    if (!row) return builtIn;
    const formula = library.find(item => item.code === row.formulaCode);
    if (!formula?.expression) return builtIn;
    try {
      const value = evaluateExpression(formula.expression, { ...extraValues, ...values }, { library });
      replaced.push({ code, formulaCode: formula.code, name: formula.name, effectiveDate: row.effectiveDate });
      return value;
    } catch (cause) {
      problems.push(`${amountByCode(code)?.name || code}: ${formula.code} could not be used (${cause.message}), so the built-in was used.`);
      return builtIn;
    }
  };
  let daily; let hourly; let annual; let monthly;
  if (payType === 'Daily') { daily = pay; hourly = daily / hours; annual = daily * days; }
  else if (payType === 'Hourly') { hourly = pay; daily = hourly * hours; annual = daily * days; }
  else if (payType === 'Per Minute') { hourly = pay * 60; daily = hourly * hours; annual = daily * days; }
  else { monthly = pay; annual = monthly * 12; daily = annual / days; hourly = daily / hours; }
  monthly = monthly ?? annual / 12;
  const base = () => ({ [amountToken]: monthly, annual_rate: annual, daily_rate: daily, hourly_rate: hourly, factor_days: days, work_hours: hours });
  annual = apply(codes.annual, annual, base());
  if (payType === 'Monthly' || !['Daily', 'Hourly', 'Per Minute'].includes(payType)) {
    monthly = apply(codes.monthly, pay, base());
    daily = apply(codes.daily, annual / days, base());
    hourly = apply(codes.hourly, daily / hours, base());
  } else {
    monthly = apply(codes.monthly, annual / 12, base());
  }
  const minute = apply(codes.minute, hourly / 60, base());
  return { annualRate: annual, monthlyRate: monthly, dailyRate: daily, hourlyRate: hourly, minuteRate: minute, replaced, problems };
}

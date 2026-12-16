/**
 * The payroll computation engine (Annex C — Sub Module 3, Payroll).
 *
 * This module is deliberately pure: it receives every dependency it needs and
 * returns a result, so the same computation can be run by the Payroll
 * Processing screen, by a test, and by the employee's own payslip without any
 * of them reaching into browser storage. `payrollRuns.js` is the adapter that
 * collects the dependencies out of the company stores.
 *
 * ## What a payroll line is made of
 *
 * Every amount on a line is produced by one step, and every step names the
 * Computational Basis code it applied, the expression that code publishes, and
 * the values it substituted. Nothing is computed with a number typed into this
 * file: rates come from the employee's own salary record, brackets and ceilings
 * come from the effective statutory version, the deduction order comes from the
 * REF-011 hierarchy, and the protected net comes from the Take-Home Pay policy.
 * That is what makes the "how was this figure reached?" panel in the UI a
 * report of the calculation rather than a description of it.
 *
 * ## The order of the pipeline
 *
 *   1  eligibility        — payment mode, employment status, tagging, dates
 *   2  rates              — BAS-001/002/003 from the salary record
 *   3  basic pay          — ERN-001 / MWE-001, pro-rated by BAS-004
 *   4  timekeeping        — DED-001/002/003 and ERN-002/003/006 from the punches
 *   5  earnings           — recurring, one-time, variable; De Minimis split
 *   6  bonuses            — BON-001..004 against the non-taxable ceiling
 *   7  gross pay          — PAY-001
 *   8  statutory          — GOV-001/002/003 from the effective tables
 *   9  taxable income     — TAX-001
 *  10  withholding tax    — TAX-002, or TAX-008 annualised for final pay
 *  11  gross up           — GUP-001, iterated against the same table
 *  12  deductions & loans — collected in hierarchy order, capped at balance
 *  13  take-home policy   — THP-001/002 defer what would breach the minimum
 *  14  net pay            — PAY-002, then split across the employee's banks
 */

import { leaveThresholdFor } from './leaveThreshold.js';
import { computationByCode, evaluateExpression, parameterDefaults, seedComputations } from './computationCatalog.js';
import { ENGINE_SUPPLIED_FIELDS, evaluateBinding } from './computationBindings.js';
import { amountByCode, linksInForce, payrollsLeftInYear, runFormulaChoices, variableValuesFor } from './formulaVariables.js';
import { coversEmployee, describeScope } from './applicabilityScope.js';
import { formulaInForce, replacementsInForce } from './formulaReplacements.js';
import { masterfileContributions, overtimeMultipliersFor, overtimeRecordFor } from './employeePayrollBridge.js';
import { approvedRate, incomesFor, normalizeGrossUpPolicy, settleGross, solveGross } from './grossUpCore.js';
import { requestAppliesToTransaction, staggeredDue } from './staggeredPayments.js';
import { DEFAULT_ROUNDING, placesForStep, roundTo } from './payrollRounding.js';
import { correctionItems } from './payrollCorrections.js';
import { currencyTotalsFor, foreignEarningItems, foreignPayFor, payoutsByCurrency, runCurrenciesOf } from './payrollCurrencies.js';
import {
  bracketFor,
  graduatedTax,
  rateContribution,
  deMinimisLeaveDays,
  deMinimisRules,
  DM_UNIT_PERCENT,
  semesterOf,
  splitDeMinimis,
  sssContribution,
} from './statutorySchedules.js';
import { MWE_COLUMNS, MWE_RATE_ROWS, mweRateByCode, mweRateOn } from './mweRates.js';

/* ------------------------------------------------------------------ helpers */

const number = value => Number(value) || 0;
export const round2 = value => Number((Number(value) || 0).toFixed(2));
const sum = (rows, pick) => rows.reduce((total, row) => total + number(pick(row)), 0);

/** Vacation Leave by name or code, as HRM and an upload write it. */
export const isVacationLeave = type => /^(vl|vacation leave)$/i.test(String(type || '').trim());

/** MM/DD/YYYY, DD-Mon-YYYY and ISO all appear in the stores; compare as ISO. */
export function toIsoDate(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const slash = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slash) return `${slash[3]}-${slash[1].padStart(2, '0')}-${slash[2].padStart(2, '0')}`;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return '';
  return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
}

const withinPeriod = (date, start, end) => {
  const iso = toIsoDate(date);
  if (!iso) return false;
  return (!start || iso >= toIsoDate(start)) && (!end || iso <= toIsoDate(end));
};

/** Weekdays between two ISO dates, inclusive. Rest days are never payable days. */
export function workingDaysBetween(startIso, endIso) {
  const start = toIsoDate(startIso);
  const end = toIsoDate(endIso);
  if (!start || !end || start > end) return 0;
  let count = 0;
  const cursor = new Date(`${start}T00:00:00`);
  const last = new Date(`${end}T00:00:00`);
  while (cursor <= last) {
    const weekday = cursor.getDay();
    if (weekday !== 0 && weekday !== 6) count += 1;
    cursor.setDate(cursor.getDate() + 1);
  }
  return count;
}

/** Payroll periods in a year for each payment mode; the tax table agrees. */
// Four-weekly pays every 28 days: 13 payrolls a year.
export const PERIODS_PER_YEAR = Object.freeze({ Daily: 313, Weekly: 52, 'Bi-weekly': 26, 'Four-weekly': 13, 'Semi-monthly': 24, Monthly: 12 });

/** Collect as much of the month's contribution as take-home pay allows in the first payroll; the balance follows. */
export const STATUTORY_MAX_FIRST = 'Maximum in the first payroll, balance in the next';
const STATUTORY_LINE_KEYS = Object.freeze(['sssEmployee', 'sssEmployer', 'sssRegularEmployee', 'sssMpfEmployee', 'sssMpfEmployer', 'ec', 'philhealthEmployee', 'philhealthEmployer', 'hdmfEmployee', 'hdmfEmployer']);

/** The contribution amounts a Special transaction can enter by hand, per employee. */
export const STATUTORY_OVERRIDE_LABELS = Object.freeze({
  sssEmployee: 'SSS employee share', sssEmployer: 'SSS employer share', ec: 'EC',
  philhealthEmployee: 'PhilHealth employee share', philhealthEmployer: 'PhilHealth employer share',
  hdmfEmployee: 'Pag-IBIG employee share', hdmfEmployer: 'Pag-IBIG employer share',
});

/* Converted leave is non-taxable up to the company's De Minimis Leave Threshold (Services Information > Payroll),
 * counted over the year, when the leave setup defers to the statutory rule; 12 days (Annex A) when none is set. */

/** Overtime premium per type. Timekeeping owns the hours; payroll owns the rate. */
export const OT_MULTIPLIERS = Object.freeze({ Regular: 1.25, 'Night Differential': 1.1, 'Rest Day': 1.3, Holiday: 2 });

/** Earning classifications, and whether each one belongs in taxable gross. */
export const EARNING_CLASSES = Object.freeze({
  'Taxable Basic': { taxable: true, group: 'Basic Pay' },
  'Taxable Allowance': { taxable: true, group: 'Taxable Earnings' },
  'Taxable Bonus': { taxable: true, group: 'Bonus' },
  'Taxable Reimbursement': { taxable: true, group: 'Receivables / Reimbursements' },
  'Non-taxable': { taxable: false, group: 'Non-taxable Earnings' },
  'De Minimis': { taxable: false, group: 'De Minimis Benefits' },
  Reimbursement: { taxable: false, group: 'Receivables / Reimbursements' },
});

const classOf = classification => EARNING_CLASSES[classification] || EARNING_CLASSES['Taxable Allowance'];

/* --------------------------------------------------------- bound formulas */

/**
 * The resolver that turns a Services Information configuration into an amount.
 *
 * An earning type, deduction, allowance, bonus or loan may name the
 * Computational Basis formula that produces its amount and say where each of
 * that formula's variables comes from. This builds one index over every such
 * configuration in `context.serviceConfig`, keyed by both code and name because
 * a payroll item is identified by whichever of the two its source module
 * carries, and returns a lookup the pipeline calls as it prices each item.
 *
 * `runtime` is passed by reference and mutated as the pipeline advances, so a
 * deduction bound to `{{gross_pay}}` resolves the gross this line actually
 * reached rather than a stale zero.
 */
export function boundResolverFor(context = {}, runtime = {}, employee = null) {
  const configurations = context.serviceConfig || {};
  const library = context.computations || [];
  const references = context.references || [];
  const index = new Map();
  Object.values(configurations).forEach(records => {
    (records || []).forEach(item => {
      // An inactive configuration is not a formula the run may apply, and a
      // configuration that binds nothing keeps the built-in treatment.
      if (!item?.computationCode) return;
      if (item.status && item.status !== 'Active') return;
      [item.code, item.name].filter(Boolean).forEach(key => {
        const normal = String(key).trim().toUpperCase();
        if (!index.has(normal)) index.set(normal, item);
      });
    });
  });
  if (!index.size) return () => null;
  return (...keys) => {
    for (const key of keys) {
      const found = key && index.get(String(key).trim().toUpperCase());
      if (!found) continue;
      // Applicability is enforced here rather than displayed and ignored: a
      // configuration scoped to Rank and File must not compute for a Manager,
      // however the item reached this line.
      if (employee && !coversEmployee(found.applicability, employee)) {
        return {
          code: String(found.computationCode || '').toUpperCase(),
          amount: null,
          resolved: false,
          outOfScope: true,
          problem: `${found.name || found.code} applies to ${describeScope(found.applicability).toLowerCase()}, which does not cover ${employee.name || employee.code}.`,
          entries: [],
        };
      }
      // Company assignment (17 Dec 2026): the mapped formula applies only from its Effectivity Date and to its Employee
      // Group. Before that, or for someone outside the group, the pay item keeps its built-in treatment.
      const mapped = library.find(item => item.code === String(found.computationCode || '').toUpperCase());
      if (mapped && !formulaInForce(mapped, { asOf: context.asOf || '', employee }).inForce) return null;
      // The payout date decides which of a client's dated values applies, so a
      // rate changed from October never reaches a September payroll.
      return evaluateBinding({ record: found, library, runtime, references, asOf: context.asOf || '', variables: context.formulaVariables });
    }
    return null;
  };
}

/**
 * Which configuration governs a payroll item, whether or not it binds a formula.
 *
 * `boundResolverFor` only indexes configurations that bind a computation, but
 * applicability governs every configuration — an earning scoped to one
 * department is out of scope for everyone else even when its amount comes
 * straight from the register. This is the index that answers that.
 */
export function scopeResolverFor(context = {}) {
  const index = new Map();
  Object.values(context.serviceConfig || {}).forEach(records => {
    (records || []).forEach(item => {
      if (!item) return;
      [item.code, item.name].filter(Boolean).forEach(key => {
        const normal = String(key).trim().toUpperCase();
        if (!index.has(normal)) index.set(normal, item);
      });
    });
  });
  if (!index.size) return () => null;
  return (...keys) => {
    for (const key of keys) {
      const found = key && index.get(String(key).trim().toUpperCase());
      if (found) return found;
    }
    return null;
  };
}

/**
 * Drop the items a configuration does not cover, and say who was dropped.
 *
 * An item with no configuration at all is left alone: a one-off encoded on the
 * transaction, or a loan schedule, answers to nobody's applicability.
 */
function withinScope(items, resolveScope, employee, onDropped) {
  if (!resolveScope || !employee) return items;
  return items.filter(item => {
    const configuration = resolveScope(item.code, item.name);
    if (!configuration || coversEmployee(configuration.applicability, employee)) return true;
    onDropped?.(item, configuration);
    return false;
  });
}

/**
 * The engine's half of the binding contract, as a value.
 *
 * Every field `ENGINE_SUPPLIED_FIELDS` names appears here, which is what lets a
 * configuration bind a variable to "Payroll runtime" and rely on a value being
 * there. The totals a line only reaches later start at zero and are filled in
 * as the pipeline advances; extracting this as a function rather than a literal
 * inside `computeEmployeeLine` is what lets the suite assert the contract holds
 * without computing a whole payroll to find out.
 */
/** Values the payroll transaction shares with mapped formulas once the step that works them out has run. */
const SHARED_STEP_FIELDS = new Set(["bonus_tax_ceiling","ewt_rate","take_home_base","minimum_take_home_rate","sss_ceiling","sss_rate","philhealth_ceiling","philhealth_rate","hdmf_ceiling","hdmf_rate","tax_rate","tax_offset","target_net_pay","forecasted_annual_income","previous_employer_taxable","previous_employer_tax_withheld","de_minimis_ceiling","other_deductions","loan_amortizations","old_daily_rate","new_daily_rate","working_days"]);

/**
 * Maternity benefit days in this cut-off (3 Dec 2026): the days of the employee's approved or reimbursed claims in the
 * SSS Maternity and Sickness register (105, 120 or 60 days from the leave start) that fall between the period start and end.
 */
export function maternityDaysInPeriod(claims = [], employee = {}, transaction = {}) {
  const start = toIsoDate(transaction.periodStart);
  const end = toIsoDate(transaction.periodEnd);
  if (!start || !end) return 0;
  const DAY = 86400000;
  return claims
    .filter(row => ['Approved', 'Reimbursed'].includes(row.status))
    .filter(row => String(row.benefitType || '').startsWith('Maternity'))
    .filter(row => String(row.employee || '').startsWith(employee.code || '#none#') || (row.employeeId && row.employeeId === employee.employeeId))
    .reduce((total, row) => {
      const claimStart = toIsoDate(row.startDate);
      const days = number(row.days) || number(String(row.benefitType).match(/(\d+) days/)?.[1]);
      if (!claimStart || !days) return total;
      const claimEnd = new Date(Date.parse(claimStart) + (days - 1) * DAY).toISOString().slice(0, 10);
      const from = claimStart > start ? claimStart : start;
      const to = claimEnd < end ? claimEnd : end;
      return total + (to >= from ? Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1 : 0);
    }, 0);
}

export function runtimeFieldsFor({ employee = {}, pay = {}, attendance = {}, context = {}, override = {}, rates = {}, transaction = {} } = {}) {
  const overtimeHours = Object.values(attendance.overtimeByType || {});
  return {
    monthly_basic: number(rates.monthlyRate),
    basic_pay: number(rates.basicPay),
    basic_pay_adjustment: number(override.basicPayAdjustment),
    daily_rate: number(rates.dailyRate),
    hourly_rate: number(rates.hourlyRate),
    factor_days: number(rates.factorDays),
    work_hours: number(rates.workHours),
    ecola_amount: pay.mwe === 'Yes' ? number(pay.ecolaPerDay) : 0,
    days_worked: number(attendance.daysWorked),
    // From the SSS Maternity and Sickness register: the approved claim's days in this cut-off.
    maternity_days: maternityDaysInPeriod(context.registers?.sssBenefits || [], employee, transaction),
    // Units of a per-day allowance (ERN-005 with its units bound to Payroll runtime): the days worked in the cut-off.
    allowance_units: number(attendance.daysWorked),
    // The statutory retirement days per year of the company's Retirement Pay policy.
    retirement_days_per_year: number(context.policies?.retirement?.statutoryDays) || 22.5,
    absent_days: number(attendance.absentDays),
    late_minutes: number(attendance.tardinessMinutes),
    undertime_minutes: number(attendance.undertimeMinutes),
    ot_hours: round2(overtimeHours.reduce((total, hours) => total + number(hours), 0)),
    night_hours: number((attendance.overtimeByType || {})['Night Differential']),
    ot_rate: OT_MULTIPLIERS.Regular,
    holiday_hours: number((attendance.overtimeByType || {}).Holiday),
    holiday_rate: OT_MULTIPLIERS.Holiday,
    part_time_hours: number(attendance.hoursWorked),
    years_service: number(employee.yearsOfService),
    rounded_years_service: Math.round(number(employee.yearsOfService)),
    unused_leave_days: number((context.leaveBalances || []).find(row => row.employeeId === employee.employeeId)?.balance),
    basic_earnings_ytd: number(employee.ytd?.basicEarnings),
    bonus_paid_ytd: number(employee.ytd?.bonusPaid),
    de_minimis_paid_ytd: number(employee.ytd?.deMinimisPaid),
    // Reached later in the pipeline; declared now so the contract holds from
    // the first bound item rather than from the first item after gross pay.
    taxable_earnings: 0,
    non_taxable_earnings: 0,
    other_bonus: 0,
    gross_pay: 0,
    statutory_deductions: 0,
    taxable_income: 0,
    withholding_tax: 0,
    // Shared by the step that works them out; the previous employer's figures come from the Employee Masterfile.
    ...Object.fromEntries([...SHARED_STEP_FIELDS].map(key => [key, 0])),
    previous_employer_taxable: number(employee.previousEmployer?.grossTaxableIncome),
    previous_employer_tax_withheld: number(employee.previousEmployer?.taxWithheld),
  };
}

/** Whether the runtime map still honours every field the contract publishes. */
export function runtimeContractGaps(runtime = {}) {
  return ENGINE_SUPPLIED_FIELDS.filter(field => !Object.hasOwn(runtime, field));
}

/**
 * A payroll item priced by its bound formula instead of its configured amount.
 *
 * A binding that cannot resolve does not fail the run: the item keeps the
 * amount the module already gave it and carries the reason, which the line then
 * raises as an exception. Payroll that stops entirely because one allowance
 * lost a reference row would be worse than payroll that says so.
 */
function priceByBinding(item, resolveBound) {
  const bound = resolveBound?.(item.code, item.name);
  if (!bound) return item;
  if (!bound.resolved) return { ...item, boundCode: bound.code, boundProblem: bound.problem };
  return {
    ...item,
    amount: bound.amount,
    due: bound.amount,
    boundCode: bound.code,
    boundVersion: bound.version,
    boundValues: bound.values,
    boundEntries: bound.entries,
    boundProblem: '',
  };
}

/* ------------------------------------------------------------------- steps */

/**
 * A step records what the engine did and which published formula it applied.
 *
 * When the Computational Basis library carries an expression for the code, the
 * step evaluates that expression rather than repeating its arithmetic, so an
 * edit to a configurable formula changes the payroll figure. `amount` is the
 * evaluated result; when a code has no evaluable expression (a table lookup,
 * for instance) the caller supplies the amount and the step still names the
 * code and its inputs.
 */
function makeStepper(library, rounding = DEFAULT_ROUNDING, onInputs = null, linking = null) {
  const steps = [];
  const record = ({ code, label, category, inputs = {}, amount, detail, source, evaluate = true, forecastFormula = '', forecastVersion = '', expression: forecastExpression = '' }) => {
    const own = computationByCode(code, library);
    // Computational Basis › Payroll amounts (16 Dec 2026): a formula P&A linked to this amount for the company, in
    // force on the payout date, replaces the built-in computation. Locked amounts (statutory, tax, totals) never link.
    const link = linking?.links?.[code];
    const linked = link ? computationByCode(link.formulaCode, library) : null;
    const formula = own;
    // The company's decimal places for this kind of pay item (Services Information › Rounding Off).
    const digits = placesForStep({ code, category: category || formula?.category }, rounding);
    // A value the step does not supply falls back to the default the formula
    // publishes for it — the night differential rate, a commission rate — so a
    // rate that moved out of an expression and into a parameter still computes.
    const values = { ...parameterDefaults(formula), ...inputs };
    onInputs?.(inputs);
    let value = amount;
    let evaluated = false;
    let error = '';
    if (evaluate && formula?.expression && formula.status !== 'Inactive') {
      try {
        // `library` lets a published formula that builds on another one resolve
        // its references the same way the expression builder previewed it.
        value = roundTo(evaluateExpression(formula.expression, values, { library }), digits);
        evaluated = true;
      } catch (cause) {
        // A formula whose mapped fields this step does not supply falls back to
        // the amount the engine computed, and says so rather than failing the run.
        error = cause.message;
        value = amount;
      }
    }
    const step = {
      seq: steps.length + 1,
      code,
      label: label || formula?.name || code,
      category: category || formula?.category || 'Payroll Result',
      expression: formula?.expression || '',
      // The exact published version this step applied. A payroll line must stay
      // reproducible against the formula that was in force when it was computed,
      // so the version travels with the step rather than being looked up later
      // against whatever the library says today.
      version: formula?.version || '',
      effectiveDate: formula?.effectiveDate || '',
      // The date that chose this version, and which date it was (payout date, period start or end, cut-off).
      versionChosenBy: formula?.appliedBasis || '',
      versionChosenOn: formula?.appliedOn || '',
      formulaOwner: formula ? (formula.scope === 'Client-specific' ? 'Client-specific' : formula.isBuiltIn === false ? 'Company-defined' : 'Global Standard') : '',
      description: formula?.description || '',
      inputs: values,
      amount: roundTo(value ?? 0, digits),
      evaluated,
      fallbackReason: error,
      detail: detail || '',
      source: source || 'Computational Basis',
      // The transaction's custom forecast formula, when this tax step used one (Annex C 3.i-j).
      ...(forecastFormula ? { forecastFormula, forecastVersion, forecastExpression } : {}),
    };
    if (link) {
      const builtIn = step.amount;
      const problem = reason => {
        step.linkProblem = reason;
        linking.onProblem?.({ severity: 'Warning', message: `${amountByCode(code)?.name || code}: the ${link.chosenForRun ? 'formula chosen for this transaction' : 'company formula'} ${link.formulaCode} could not be used (${reason}). The built-in computation was used.` });
      };
      if (!linked) problem(`${link.formulaCode} is not assigned to this company`);
      else if (linked.notYetFrom) problem(`${link.formulaCode} takes effect on ${linked.notYetFrom}`);
      else if (linked.status === 'Inactive') problem(`${link.formulaCode} is inactive`);
      else {
        const supplied = { ...(linking.runtime?.() || {}), ...values };
        const extra = variableValuesFor(linked.expression, { variables: linking.variables, library, references: linking.references, steps, supplied, employee: linking.employee, context: linking.context, transaction: linking.transaction });
        try {
          if (extra.problems.length) throw new Error(extra.problems[0]);
          const all = { ...extra.values, ...supplied };
          const result = roundTo(evaluateExpression(linked.expression, all, { library }), digits);
          Object.assign(step, {
            amount: result, evaluated: true, builtInAmount: builtIn,
            linkedFormula: linked.code, linkedVersion: linked.version || '', linkedFrom: link.chosenForRun ? 'This transaction' : link.effectiveDate, chosenForRun: Boolean(link.chosenForRun), choiceReason: link.reason || '',
            expression: linked.expression, version: linked.version || '', description: linked.description || step.description,
            inputs: Object.fromEntries(Object.entries(all).filter(([key]) => linked.expression.includes(`{{${key}}}`) || key in values)),
            detail: `${linked.code} ${linked.name} (${link.chosenForRun ? 'chosen for this transaction' : `linked from ${link.effectiveDate}`}) instead of the built-in ${builtIn.toLocaleString(undefined, { maximumFractionDigits: 2 })}`,
            source: 'Computational Basis link',
          });
        } catch (cause) { problem(cause.message); }
      }
    }
    steps.push(step);
    return step.amount;
  };
  return { steps, record };
}

/* -------------------------------------------------------------- eligibility */

/**
 * Whether an employee belongs in this run (Annex C 3.l).
 *
 * A regular run pays active employees. On-hold employees join only when the run
 * asks for them; separated employees only on a special run computing final pay,
 * and only when the separation falls in or before the period. A "dummy" tagged
 * record is never paid.
 */
export function eligibilityFor(employee, transaction) {
  const config = transaction.config || {};
  const population = transaction.population || {};
  const periodEnd = toIsoDate(transaction.periodEnd);
  const periodStart = toIsoDate(transaction.periodStart);
  const pay = employee.payroll || {};
  const separated = toIsoDate(employee.dateSeparated);
  const hold = toIsoDate(employee.dateHold);
  const holdEnd = toIsoDate(employee.endDateHold);

  if (employee.employeeTagging === 'Dummy') return { included: false, reason: 'Tagged as a dummy record in the 201 file' };
  if (pay.paymentMode !== transaction.paymentMode) return { included: false, reason: `Payment mode is ${pay.paymentMode || 'not set'}, this run is ${transaction.paymentMode}` };
  if (population.mode === 'Selected Employees' && !(population.included || []).includes(employee.employeeId)) {
    return { included: false, reason: 'Not in the selected-employee list' };
  }
  if ((population.excluded || []).includes(employee.employeeId)) return { included: false, reason: 'Moved to the excluded list when the transaction was created' };
  if (toIsoDate(employee.dateHired) > periodEnd) return { included: false, reason: `Date hired ${employee.dateHired} falls after the payroll period` };

  const onHold = hold && hold <= periodEnd && (!holdEnd || holdEnd >= periodStart);
  if (onHold && !population.includeOnHold) return { included: false, reason: `On hold from ${employee.dateHold}${employee.holdReason ? ` (${employee.holdReason})` : ''}` };

  if (separated && separated < periodStart) {
    if (!config.computeFinalPay) return { included: false, reason: `Separated ${employee.dateSeparated}, before this payroll period` };
  }
  if (separated && !config.computeFinalPay && separated <= periodEnd && transaction.payrollType !== 'Regular') {
    return { included: false, reason: `Separated ${employee.dateSeparated}; enable Compute Final Pay to process this employee` };
  }
  return {
    included: true,
    onHold,
    finalPay: Boolean(config.computeFinalPay && separated && separated <= periodEnd),
    reason: '',
  };
}

/* -------------------------------------------------------------- attendance */

/**
 * Timekeeping for the run's cutoff, reduced to what payroll prices. The punch
 * record is the only source: nothing here is stored, so a corrected punch
 * changes the payroll line the next time the run is recalculated.
 */
/** Minutes after midnight of an "HH:MM" or "HH:MM:SS" time; null when blank. */
const minutesOfDay = value => {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(value || '').trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

/** Late and undertime minutes under a Rounding Rule. Round down / Round up work in 15-minute blocks. */
export function roundAttendanceMinutes(minutes, rule = 'None') {
  const value = Math.max(0, number(minutes));
  if (!value) return 0;
  if (rule === 'Nearest 5 minutes') return Math.round(value / 5) * 5;
  if (rule === 'Nearest 15 minutes') return Math.round(value / 15) * 15;
  if (rule === 'Round down') return Math.floor(value / 15) * 15;
  if (rule === 'Round up') return Math.ceil(value / 15) * 15;
  return value;
}

/**
 * The Time & Attendance policy (Services Information › Payroll) for one employee on a date: the Active policies
 * in effect that cover the employee, combined by Policy Type — the schedule from Work Hours or Shift Schedule
 * (Flexible Time when that is all there is), and the break, core hours and rounding from their own policy types
 * when the company set those up separately. Null when no schedule policy applies, so the recorded minutes stand.
 */
export function timePolicyFor(configs = [], employee = {}, onIso = '') {
  const applicable = (configs || [])
    .filter(row => (row.status || 'Active') === 'Active')
    .filter(row => { const from = toIsoDate(row.effectiveDate); return !from || !onIso || from <= onIso; })
    .filter(row => coversEmployee(row.applicability, employee))
    .sort((a, b) => String(toIsoDate(b.effectiveDate)).localeCompare(String(toIsoDate(a.effectiveDate))));
  const ofType = (...types) => applicable.find(row => types.includes(row.type));
  const schedule = ofType('Work Hours', 'Shift Schedule') || ofType('Flexible Time');
  if (!schedule) return null;
  const breaks = ofType('Break Hours') || schedule;
  const core = ofType('Core Hours') || schedule;
  const rounding = ofType('Rounding') || schedule;
  return {
    code: schedule.code, name: schedule.name, flexible: schedule.type === 'Flexible Time',
    start: minutesOfDay(schedule.startTime), end: minutesOfDay(schedule.endTime),
    breakMinutes: number(breaks.breakMinutes), coreHours: number(core.coreHours), graceMinutes: number(schedule.graceMinutes),
    roundingRule: rounding.roundingRule || 'None', approvalRequired: schedule.approvalRequired !== 'No',
    sources: [...new Set([schedule, breaks, core, rounding].map(row => row.code))],
  };
}

export function attendanceFor(timeLogs = [], employeeId, transaction, policy = null) {
  const logged = timeLogs.filter(row => row.employeeId === employeeId
    && withinPeriod(row.date, transaction.timekeepingStart, transaction.timekeepingEnd));
  // With a Time & Attendance policy, a day with both punches is measured against the company schedule: late
  // after the Start Time (none within the Grace Minutes; the whole lateness once past them), undertime before
  // the End Time, the Break Minutes taken off the hours worked, and the Rounding Rule on late and undertime.
  // Flexible Time has no late: a day short of the Core Hours is undertime instead.
  const rows = !policy ? logged : logged.map(row => {
    const timeIn = minutesOfDay(row.timeIn); let timeOut = minutesOfDay(row.timeOut);
    if (row.status === 'Absent' || row.status === 'On Leave' || timeIn === null || timeOut === null) return row;
    if (timeOut < timeIn) timeOut += 24 * 60;
    const worked = Math.max(0, timeOut - timeIn - policy.breakMinutes);
    let late = 0; let under = 0;
    if (policy.flexible || policy.start === null || policy.end === null) {
      under = policy.coreHours ? Math.max(0, policy.coreHours * 60 - worked) : 0;
    } else {
      const end = policy.end < policy.start ? policy.end + 24 * 60 : policy.end;
      const lateBy = Math.max(0, timeIn - policy.start);
      late = lateBy > policy.graceMinutes ? lateBy : 0;
      under = Math.max(0, end - timeOut);
    }
    late = roundAttendanceMinutes(late, policy.roundingRule);
    under = roundAttendanceMinutes(under, policy.roundingRule);
    return { ...row, tardinessMinutes: late, undertimeMinutes: under, workedHours: round2(worked / 60), status: late ? 'Late' : under ? 'Undertime' : 'Present', policyCode: policy.code };
  });
  const overtimeByType = {};
  // Overtime counts once approved; a policy with Approval Required? No counts it unless it was turned down.
  const countsAsOvertime = row => (policy && !policy.approvalRequired
    ? !['Rejected', 'Disapproved', 'Denied', 'Cancelled'].includes(row.overtimeStatus)
    : row.overtimeStatus === 'Approved');
  const overtimeRows = rows.filter(row => countsAsOvertime(row) && number(row.overtimeHours) > 0);
  overtimeRows.forEach(row => {
    const type = row.overtimeType || 'Regular';
    overtimeByType[type] = round2((overtimeByType[type] || 0) + number(row.overtimeHours));
  });
  const paidLeaveTypes = ['Sick Leave', 'Vacation Leave', 'Personal Leave', 'Bereavement Leave'];
  const leaveRows = rows.filter(row => row.status === 'On Leave');
  // A late or undertime day is still a rendered day: the minutes are priced as
  // their own deduction, and counting the day as unworked would collect twice.
  // This is the same rule the Timekeeping reports use for Days Present.
  const rendered = rows.filter(row => row.status !== 'Absent' && row.status !== 'On Leave');
  return {
    daysCovered: rows.length,
    daysPresent: rendered.length,
    daysWorked: rendered.length,
    daysLate: rows.filter(row => number(row.tardinessMinutes) > 0).length,
    daysUndertime: rows.filter(row => number(row.undertimeMinutes) > 0).length,
    hoursWorked: round2(sum(rows, row => row.workedHours)),
    absentDays: rows.filter(row => row.status === 'Absent').length,
    tardinessMinutes: round2(sum(rows, row => row.tardinessMinutes)),
    undertimeMinutes: round2(sum(rows, row => row.undertimeMinutes)),
    overtimeByType,
    overtimeHours: round2(Object.values(overtimeByType).reduce((total, hours) => total + hours, 0)),
    // Days with counted overtime or night-shift hours: a Per Day De Minimis meal ceiling is per such day.
    overtimeDays: new Set(overtimeRows.map(row => String(row.date))).size,
    paidLeaveDays: leaveRows.filter(row => paidLeaveTypes.includes(row.leaveType)).length,
    unpaidLeaveDays: leaveRows.filter(row => !paidLeaveTypes.includes(row.leaveType)).length,
    leaveDays: leaveRows.length,
    rows,
    ...(policy ? { policy } : {}),
  };
}

/**
 * Attendance uploaded to a transaction (Time & Attendance upload) replaces the punch figures it gives; a figure
 * it leaves blank keeps the punch value. Uploaded overtime hours replace the punch overtime of that type.
 */
export function withUploadedAttendance(attendance, uploaded) {
  if (!uploaded) return { ...attendance, source: 'Punch record' };
  const next = { ...attendance, source: uploaded.source || 'Uploaded' };
  ['daysWorked', 'absentDays', 'tardinessMinutes', 'undertimeMinutes', 'hoursWorked', 'paidLeaveDays', 'unpaidLeaveDays'].forEach(key => {
    if (Number.isFinite(Number(uploaded[key])) && uploaded[key] !== undefined && uploaded[key] !== '') next[key] = Number(uploaded[key]);
  });
  if (uploaded.daysWorked !== undefined) next.daysPresent = Number(uploaded.daysWorked);
  if (uploaded.paidLeaveDays !== undefined || uploaded.unpaidLeaveDays !== undefined) next.leaveDays = number(next.paidLeaveDays) + number(next.unpaidLeaveDays);
  const overtimeByType = { ...(attendance.overtimeByType || {}) };
  ['Regular', 'Rest Day', 'Holiday', 'Night Differential'].forEach(type => {
    if (uploaded[type] === undefined || uploaded[type] === '') return;
    if (Number(uploaded[type]) > 0) overtimeByType[type] = Number(uploaded[type]);
    else delete overtimeByType[type];
  });
  next.overtimeByType = overtimeByType;
  next.overtimeHours = round2(Object.values(overtimeByType).reduce((total, hours) => total + number(hours), 0));
  // An upload gives hours, not days: its overtime days are its own column when given, else the hours in 8-hour days.
  if (Number.isFinite(Number(uploaded.overtimeDays)) && uploaded.overtimeDays !== undefined && uploaded.overtimeDays !== '') next.overtimeDays = Number(uploaded.overtimeDays);
  else if (next.overtimeHours !== number(attendance.overtimeHours)) next.overtimeDays = Math.ceil(next.overtimeHours / 8);
  return next;
}

/* -------------------------------------------------------------- pay items */

/**
 * Recurring earnings from the employee's own salary record, plus anything the
 * Earning Management register assigns them for this period, plus one-time
 * entries encoded or uploaded onto the line. A monthly earning is divided by
 * the number of payroll periods in a month; a one-time earning is paid whole.
 */
/**
 * How much of the remaining non-taxable Bonus Threshold one bonus may use, from its Bonus Configuration.
 * Taxable: none. Non-taxable with Threshold Splitting: Percentage of what remains, or a peso Amount capped at
 * what remains. No configuration or no splitting value: all of what remains (the standard treatment).
 */
export function bonusAllowance(setup, available) {
  const left = Math.max(0, number(available));
  if (!setup) return { limit: left, detail: '' };
  if (setup.taxability === 'Taxable') return { limit: 0, taxableBonus: true, detail: `${setup.name} is configured as a Taxable bonus, so it uses none of the threshold` };
  const raw = String(setup.thresholdSplitting ?? '').trim();
  if (!raw || !Number.isFinite(Number(raw))) return { limit: left, detail: '' };
  const value = Math.max(0, Number(raw));
  if ((setup.thresholdSplittingType || 'Percentage') === 'Amount') {
    const limit = round2(Math.min(value, left));
    return { limit, detail: `Threshold Splitting ₱${value.toLocaleString()} of the ₱${round2(left).toLocaleString()} remaining → ₱${limit.toLocaleString()} non-taxable at most` };
  }
  if (value >= 100) return { limit: left, detail: '' };
  const limit = round2(left * value / 100);
  return { limit, detail: `Threshold Splitting ${value}% of the ₱${round2(left).toLocaleString()} remaining → ₱${limit.toLocaleString()} non-taxable at most` };
}

/**
 * One Auto-compute earning for one employee and period (Earning Configuration, 30 Oct 2026).
 * Basis: Current or Previous Basic Pay (monthly), Current or Previous Taxable Variable Allowance (the employee's
 * Variable Allowance entry of that name, as a monthly amount) or Amount (a rate per Unit). Unit: Daily, Hourly or
 * Per Minute. Work Days: the earning's own, else the employee's. Units: by Earning Type — absences, lates, undertime
 * or overtime for those types, otherwise the days (or hours) worked in the cut-off, or the working days of the
 * period when there is no timekeeping for the employee.
 */
export function autoComputeEarning({ setup = {}, item = {}, employee = {}, pay = {}, attendance = {}, monthlyRate = 0, factorDays = 261, workHours = 8, periodWorkingDays = 0 } = {}) {
  const unit = setup.unit || 'Daily';
  const workDays = number(setup.workDays) || factorDays || 261;
  const hours = workHours || 8;
  const basis = setup.computationBasis;
  let monthly = null; let rate = null; let basisLabel = basis;
  const allowanceMonthly = row => {
    const amount = number(row.amount); const days = number(row.workDays) || workDays; const perDay = number(row.workHours) || hours;
    return row.unitBasis === 'Daily' ? amount * days / 12 : row.unitBasis === 'Hourly' ? amount * perDay * days / 12 : amount;
  };
  if (basis === 'Amount') {
    rate = number(setup.defaultAmount) || number(item.monthlyAmount);
    basisLabel = `Amount per ${unit === 'Per Minute' ? 'minute' : unit === 'Hourly' ? 'hour' : 'day'}`;
    if (!rate) return { problem: 'the Computation Basis is Amount but no Amount is set in Earning Configuration.' };
  } else if (basis === 'Current Basic Pay') {
    monthly = number(monthlyRate);
  } else if (basis === 'Previous Basic Pay') {
    monthly = number(pay.previousMonthlyRate);
    if (!monthly) return { problem: 'the Computation Basis is Previous Basic Pay but the employee has no earlier Basic Pay entry.' };
  } else if (/Variable Allowance/.test(basis || '')) {
    const entries = (employee.variableAllowanceEntries || []).filter(row => row.name === setup.variableAllowance)
      .sort((a, b) => String(toIsoDate(a.effectiveDate || a.dateCreated)).localeCompare(String(toIsoDate(b.effectiveDate || b.dateCreated))));
    const entry = /^Previous/.test(basis) ? entries[entries.length - 2] : entries[entries.length - 1];
    if (!entry) return { problem: `the Computation Basis is ${basis} but the employee has no ${/^Previous/.test(basis) ? 'earlier ' : ''}${setup.variableAllowance || 'Variable Allowance'} entry in the Employee Masterfile.` };
    monthly = allowanceMonthly(entry);
    basisLabel = `${basis.replace(' per EE 201 Setup', '')}: ${setup.variableAllowance}`;
  } else {
    return { problem: `the Computation Basis ${basis} is not one payroll can compute.` };
  }
  if (rate === null) {
    const daily = monthly * 12 / workDays;
    rate = unit === 'Per Minute' ? daily / hours / 60 : unit === 'Hourly' ? daily / hours : daily;
    basisLabel = `${basisLabel} ₱${round2(monthly).toLocaleString()} × 12 ÷ ${workDays} days${unit === 'Daily' ? '' : ` ÷ ${hours} hours`}${unit === 'Per Minute' ? ' ÷ 60' : ''}`;
  }
  // The units of the period, in days, hours and minutes, for the kind of earning this is.
  const type = String(setup.type || '');
  const hasTimekeeping = (attendance.rows || []).length > 0;
  let days; let hoursOf; let minutes;
  if (/^Absen|Absences Adjustment/.test(type)) { days = number(attendance.absentDays); hoursOf = days * hours; minutes = hoursOf * 60; }
  else if (/^Late|Lates Adjustment/.test(type)) { minutes = number(attendance.tardinessMinutes); hoursOf = minutes / 60; days = hoursOf / hours; }
  else if (/Undertime/.test(type)) { minutes = number(attendance.undertimeMinutes); hoursOf = minutes / 60; days = hoursOf / hours; }
  else if (/Overtime/.test(type)) { hoursOf = number(attendance.overtimeHours); minutes = hoursOf * 60; days = hoursOf / hours; }
  else if (hasTimekeeping) { days = number(attendance.daysWorked) + number(attendance.paidLeaveDays); hoursOf = number(attendance.hoursWorked) || days * hours; minutes = hoursOf * 60; }
  else { days = number(periodWorkingDays); hoursOf = days * hours; minutes = hoursOf * 60; }
  const units = round2(unit === 'Per Minute' ? minutes : unit === 'Hourly' ? hoursOf : days);
  const unitLabel = unit === 'Per Minute' ? 'minutes' : unit === 'Hourly' ? 'hours' : 'days';
  return { units, unitLabel, rate: Number(rate.toFixed(4)), basisLabel };
}

export function earningItemsFor({ salary, registerEarnings = [], manual = [], transaction, employee, resolveBound = null, rounding = DEFAULT_ROUNDING }) {
  const roundEarning = value => roundTo(value, rounding.earnings);
  const periodsPerMonth = PERIODS_PER_YEAR[transaction.paymentMode] / 12;
  // A recurring earning is spread across the periods of the month it accrues
  // in. A quarterly or annual one falls due in the last period of its cycle
  // rather than being silently dropped, which is what returning zero every
  // period would amount to.
  const month = Number(String(toIsoDate(transaction.periodEnd)).slice(5, 7)) || 1;
  const lastPeriodOfMonth = transaction.paymentMode === 'Monthly' || transaction.frequency !== 'First Half';
  const perPeriod = (amount, frequency) => {
    if (frequency === 'One-time' || frequency === 'Once') return number(amount);
    if (frequency === 'Annually' || frequency === 'Annual') return lastPeriodOfMonth && month === 12 ? number(amount) : 0;
    if (frequency === 'Quarterly') return lastPeriodOfMonth && month % 3 === 0 ? number(amount) : 0;
    if (frequency === 'Semi-monthly') return number(amount);
    return roundEarning(number(amount) / periodsPerMonth);
  };

  const recurring = (salary?.earnings || [])
    // The basic salary row is the basic pay the run computes in its own step;
    // paying it again from the earnings list would double the employee.
    .filter(row => row.classification !== 'Taxable Basic' && row.classification !== 'Taxable Bonus')
    .filter(row => withinPeriod(transaction.periodEnd, row.periodStart, row.periodEnd))
    .map(row => ({
      code: row.earningCode,
      name: row.earningName,
      classification: row.classification,
      frequency: row.frequency,
      amount: perPeriod(row.earningsAmount, row.frequency),
      monthlyAmount: number(row.earningsAmount),
      ...(row.autoCompute ? { autoCompute: true } : {}),
      source: 'Employee salary record',
      ...(row.deMinimisBenefit ? { deMinimisBenefit: row.deMinimisBenefit } : {}),
    }));
  // An earning effective before its Start month pays retro pay in the first payroll of the Start month, for the
  // periods between the Effectivity Date and the Start month (a recurring per-payroll or monthly earning only).
  const periodFrom = toIsoDate(transaction.periodStart); const periodTo = toIsoDate(transaction.periodEnd);
  const perYear = PERIODS_PER_YEAR[transaction.paymentMode] || 24;
  const retro = (salary?.earnings || [])
    .filter(row => row.retroFrom && row.periodStart && periodFrom && periodTo && toIsoDate(row.periodStart) >= periodFrom && toIsoDate(row.periodStart) <= periodTo)
    .filter(row => ['Semi-monthly', 'Monthly'].includes(row.frequency) && row.classification !== 'Taxable Basic' && row.classification !== 'Taxable Bonus')
    .map(row => {
      const days = (Date.parse(`${toIsoDate(row.periodStart)}T00:00:00Z`) - Date.parse(`${toIsoDate(row.retroFrom)}T00:00:00Z`)) / 86400000;
      const periods = Math.max(0, Math.round(days / (365 / perYear)));
      return { code: `${row.earningCode}-RETRO`, name: `${row.earningName} (retro)`, classification: row.classification, frequency: row.frequency,
        amount: perPeriod(row.earningsAmount, row.frequency) * periods, monthlyAmount: 0, source: `Retro pay for ${periods} period${periods === 1 ? '' : 's'} from ${toIsoDate(row.retroFrom)}` };
    })
    .filter(row => row.amount > 0);
  recurring.push(...retro);

  const assigned = registerEarnings
    .filter(row => (row.status || 'Active') === 'Active')
    .filter(row => String(row.employee || '').startsWith(employee.code))
    .filter(row => withinPeriod(transaction.periodEnd, row.periodStart || row.effectiveDate, row.periodEnd))
    .map(row => ({
      code: row.code,
      name: row.name,
      classification: row.name === 'De Minimis Benefit' ? 'De Minimis' : 'Taxable Allowance',
      frequency: row.frequency,
      amount: row.basis === 'Percentage'
        ? roundEarning(number(employee.payroll?.monthlyRate) * number(row.amount) / 100 / periodsPerMonth)
        : perPeriod(row.amount, row.frequency),
      monthlyAmount: number(row.amount),
      source: 'Earning Management',
    }));

  // A figure encoded on the transaction is an instruction, not a default, so a
  // bound formula never overwrites it — only the recurring and assigned items
  // the configuration itself produced are priced by their binding.
  return [
    ...recurring.map(row => priceByBinding(row, resolveBound)).map(row => ({ ...row, amount: roundEarning(row.amount) })),
    ...assigned.map(row => priceByBinding(row, resolveBound)).map(row => ({ ...row, amount: roundEarning(row.amount) })),
    ...manual.map(row => ({ ...row, source: row.source || 'Encoded on the transaction' })),
  ].filter(row => row.amount !== 0 || row.boundProblem || row.autoCompute);
}

/**
 * Deductions and loans, in the order the REF-011 hierarchy publishes.
 *
 * A collection never exceeds the outstanding balance and a schedule that has
 * cleared or passed its end date stops collecting, so a settled item cannot
 * reappear on a later payroll.
 */
/**
 * The Company Loan (Services Information > Payroll > Company Loan) an employee's loan answers to: the Active loan of the
 * same name, else the first Active loan whose Company Loan Type matches the loan's type by its first word ("Emergency
 * Loan" -> Emergency Loan; "Calamity Assistance" -> Calamity Loan). The Phase 1 loan request keeps its own Loan Type
 * list, so the link is made here (10 Dec 2026). A government loan, or a type no company loan has, answers to none.
 */
export function configuredCompanyLoanFor(row = {}, companyLoans = []) {
  if (row.loanType === 'Government Loan') return null;
  const active = (companyLoans || []).filter(loan => loan?.name && (loan.status || 'Active') === 'Active');
  const name = String(row.loanName || '').trim();
  const exact = active.find(loan => String(loan.name).trim().toLowerCase() === name.toLowerCase());
  if (exact) return exact;
  const typeKey = value => String(value || '').trim().toLowerCase().split(/\s+/)[0] || '';
  const key = typeKey(name);
  return key ? active.find(loan => typeKey(loan.type) === key) || null : null;
}

export function collectionItemsFor({ salary, loanSchedules = [], registerDeductions = [], manual = [], transaction, employee, hierarchy = [], staggeredRequests = [], resolveBound = null, rounding = DEFAULT_ROUNDING, companyLoans = [] }) {
  const entryOf = (name, group) => hierarchy.find(row => row.name === name)
    || hierarchy.find(row => row.group === group && row.kind && name.toLowerCase().includes(row.kind.toLowerCase()));
  const rankOf = (name, group) => {
    const entry = entryOf(name, group);
    return entry ? Number(entry.rank) : group === 'Loan' ? 40 : 60;
  };
  // What the item's setup says to do when net pay is short: "Deduct in Full" is never adjusted, "Defer Balance" is deferred whole.
  const handlingOf = (name, group) => {
    const entry = entryOf(name, group);
    return { canAdjust: entry ? entry.canAdjust !== false : true, treatment: entry?.treatment || 'Partial Deduction' };
  };
  const payoutDate = toIsoDate(transaction.payoutDate);

  const companyDeductions = (salary?.companyDeductions || [])
    // An open-ended deduction (no Total, Number of Deductions or Principal, 11 Dec 2026) has no balance: its amount is taken every payroll until the End Date.
    .filter(row => row.openEnded || number(row.totalBalance) > 0)
    .filter(row => !row.endDate || toIsoDate(row.endDate) >= payoutDate)
    .map(row => ({
      code: `DED-${String(row.deductionName || '').slice(0, 6).toUpperCase().replace(/\s/g, '')}`,
      name: row.deductionName,
      group: 'Deduction',
      kind: 'Company',
      due: roundTo(row.openEnded ? number(row.amountOfDeduction) : Math.min(number(row.amountOfDeduction), number(row.totalBalance)), rounding.deductions),
      outstanding: row.openEnded ? number(row.amountOfDeduction) : number(row.totalBalance),
      rank: rankOf(row.deductionName, 'Deduction'),
      ...handlingOf(row.deductionName, 'Deduction'),
      source: 'Employee salary record',
    }));

  const assigned = registerDeductions
    .filter(row => (row.status || 'Active') === 'Active')
    .filter(row => String(row.employee || '').startsWith(employee.code))
    .filter(row => !row.endDate || toIsoDate(row.endDate) >= payoutDate)
    .map(row => ({
      code: row.code,
      name: row.name,
      group: 'Deduction',
      kind: 'Company',
      due: roundTo(Math.min(number(row.amount), number(row.balance) || number(row.amount)), rounding.deductions),
      outstanding: number(row.balance) || number(row.amount),
      rank: rankOf(row.name, 'Deduction'),
      ...handlingOf(row.name, 'Deduction'),
      source: 'Deduction Management',
    }));

  const loans = loanSchedules
    .filter(row => (row.status || 'ACTIVE') === 'ACTIVE' && number(row.balance) > 0)
    .filter(row => !row.periodEndDate || toIsoDate(row.periodEndDate) >= payoutDate)
    .map(row => {
      const request = staggeredRequests.find(item => item.employeeId === employee.employeeId
        && String(item.requestDetails?.eligibleDeduction || '').startsWith(row.transactionNumber || row.id)
        && requestAppliesToTransaction(item, transaction));
      const originalDue = roundTo(Math.min(number(row.deductionAmount), number(row.balance)), rounding.loans);
      // Ranked and handled as the Company Loan it answers to, so the Company Loan Hierarchy places it.
      const configured = configuredCompanyLoanFor(row, companyLoans);
      const rankName = configured?.name || row.loanName;
      const linked = configured && configured.name !== row.loanName ? ` · ${[configured.code, configured.name].filter(Boolean).join(' ')}` : '';
      return {
        code: row.transactionNumber || row.id,
        name: row.loanName,
        group: 'Loan',
        kind: row.loanType === 'Government Loan' ? 'Government' : 'Company',
        due: request ? staggeredDue(originalDue, request) : originalDue,
        originalDue,
        outstanding: number(row.balance),
        rank: rankOf(rankName, 'Loan'),
        ...handlingOf(rankName, 'Loan'),
        configuredLoan: configured ? [configured.code, configured.name].filter(Boolean).join(' ') : '',
        authorised: row.authorityToDeduct ? row.authorityToDeduct.acknowledged !== false : true,
        source: request ? `Approved Staggered Payment Request ${request.requestId}` : row.loanType === 'Government Loan' ? 'Government Loan Management' : `Company Loan Management${linked}`,
        staggeredRequestId: request?.requestId || '',
      };
    });

  // A bound deduction still never collects more than the balance outstanding:
  // the formula decides what is due this period, the schedule decides what is
  // left to collect, and the smaller of the two is what the employee pays.
  const priced = item => {
    const bound = priceByBinding(item, resolveBound);
    if (!bound.boundCode || bound.boundProblem) return bound;
    return { ...bound, due: roundTo(Math.min(bound.due, number(item.outstanding) || bound.due), item.group === 'Loan' ? rounding.loans : rounding.deductions) };
  };

  return [...loans.map(priced), ...companyDeductions.map(priced), ...assigned.map(priced), ...manual]
    .filter(item => item.due > 0 || item.boundProblem)
    .sort((left, right) => left.rank - right.rank);
}

/* ------------------------------------------- pay items changed on the run */

/** A pay item's key on a transaction: its group and its code (or name). */
export const payItemKey = (group, item) => `${group}:${item.code || item.name}`;

/** Items the engine produced from setup, as opposed to ones typed on the transaction. */
const isEncodedItem = item => String(item.source || '').startsWith('Encoded on the transaction');

/**
 * Applies the transaction's own changes to the pay items setup produced:
 * an item the run excludes for everyone, or one this employee skips or is paid
 * a different amount for, this run only. Setup and the registers are never
 * touched, so a skipped deduction or loan keeps its balance for the next run.
 * Every change is returned so the line can show what was computed and why it
 * was changed.
 */
export function adjustPayItems(items, group, { excluded = [], changes = {}, amountField = 'amount' } = {}) {
  const kept = [];
  const adjustments = [];
  items.forEach(item => {
    if (isEncodedItem(item) || item.foreign) { kept.push(item); return; }
    const key = payItemKey(group, item);
    const computed = number(item[amountField]);
    const change = changes[key] || {};
    if (excluded.includes(key) || change.exclude) {
      adjustments.push({ key, group, name: item.name, computed, amount: 0, excluded: true, scope: excluded.includes(key) ? 'run' : 'employee', reason: excluded.includes(key) ? '' : change.reason || '' });
      return;
    }
    const wanted = change.amount;
    if (wanted === '' || wanted === undefined || wanted === null || !Number.isFinite(Number(wanted))) { kept.push({ ...item, key }); return; }
    let amount = round2(Math.max(0, Number(wanted)));
    // A deduction or loan still never collects more than is outstanding.
    const capped = amountField === 'due' && number(item.outstanding) > 0 && amount > number(item.outstanding);
    if (capped) amount = round2(number(item.outstanding));
    if (amount === computed) { kept.push({ ...item, key }); return; }
    adjustments.push({ key, group, name: item.name, computed, amount, excluded: false, scope: 'employee', reason: change.reason || '', capped });
    kept.push({ ...item, key, [amountField]: amount, computedAmount: computed, adjustedReason: change.reason || '' });
  });
  return { items: kept, adjustments };
}

/**
 * The take-home policy as this line applies it. The transaction may keep the
 * policy, set a different protected minimum for this run, or not apply the
 * protection at all; an employee's own choice wins over the run's.
 */
export function takeHomePolicyForLine(policy = {}, runMode = {}, employeeMode = {}) {
  const chosen = employeeMode.mode && employeeMode.mode !== 'policy' ? { ...employeeMode, scope: 'employee' }
    : runMode.mode && runMode.mode !== 'policy' ? { ...runMode, scope: 'run' }
      : null;
  if (!chosen) return { policy, override: null };
  if (chosen.mode === 'off') {
    return {
      policy: { ...policy, enabled: false, autoDefer: false, deductionCapEnabled: false, loanCapType: 'None', attendanceCapType: 'None', thresholdType: 'Fixed Amount', threshold: 0 },
      override: { mode: 'off', reason: chosen.reason || '', scope: chosen.scope },
    };
  }
  if (chosen.mode === 'minimum' && Number.isFinite(Number(chosen.minimum))) {
    return {
      policy: { ...policy, enabled: true, autoDefer: true, thresholdType: 'Fixed Amount', threshold: Math.max(0, Number(chosen.minimum)) },
      override: { mode: 'minimum', minimum: round2(Math.max(0, Number(chosen.minimum))), reason: chosen.reason || '', scope: chosen.scope },
    };
  }
  return { policy, override: null };
}

/* ------------------------------------------------------- take-home policy */

/**
 * The Take-Home Pay policy applied to a real line.
 *
 * Statutory contributions are never adjusted; controllable items are deferred
 * from the top of the hierarchy down until net pay clears the protected
 * minimum. Choosing "Loan Deduction Cap" as the conflict priority means loans
 * keep collecting and the shortfall is raised as an exception instead.
 *
 * `PolicyComputations.takeHomeResult` calls this same function with its
 * simulator's figures, so the engine and the policy screen can never disagree
 * about what the policy does.
 */
export function applyTakeHomePolicy({
  policy = {}, items = [], gross = 0, statutory = 0, protectedBase = 0,
  attendanceDays = 0, baseFor = () => protectedBase,
}) {
  const working = items.map(item => ({ ...item, deducted: number(item.due), deferred: 0, priorDeferred: number(item.priorDeferred) }));
  const protectedMinimum = policy.thresholdType === 'Fixed Amount'
    ? number(policy.threshold)
    : round2(number(protectedBase) * number(policy.threshold) / 100);

  const deferFrom = (candidates, requested) => {
    let remaining = Math.max(0, requested);
    [...candidates].filter(item => item.canAdjust !== false).sort((a, b) => a.rank - b.rank).forEach(item => {
      if (remaining <= 0) return;
      // "Defer Balance" moves the whole instalment to the next payroll; the others give up only what is needed.
      const amount = item.treatment === 'Defer Balance' ? item.deducted : Math.min(item.deducted, remaining);
      item.deducted = round2(item.deducted - amount);
      item.deferred = round2(item.deferred + amount);
      remaining = round2(remaining - amount);
    });
    return remaining;
  };

  const capAmount = (type, base, value, fallback) => {
    if (type === 'Fixed Amount') return number(value);
    if (type === 'Percentage') return round2(number(baseFor(base)) * number(value) / 100);
    return fallback;
  };

  const loans = working.filter(item => item.group === 'Loan');
  const attendance = working.filter(item => item.kind === 'Attendance');
  const others = working.filter(item => item.group === 'Deduction' && item.kind !== 'Attendance');

  if (policy.deductionCapEnabled) {
    const capped = [...others, ...attendance];
    const total = sum(capped, item => item.deducted);
    deferFrom(capped, total - capAmount(policy.deductionCapType, policy.deductionCapBase, policy.deductionCap, total));
  }
  const loanTotal = sum(loans, item => item.deducted);
  deferFrom(loans, loanTotal - capAmount(policy.loanCapType, policy.loanCapBase, policy.loanCap, loanTotal));

  if (attendance.length) {
    // An attendance cap may be expressed in days rather than pesos: only the
    // capped number of days is collected and the rest is carried forward.
    const attendanceDue = sum(attendance, item => item.deducted);
    let cap = attendanceDue;
    if (policy.attendanceCapType === 'Number of Days') {
      const days = number(attendanceDays);
      if (days > number(policy.attendanceCap)) cap = round2(attendanceDue * number(policy.attendanceCap) / Math.max(1, days));
    } else {
      cap = capAmount(policy.attendanceCapType, policy.attendanceCapBase, policy.attendanceCap, attendanceDue);
    }
    deferFrom(attendance, attendanceDue - cap);
  }

  const preliminaryNet = round2(gross - statutory - sum(working, item => item.deducted));
  const adjustable = policy.priorityChoice === 'Loan Deduction Cap' ? working.filter(item => item.group !== 'Loan') : working;
  if (policy.enabled !== false && policy.autoDefer && preliminaryNet < protectedMinimum) {
    deferFrom(adjustable, round2(protectedMinimum - preliminaryNet));
  }

  const deducted = round2(sum(working, item => item.deducted));
  const netPay = round2(gross - statutory - deducted);
  return {
    items: working.map(item => ({
      ...item,
      accumulated: round2(item.priorDeferred + item.deferred),
      remaining: round2(Math.max(0, number(item.outstanding) - item.deducted)),
    })),
    originalDeductions: round2(sum(working, item => item.due)),
    protectedMinimum,
    protectedBase: round2(protectedBase),
    deducted,
    deferred: round2(sum(working, item => item.deferred)),
    netPay,
    exception: netPay + 0.005 < protectedMinimum,
    shortfall: round2(Math.max(0, protectedMinimum - netPay)),
    capBlocked: policy.priorityChoice === 'Loan Deduction Cap' && netPay + 0.005 < protectedMinimum,
  };
}

/* --------------------------------------------------------------- one line */

/**
 * Compute one employee's payroll line.
 *
 * `context` carries the resolved dependencies; `transaction` carries the run's
 * own configuration. The returned line holds both the figures and the ordered
 * steps that produced them.
 */
export function computeEmployeeLine({ employee, transaction, context }) {
  const library = context.computations || seedComputations();
  const rounding = context.rounding || DEFAULT_ROUNDING;
  // Values a step works out (statutory rates and ceilings, tax rate and offset, take-home base, de minimis ceiling…)
  // are shared with mapped formulas as soon as that step has run, and are 0 until then.
  const shared = {};
  let liveRuntime = null;
  const shareStepValues = values => Object.entries(values || {}).forEach(([key, value]) => {
    if (!SHARED_STEP_FIELDS.has(key) || !Number.isFinite(Number(value))) return;
    shared[key] = Number(value);
    if (liveRuntime) liveRuntime[key] = Number(value);
  });
  // Formulas P&A linked to payroll amounts for this company (Computational Basis › Payroll amounts).
  const linkProblems = [];
  // A formula P&A chose on the transaction itself (Formulas in this run) wins over the company link, for this transaction only.
  // Company assignment (17 Dec 2026): a formula that replaces a built-in is in force from its Effectivity Date for the
  // employees of its Employee Group. Links saved before then (the retired Payroll amounts tab) still count until moved.
  const payDay = transaction.payoutDate || transaction.periodEnd;
  const linkMap = { ...linksInForce(context.formulaLinks || [], payDay), ...replacementsInForce(context.formulaReplacements || [], payDay, employee), ...runFormulaChoices(transaction) };
  const { steps, record } = makeStepper(library, rounding, shareStepValues, Object.keys(linkMap).length ? {
    links: linkMap, variables: context.formulaVariables || [], references: context.references || [], employee, context, transaction,
    runtime: () => ({ ...shared, ...(liveRuntime || {}) }), onProblem: item => linkProblems.push(item),
  } : null);
  const config = transaction.config || {};
  const override = (transaction.overrides || {})[employee.employeeId] || {};
  const pay = employee.payroll || {};
  const salary = (context.salaryInformation || []).find(row => row.employeeId === employee.employeeId) || null;
  const schedules = context.statutory || {};
  const exceptions = [];
  // Pay encoded in another of the transaction's currencies, priced in PHP at
  // the rate typed on the transaction.
  // Corrections raised against earlier posted payrolls, carried in as adjustments.
  const corrections = correctionItems(context.corrections || [], employee.employeeId);
  const foreignPay = foreignPayFor(override.currencyLines || [], runCurrenciesOf(transaction));
  foreignPay.problems.forEach(message => exceptions.push({ severity: 'Error', message }));
  // Pay items this run leaves out for everyone, and this employee's own changes.
  const itemRules = { excluded: config.excludedPayItems || [], changes: override.payItems || {} };
  const payItemAdjustments = [];
  const adjustForRun = (items, group, amountField) => {
    const result = adjustPayItems(items, group, { ...itemRules, amountField });
    payItemAdjustments.push(...result.adjustments);
    return result.items;
  };

  const eligibility = eligibilityFor(employee, transaction);
  if (!eligibility.included) {
    return {
      employeeId: employee.employeeId, employeeCode: employee.code, name: employee.name,
      department: employee.department, position: employee.position, costCenter: employee.costCenter,
      status: 'Excluded', exclusionReason: eligibility.reason, steps: [], exceptions: [], netPay: 0,
    };
  }

  /* 1 — rates ------------------------------------------------------------- */
  const basicRecord = (salary?.basicPay || [])[0] || {};
  // Factor days come from the employee's pay record, then the company default the
  // run was created with. Hours per day come from the shift the employee works in
  // the period (Timekeeping), then the pay record, then the company default.
  const factorDays = number(pay.factorDays) || number(config.workDaysPerYear) || 261;
  const shift = shiftFor(context.shiftAssignments, employee.employeeId, transaction.periodEnd);
  const workHours = number(shift?.workHours) || number(pay.workHoursPerDay) || number(timePolicyFor(context.serviceConfig?.timeAttendance, employee, toIsoDate(transaction.timekeepingEnd || transaction.periodEnd))?.coreHours) || number(config.workHoursPerDay) || 8;
  const monthlyRate = number(basicRecord.monthlyRate) || number(pay.monthlyRate);
  const allocationTotal = round2(sum(employee.costAllocation || [], row => row.percentage));
  if ((employee.costAllocation || []).length && allocationTotal !== 100) exceptions.push({ severity: 'Warning', message: allocationTotal < 100
    ? `Cost Allocation totals ${allocationTotal}%. The other ${round2(100 - allocationTotal)}% stays on the Cost Center${employee.costCenter ? ` ${employee.costCenter}` : ''}.`
    : `Cost Allocation totals ${allocationTotal}%. Each share is scaled down so they total 100%.` });
  if (!monthlyRate && employee.addedInMasterfile) exceptions.push({ severity: 'Warning', message: 'No basic pay yet. Enter it in Employee Masterfile › Payroll Items › Basic Pay.' });
  // Annual rate (17 Dec 2026): monthly × 12 unless a company formula replaces it (for example monthly × 13). A
  // monthly-paid employee's daily rate comes from it; a daily- or hourly-paid employee keeps the rate on their record.
  // The step is printed only when a company formula replaces it, so a line without one reads as it always did.
  const annualRate = !linkMap['RTE-001'] ? round2(monthlyRate * 12) : record({
    code: 'RTE-001', label: 'Annual rate', category: 'Basic Pay', source: 'Employee salary record', evaluate: false,
    amount: round2(monthlyRate * 12), inputs: { monthly_basic: monthlyRate, factor_days: factorDays, work_hours: workHours },
    detail: `Monthly ${monthlyRate.toLocaleString()} × 12`,
  });
  const ownRate = ['Daily', 'Hourly'].includes(pay.payType);
  const annualForDaily = ownRate ? monthlyRate * 12 : annualRate;
  const annualChanged = round2(annualForDaily) !== round2(monthlyRate * 12);
  const dailyRate = record({
    code: 'BAS-001', category: 'Basic Pay', source: annualChanged ? 'Annual rate (company formula)' : 'Employee salary record',
    inputs: { monthly_basic: monthlyRate, factor_days: factorDays, annual_rate: annualForDaily },
    ...(annualChanged ? { evaluate: false, amount: annualForDaily / factorDays } : {}),
    detail: !annualChanged ? `Monthly ${monthlyRate.toLocaleString()} × 12 ÷ ${factorDays} factor days` : `Annual rate ${round2(annualForDaily).toLocaleString()} ÷ ${factorDays} factor days`,
  });
  const hourlyRate = record({
    code: 'BAS-002', category: 'Basic Pay', inputs: { daily_rate: dailyRate, work_hours: workHours },
    detail: `Daily rate ÷ ${workHours} work hours${shift?.workHours ? ` (${shift.name || 'assigned shift'})` : ''}`,
  });
  const minuteRate = record({ code: 'BAS-003', category: 'Basic Pay', inputs: { hourly_rate: hourlyRate }, detail: 'Hourly rate ÷ 60' });

  // Earnings set to "Included in computing the daily/hourly rate" (Earning Configuration, 30 Oct 2026) — for example a
  // De Minimis or other non-taxable amount that is really part of pay — raise the rate that absences, tardiness,
  // undertime and overtime are priced at. Basic pay itself still comes from the basic rate.
  const includedInRate = (salary?.earnings || [])
    .filter(row => row.classification !== 'Taxable Basic' && row.classification !== 'Taxable Bonus' && !row.autoCompute)
    .filter(row => (context.serviceConfig?.earnings || []).some(setup => (setup.code === row.earningCode || setup.name === row.earningName) && setup.includedInRate === 'Yes'))
    .filter(row => withinPeriod(transaction.periodEnd, row.periodStart, row.periodEnd))
    .map(row => ({ name: row.earningName, monthly: ['One-time', 'Once', 'Annually', 'Annual', 'Quarterly'].includes(row.frequency) ? 0 : row.frequency === 'Semi-monthly' ? number(row.earningsAmount) * PERIODS_PER_YEAR[transaction.paymentMode] / 12 : number(row.earningsAmount) }))
    .filter(row => row.monthly > 0);
  const includedMonthly = round2(sum(includedInRate, row => row.monthly));
  const rateDaily = includedMonthly ? round2((monthlyRate + includedMonthly) * 12 / factorDays) : dailyRate;
  const rateHourly = includedMonthly ? round2(rateDaily / workHours) : hourlyRate;
  if (includedMonthly) {
    record({ code: 'BAS-001', label: 'Daily rate for attendance and overtime', category: 'Basic Pay', amount: rateDaily, evaluate: false,
      inputs: { monthly_basic: round2(monthlyRate + includedMonthly), factor_days: factorDays },
      detail: `(Monthly ${monthlyRate.toLocaleString()} + ${includedInRate.map(row => `${row.name} ${row.monthly.toLocaleString()}`).join(' + ')}) × 12 ÷ ${factorDays} factor days`,
      source: 'Earning Configuration › Included in computing the daily/hourly rate' });
  }

  /* 2 — attendance -------------------------------------------------------- */
  const timePolicy = timePolicyFor(context.serviceConfig?.timeAttendance, employee, toIsoDate(transaction.timekeepingEnd || transaction.periodEnd));
  const fromPunches = attendanceFor(context.timeLogs || [], employee.employeeId, transaction, timePolicy);
  const attendance = withUploadedAttendance(fromPunches, override.attendance);
  if (override.attendance) exceptions.push({ severity: 'Info', message: `Time & Attendance uploaded to this transaction (${override.attendance.source || 'upload'}) replaces the punch record for the figures it gives.` });
  if (timePolicy && attendance.rows.length) {
    exceptions.push({ severity: 'Info', message: `Attendance measured against ${timePolicy.sources.join(', ')} (${timePolicy.name}): ${timePolicy.flexible ? `flexible, ${timePolicy.coreHours} core hours` : `${String(Math.floor(timePolicy.start / 60)).padStart(2, '0')}:${String(timePolicy.start % 60).padStart(2, '0')}–${String(Math.floor(timePolicy.end / 60)).padStart(2, '0')}:${String(timePolicy.end % 60).padStart(2, '0')}, ${timePolicy.graceMinutes} grace minutes`}, ${timePolicy.breakMinutes} break minutes, rounding ${timePolicy.roundingRule}.` });
  }
  const periodWorkingDays = workingDaysBetween(transaction.periodStart, transaction.periodEnd) || 1;

  /* 3 — basic pay --------------------------------------------------------- */
  const payableFrom = [toIsoDate(transaction.periodStart), toIsoDate(employee.dateHired)].sort().pop();
  const separated = toIsoDate(employee.dateSeparated);
  const payableTo = separated && separated < toIsoDate(transaction.periodEnd) ? separated : toIsoDate(transaction.periodEnd);
  const payableDays = workingDaysBetween(payableFrom, payableTo);
  const prorated = payableDays < periodWorkingDays;

  let basicPay = 0;
  const ecolaEarnings = [];
  const zeroBasic = override.zeroBasicPay ?? config.zeroBasicPay;
  if (zeroBasic) {
    basicPay = 0;
    record({ code: 'ERN-001', category: 'Basic Pay', amount: 0, evaluate: false, detail: 'Zero Basic Pay is set for this run — basic pay is not computed', source: 'Transaction configuration' });
  } else if (pay.payType === 'Daily') {
    const days = Number.isFinite(Number(override.daysInPeriod))
      ? Number(override.daysInPeriod)
      : attendance.daysCovered ? attendance.daysWorked + attendance.paidLeaveDays : number(config.daysInPeriod);
    basicPay = roundTo(dailyRate * days, rounding.basicPay);
    record({
      code: 'MWE-001', label: pay.mwe === 'Yes' ? 'MWE Pay with ECOLA' : 'Daily-paid basic pay', category: 'Basic Pay',
      inputs: { daily_rate: dailyRate, days_worked: days, ecola_amount: pay.mwe === 'Yes' ? number(pay.ecolaPerDay) : 0 },
      detail: `${days} rendered ${days === 1 ? 'day' : 'days'} × daily rate${pay.mwe === 'Yes' ? (config.ecolaTreatment === 'Separate earning' ? ' (ECOLA paid as a separate earning)' : ` + ECOLA ₱${number(pay.ecolaPerDay)}/day`) : ''}`,
      source: 'Timekeeping punch record',
    });
    // ECOLA: the company decides in Payroll Controls whether it is part of
    // Basic Pay or paid as its own (non-taxable) earning line.
    if (pay.mwe === 'Yes' && number(pay.ecolaPerDay)) {
      const ecola = roundTo(number(pay.ecolaPerDay) * days, rounding.basicPay);
      if (config.ecolaTreatment === 'Separate earning') { if (ecola > 0) ecolaEarnings.push({ code: 'ECOLA', name: 'ECOLA', classification: 'Non-taxable', amount: ecola, source: 'Timekeeping', detail: `${days} days × ₱${number(pay.ecolaPerDay)}` }); }
      else basicPay = roundTo(basicPay + ecola, rounding.basicPay);
    }
  } else if (pay.payType === 'Hourly') {
    const hours = Number.isFinite(Number(override.hoursInPeriod))
      ? Number(override.hoursInPeriod)
      : attendance.hoursWorked || number(config.hoursInPeriod);
    basicPay = roundTo(hourlyRate * hours, rounding.basicPay);
    record({ code: 'PRT-001', category: 'Basic Pay', inputs: { part_time_hours: hours, hourly_rate: hourlyRate }, detail: `${hours} rendered hours × hourly rate`, source: 'Timekeeping punch record' });
  } else {
    // ERN-001 publishes the semi-monthly split (÷ 2). Weekly, Bi-weekly and Four-weekly payrolls take the monthly
    // rate × 12 ÷ their payrolls a year (52, 26, 13), so a year of them still pays twelve months.
    const perMonth = PERIODS_PER_YEAR[transaction.paymentMode] / 12;
    const full = transaction.paymentMode === 'Semi-monthly' || transaction.paymentMode === 'Monthly' || !perMonth
      ? record({ code: 'ERN-001', category: 'Basic Pay', inputs: { monthly_basic: monthlyRate }, detail: `Monthly rate ÷ ${PERIODS_PER_YEAR[transaction.paymentMode] / 12} periods per month` })
      : record({ code: 'ERN-001', category: 'Basic Pay', amount: roundTo(monthlyRate / perMonth, rounding.basicPay), evaluate: false, inputs: { monthly_basic: monthlyRate }, detail: `Monthly rate × 12 ÷ ${PERIODS_PER_YEAR[transaction.paymentMode]} ${transaction.paymentMode} payrolls a year` });
    basicPay = transaction.paymentMode === 'Monthly' ? monthlyRate : full;
    if (prorated && config.computeBasicPayAdjustment !== false) {
      const factor = payableDays / periodWorkingDays;
      const adjusted = roundTo(basicPay * factor, rounding.basicPay);
      record({
        code: 'BAS-004', label: 'Basic pay proration', category: 'Basic Pay', amount: adjusted, evaluate: false,
        inputs: { basic_pay: basicPay, payable_days: payableDays, period_days: periodWorkingDays },
        detail: `${payableDays} of ${periodWorkingDays} working days payable (${employee.dateHired > toIsoDate(transaction.periodStart) ? `hired ${employee.dateHired}` : `separated ${employee.dateSeparated}`})`,
        source: 'Employee Masterfile effective dates',
      });
      basicPay = adjusted;
    }
  }

  // A Basic Pay record that took effect inside the period: the period is paid at the rate in force at its start, and the days from
  // the new Effectivity Date are paid as the earning Basic Pay Adjustment (the difference in the daily rate x the working days).
  const adjustmentEarnings = [];
  const change = employee.basicPayChange;
  if (change && !zeroBasic && config.computeBasicPayAdjustment !== false && ['Monthly', 'Daily'].includes(change.payType || pay.payType)) {
    const days = workingDaysBetween(change.effectiveDate, transaction.periodEnd);
    const daily = rates => ((change.payType || pay.payType) === 'Daily' ? number(rates.dailyRate) : number(rates.monthlyRate) * 12 / factorDays);
    const amount = roundTo((daily(change.newRates) - daily(change.oldRates)) * days, rounding.basicPay);
    if (days > 0 && amount !== 0) {
      record({
        code: 'BAS-005', label: 'Basic Pay Adjustment', category: 'Basic Pay', amount, evaluate: false,
        inputs: { old_daily_rate: round2(daily(change.oldRates)), new_daily_rate: round2(daily(change.newRates)), working_days: days },
        detail: `New basic pay effective ${change.effectiveDate}: ${days} working ${days === 1 ? 'day' : 'days'} × the daily rate difference of ₱${round2(daily(change.newRates) - daily(change.oldRates)).toLocaleString()}`,
        source: 'Employee Masterfile Basic Pay',
      });
      adjustmentEarnings.push({ code: 'BAS-005', name: 'Basic Pay Adjustment', classification: 'Taxable Allowance', amount, source: 'Employee Masterfile Basic Pay', detail: `${days} working days from ${change.effectiveDate}` });
    }
  }

  /* 4 — attendance deductions and premiums -------------------------------- */
  // A daily- or hourly-paid employee is already paid only for rendered time, so
  // deducting absences and undertime again would collect them twice.
  const priceAttendance = pay.payType === 'Monthly' && !zeroBasic;
  const attendanceItems = [];
  // A timekeeping-exempt employee keeps attendance on record (it is still shown
  // on the line) but is not deducted for absences, tardiness or undertime.
  const timekeepingExempt = pay.timekeepingExempt === 'Yes';
  const adjust = timekeepingExempt
    ? { absences: false, late: false, undertime: false }
    : config.computeAttendanceAdjustment || { absences: true, late: true, undertime: true };
  if (timekeepingExempt && (attendance.absentDays > 0 || attendance.tardinessMinutes > 0 || attendance.undertimeMinutes > 0)) {
    exceptions.push({ severity: 'Info', message: `Timekeeping-exempt: ${attendance.absentDays || 0} absent days, ${attendance.tardinessMinutes || 0} late minutes and ${attendance.undertimeMinutes || 0} undertime minutes are recorded but not deducted.` });
  }

  if (priceAttendance && adjust.absences && attendance.absentDays > 0 && pay.absenceClassification !== 'Exempt') {
    const amount = record({ code: 'DED-001', category: 'Deductions', inputs: { daily_rate: rateDaily, absent_days: attendance.absentDays }, detail: `${attendance.absentDays} unpaid ${attendance.absentDays === 1 ? 'absence' : 'absences'} in the timekeeping cutoff`, source: 'Timekeeping punch record' });
    attendanceItems.push({ code: 'ATT-ABS', name: 'Absences', group: 'Deduction', kind: 'Attendance', due: amount, outstanding: amount, rank: 90, canAdjust: true, source: 'Timekeeping' });
  }
  if (priceAttendance && attendance.unpaidLeaveDays > 0) {
    // Leave without pay is an unworked day the employee filed for, so it is
    // priced like an absence rather than being silently paid.
    const amount = record({ code: 'DED-001', label: 'Leave without pay', category: 'Deductions', inputs: { daily_rate: rateDaily, absent_days: attendance.unpaidLeaveDays }, detail: `${attendance.unpaidLeaveDays} approved unpaid leave ${attendance.unpaidLeaveDays === 1 ? 'day' : 'days'}`, source: 'Timekeeping punch record' });
    attendanceItems.push({ code: 'ATT-LWOP', name: 'Leave without pay', group: 'Deduction', kind: 'Attendance', due: amount, outstanding: amount, rank: 93, canAdjust: false, source: 'Timekeeping' });
  }
  if (priceAttendance && adjust.late && attendance.tardinessMinutes > 0 && pay.tardinessClassification !== 'Exempt') {
    const amount = record({ code: 'DED-002', category: 'Deductions', inputs: { hourly_rate: rateHourly, late_minutes: attendance.tardinessMinutes }, detail: `${attendance.tardinessMinutes} late minutes × per-minute rate`, source: 'Timekeeping punch record' });
    attendanceItems.push({ code: 'ATT-LATE', name: 'Tardiness', group: 'Deduction', kind: 'Attendance', due: amount, outstanding: amount, rank: 91, canAdjust: true, source: 'Timekeeping' });
  }
  if (priceAttendance && adjust.undertime && attendance.undertimeMinutes > 0 && pay.undertimeClassification !== 'Exempt') {
    const amount = record({ code: 'DED-003', category: 'Deductions', inputs: { hourly_rate: rateHourly, undertime_minutes: attendance.undertimeMinutes }, detail: `${attendance.undertimeMinutes} undertime minutes × per-minute rate`, source: 'Timekeeping punch record' });
    attendanceItems.push({ code: 'ATT-UT', name: 'Undertime', group: 'Deduction', kind: 'Attendance', due: amount, outstanding: amount, rank: 92, canAdjust: true, source: 'Timekeeping' });
  }

  const overtimeEarnings = [];
  const overtimeSetup = overtimeMultipliersFor(context.serviceConfig?.overtime, employee, transaction.payoutDate);
  // A formula mapped on a configuration (Overtime, Variable Allowances, Benefits & Leave) prices that item in this run,
  // with the item's own figures (its hours, rate or days) added to what the payroll run supplies.
  const boundWith = (extra, ...keys) => boundResolverFor(context, {
    ...runtimeFieldsFor({ employee, pay, attendance, context, override, transaction, rates: { monthlyRate, basicPay, dailyRate, hourlyRate, factorDays, workHours } }),
    ...shared,
    ...(liveRuntime || {}),
    ...extra,
  }, employee)(...keys);
  const recordBound = (bound, label, category) => record({
    code: bound.code, label, category, inputs: bound.values,
    detail: `${label} computed from its mapped formula · ${(bound.entries || []).map(entry => `${entry.token} ← ${entry.source}`).join('; ')}`,
    source: 'Services Information binding',
  });
  if (pay.overtimeClassification !== 'Exempt' && config.computeOvertimeAdjustment !== false) {
    Object.entries(attendance.overtimeByType).forEach(([type, hours]) => {
      // The run's own rate, else the company's Overtime Rate Management for this employee, else the standard one.
      const multiplier = [config.overtimeRates?.[type], overtimeSetup[type], OT_MULTIPLIERS[type], 1.25].map(Number).find(value => Number.isFinite(value) && value > 0);
      const code = type === 'Night Differential' ? 'ERN-003' : type === 'Holiday' ? 'ERN-006' : 'ERN-002';
      const setupRecord = overtimeRecordFor(context.serviceConfig?.overtime, employee, transaction.payoutDate, type);
      const bound = setupRecord?.computationCode
        ? boundWith({ hourly_rate: rateHourly, ot_hours: hours, ot_rate: multiplier, night_hours: hours, holiday_hours: hours, holiday_rate: multiplier }, setupRecord.code, setupRecord.name)
        : null;
      if (bound && !bound.resolved && !bound.outOfScope) exceptions.push({ severity: 'Warning', message: `Overtime — ${type}: ${bound.problem} The built-in overtime computation was used.` });
      const amount = bound?.resolved
        ? recordBound(bound, `Overtime — ${type}`, 'Earnings')
        : code === 'ERN-006'
        ? record({ code, category: 'Earnings', inputs: { hourly_rate: rateHourly, holiday_hours: hours, holiday_rate: multiplier }, detail: `${hours} holiday overtime hours at ${multiplier}×`, source: 'Timekeeping punch record' })
        : record({ code, category: 'Earnings', inputs: { hourly_rate: rateHourly, ot_hours: hours, ot_rate: multiplier, ...(code === 'ERN-003' ? { night_hours: hours } : {}) }, detail: `${hours} approved ${type.toLowerCase()} overtime hours at ${multiplier}×`, source: 'Timekeeping punch record' });
      overtimeEarnings.push({ code: `OT-${type.slice(0, 3).toUpperCase()}`, name: `Overtime — ${type}`, classification: 'Taxable Allowance', amount, hours, multiplier, source: 'Timekeeping' });
    });
  }

  /* bound configurations -------------------------------------------------- */
  // The map is mutated as the pipeline advances — gross pay, tax and statutory
  // totals are not known at earnings time — so a deduction bound to
  // `{{gross_pay}}` reads the gross this line actually reached.
  const runtime = runtimeFieldsFor({
    employee, pay, attendance, context, override, transaction,
    rates: { monthlyRate, basicPay, dailyRate, hourlyRate, factorDays, workHours },
  });
  Object.assign(runtime, shared);
  // From the modules that own them, not from a separate reference source: the company's overtime and holiday
  // multipliers (Overtime Configuration) and the statutory retirement days per year (Retirement Pay policy).
  runtime.ot_rate = Number(overtimeSetup.Regular) > 0 ? Number(overtimeSetup.Regular) : runtime.ot_rate;
  runtime.holiday_rate = Number(overtimeSetup.Holiday) > 0 ? Number(overtimeSetup.Holiday) : runtime.holiday_rate;
  runtime.retirement_days_per_year = number(context.policies?.retirement?.statutoryDays) || 22.5;
  liveRuntime = runtime;
  const resolveBound = boundResolverFor(context, runtime, employee);
  const resolveScope = scopeResolverFor(context);
  // A configuration that does not cover this employee is reported once, on the
  // line it was withheld from, so "why did Sophia not get the meal allowance?"
  // is answerable from the payslip rather than from the configuration screen.
  const outOfScope = (item, configuration) => exceptions.push({
    severity: 'Info',
    message: `${item.name} was not applied: ${configuration.name || configuration.code} covers ${describeScope(configuration.applicability).toLowerCase()}.`,
  });

  /**
   * A bound item's own step, so the binding is auditable on the payslip.
   *
   * The step re-evaluates the published expression against the values the
   * binding resolved, which is what makes "how was this figure reached?" a
   * report of the calculation rather than a restatement of its answer.
   */
  const recordBinding = (item, category) => {
    if (item.boundProblem) {
      exceptions.push({ severity: 'Warning', message: `${item.name}: ${item.boundProblem}` });
      return;
    }
    if (!item.boundCode) return;
    record({
      code: item.boundCode,
      label: item.name,
      category,
      inputs: item.boundValues || {},
      detail: `${item.name} computed from its bound formula · ${(item.boundEntries || []).map(entry => `${entry.token} ← ${entry.source}`).join('; ')}`,
      source: 'Services Information binding',
    });
  };

  /* Hourly variable allowances: a rate per hour for each allowance in the Variable Allowance
   * reference table, times the hours entered — or, when none are entered, the hours
   * Timekeeping recorded for the cut-off. */
  const variableAllowanceItems = (override.variableAllowances || []).filter(row => row.code)
    .map(row => {
      const reference = (context.variableAllowances || []).find(item => item.code === row.code || item.name === row.code);
      const hours = row.hours === '' || row.hours === undefined || row.hours === null ? number(attendance.hoursWorked) : number(row.hours);
      const rate = number(row.rate);
      const name = reference?.name || row.code;
      const setup = (context.serviceConfig?.allowances || []).find(item => item.computationCode && (item.status || 'Active') === 'Active' && (item.code === row.code || item.name === name || item.name === row.code));
      const bound = setup ? boundWith({ allowance_units: hours, allowance_unit_rate: rate, hours_worked: hours }, setup.code, setup.name) : null;
      if (bound && !bound.resolved && !bound.outOfScope) exceptions.push({ severity: 'Warning', message: `${name}: ${bound.problem} The hours × rate amount was used.` });
      return {
        code: reference?.code || row.code, name,
        classification: reference && reference.taxable === 'No' ? 'Non-taxable' : 'Taxable Allowance',
        amount: bound?.resolved ? roundTo(recordBound(bound, name, 'Earnings'), rounding.earnings) : roundTo(rate * hours, rounding.earnings), hours, rate, source: bound?.resolved ? 'Variable allowance (mapped formula)' : 'Variable allowance (hourly)',
        detail: `${hours} ${hours === 1 ? 'hour' : 'hours'} × ₱${rate.toLocaleString()} per hour${row.hours === '' || row.hours === undefined || row.hours === null ? ' (hours from Timekeeping)' : ''}`,
      };
    })
    .filter(item => item.amount > 0);

  /* 5 — earnings ---------------------------------------------------------- */
  const configured = withinScope(earningItemsFor({
    salary,
    registerEarnings: (context.registers?.earnings) || [],
    manual: [...(override.earnings || []), ...variableAllowanceItems, ...foreignEarningItems(foreignPay.lines), ...corrections.earnings],
    transaction, employee, resolveBound, rounding,
  }), resolveScope, employee, outOfScope);
  configured.forEach(item => recordBinding(item, 'Earnings'));
  variableAllowanceItems.forEach(item => record({ code: 'ERN-004', label: item.name, category: 'Earnings', amount: item.amount, evaluate: false, inputs: { taxable_earnings: item.amount, days_worked: 0 }, detail: item.detail, source: 'Variable Allowance reference table' }));
  // Earning Configuration › Auto-compute (agreed 30 Oct 2026). An earning the employee holds with no amount typed
  // (or an Amount-basis earning the configuration gives everyone) is worked out here: the Computation Basis turned
  // into a rate for the Unit (× 12 ÷ Work Days, ÷ hours a day, ÷ 60), times the units of the period. A typed amount
  // always wins. Negative Computation reverses the sign, so positive units deduct and negative units give back.
  const earningSetupOf = item => (context.serviceConfig?.earnings || []).find(row => row.code === item.code || row.name === item.name);
  const computedEarnings = configured.map(item => {
    if (!item.autoCompute) return item;
    const setup = earningSetupOf(item);
    if (!setup || setup.autoCompute !== 'Yes' || !setup.computationBasis) {
      exceptions.push({ severity: 'Warning', message: `${item.name} has no amount and is not set to Auto-compute in Earning Configuration, so nothing was paid.` });
      return { ...item, amount: 0 };
    }
    const result = autoComputeEarning({ setup, item, employee, pay, attendance, monthlyRate, factorDays, workHours, periodWorkingDays });
    if (result.problem) { exceptions.push({ severity: 'Warning', message: `${item.name}: ${result.problem}` }); return { ...item, amount: 0 }; }
    const product = record({
      code: 'ERN-005', label: `${item.name} (auto-computed)`, category: 'Earnings',
      inputs: { allowance_units: result.units, allowance_unit_rate: result.rate },
      detail: `${result.units} ${result.unitLabel} × ₱${result.rate.toLocaleString(undefined, { maximumFractionDigits: 4 })} (${result.basisLabel})${setup.negativeComputation === 'Yes' ? ', Negative Computation' : ''}`,
      source: 'Earning Configuration › Auto-compute',
    });
    const amount = roundTo((setup.negativeComputation === 'Yes' ? -1 : 1) * number(product), rounding.earnings);
    return { ...item, amount, units: result.units, unitRate: result.rate, source: 'Auto-computed from Earning Configuration' };
  });
  const configuredForRun = adjustForRun(computedEarnings, 'Earning', 'amount');
  const monthIndex = Number(String(toIsoDate(transaction.periodEnd)).slice(5, 7)) || 1;
  const deMinimisVersion = schedules.deMinimis;
  const earnings = [];
  // A De Minimis threshold belongs to the De Minimis Benefit, not to one earning: every earning tagged with the
  // same benefit shares it (agreed 30 Oct 2026). The threshold is the one of the De Minimis Benefit set in
  // Earning Configuration (by the earning's name when none is set).
  const configuredRowOf = item => (context.serviceConfig?.earnings || []).find(row => (row.code === item.code || row.name === item.name));
  const benefitOf = item => item.deMinimisBenefit || configuredRowOf(item)?.deMinimisBenefit || item.name;
  const deMinimisItems = configuredForRun.filter(item => item.classification === 'De Minimis'
    && !(config.zeroVariableAllowance && item.source === 'Employee salary record' && item.classification === 'Taxable Allowance'));
  // Used Threshold before this payroll: what earlier payrolls paid under the benefit, counted per the Threshold Basis
  // (the year for Annual, the half year for Semi-Annual, the month for Monthly, nothing for
  // Daily). Earlier payrolls are recorded under the benefit; ones saved before that are recorded under the
  // earning's name, so those names are added too.
  // Without any record it is estimated from the monthly amounts of the earnings sharing the benefit.
  const priorUsed = (benefit, basis) => {
    if (basis === 'Daily') return 0;
    if (!context.deMinimisUsed) {
      if (basis === 'Monthly') return 0;
      const monthsBefore = basis === 'Semi-Annual' ? (monthIndex - 1) % 6 : monthIndex - 1;
      return round2(deMinimisItems.filter(other => benefitOf(other) === benefit)
        .reduce((sum, other) => sum + number(other.monthlyAmount) * Math.max(0, monthsBefore), 0));
    }
    const names = new Set([benefit, ...deMinimisItems.filter(other => benefitOf(other) === benefit).map(other => other.name),
      ...(context.serviceConfig?.earnings || []).filter(row => row.deMinimisBenefit === benefit).map(row => row.name)]);
    const month = String(toIsoDate(transaction.periodEnd)).slice(0, 7);
    return round2([...names].reduce((sum, name) => {
      const paid = context.deMinimisUsed[`${employee.employeeId}|${name}`];
      if (!paid) return sum;
      if (basis === 'Monthly') return sum + number(paid.months?.[month]);
      if (basis === 'Semi-Annual') return sum + Object.entries(paid.months || {}).filter(([key]) => semesterOf(key) === semesterOf(month)).reduce((total, [, value]) => total + number(value), 0);
      return sum + number(paid.year);
    }, 0));
  };
  // A % of Minimum Wage ceiling uses the daily minimum wage of the place on the employee's Basic Pay on the
  // period end; a Per Day ceiling is times the days with overtime or night-shift hours in the payroll.
  const mweRows = context.registers?.mweRates?.length ? context.registers.mweRates
    : MWE_RATE_ROWS.map(row => Object.fromEntries(MWE_COLUMNS.map((key, index) => [key, row[index]])));
  // 14 Dec 2026: an employee who is not a minimum wage earner (MWE No on Basic Pay) uses the Region Wage beside the
  // Office Location on the Employee Record; a minimum wage earner uses the place on Basic Pay.
  const isMwe = String(pay.mwe || '').toLowerCase() === 'yes';
  const wageFrom = !isMwe && pay.regionWage ? 'Region Wage on the Employee Record' : "Region and Locality Name on the employee's Basic Pay";
  const minimumWage = ((!isMwe && pay.regionWage ? mweRateByCode(mweRows, pay.regionWage, toIsoDate(transaction.periodEnd)) : null)
    || mweRateOn(mweRows, pay, toIsoDate(transaction.periodEnd)))?.dailyRate || 0;
  const ceilingDays = number(attendance.overtimeDays);
  let noWageWarned = false;
  // Within this payroll the earnings take from the shared threshold in Earning Code order.
  const deMinimisShare = new Map();
  const usedInRun = new Map();
  [...deMinimisItems].sort((a, b) => String(a.code || a.name).localeCompare(String(b.code || b.name))).forEach(item => {
    const benefit = benefitOf(item);
    const rule = deMinimisRules(deMinimisVersion).find(row => row.name === benefit || row.code === benefit);
    const basis = rule?.frequency || 'Annual';
    if (!usedInRun.has(benefit)) usedInRun.set(benefit, priorUsed(benefit, basis));
    const usedToDate = usedInRun.get(benefit);
    if (rule?.unit === DM_UNIT_PERCENT && !minimumWage && !noWageWarned) {
      noWageWarned = true;
      exceptions.push({ severity: 'Warning', message: `${benefit}: no minimum wage was found for the ${wageFrom}, so its ${rule.ceiling}% of minimum wage threshold is ₱0 and the whole amount is taxable.` });
    }
    const split = splitDeMinimis(deMinimisVersion, benefit, item.amount, usedToDate, { minimumWage, days: ceilingDays });
    usedInRun.set(benefit, round2(usedToDate + split.nonTaxable));
    deMinimisShare.set(item, { benefit, basis, usedToDate, split });
  });
  configuredForRun.forEach(item => {
    if (config.zeroVariableAllowance && item.source === 'Employee salary record' && item.classification === 'Taxable Allowance') return;
    if (item.classification !== 'De Minimis') { earnings.push(item); return; }
    // A De Minimis benefit is non-taxable only up to its ceiling; the
    // excess is reclassified as taxable rather than dropped (RCL-001).
    const configuredRow = configuredRowOf(item);
    const { benefit, basis, usedToDate, split } = deMinimisShare.get(item);
    record({
      code: 'DMN-001', category: 'Benefits', amount: split.remaining ?? 0, evaluate: false,
      inputs: { de_minimis_ceiling: split.ceiling ?? 0, de_minimis_paid_ytd: usedToDate },
      detail: `${item.name}${benefit !== item.name ? ` (${benefit})` : ''}: ₱${(split.ceiling ?? 0).toLocaleString()} ${basis.toLowerCase()} threshold${split.rule?.unit === DM_UNIT_PERCENT ? ` (${split.rule.ceiling}% of ₱${minimumWage.toLocaleString()} minimum wage${basis === 'Daily' ? ` × ${ceilingDays} overtime/night-shift ${ceilingDays === 1 ? 'day' : 'days'}` : ''})` : basis === 'Daily' ? ` (₱${number(split.rule?.ceiling).toLocaleString()} × ${ceilingDays} overtime/night-shift ${ceilingDays === 1 ? 'day' : 'days'})` : ''} less ₱${usedToDate.toLocaleString()} used ${basis === 'Monthly' ? 'this month' : basis === 'Per Semester' ? 'this semester' : basis === 'Per Payroll' || basis === 'Daily' ? 'in this payroll' : 'to date'}`,
      source: 'De Minimis statutory table',
    });
    earnings.push({ ...item, deMinimisBenefit: benefit, amount: split.nonTaxable, ceiling: split.ceiling, usedToDate });
    if (split.taxable > 0) {
      record({ code: 'RCL-001', category: 'Tax', amount: split.taxable, evaluate: false, inputs: { de_minimis_paid_ytd: usedToDate, non_taxable_earnings: item.amount, de_minimis_ceiling: split.ceiling ?? 0 }, detail: `${item.name} above ceiling reclassified as taxable`, source: 'De Minimis statutory table' });
      // The earning chosen as Adjustment after Threshold carries the excess; with none chosen it is "<benefit> (above ceiling)".
      const adjustedTo = configuredRow?.deMinimisAdjustment;
      earnings.push({ code: `${item.code}-X`, name: adjustedTo || `${item.name} (above ceiling)`, classification: 'Taxable Allowance', amount: split.taxable, source: adjustedTo ? `Adjustment after De Minimis threshold of ${item.name}` : 'Reclassified from De Minimis' });
      exceptions.push({ severity: 'Info', message: `${item.name} exceeded its De Minimis ceiling; ₱${split.taxable.toLocaleString()} was reclassified as taxable.` });
    }
  });
  // Earning Configuration rules. A capped earning never pays more than its Cap Amount in a payroll.
  // An earning set to Adjust If Absent gives up its Adjustment Earning once the employee's absences reach the minimum.
  const earningSetups = context.serviceConfig?.earnings || [];
  if (earningSetups.length) {
    const setupOf = item => earningSetups.find(row => row.code === item.code || row.name === item.name);
    const adjustments = [];
    earnings.forEach((item, index) => {
      const setup = setupOf(item);
      if (!setup || !(item.amount > 0)) return;
      // The cap is the employee's own (Employee Masterfile); an earning set up without one keeps its configuration cap.
      const ownCap = item.cappedEarning === 'Yes' ? number(item.cappedAmount) : 0;
      const cap = ownCap || number(setup.cappedAmount);
      if ((item.cappedEarning === 'Yes' || setup.cappedEarning === 'Yes') && cap > 0 && item.amount > cap) {
        earnings[index] = { ...item, amount: cap, uncappedAmount: item.amount };
        exceptions.push({ severity: 'Info', message: `${item.name} is capped at ₱${cap.toLocaleString()}; ₱${round2(item.amount - cap).toLocaleString()} was not paid.` });
      }
      const minimum = number(setup.minimumAbsent);
      if (setup.adjustIfAbsent === 'Yes' && setup.adjustmentEarning && minimum > 0 && number(attendance.absentDays) >= minimum) {
        const adjustment = earningSetups.find(row => row.name === setup.adjustmentEarning);
        const held = earnings.find(row => row.name === setup.adjustmentEarning);
        const deducted = Math.min(earnings[index].amount, number(held?.amount) || number(adjustment?.defaultAmount));
        if (deducted > 0) {
          adjustments.push({ code: `${item.code}-ABS`, name: `${setup.adjustmentEarning} (absence adjustment)`, classification: item.classification, amount: -round2(deducted), source: 'Earning Configuration — Adjust If Absent' });
          exceptions.push({ severity: 'Info', message: `${attendance.absentDays} absences reached the minimum of ${minimum}: ${setup.adjustmentEarning} of ₱${round2(deducted).toLocaleString()} was deducted from ${item.name}.` });
        }
      }
    });
    earnings.push(...adjustments);
  }
  // Variable allowances follow the same effective dates as basic pay: a new hire
  // or a separation is paid the days actually payable, not the whole period.
  const isVariableAllowance = item => item.source === 'Employee salary record' && item.classification === 'Taxable Allowance';
  if (prorated && config.computeVariableAllowanceAdjustment !== false) {
    const factor = payableDays / periodWorkingDays;
    earnings.forEach((item, index) => {
      if (!isVariableAllowance(item) || !(item.amount > 0)) return;
      const adjusted = roundTo(item.amount * factor, rounding.earnings);
      record({
        code: 'ERN-004', label: `${item.name} adjustment`, category: 'Earnings', amount: adjusted, evaluate: false,
        inputs: { taxable_earnings: item.amount, days_worked: payableDays },
        detail: `${payableDays} of ${periodWorkingDays} working days payable — ${item.name} pro-rated from ₱${item.amount.toLocaleString()}`,
        source: 'Employee Masterfile effective dates',
      });
      earnings[index] = { ...item, amount: adjusted, unadjustedAmount: item.amount };
    });
  }

  // Earning reclassification. An earning opts in on its Earning Configuration
  // (eligibility, direction, hierarchy, cap); this run only chooses whether the
  // step runs and may narrow the pool. Earnings draw on the pool in hierarchy
  // order, each up to its own cap, so a lower-ranked earning only reclassifies
  // what the higher-ranked ones left.
  const reclassification = config.reclassification || {};
  let reclassifiedNonTaxable = 0;
  if (reclassification.enabled) {
    const typedPool = reclassification.poolLimit === '' || reclassification.poolLimit == null ? Infinity : Math.max(0, number(reclassification.poolLimit));
    // Against the ceiling, the pool is what is left of the non-taxable 13th-month and other-benefits cap.
    const againstCeiling = reclassification.poolSource === 'ceiling';
    const ceilingTotal = Number.isFinite(Number(config.thirteenthMonth?.ntThreshold)) && config.thirteenthMonth?.enabled && config.thirteenthMonth.ntThreshold !== '' ? Number(config.thirteenthMonth.ntThreshold) : (number(context.bonusCeiling) || 90000);
    const ceilingLeft = Math.max(0, round2(ceilingTotal - number(employee.ytd?.bonusPaid) - number(employee.previousEmployer?.nontaxableBonus)));
    const poolLimit = againstCeiling ? Math.min(typedPool, ceilingLeft) : typedPool;
    let pool = poolLimit;
    // This run may reorder the earnings and lower a limit; it never changes the setup,
    // and a run limit can only tighten the configured one.
    const runOrder = reclassification.runOrder || [];
    const runLimits = reclassification.runLimits || {};
    const rankOf = (setup, order) => { const at = order.indexOf(setup.code); return at >= 0 ? at : order.length + (number(setup.reclassPriority) || 999); };
    const eligible = earnings
      .map((item, index) => ({ item, index, setup: resolveScope(item.code, item.name) }))
      .filter(entry => entry.setup && entry.setup.eligibleForReclassification === 'Yes' && entry.item.amount > 0)
      .sort((left, right) => rankOf(left.setup, runOrder) - rankOf(right.setup, runOrder));
    const moved = [];
    eligible.forEach(({ item, index, setup }) => {
      const toNonTaxable = (setup.reclassDirection || 'Taxable to non-taxable') === 'Taxable to non-taxable';
      if (classOf(item.classification).taxable !== toNonTaxable) return;
      const current = earnings[index];
      const capBasis = setup.reclassCapBasis || 'No limit';
      const runLimit = runLimits[setup.code];
      const hasRunLimit = runLimit !== undefined && runLimit !== '' && Number.isFinite(Number(runLimit));
      const configured = capBasis === 'Amount per payroll' ? number(setup.reclassCap)
        : capBasis === 'Percent of the earning' ? round2(current.amount * number(setup.reclassCap) / 100) : Infinity;
      const lowered = !hasRunLimit ? Infinity : capBasis === 'Percent of the earning' ? round2(current.amount * number(runLimit) / 100) : number(runLimit);
      const cap = Math.min(configured, lowered);
      const amount = round2(Math.min(current.amount, cap, pool));
      if (!(amount > 0)) return;
      pool = round2(pool - amount);
      earnings[index] = { ...current, amount: round2(current.amount - amount) };
      moved.push({ code: `${item.code}-R`, name: `${item.name} (reclassified)`, classification: toNonTaxable ? 'Non-taxable' : 'Taxable Allowance', amount, source: `Reclassified from ${item.name}`, priority: number(setup.reclassPriority) || null, capBasis, cap: capBasis === 'No limit' ? null : cap });
      record({
        code: 'RCL-001', label: `${item.name} reclassified`, category: 'Tax', amount, evaluate: false,
        inputs: { non_taxable_earnings: toNonTaxable ? amount : 0, taxable_earnings: toNonTaxable ? 0 : amount },
        detail: `${toNonTaxable ? 'Taxable to non-taxable' : 'Non-taxable to taxable'}: ₱${amount.toLocaleString()} of ₱${current.amount.toLocaleString()} (rank ${number(setup.reclassPriority) || '—'}, ${capBasis === 'No limit' ? 'no cap' : capBasis === 'Amount per payroll' ? `cap ₱${cap.toLocaleString()}` : `cap ${number(setup.reclassCap)}% of the earning`}${Number.isFinite(poolLimit) ? `; ₱${pool.toLocaleString()} of the ₱${poolLimit.toLocaleString()} pool left` : ''})`,
        source: 'Earning Configuration',
      });
      exceptions.push({ severity: 'Info', message: `${item.name}: ₱${amount.toLocaleString()} reclassified as ${toNonTaxable ? 'non-taxable' : 'taxable'} (rank ${number(setup.reclassPriority) || '—'}).` });
    });
    earnings.push(...moved);
    if (againstCeiling) reclassifiedNonTaxable = round2(sum(moved.filter(item => item.classification === 'Non-taxable'), item => item.amount));
  }
  /* Leave conversion. Days come from HRM (converted credits dated in the conversion
   * window) unless an uploaded row for the same leave type replaces them — the
   * upload is for clients with no HRM engagement, and it wins where both exist. */
  const conversion = config.leaveConversion || {};
  const conversionPaid = [];
  if (conversion.enabled) {
    const window = conversion.window || { start: conversion.startDate, end: conversion.endDate };
    const inWindow = date => { const at = toIsoDate(date); return !at || ((!window.start || at >= window.start) && (!window.end || at <= window.end)); };
    const selected = conversion.leaveTypes || [];
    const wanted = type => !selected.length || selected.includes(type);
    const uploaded = (override.leaveConversions || []).filter(row => wanted(row.leaveType) && inWindow(row.date));
    const replaced = new Set(uploaded.map(row => row.leaveType));
    const fromHrm = (context.leaveBalances || [])
      .filter(row => row.employeeId === employee.employeeId && number(row.converted) > 0 && wanted(row.leaveType) && !replaced.has(row.leaveType) && inWindow(row.conversionDate))
      .map(row => ({ leaveType: row.leaveType, days: number(row.converted), source: 'HRM leave balance' }));
    // Final pay converts every credit still left, whatever the window says.
    const converted = new Set([...fromHrm.map(row => row.leaveType), ...replaced]);
    const remaining = eligibility.finalPay
      ? (context.leaveBalances || [])
        .filter(row => row.employeeId === employee.employeeId && number(row.available) > 0 && wanted(row.leaveType) && !converted.has(row.leaveType))
        .filter(row => (context.serviceConfig?.leaveBenefits || []).find(item => item.name === row.leaveType || item.type === row.leaveType)?.cashConvertible !== 'No')
        .map(row => ({ leaveType: row.leaveType, days: number(row.available), source: 'HRM leave balance (final pay)' }))
      : [];
    // The company's record, or the statutory days (Unused Leave Conversion row of the De Minimis version in effect).
    const leaveThreshold = leaveThresholdFor(context.serviceConfig?.leaveThreshold, toIsoDate(transaction.periodEnd), deMinimisLeaveDays(schedules.deMinimis));
    const leaveDaysUsed = Number(context.leaveNonTaxableUsed?.[employee.employeeId]) || 0;
    let nonTaxableDaysLeft = Math.max(0, leaveThreshold.days - leaveDaysUsed);
    let thresholdNoted = false;
    // 14 Dec 2026 (client): Vacation Leave takes the non-taxable days first, up to the threshold; the employee's other
    // leaves follow in the order HRM lists them.
    const vacationFirst = rows => [...rows.filter(row => isVacationLeave(row.leaveType)), ...rows.filter(row => !isVacationLeave(row.leaveType))];
    vacationFirst([...fromHrm, ...remaining, ...uploaded.map(row => ({ ...row, source: 'Uploaded' }))]).forEach(row => {
      conversionPaid.push({ leaveType: row.leaveType, days: row.days, source: row.source });
      const setup = (context.serviceConfig?.leaveBenefits || []).find(item => item.name === row.leaveType || item.type === row.leaveType);
      const treatment = setup?.taxTreatment || 'Per statutory reference';
      const boundLeave = setup?.computationCode && (setup.status || 'Active') === 'Active' ? boundWith({ daily_rate: dailyRate, unused_leave_days: row.days }, setup.code, setup.name) : null;
      if (boundLeave && !boundLeave.resolved && !boundLeave.outOfScope) exceptions.push({ severity: 'Warning', message: `${row.leaveType} conversion: ${boundLeave.problem} The built-in leave conversion was used.` });
      const amount = boundLeave?.resolved ? recordBound(boundLeave, `${row.leaveType} conversion`, 'Separation') : record({ code: 'FIN-001', label: `${row.leaveType} conversion`, category: 'Separation', inputs: { daily_rate: dailyRate, unused_leave_days: row.days }, detail: `${row.days} ${row.days === 1 ? 'day' : 'days'} of ${row.leaveType} converted at the daily rate (${row.source})`, source: row.source === 'Uploaded' ? 'Uploaded on the transaction' : 'HRM leave balance' });
      const nonTaxableDays = treatment === 'Non-taxable' ? row.days : treatment === 'Taxable' ? 0 : Math.min(row.days, nonTaxableDaysLeft);
      nonTaxableDaysLeft = Math.max(0, nonTaxableDaysLeft - nonTaxableDays);
      if (treatment === 'Per statutory reference' && !thresholdNoted) {
        thresholdNoted = true;
        exceptions.push({ severity: 'Info', message: `De Minimis leave threshold ${leaveThreshold.days} days a year${leaveThreshold.code ? ` (${leaveThreshold.code}; statutory ${leaveThreshold.statutoryDays} days)` : ' (statutory, Unused Leave Conversion)'}: Used Threshold ${leaveDaysUsed} ${leaveDaysUsed === 1 ? 'day' : 'days'} before this payroll.` });
      }
      const nonTaxable = round2(amount * nonTaxableDays / row.days);
      const label = `Leave conversion — ${row.leaveType}`;
      if (nonTaxable > 0) earnings.push({ code: 'LVC-NT', name: nonTaxable < amount ? `${label} (non-taxable)` : label, classification: 'Non-taxable', amount: nonTaxable, days: nonTaxableDays, source: row.source });
      if (round2(amount - nonTaxable) > 0) earnings.push({ code: 'LVC-TX', name: nonTaxable > 0 ? `${label} (taxable excess)` : label, classification: 'Taxable Allowance', amount: round2(amount - nonTaxable), days: row.days - nonTaxableDays, source: row.source });
      const hrmRow = (context.leaveBalances || []).find(item => item.employeeId === employee.employeeId && item.leaveType === row.leaveType && number(item.converted) > 0);
      if (row.source === 'Uploaded') exceptions.push({ severity: 'Info', message: hrmRow ? `${row.leaveType}: ${row.days} uploaded days replace the ${number(hrmRow.converted)} days HRM holds.` : `${row.leaveType}: ${row.days} days uploaded with no HRM conversion on record, so no HRM balance is deducted.` });
    });
  }

  const allEarnings = [...earnings, ...ecolaEarnings, ...adjustmentEarnings, ...adjustForRun(overtimeEarnings, 'Earning', 'amount')];

  /* 6 — bonuses ----------------------------------------------------------- */
  const bonusCeiling = number(context.bonusCeiling) || 90000;
  const bonuses = [];
  if (config.thirteenthMonth?.enabled && pay.thirteenthMonthClassification !== 'Exempt') {
    // Annex C 3.g.9 offers "0 for all taxable" as a real choice, so an explicit
    // zero is a threshold of zero — not a missing value falling back to ₱90,000.
    const configuredThreshold = config.thirteenthMonth.ntThreshold;
    const ceiling = Number.isFinite(Number(configuredThreshold)) && configuredThreshold !== '' && configuredThreshold !== null
      ? Number(configuredThreshold)
      : bonusCeiling;
    const remainingCeiling = record({
      code: 'BON-004', category: 'Bonus', inputs: { bonus_tax_ceiling: ceiling, bonus_paid_ytd: round2(number(employee.ytd?.bonusPaid) + number(employee.previousEmployer?.nontaxableBonus) + reclassifiedNonTaxable) },
      detail: ceiling === 0 ? 'Threshold set to zero for this run — every bonus is taxable' : `Non-taxable ceiling less bonuses already paid this year${number(employee.previousEmployer?.nontaxableBonus) ? ' and by the previous employer' : ''}`,
      source: 'Bonus Threshold reference table',
    });
    // The order the bonuses use the threshold in is named on the transaction, so the trace shows which Bonus Hierarchy decided it.
    // 11 Dec 2026: no Bonus Hierarchy; the trace names the transaction's own order or oldest first. A transaction filed before keeps its hierarchy line.
    if (config.bonusOrderSource) record({ code: 'BON-004', label: 'Bonus order', category: 'Bonus', evaluate: false, inputs: {}, detail: config.bonusOrderSource === 'transaction' ? `Bonuses use the threshold in the order set on this transaction: ${(config.bonusCeilingOrder || []).join(' › ')}` : `Bonuses use the threshold oldest Bonus Configuration first: ${(config.bonusCeilingOrder || []).join(' › ')}`, source: config.bonusOrderSource === 'transaction' ? 'Payroll transaction · bonus order' : 'Bonus Configuration · oldest first' });
    else if (config.bonusHierarchy !== undefined) record({ code: 'BON-004', label: 'Bonus order', category: 'Bonus', evaluate: false, inputs: {}, detail: config.bonusHierarchy ? (Array.isArray(config.bonusOrder) ? `Bonuses use the threshold in the order set on this transaction (started from the ${config.bonusHierarchy} Bonus Hierarchy): ${(config.bonusCeilingOrder || []).join(' › ')}` : `Bonuses use the threshold in the order of the ${config.bonusHierarchy} Bonus Hierarchy`) : 'No Bonus Hierarchy in effect; bonuses use the threshold oldest first', source: config.bonusHierarchy ? `Bonus Hierarchy · ${config.bonusHierarchy}` : 'Bonus Hierarchy · none in effect' });
    let available = remainingCeiling;
    // The Bonus Threshold Order reference table decides which bonus uses the
    // non-taxable ceiling first; types it does not list keep their run order.
    const order = config.bonusCeilingOrder || [];
    const rank = type => (order.indexOf(type) + 1) || order.length + 1;
    const selected = [...(config.thirteenthMonth.bonusTypes || ['13th Month Pay'])].sort((left, right) => rank(left) - rank(right));
    const registerBonuses = ((context.registers?.bonuses) || [])
      .filter(row => String(row.employee || '').startsWith(employee.code) && selected.includes(row.name));

    // The Bonus Configuration of a bonus type: the one named like it, else the first active one of that Bonus Type.
    const bonusSetups = (context.serviceConfig?.bonuses || []).filter(row => (row.status || 'Active') === 'Active');
    const bonusSetupOf = type => bonusSetups.find(row => row.name === type) || bonusSetups.find(row => row.type === type) || null;
    selected.forEach(type => {
      let amount = 0;
      // A Bonus Configuration that binds its own formula owns the amount: it is
      // the more specific statement than either the standard 13th-month rule or
      // the figure the Bonus Management register carries.
      const boundBonus = resolveBound(type);
      if (config.thirteenthMonth.basis === 'Custom / uploaded value') {
        amount = number((override.bonuses || []).find(row => row.name === type)?.amount);
      } else if (boundBonus?.resolved) {
        amount = boundBonus.amount;
        record({
          code: boundBonus.code, label: type, category: 'Bonus', inputs: boundBonus.values,
          detail: `${type} computed from its bound formula · ${boundBonus.entries.map(entry => `${entry.token} ← ${entry.source}`).join('; ')}`,
          source: 'Services Information binding',
        });
      } else if (boundBonus && !boundBonus.resolved) {
        exceptions.push({ severity: 'Warning', message: `${type}: ${boundBonus.problem}` });
      } else if (type === '13th Month Pay') {
        const ytdBasic = number(employee.ytd?.basicEarnings) + basicPay;
        amount = record({ code: 'BON-002', category: 'Bonus', inputs: { basic_earnings_ytd: ytdBasic }, detail: 'Basic earnings year to date ÷ 12', source: 'Employee YTD payroll record' });
      } else {
        amount = number(registerBonuses.find(row => row.name === type)?.amount);
      }
      amount = roundTo(amount, rounding.bonuses);
      if (amount > 0) {
        const [kept] = adjustForRun([{ code: '', name: type, amount, source: 'Bonus' }], 'Bonus', 'amount');
        amount = kept ? kept.amount : 0;
      }
      if (amount <= 0) return;
      // Bonus Configuration decides how much of the remaining threshold this bonus may use: none for a Taxable
      // bonus; for a Non-taxable one, its Threshold Splitting — a percentage of what remains, or a peso amount
      // that never exceeds it (blank: all of what remains). The excess is paid as its Adjustment after Threshold.
      const setup = bonusSetupOf(type);
      const allowance = bonusAllowance(setup, available);
      const nonTaxable = roundTo(Math.min(amount, allowance.limit), rounding.bonuses);
      const taxable = roundTo(amount - nonTaxable, rounding.bonuses);
      available = round2(available - nonTaxable);
      if (allowance.detail) record({ code: 'BON-004', label: `${type} threshold split`, category: 'Bonus', amount: round2(allowance.limit), evaluate: false, inputs: { bonus_tax_ceiling: round2(available + nonTaxable) }, detail: allowance.detail, source: 'Bonus Configuration › Threshold Splitting' });
      const taxableAs = taxable > 0 && setup?.adjustmentAfterThreshold ? setup.adjustmentAfterThreshold : '';
      if (taxable > 0) {
        const why = allowance.taxableBonus ? `${type} is a Taxable bonus` : allowance.detail && allowance.limit < round2(available + nonTaxable) ? `${type} above its share of the threshold is taxable` : `${type} above the remaining ceiling is taxable`;
        record({ code: 'BON-003', category: 'Bonus', amount: taxable, evaluate: false, inputs: { other_bonus: amount, bonus_tax_ceiling: nonTaxable }, detail: `${why}${taxableAs ? `; paid as ${taxableAs}` : ''}`, source: allowance.detail ? 'Bonus Configuration' : 'Bonus Threshold reference table' });
        if (!allowance.taxableBonus) exceptions.push({ severity: 'Info', message: `${type} exceeded ${allowance.detail && allowance.limit < round2(available + nonTaxable) ? 'its share of the' : 'the remaining'} ₱${bonusCeiling.toLocaleString()} ceiling; ₱${taxable.toLocaleString()} is taxable${taxableAs ? ` and paid as ${taxableAs}` : ''}.` });
      }
      bonuses.push({ name: type, amount, nonTaxable, taxable, ...(taxableAs ? { taxableAs } : {}), ceilingBefore: round2(available + nonTaxable), boundCode: boundBonus?.code || '', boundVersion: boundBonus?.version || '', boundProblem: boundBonus && !boundBonus.resolved ? boundBonus.problem : '', source: config.thirteenthMonth.basis === 'Custom / uploaded value' ? 'Uploaded on the transaction' : 'Bonus Management' });
    });
  }

  /* 7 — gross pay --------------------------------------------------------- */
  const taxableEarnings = round2(sum(allEarnings.filter(item => classOf(item.classification).taxable), item => item.amount));
  const nonTaxableEarnings = round2(sum(allEarnings.filter(item => !classOf(item.classification).taxable), item => item.amount));
  const taxableBonus = round2(sum(bonuses, item => item.taxable));
  const nonTaxableBonus = round2(sum(bonuses, item => item.nonTaxable));
  let grossPay = record({
    code: 'PAY-001', category: 'Payroll Result',
    inputs: { basic_pay: basicPay, taxable_earnings: taxableEarnings, non_taxable_earnings: nonTaxableEarnings, other_bonus: round2(taxableBonus + nonTaxableBonus) },
    detail: 'Basic pay plus every earning and bonus classified on this line',
  });
  // Everything downstream of gross pay may be bound to it, so the runtime the
  // binding resolver reads catches up here rather than after the line is done.
  Object.assign(runtime, {
    basic_pay: basicPay,
    taxable_earnings: taxableEarnings,
    non_taxable_earnings: nonTaxableEarnings,
    other_bonus: round2(taxableBonus + nonTaxableBonus),
    gross_pay: grossPay,
  });

  /* 8 — statutory contributions ------------------------------------------ */
  const computeStatutory = override.computeAllowableDeduction ?? config.computeAllowableDeduction;
  const agencies = config.statutoryAgencies || { sss: true, philhealth: true, pagibig: true, sssWisp: true };
  const periodsPerMonth = PERIODS_PER_YEAR[transaction.paymentMode] / 12;
  const collectStatutory = config.statutorySchedule === STATUTORY_MAX_FIRST ? 1
    : config.statutorySchedule === 'Every payroll (split)' || !config.statutorySchedule
    ? 1 / periodsPerMonth
    : (config.statutorySchedule === 'First cutoff only' && transaction.frequency === 'First Half')
      || (config.statutorySchedule === 'Second cutoff only' && transaction.frequency !== 'First Half') ? 1 : 0;

  const statutoryBasis = pay.payType === 'Monthly' ? monthlyRate : round2(dailyRate * factorDays / 12);
  const onHoldWithoutContributions = eligibility.onHold && employee.continueStatutoryOnHold === 'No';
  const sss = computeStatutory && agencies.sss && pay.withSss === 'Yes' && !onHoldWithoutContributions
    ? sssContribution(schedules.sss, statutoryBasis) : { employee: 0, employer: 0, ec: 0, mpfEmployee: 0, mpfEmployer: 0, regularEmployee: 0, regularEmployer: 0, bracket: null };
  const philhealth = computeStatutory && agencies.philhealth && pay.withPhilhealth === 'Yes' && !onHoldWithoutContributions
    ? rateContribution(schedules.philhealth, statutoryBasis) : { employee: 0, employer: 0, bracket: null };
  const pagibig = computeStatutory && agencies.pagibig && pay.withHdmf === 'Yes' && !onHoldWithoutContributions
    ? rateContribution(schedules.pagibig, statutoryBasis) : { employee: 0, employer: 0, bracket: null };
  const tableCeiling = version => Math.max(0, ...((version?.rows || []).map(row => number(row.maximum)).filter(value => Number.isFinite(value) && value > 0 && value < 1e9)), ...((version?.rows || []).map(row => number(row.minimum))));
  shareStepValues({
    sss_ceiling: Math.max(0, ...((schedules.sss?.rows || []).map(row => number(row.totalMsc ?? row.mscRegular)))),
    sss_rate: sss.bracket && number(sss.bracket.totalMsc ?? sss.bracket.mscRegular) > 0 ? round2(sss.employee / number(sss.bracket.totalMsc ?? sss.bracket.mscRegular) * 10000) / 10000 : 0,
    philhealth_ceiling: tableCeiling(schedules.philhealth),
    hdmf_ceiling: tableCeiling(schedules.pagibig),
  });

  // The employee and employer shares are switched on separately: a run may
  // collect only the employee's share, or book only the employer's.
  const shares = config.statutoryShares || {};
  const eeOn = key => shares[key]?.employee !== false;
  const erOn = key => shares[key]?.employer !== false;
  const share = (value, on = true) => (on ? round2(number(value) * collectStatutory) : 0);
  const statutoryLine = {
    // SSS is the regular share plus the WISP / MPF share; each has its own EE and ER switch.
    sssEmployee: round2(share(sss.regularEmployee, eeOn('sss')) + (agencies.sssWisp === false ? 0 : share(sss.mpfEmployee, eeOn('sssWisp')))),
    sssEmployer: round2(share(sss.regularEmployer, erOn('sss')) + share(sss.ec, erOn('sss')) + share(sss.mpfEmployer, erOn('sssWisp'))),
    sssRegularEmployee: share(sss.regularEmployee, eeOn('sss')),
    sssMpfEmployee: agencies.sssWisp === false ? 0 : share(sss.mpfEmployee, eeOn('sssWisp')),
    sssMpfEmployer: share(sss.mpfEmployer, erOn('sssWisp')),
    ec: share(sss.ec, erOn('sss')),
    philhealthEmployee: share(philhealth.employee, eeOn('philhealth')),
    philhealthEmployer: share(philhealth.employer, erOn('philhealth')),
    hdmfEmployee: share(pagibig.employee, eeOn('pagibig')),
    hdmfEmployer: share(pagibig.employer, erOn('pagibig')),
  };
  // Contributions typed for this employee in the Employee Masterfile (Statutory Deductions and Shares, HDMF Contribution)
  // replace the table's for that agency. The run's switches and the employee's 201 setting still decide whether the agency is computed.
  const fromMasterfile = computeStatutory && !onHoldWithoutContributions ? masterfileContributions(employee, transaction, collectStatutory) : { amounts: {}, held: [], from: {} };
  const masterfileKeys = Object.keys(fromMasterfile.amounts).filter(key => {
    const agency = key.startsWith('sss') ? 'sss' : key.startsWith('philhealth') ? 'philhealth' : 'pagibig';
    const on = agency === 'sss' ? agencies.sss && pay.withSss === 'Yes' : agency === 'philhealth' ? agencies.philhealth && pay.withPhilhealth === 'Yes' : agencies.pagibig && pay.withHdmf === 'Yes';
    return on && (key.endsWith('Employee') ? eeOn(agency) : erOn(agency));
  });
  if (masterfileKeys.length) {
    masterfileKeys.forEach(key => { statutoryLine[key] = fromMasterfile.amounts[key]; });
    if (masterfileKeys.includes('sssEmployee')) statutoryLine.sssRegularEmployee = round2(Math.max(0, statutoryLine.sssEmployee - statutoryLine.sssMpfEmployee));
    record({ code: 'GOV-001', label: 'Contributions from the Employee Masterfile', category: 'Government', amount: round2(sum(masterfileKeys, key => statutoryLine[key])), evaluate: false, inputs: {}, detail: `Entered for this employee instead of the table: ${masterfileKeys.map(key => `${STATUTORY_OVERRIDE_LABELS[key]} ₱${statutoryLine[key].toLocaleString()} (${fromMasterfile.from[key]})`).join(', ')}`, source: 'Employee Masterfile › Payroll Items' });
    exceptions.push({ severity: 'Info', message: `Contributions entered in the Employee Masterfile were used instead of the table: ${masterfileKeys.map(key => STATUTORY_OVERRIDE_LABELS[key]).join(', ')}.` });
  }
  // Maximum first, balance next: the month's figure, less what earlier payrolls this month already
  // collected, held to what this employee can bear without dropping below the protected take-home pay.
  if (config.statutorySchedule === STATUTORY_MAX_FIRST) {
    const earlier = context.statutoryCollected?.[employee.employeeId] || null;
    if (earlier) STATUTORY_LINE_KEYS.forEach(key => { statutoryLine[key] = round2(Math.max(0, statutoryLine[key] - number(earlier[key]))); });
    const policy = takeHomePolicyForLine(context.policies?.takeHome || {}, config.takeHome || {}, override.takeHome || {}).policy;
    const protectedBase = policy.base === 'Basic Pay' ? basicPay
      : policy.base === 'Gross Pay less Reimbursements' ? round2(grossPay - sum(allEarnings.filter(item => classOf(item.classification).group === 'Receivables / Reimbursements'), item => item.amount))
      : grossPay;
    const minimum = policy.enabled === false ? 0
      : policy.thresholdType === 'Fixed Amount' ? number(policy.threshold) : round2(number(protectedBase) * number(policy.threshold) / 100);
    const taxed = config.computeTax !== false && pay.withWithholdingTax === 'Yes' && pay.mwe !== 'Yes';
    const estimatedTax = taxed ? graduatedTax(schedules.tax, round2(basicPay + taxableEarnings + taxableBonus), transaction.paymentMode).tax : 0;
    const headroom = Math.max(0, round2(grossPay - estimatedTax - minimum));
    const wanted = round2(statutoryLine.sssEmployee + statutoryLine.philhealthEmployee + statutoryLine.hdmfEmployee);
    if (wanted > headroom + 0.004) {
      const factor = wanted > 0 ? headroom / wanted : 0;
      STATUTORY_LINE_KEYS.forEach(key => { statutoryLine[key] = round2(statutoryLine[key] * factor); });
      statutoryLine.sssRegularEmployee = round2(Math.max(0, statutoryLine.sssEmployee - statutoryLine.sssMpfEmployee));
      exceptions.push({ severity: 'Info', message: `Employee contributions of ₱${wanted.toLocaleString()} were held to ₱${round2(wanted * factor).toLocaleString()} to keep take-home pay at or above ₱${minimum.toLocaleString()}; ₱${round2(wanted - wanted * factor).toLocaleString()} is left for the next payroll.` });
    }
    record({ code: 'GOV-001', label: 'Contributions: maximum first, balance next', category: 'Government', amount: round2(statutoryLine.sssEmployee + statutoryLine.philhealthEmployee + statutoryLine.hdmfEmployee), evaluate: false, inputs: {}, detail: `${earlier ? 'Month figure less what earlier payrolls collected' : 'First payroll of the month: month figure'}, held to the take-home headroom of ₱${headroom.toLocaleString()}`, source: 'Transaction configuration' });
  }
  // A Special transaction may carry typed contribution amounts for an employee, in place of
  // the computed ones. The line says so; the contribution tables are left alone.
  const statutoryOverride = transaction.payrollType === 'Special' ? (override.statutory || {}) : {};
  const overridden = Object.keys(STATUTORY_OVERRIDE_LABELS).filter(key => statutoryOverride[key] !== undefined && statutoryOverride[key] !== '' && Number.isFinite(Number(statutoryOverride[key])));
  if (overridden.length) {
    overridden.forEach(key => { statutoryLine[key] = round2(Math.max(0, Number(statutoryOverride[key]))); });
    if (overridden.includes('sssEmployee')) statutoryLine.sssRegularEmployee = round2(Math.max(0, statutoryLine.sssEmployee - statutoryLine.sssMpfEmployee));
    record({ code: 'GOV-001', label: 'Contributions entered on a special transaction', category: 'Government', amount: round2(sum(overridden, key => statutoryLine[key])), evaluate: false, inputs: {}, detail: `Entered instead of computed: ${overridden.map(key => `${STATUTORY_OVERRIDE_LABELS[key]} ₱${statutoryLine[key].toLocaleString()}`).join(', ')}`, source: 'Special transaction override' });
    exceptions.push({ severity: 'Info', message: `Contributions were entered on this special transaction instead of computed: ${overridden.map(key => STATUTORY_OVERRIDE_LABELS[key]).join(', ')}.` });
  }
  // Pag-IBIG above the mandatory share is a voluntary contribution the 201 file
  // carries; it is a company deduction, not a statutory one.
  const voluntaryHdmf = computeStatutory && pay.withHdmf === 'Yes'
    ? round2(Math.max(0, number(pay.hdmfEmployeeContribution) - pagibig.employee) * collectStatutory) : 0;

  if (statutoryLine.sssEmployee) record({ code: 'GOV-001', category: 'Government', amount: statutoryLine.sssEmployee, evaluate: false, inputs: { monthly_basic: statutoryBasis, sss_msc: number(sss.bracket?.totalMsc ?? sss.bracket?.mscRegular), sss_ceiling: Math.max(0, ...((schedules.sss?.rows || []).map(row => number(row.totalMsc ?? row.mscRegular)))), sss_rate: number(sss.bracket?.totalMsc ?? sss.bracket?.mscRegular) > 0 ? round2(sss.employee / number(sss.bracket.totalMsc ?? sss.bracket.mscRegular) * 10000) / 10000 : 0 }, detail: `SSS uses the contribution bracket, not the formula: MSC ₱${(sss.bracket?.totalMsc ?? 0).toLocaleString()} (regular ₱${number(sss.bracket?.mscRegular).toLocaleString()} + MPF ₱${Math.max(0, number(sss.bracket?.totalMsc) - number(sss.bracket?.mscRegular)).toLocaleString()}) → EE ₱${sss.employee} monthly${collectStatutory < 1 ? `, ${Math.round(collectStatutory * 100)}% collected this cutoff` : ''}`, source: 'SSS contribution table' });
  if (statutoryLine.philhealthEmployee) record({ code: 'GOV-002', category: 'Government', amount: statutoryLine.philhealthEmployee, evaluate: false, inputs: { monthly_basic: statutoryBasis, philhealth_ceiling: tableCeiling(schedules.philhealth), philhealth_rate: number(philhealth.bracket?.eeRate) / 100 }, detail: `Premium ${philhealth.bracket?.unit === 'Percentage (%)' ? `${philhealth.bracket.eeRate}% of ₱${statutoryBasis.toLocaleString()}` : 'at the bracket amount'} → EE ₱${philhealth.employee} monthly`, source: 'PhilHealth contribution table' });
  if (statutoryLine.hdmfEmployee) record({ code: 'GOV-003', category: 'Government', amount: statutoryLine.hdmfEmployee, evaluate: false, inputs: { monthly_basic: statutoryBasis, hdmf_ceiling: tableCeiling(schedules.pagibig), hdmf_rate: number(pagibig.bracket?.eeRate) > 0 ? number(pagibig.bracket.eeRate) / 100 : (Math.min(statutoryBasis, tableCeiling(schedules.pagibig) || statutoryBasis) > 0 ? round2(pagibig.employee / Math.min(statutoryBasis, tableCeiling(schedules.pagibig) || statutoryBasis) * 10000) / 10000 : 0) }, detail: `EE ₱${pagibig.employee} monthly on compensation capped by the active table`, source: 'Pag-IBIG contribution table' });
  if (!computeStatutory) record({ code: 'GOV-001', label: 'Allowable deductions not computed', category: 'Government', amount: 0, evaluate: false, inputs: {}, detail: 'Compute Allowable Deduction is off for this run', source: 'Transaction configuration' });
  if (computeStatutory && pay.withHdmf === 'No') exceptions.push({ severity: 'Info', message: pay.hdmfHeld ? `Pag-IBIG is on hold from ${pay.hdmfHeld} in the Employee Masterfile (HDMF Contribution), so no HDMF contribution was computed.` : 'Pag-IBIG is switched off in this employee\'s 201 file, so no HDMF contribution was computed.' });

  const statutoryEmployee = round2(statutoryLine.sssEmployee + statutoryLine.philhealthEmployee + statutoryLine.hdmfEmployee);
  const statutoryEmployer = round2(statutoryLine.sssEmployer + statutoryLine.philhealthEmployer + statutoryLine.hdmfEmployer);

  /* 9 — taxable income and withholding tax -------------------------------- */
  // Absences, tardiness, undertime and leave without pay are unearned basic pay, so they come off the taxable
  // compensation before tax (agreed 9 Jul 2026), while still being collected as their own deduction lines.
  // The amounts after any change made on this transaction, used both here and when they are collected.
  const attendanceForRun = adjustForRun(attendanceItems, 'Deduction', 'due');
  const attendanceDeduction = round2(sum(attendanceForRun, item => number(item.due)));
  const taxableGross = round2(Math.max(0, basicPay - attendanceDeduction) + taxableEarnings + taxableBonus);
  let taxableIncome = 0;
  let withholdingTax = 0;
  let taxBasis = 'Not computed';
  let taxAtc = '';
  let taxRate = null;
  let taxTableUsed = null;
  const computeTax = config.computeTax !== false;
  const exemptFromTax = pay.withWithholdingTax !== 'Yes' || pay.mwe === 'Yes';

  if (!computeTax) {
    record({ code: 'TAX-002', label: 'Withholding tax not computed', category: 'Tax', amount: 0, evaluate: false, inputs: {}, detail: 'Compute Tax is off for this run', source: 'Transaction configuration' });
  } else if (exemptFromTax) {
    taxBasis = pay.mwe === 'Yes' ? 'Minimum wage earner — statutory exemption' : 'Withholding tax switched off in the 201 file';
    record({ code: 'TAX-002', label: 'Withholding tax exempt', category: 'Tax', amount: 0, evaluate: false, inputs: {}, detail: taxBasis, source: 'Employee Masterfile' });
  } else {
    taxableIncome = record({
      code: 'TAX-001', category: 'Tax',
      inputs: { gross_pay: round2(taxableGross + nonTaxableEarnings + nonTaxableBonus), non_taxable_earnings: round2(nonTaxableEarnings + nonTaxableBonus), statutory_deductions: statutoryEmployee },
      detail: attendanceDeduction ? `Taxable gross (after ₱${attendanceDeduction.toLocaleString()} absences, tardiness and undertime) less non-taxable earnings and the employee statutory share` : 'Taxable gross less non-taxable earnings and the employee statutory share',
    });
    // Annex C 3.i-j (16 Dec 2026): Tax Formula Type Custom Forecast Formula. The chosen formula works out the employee's
    // projected taxable income for the year; the BIR annual tax table still works out the tax on it, less what was
    // withheld, spread over this and the payrolls left in the payroll calendar year. If it cannot compute, the
    // government table is used and a Warning says so.
    const forecastPlan = (config.taxFormulaType === 'Custom Forecast Formula' && !eligibility.finalPay && !config.annualizeTax && !['Direct', 'Expanded', 'Final'].includes(pay.taxType))
      ? customForecastFor({ code: config.forecastFormula, library, context, employee, transaction, steps, taxableIncome, runtime: { ...shared, ...(liveRuntime || {}) } })
      : null;
    if (forecastPlan && !forecastPlan.ok) exceptions.push({ severity: 'Warning', message: `The custom forecast formula ${config.forecastFormula || ''} could not be used (${forecastPlan.reason}). The government tax table was used.` });
    if (pay.taxType === 'Direct') {
      // A flat percentage the employee's own record names, on the period's taxable income.
      const rate = Math.max(0, number(pay.directTaxRate)) / 100;
      taxRate = rate;
      withholdingTax = round2(taxableIncome * rate);
      taxBasis = `Direct ${round2(rate * 100)}% (employee tax type)`;
      record({ code: 'TAX-002', label: 'Direct withholding tax', category: 'Tax', amount: withholdingTax, evaluate: false, inputs: { taxable_income: taxableIncome, tax_rate: rate }, detail: `${round2(rate * 100)}% of ₱${taxableIncome.toLocaleString()}`, source: 'Employee tax type' });
      if (!rate) exceptions.push({ severity: 'Warning', message: 'The employee tax type is Direct but no direct tax rate is on the 201 file, so no tax was withheld.' });
    } else if (forecastPlan?.ok) {
      const previous = employee.previousEmployer || {};
      const { projected, periodsLeft, formula } = forecastPlan;
      shareStepValues({ forecasted_annual_income: projected });
      const due = graduatedTax(schedules.annualTax, projected, 'Annual').tax;
      const alreadyWithheld = round2(number(employee.ytd?.taxWithheld) + number(previous.taxWithheld));
      taxTableUsed = schedules.annualTax;
      withholdingTax = round2(Math.max(0, due - alreadyWithheld) / periodsLeft);
      taxBasis = `Custom forecast formula ${formula.code} (projected year, BIR annual table, spread over the payrolls left)`;
      record({
        code: 'TAX-002', label: 'Withholding tax (custom forecast formula)', category: 'Tax', amount: withholdingTax, evaluate: false,
        inputs: { ...forecastPlan.inputs, forecasted_annual_income: projected, withholding_tax: alreadyWithheld, tax_schedule_periods: periodsLeft },
        detail: `${formula.code} ${formula.name}: projected taxable ₱${projected.toLocaleString()} → annual tax ₱${due.toLocaleString()} less ₱${alreadyWithheld.toLocaleString()} withheld, over ${periodsLeft} ${periodsLeft === 1 ? 'payroll' : 'payrolls'}`,
        source: 'BIR annual tax table', forecastFormula: formula.code, forecastVersion: formula.version || '', expression: formula.expression,
      });
    } else if (pay.taxType === 'Annualized' && !eligibility.finalPay && !config.annualizeTax) {
      // Project the year from what has been earned and withheld plus this period's income for
      // every period left, take the annual table's tax, and spread what remains over those periods.
      const previous = employee.previousEmployer || {};
      const perYear = PERIODS_PER_YEAR[transaction.paymentMode] || 24;
      const periodsLeft = Math.max(1, perYear - periodNumberOf(transaction) + 1);
      const projected = round2(number(employee.ytd?.taxableEarnings) + number(previous.grossTaxableIncome) + taxableIncome * periodsLeft);
      // 11 Dec 2026: the projected year is the Forecasted annual income a bound TAX-009/TAX-010 reads (it was shared only at year end).
      shareStepValues({ forecasted_annual_income: projected });
      const due = graduatedTax(schedules.annualTax, projected, 'Annual').tax;
      const alreadyWithheld = round2(number(employee.ytd?.taxWithheld) + number(previous.taxWithheld));
      taxTableUsed = schedules.annualTax;
      withholdingTax = round2(Math.max(0, due - alreadyWithheld) / periodsLeft);
      taxBasis = 'Annualized (projected year, spread over the periods left)';
      record({
        code: 'TAX-008', category: 'Tax', amount: withholdingTax, evaluate: false,
        inputs: { basic_earnings_ytd: number(employee.ytd?.taxableEarnings), taxable_earnings: taxableIncome, previous_employer_taxable: number(previous.grossTaxableIncome), withholding_tax: alreadyWithheld },
        detail: `Projected taxable ₱${projected.toLocaleString()} → annual tax ₱${due.toLocaleString()} less ₱${alreadyWithheld.toLocaleString()} withheld, over ${periodsLeft} ${periodsLeft === 1 ? 'period' : 'periods'}`,
        source: 'BIR annual tax table',
      });
    } else if (['Expanded', 'Final'].includes(pay.taxType)) {
      // Income that is not compensation — a consultant's fees, or income
      // subject to final tax — is withheld at a flat rate on the taxable
      // amount, never through the compensation table. The employee's tax
      // information names the BIR ATC; the rate is that ATC's row in the
      // effective expanded or final tax table.
      const expanded = pay.taxType === 'Expanded';
      const atc = pay.atc || (expanded ? 'WI010' : 'WI360');
      const tableRow = ((expanded ? schedules.expandedTax : schedules.finalTax)?.rows || []).find(row => row.atcCode === atc);
      taxTableUsed = expanded ? schedules.expandedTax : schedules.finalTax;
      const rate = tableRow ? number(tableRow.excessRate) / 100 : number(expanded ? pay.ewtRate : pay.finalTaxRate);
      if (!tableRow) exceptions.push({ severity: 'Warning', message: `ATC ${atc} is not in the effective ${expanded ? 'expanded' : 'final'} tax table; the rate on the employee record was used.` });
      taxAtc = atc;
      taxRate = rate;
      withholdingTax = round2(taxableIncome * rate);
      taxBasis = `${expanded ? 'Expanded withholding' : 'Final tax'} ${round2(rate * 100)}% (${atc})`;
      record({
        // Final tax and expanded withholding are their own formulas in the library (TAX-005, TAX-006), not graduated withholding (TAX-002).
        code: expanded ? 'TAX-006' : 'TAX-005', label: expanded ? 'Expanded withholding tax' : 'Final withholding tax', category: 'Tax', amount: withholdingTax, evaluate: false,
        inputs: { taxable_income: taxableIncome, tax_rate: rate, ...(expanded ? { ewt_rate: rate } : {}) },
        detail: `${round2(rate * 100)}% of ₱${taxableIncome.toLocaleString()} under ATC ${atc}`,
        source: 'Employee tax information',
      });
    } else if (eligibility.finalPay || config.annualizeTax) {
      // Final pay annualises, and so does a year-end adjustment run: the year's taxable income, including previous
      // employer data, against the annual table, less what was already withheld.
      const previous = employee.previousEmployer || {};
      const annualTaxable = round2(number(employee.ytd?.taxableEarnings) + taxableIncome + number(previous.grossTaxableIncome));
      shareStepValues({ forecasted_annual_income: annualTaxable });
      const due = graduatedTax(schedules.annualTax, annualTaxable, 'Annual').tax;
      taxTableUsed = schedules.annualTax;
      const alreadyWithheld = round2(number(employee.ytd?.taxWithheld) + number(previous.taxWithheld));
      withholdingTax = round2(Math.max(0, due - alreadyWithheld));
      taxBasis = eligibility.finalPay ? 'Annualised (BIR annual table) — final pay' : 'Annualised (BIR annual table) — year-end adjustment';
      record({
        code: 'TAX-008', category: 'Tax', amount: withholdingTax, evaluate: false,
        inputs: { basic_earnings_ytd: number(employee.ytd?.taxableEarnings), taxable_earnings: taxableIncome, previous_employer_taxable: number(previous.grossTaxableIncome), withholding_tax: alreadyWithheld },
        detail: `Annual tax due ₱${due.toLocaleString()} on ₱${annualTaxable.toLocaleString()} less ₱${alreadyWithheld.toLocaleString()} already withheld`,
        source: 'BIR annual tax table',
      });
      if (due < alreadyWithheld) exceptions.push({ severity: 'Info', message: `Over-withholding of ₱${round2(alreadyWithheld - due).toLocaleString()} — a tax refund is due on this ${eligibility.finalPay ? 'final pay' : 'year-end adjustment'}.` });
    } else {
      const result = graduatedTax(schedules.tax, taxableIncome, transaction.paymentMode);
      taxTableUsed = schedules.tax;
      withholdingTax = result.tax;
      taxBasis = `${transaction.paymentMode} compensation table`;
      record({
        code: 'TAX-002', category: 'Tax', amount: withholdingTax, evaluate: false,
        inputs: { taxable_income: taxableIncome, tax_rate: number(result.bracket?.excessRate) / 100, tax_offset: number(result.bracket?.fixedTax) },
        detail: result.bracket ? `Bracket ₱${result.bracket.minimum.toLocaleString()}–${Number.isFinite(result.bracket.maximum) ? `₱${result.bracket.maximum.toLocaleString()}` : 'and above'}: ₱${result.bracket.fixedTax.toLocaleString()} + ${result.bracket.excessRate}% of the excess` : 'Below the first taxable bracket',
        source: 'BIR compensation tax table',
      });
    }
  }

  if ((context.earlierUnposted || []).length && config.ytd?.includePosted !== false) {
    exceptions.push({ severity: 'Info', message: `Year-to-date excludes ${context.earlierUnposted.join(', ')} (earlier ${transaction.paymentMode} period, not yet posted). Recalculate after it posts.` });
  }

  /* 10 — gross up ---------------------------------------------------------
     When the company has a Gross Up policy it decides who is grossed up, by which method, what is
     guaranteed and who bears the tax. Without one, the original rule applies: the employer absorbs the
     compensation tax on the line. */
  let grossUp = null;
  const guPolicy = context.policies?.grossUp ? normalizeGrossUpPolicy(context.policies.grossUp) : null;
  const grossUpWanted = (config.grossUpAll || pay.grossUp === 'Yes') && computeTax && !exemptFromTax && taxableIncome > 0;
  const periodicCompensation = /compensation table$/.test(taxBasis);
  if (guPolicy && grossUpWanted) {
    const policyScope = describeScope(guPolicy.assignment);
    const specific = guPolicy.targetType === 'Specific earning or allowance';
    const flat = guPolicy.method === 'Final Tax' || guPolicy.method === 'Expanded Tax';
    const annualized = guPolicy.method === 'Annualized Compensation';
    // The earnings an Earning Configuration marks "Gross up this earning".
    const marked = allEarnings.filter(item => number(item.amount) > 0 && resolveScope(item.code, item.name)?.grossUp === 'Yes');
    const markedTaxable = round2(sum(marked.filter(item => classOf(item.classification).taxable), item => item.amount));
    const markedTotal = round2(sum(marked, item => item.amount));
    const rate = flat ? approvedRate(guPolicy.method, guPolicy.incomeType, guPolicy.flatRate) : null;
    const target = flat ? (markedTotal > 0 ? markedTotal : taxableIncome) : specific ? markedTaxable : taxableIncome;
    let skipped = '';
    if (guPolicy.enabled === false) skipped = 'The Gross Up policy is switched off, so this line was not grossed up.';
    else if (!coversEmployee(guPolicy.assignment, employee)) skipped = `The Gross Up policy covers ${policyScope.toLowerCase()}, so this line was not grossed up.`;
    else if (!periodicCompensation && !(annualized && /Annualised/.test(taxBasis))) skipped = `Gross up covers periodic compensation tax only, so this line (${taxBasis}) was not grossed up.`;
    else if (specific && !(target > 0)) skipped = 'No taxable earning on this line is marked "Gross up this earning" in Earning Configuration, so nothing was grossed up.';
    else if (flat && rate === null) skipped = `The Gross Up policy has no approved ${guPolicy.method.toLowerCase()} rate for its income type, so this line was not grossed up.`;
    else if (annualized && !schedules.annualTax) skipped = 'There is no annual tax table in force, so an annualized gross up could not be computed.';
    if (skipped) exceptions.push({ severity: 'Info', message: skipped });
    else {
      const tableTax = amount => graduatedTax(schedules.tax, Math.max(0, amount), transaction.paymentMode).tax;
      const previousEmployer = employee.previousEmployer || {};
      const priorTaxable = number(employee.ytd?.taxableEarnings) + number(previousEmployer.grossTaxableIncome);
      const withheldToDate = round2(number(employee.ytd?.taxWithheld) + number(previousEmployer.taxWithheld));
      const annualDue = amount => graduatedTax(schedules.annualTax, Math.max(0, priorTaxable + amount), 'Annual').tax;
      // Income that stays on the compensation table while the target is grossed up.
      const baseOther = specific && !flat ? round2(Math.max(0, taxableIncome - target)) : 0;
      const taxOf = flat ? (value => value * rate / 100)
        : annualized ? (specific ? (value => annualDue(baseOther + value) - annualDue(baseOther)) : (value => annualDue(value) - withheldToDate))
          : (value => tableTax(baseOther + value) - tableTax(baseOther));
      const share = guPolicy.employerSharePercent / 100;
      // The tax is split in whole centavos, so the employer and employee shares always add up to it.
      const taxAt = value => round2(Math.max(0, taxOf(value)));
      const employeeShareOf = amount => round2(amount - round2(amount * share));
      const solved = solveGross({
        target, start: target, tolerance: guPolicy.tolerance, maxIterations: guPolicy.maxIterations,
        describe: value => ({ tax: taxAt(value), taxable: value, bracket: null }),
        netOf: (value, info) => value - employeeShareOf(info.tax),
      });
      const unit = guPolicy.roundingMode === 'Round to peso' ? 1 : 0.01;
      const netAt = value => value - employeeShareOf(taxAt(value));
      const gross = settleGross({ gross: unit === 1 ? Math.round(solved.gross) : round2(solved.gross), target, netAt, unit });
      const tax = taxAt(gross);
      const employerTax = round2(tax * share);
      const employeeTax = round2(tax - employerTax);
      const uplift = round2(Math.max(0, gross - target));
      const inCompensation = flat ? (markedTotal > 0 ? markedTaxable : taxableIncome) : 0;
      if (flat) {
        const rest = round2(Math.max(0, taxableIncome - inCompensation));
        withholdingTax = round2(tableTax(rest) + employeeTax);
        taxableIncome = rest;
      } else if (annualized) {
        withholdingTax = round2(Math.max(0, (specific ? tableTax(baseOther) : 0) + employeeTax));
        taxableIncome = round2(taxableIncome + uplift);
        taxBasis = 'Annualised (BIR annual table) — gross up';
      } else {
        withholdingTax = round2(Math.max(0, tableTax(taxableIncome + uplift) - employerTax));
        taxableIncome = round2(taxableIncome + uplift);
      }
      if (uplift > 0) {
        // The grossed-up part is paid to the employee, so it is part of this line's gross pay.
        grossPay = round2(grossPay + uplift);
        allEarnings.push({ code: 'GUP-001', name: 'Gross-up allowance', classification: 'Taxable Allowance', amount: uplift, source: 'Gross Up policy' });
        runtime.gross_pay = grossPay;
      }
      const names = marked.map(item => item.name).join(', ');
      grossUp = {
        grossedUp: gross, employerTax, employeeTax, uplift, target,
        method: guPolicy.method, targetType: guPolicy.targetType, targetEarning: specific ? names : '',
        employerSharePercent: guPolicy.employerSharePercent, rate, converged: solved.converged, iterations: solved.iterations.length,
      };
      record({
        code: 'GUP-001', category: 'Tax', amount: gross, evaluate: false,
        inputs: { target_net_pay: target, employer_share_percent: guPolicy.employerSharePercent },
        detail: `${guPolicy.method}${flat ? ` at ${rate}%` : ''}, ${specific ? `grossing up ${names || 'the marked earning'}` : 'total net pay'}: solved in ${solved.iterations.length} ${solved.iterations.length === 1 ? 'step' : 'steps'}; the employer absorbs ₱${employerTax.toLocaleString()} and the employee bears ₱${employeeTax.toLocaleString()} of the ₱${round2(tax).toLocaleString()} tax`,
        source: 'Gross-Up policy engine',
      });
      if (!solved.converged) exceptions.push({ severity: 'Warning', message: `Gross up did not converge within ${guPolicy.maxIterations} iterations; the last gross of ₱${gross.toLocaleString()} was used.` });
    }
  } else if (!guPolicy && grossUpWanted && !periodicCompensation) {
    exceptions.push({ severity: 'Info', message: `Gross up covers periodic compensation tax only, so this line (${taxBasis}) was not grossed up.` });
  } else if (!guPolicy && grossUpWanted) {
    // Back-solve the gross that leaves the employee whole after tax, iterating
    // against the same table rather than the flat-rate shortcut.
    let candidate = taxableIncome;
    const target = taxableIncome;
    for (let iteration = 0; iteration < 25; iteration += 1) {
      const tax = graduatedTax(schedules.tax, candidate, transaction.paymentMode).tax;
      const net = candidate - tax;
      if (Math.abs(net - target) < 0.01) break;
      candidate = round2(candidate + (target - net));
    }
    const tax = graduatedTax(schedules.tax, candidate, transaction.paymentMode).tax;
    grossUp = { grossedUp: round2(candidate), employerTax: round2(tax), uplift: round2(candidate - taxableIncome) };
    record({ code: 'GUP-001', category: 'Tax', amount: grossUp.grossedUp, evaluate: false, inputs: { target_net_pay: target }, detail: `Iterated against the ${transaction.paymentMode} table until net equalled the target; the employer absorbs ₱${grossUp.employerTax.toLocaleString()}`, source: 'Gross-Up policy engine' });
    withholdingTax = 0;
  }

  if (Number.isFinite(Number(override.withholdingTax)) && override.withholdingTax !== '' && override.withholdingTax !== null) {
    withholdingTax = round2(Math.max(0, Number(override.withholdingTax)));
    taxBasis = 'Manual override transaction';
    record({
      code: 'TAX-002', label: 'Withholding tax override', category: 'Tax', amount: withholdingTax, evaluate: false,
      inputs: { withholding_tax_override: withholdingTax },
      detail: 'Authorized amount entered on an Override payroll transaction',
      source: 'Payroll transaction override',
    });
  }

  /* 11 — deductions and loans --------------------------------------------- */
  // Statutory and tax are settled, so a deduction bound to any of them now
  // resolves the figures this line reached rather than the zeros it started at.
  Object.assign(runtime, {
    statutory_deductions: statutoryEmployee,
    taxable_income: taxableIncome,
    withholding_tax: withholdingTax,
  });
  const collections = withinScope(collectionItemsFor({
    salary,
    loanSchedules: (context.loanSchedules || []).filter(row => row.employeeId === employee.employeeId),
    registerDeductions: (context.registers?.deductions) || [],
    manual: [...(override.deductions || []), ...corrections.deductions],
    transaction, employee, hierarchy: context.hierarchy || [], staggeredRequests: context.staggeredRequests || [],
    resolveBound, rounding, companyLoans: context.serviceConfig?.loans || [],
  }), resolveScope, employee, outOfScope);
  collections.forEach(item => recordBinding(item, 'Deductions'));
  collections.filter(item => item.authorised === false).forEach(item => {
    exceptions.push({ severity: 'Warning', message: `${item.name} has no acknowledged authority to deduct; it is held out of this run.` });
  });
  // A binding that could not resolve has already raised its exception; keeping
  // a zero-value row in the collection list would only clutter the payslip.
  const collectible = [
    ...adjustForRun(collections.filter(item => item.authorised !== false && item.due > 0 && item.group === 'Loan'), 'Loan', 'due'),
    ...adjustForRun(collections.filter(item => item.authorised !== false && item.due > 0 && item.group !== 'Loan'), 'Deduction', 'due'),
    ...attendanceForRun,
  ].filter(item => number(item.due) > 0).sort((left, right) => left.rank - right.rank);
  payItemAdjustments.forEach(change => exceptions.push({
    severity: 'Info',
    message: change.excluded
      ? `${change.name} (₱${change.computed.toLocaleString()}) is left out of this run${change.scope === 'run' ? ' for every employee' : ''}${change.reason ? ` — ${change.reason}` : ''}.${['Deduction', 'Loan'].includes(change.group) ? ' Its balance carries to the next run.' : ''}`
      : `${change.name} is ₱${change.amount.toLocaleString()} this run instead of ₱${change.computed.toLocaleString()}${change.capped ? ' (capped at the balance outstanding)' : ''}${change.reason ? ` — ${change.reason}` : ''}.`,
  }));
  if (voluntaryHdmf > 0) {
    collectible.push({ code: 'HDMF-VOL', name: 'Pag-IBIG voluntary contribution', group: 'Deduction', kind: 'Company', due: voluntaryHdmf, outstanding: voluntaryHdmf, rank: 50, canAdjust: false, source: 'Employee Masterfile' });
  }

  // Provident and pension funds: the employee share is a deduction, the
  // employer share an accrual that does not touch net pay.
  const funds = (config.funds || [])
    .filter(fund => (pay.funds || []).includes(fund.code))
    .map(fund => {
      const basis = fund.basis === 'Gross Pay' ? grossPay : basicPay;
      return { code: fund.code, name: fund.name, fundType: fund.fundType, basis: fund.basis || 'Basic Pay', basisAmount: round2(basis), employeeRate: number(fund.employeeRate), employerRate: number(fund.employerRate), employee: round2(basis * number(fund.employeeRate) / 100), employer: round2(basis * number(fund.employerRate) / 100) };
    });
  // The trace prints the library formula for the fund type (BEN-002 provident, BEN-003 pension) for reference only:
  // the amounts come from the fund's own basis and employee and employer rates in Payroll Controls (3 Dec 2026).
  const FUND_FORMULA = { 'Provident Fund': ['BEN-002', 'provident_rate'], 'Pension Fund': ['BEN-003', 'pension_rate'] };
  funds.filter(fund => fund.employee > 0 || fund.employer > 0).forEach(fund => {
    const [formulaCode, rateField] = FUND_FORMULA[fund.fundType] || [fund.code, 'fund_rate'];
    if (fund.employee > 0) collectible.push({ code: fund.code, name: `${fund.name} (employee share)`, group: 'Deduction', kind: 'Fund', due: fund.employee, outstanding: fund.employee, rank: 45, canAdjust: false, source: 'Payroll Controls' });
    record({
      code: formulaCode, label: `${fund.code} ${fund.name} — employee ${fund.employeeRate}%, employer ${fund.employerRate}%`, category: 'Deductions', amount: fund.employee, evaluate: false,
      inputs: { fund_basis: fund.basisAmount, [rateField]: round2(fund.employeeRate / 100 * 10000) / 10000, employer_rate: round2(fund.employerRate / 100 * 10000) / 10000 },
      detail: `${fund.employee > 0 ? `${fund.employeeRate}% of ${fund.basis} withheld` : 'No employee share'}; employer accrues ₱${fund.employer.toLocaleString()} (${fund.employerRate}%). Payroll uses the fund's basis and rates; ${formulaCode} is shown for reference.`,
      source: 'Payroll Controls',
    });
  });

  /* 12 — take-home pay policy --------------------------------------------- */
  const takeHomeChoice = takeHomePolicyForLine(context.policies?.takeHome || {}, config.takeHome || {}, override.takeHome || {});
  const takeHomePolicy = takeHomeChoice.policy;
  if (takeHomeChoice.override) {
    exceptions.push({
      severity: 'Info',
      message: takeHomeChoice.override.mode === 'off'
        ? `Take-home pay protection is not applied ${takeHomeChoice.override.scope === 'run' ? 'on this run' : 'for this employee on this run'}${takeHomeChoice.override.reason ? ` — ${takeHomeChoice.override.reason}` : ''}.`
        : `Protected minimum take-home pay is ₱${takeHomeChoice.override.minimum.toLocaleString()} for this run instead of the policy's${takeHomeChoice.override.reason ? ` — ${takeHomeChoice.override.reason}` : ''}.`,
    });
  }
  // Forecast tax: an amount the company withholds in advance on top of the computed tax — for
  // example when the employee had a previous employer. It is switched on for the run and typed
  // per employee (or uploaded). An annualizing line already settles the whole year's tax, so a
  // forecast there would be withheld twice and is ignored.
  let taxForecast = 0;
  if (config.taxForecast?.enabled && computeTax && !exemptFromTax) {
    const requested = Math.max(0, number(override.taxForecast));
    if (requested > 0 && grossUp) {
      exceptions.push({ severity: 'Info', message: `Forecast tax of ₱${requested.toLocaleString()} was not withheld: this line is grossed up, so the employer carries the tax.` });
    } else if (requested > 0 && (eligibility.finalPay || config.annualizeTax)) {
      exceptions.push({ severity: 'Info', message: `Forecast tax of ₱${requested.toLocaleString()} was not withheld: this line annualizes the year's tax, which already settles it.` });
    } else if (requested > 0) {
      taxForecast = round2(requested);
      record({ code: 'TAX-002', label: 'Forecast tax withheld in advance', category: 'Tax', amount: taxForecast, evaluate: false, inputs: { withholding_tax: withholdingTax }, detail: `₱${taxForecast.toLocaleString()} withheld in advance on top of the computed ₱${withholdingTax.toLocaleString()}`, source: override.batchFields?.taxForecast || 'Entered on the transaction' });
    }
  }
  const taxHeld = round2(withholdingTax + taxForecast);

  const protectedBase = takeHomePolicy.base === 'Basic Pay' ? basicPay
    : takeHomePolicy.base === 'Gross Pay less Reimbursements' ? round2(grossPay - sum(allEarnings.filter(item => classOf(item.classification).group === 'Receivables / Reimbursements'), item => item.amount))
    : grossPay;
  const applied = applyTakeHomePolicy({
    policy: takeHomePolicy,
    items: collectible,
    gross: round2(grossPay - taxHeld),
    statutory: statutoryEmployee,
    protectedBase,
  });
  record({ code: 'THP-001', category: 'Take-Home Pay', amount: applied.protectedMinimum, evaluate: false, inputs: { take_home_base: protectedBase, minimum_take_home_rate: number(takeHomePolicy.threshold) / 100 }, detail: `${takeHomePolicy.thresholdType === 'Fixed Amount' ? 'Fixed' : `${takeHomePolicy.threshold}% of ${takeHomePolicy.base || 'Gross Pay'}`} protected minimum net`, source: 'Take-Home Pay policy engine' });
  if (applied.deferred > 0) {
    record({ code: 'THP-002', category: 'Take-Home Pay', amount: applied.deferred, evaluate: false, inputs: { gross_pay: grossPay, statutory_deductions: statutoryEmployee, take_home_base: protectedBase }, detail: 'Controllable deductions deferred so net pay clears the protected minimum', source: 'Take-Home Pay policy engine' });
    exceptions.push({ severity: 'Info', message: `₱${applied.deferred.toLocaleString()} of deductions was deferred to protect the minimum take-home pay.` });
  }
  // Deferral tracking: how many times each item has now been deferred, when
  // last, and the due date it first missed.
  const period = `${toIsoDate(transaction.periodStart)} to ${toIsoDate(transaction.periodEnd)}`;
  applied.items = applied.items.map(item => {
    const history = context.deferralHistory?.[`${employee.employeeId}|${item.code || item.name}`];
    if (!history && !(item.deferred > 0)) return item;
    const deferredNow = item.deferred > 0;
    const timesDeferred = (history?.times || 0) + (deferredNow ? 1 : 0);
    if (deferredNow && timesDeferred >= 3) exceptions.push({ severity: 'Warning', message: `${item.name} has now been deferred ${timesDeferred} times (first due ${history?.originalDueDate || toIsoDate(transaction.payoutDate)}).` });
    return {
      ...item, timesDeferred,
      deferredBefore: history?.total || 0,
      lastDeferredPeriod: deferredNow ? period : history?.lastPeriod || '',
      originalDueDate: history?.originalDueDate || (deferredNow ? toIsoDate(transaction.payoutDate) : ''),
    };
  });
  if (applied.exception) exceptions.push({ severity: 'Warning', message: `Net pay of ₱${applied.netPay.toLocaleString()} is below the protected minimum of ₱${applied.protectedMinimum.toLocaleString()}.` });

  /* 13 — net pay and bank splits ------------------------------------------ */
  const totalDeductions = round2(statutoryEmployee + taxHeld + applied.deducted);
  const netPay = record({
    code: 'PAY-002', category: 'Payroll Result',
    inputs: {
      gross_pay: grossPay, withholding_tax: taxHeld, statutory_deductions: statutoryEmployee,
      other_deductions: round2(sum(applied.items.filter(item => item.group !== 'Loan'), item => item.deducted)),
      loan_amortizations: round2(sum(applied.items.filter(item => item.group === 'Loan'), item => item.deducted)),
    },
    detail: 'Gross pay less tax, statutory contributions, deductions and loan amortisations',
  });

  // With pay in more than one currency, the bank percentages split the PHP
  // part, and each foreign amount is credited in full to the primary account.
  const currencyPayouts = foreignPay.lines.length ? payoutsByCurrency(netPay, foreignPay.lines, attendance.hoursWorked) : null;
  const phpPayout = currencyPayouts ? currencyPayouts[0].amount : netPay;
  const banks = employee.banks || [];
  const bankSplits = banks.map(account => ({
    bankName: account.bankName, accountNumber: account.accountNumber,
    percentOfNetPay: number(account.percentOfNetPay),
    amount: round2(phpPayout * number(account.percentOfNetPay) / 100),
    ...(currencyPayouts ? { currency: 'PHP', symbol: currencyPayouts[0].symbol, baseAmount: round2(phpPayout * number(account.percentOfNetPay) / 100) } : {}),
  }));
  if (currencyPayouts && phpPayout === 0) bankSplits.splice(0, bankSplits.length);
  if (currencyPayouts) {
    const primary = [...banks].sort((left, right) => number(right.percentOfNetPay) - number(left.percentOfNetPay))[0] || { bankName: 'Unassigned', accountNumber: '' };
    currencyPayouts.slice(1).forEach(payout => bankSplits.push({
      bankName: primary.bankName, accountNumber: primary.accountNumber, percentOfNetPay: null,
      currency: payout.currency, symbol: payout.symbol, amount: payout.amount, baseAmount: payout.phpAmount, rate: payout.rate,
    }));
  }
  const splitTotal = round2(sum(bankSplits.filter(row => row.percentOfNetPay != null), row => row.percentOfNetPay));
  if (banks.length && !(currencyPayouts && phpPayout === 0) && Math.abs(splitTotal - 100) > 0.01) {
    exceptions.push({ severity: 'Warning', message: `Bank allocation totals ${splitTotal}% instead of 100%.` });
  }
  if (netPay < 0) exceptions.push({ severity: 'Error', message: 'Net pay is negative — review the deductions collected on this line.' });
  (currencyPayouts || []).filter(payout => payout.reducedBy).forEach(payout => exceptions.push({
    severity: 'Warning',
    message: `Deductions are larger than the PHP pay, so ₱${payout.reducedBy.phpAmount.toLocaleString()} (${payout.symbol}${payout.reducedBy.amount.toLocaleString()}) was taken from the ${payout.currency} pay.`,
  }));

  return {
    employeeId: employee.employeeId,
    employeeCode: employee.code,
    name: employee.name,
    department: employee.department,
    division: employee.division,
    position: employee.position,
    costCenter: employee.costCenter,
    costAllocation: employee.costAllocation || [],
    employeeGroup: employee.group,
    status: 'Computed',
    onHold: Boolean(eligibility.onHold),
    finalPay: Boolean(eligibility.finalPay),
    payType: pay.payType,
    rates: { monthlyRate, dailyRate, hourlyRate, minuteRate, factorDays, workHours },
    proration: prorated ? { payableDays, periodWorkingDays } : null,
    attendance,
    basicPay,
    earnings: allEarnings,
    bonuses,
    taxableEarnings, nonTaxableEarnings, taxableBonus, nonTaxableBonus,
    grossPay,
    statutory: { ...statutoryLine, employeeTotal: statutoryEmployee, employerTotal: statutoryEmployer, basis: statutoryBasis, collectedShare: collectStatutory },
    attendanceDeduction, taxableIncome, withholdingTax, taxForecast, taxBasis, taxAtc, taxRate, reclassifiedNonTaxable,
    leaveConversions: conversionPaid,
    taxTable: taxTableUsed ? { code: taxTableUsed.code, name: taxTableUsed.name, effectiveDate: taxTableUsed.effectiveDate } : null,
    // Every statutory and tax table version this line read, for the ledger.
    tablesUsed: Object.fromEntries(['sss', 'philhealth', 'pagibig', 'tax', 'annualTax', 'expandedTax', 'finalTax', 'deMinimis']
      .filter(agency => schedules[agency]?.code).map(agency => [agency, { code: schedules[agency].code, effectiveDate: schedules[agency].effectiveDate }])),
    rounding: 'Each amount rounded half up to 2 decimals as it is computed',
    // A minimum wage earner's statutory minimum wage and the premiums on it
    // are exempt, and BIR forms report them separately.
    mwe: pay.mwe === 'Yes',
    mweIncome: pay.mwe === 'Yes'
      ? round2(basicPay + sum(allEarnings.filter(item => item.source === 'Timekeeping' || /^(OT|ND|HOL|ECOLA)/.test(String(item.code || ''))), item => item.amount))
      : 0,
    corrections: corrections.ids,
    funds,
    timekeepingExempt,
    grossUp,
    deductions: applied.items.filter(item => item.group !== 'Loan'),
    loans: applied.items.filter(item => item.group === 'Loan'),
    deferred: applied.items.filter(item => item.deferred > 0).map(item => ({ ...item, deferredAmount: item.deferred })),
    takeHome: { protectedMinimum: applied.protectedMinimum, protectedBase: applied.protectedBase, deferred: applied.deferred, exception: applied.exception },
    totalEarnings: grossPay,
    totalDeductions,
    netPay,
    currencyPayouts,
    payItemAdjustments,
    takeHomeOverride: takeHomeChoice.override,
    bankSplits,
    // Each ledger step names the reference table version it read and how it was rounded.
    steps: steps.map(step => {
      const agency = /^SSS/.test(step.source) ? 'sss' : /^PhilHealth/.test(step.source) ? 'philhealth' : /^Pag-IBIG/.test(step.source) ? 'pagibig'
        : /annual tax table/.test(step.source) ? 'annualTax' : /BIR compensation tax table/.test(step.source) ? (taxTableUsed === schedules.expandedTax ? 'expandedTax' : taxTableUsed === schedules.finalTax ? 'finalTax' : 'tax')
        : /De Minimis statutory table/.test(step.source) ? 'deMinimis' : '';
      const table = agency && schedules[agency]?.code ? { code: schedules[agency].code, effectiveDate: schedules[agency].effectiveDate } : null;
      return { ...step, rounding: 'Half up, 2 decimals', ...(table ? { referenceVersion: table } : {}) };
    }),
    exceptions: [...exceptions, ...linkProblems.filter((item, index, all) => all.findIndex(other => other.message === item.message) === index)],
  };
}

/* --------------------------------------------------------------- the run */

/**
 * Compute every line in a transaction and the totals the register reports.
 *
 * Each employee is evaluated individually against their own eligibility,
 * taxability and masterfile data — a bulk run never presents one shared result
 * for the batch.
 */
export function runPayroll({ transaction, context }) {
  const currency = transaction.currency || 'PHP';
  const conversionRate = currency === 'PHP' ? 1 : Number(transaction.conversionRate);
  if (!Number.isFinite(conversionRate) || conversionRate <= 0) {
    throw new Error(`A positive ${currency}-to-PHP conversion rate is required for this payroll transaction.`);
  }
  const employees = context.employees || [];
  const baseLines = employees.map(employee => computeEmployeeLine({ employee, transaction, context }));
  const convert = value => round2(number(value) / conversionRate);
  const lines = baseLines.map(line => (line.status !== 'Computed' ? line : {
    ...line,
    settlement: {
      currency,
      conversionRate,
      basicPay: convert(line.basicPay),
      grossPay: convert(line.grossPay),
      totalDeductions: convert(line.totalDeductions),
      netPay: convert(line.netPay),
    },
  }));
  const computed = lines.filter(line => line.status === 'Computed');
  const totals = {
    headcount: computed.length,
    excluded: lines.length - computed.length,
    basicPay: round2(sum(computed, line => line.basicPay)),
    grossPay: round2(sum(computed, line => line.grossPay)),
    taxableIncome: round2(sum(computed, line => line.taxableIncome)),
    withholdingTax: round2(sum(computed, line => line.withholdingTax)),
    taxForecast: round2(sum(computed, line => line.taxForecast || 0)),
    statutoryEmployee: round2(sum(computed, line => line.statutory.employeeTotal)),
    statutoryEmployer: round2(sum(computed, line => line.statutory.employerTotal)),
    deductions: round2(sum(computed, line => sum(line.deductions, item => item.deducted))),
    loans: round2(sum(computed, line => sum(line.loans, item => item.deducted))),
    deferred: round2(sum(computed, line => line.takeHome.deferred)),
    totalDeductions: round2(sum(computed, line => line.totalDeductions)),
    netPay: round2(sum(computed, line => line.netPay)),
    employerCost: round2(sum(computed, line => line.grossPay + line.statutory.employerTotal)),
  };
  const exceptions = lines.flatMap(line => (line.exceptions || []).map(item => ({ ...item, employeeId: line.employeeId, name: line.name })));
  const settlementTotals = Object.fromEntries(Object.entries(totals).map(([key, value]) => [
    key,
    ['headcount', 'excluded'].includes(key) ? value : convert(value),
  ]));
  const currencies = runCurrenciesOf(transaction);
  return {
    lines, totals, exceptions,
    baseCurrency: 'PHP', currency, conversionRate, settlementTotals,
    currencies,
    currencyTotals: currencyTotalsFor(lines, currencies),
    computationSnapshot: computationSnapshotFor(lines, context),
    calculatedAt: new Date().toISOString(),
  };
}

/**
 * The immutable record of which formula version produced this run.
 *
 * Without it, re-opening an August transaction after `ERN-002` moves from v1.3
 * to v1.4 would explain August's figures with July's formula. The snapshot is
 * captured at calculation time and travels with the transaction, so a posted
 * payroll keeps pointing at the version it actually applied.
 */
export function computationSnapshotFor(lines = [], context = {}) {
  const library = context.computations || [];
  const used = new Map();
  lines.forEach(line => (line.steps || []).forEach(step => {
    if (used.has(step.code)) return;
    const formula = computationByCode(step.code, library);
    used.set(step.code, {
      code: step.code,
      name: step.label,
      category: step.category,
      version: step.version || formula?.version || '',
      expression: step.expression || formula?.expression || '',
      effectiveDate: step.effectiveDate || formula?.effectiveDate || '',
      owner: step.formulaOwner || (formula?.scope === 'Client-specific' ? 'Client-specific' : formula?.isBuiltIn === false ? 'Company-defined' : 'Global Standard'),
      evaluated: Boolean(step.evaluated),
    });
  }));
  return {
    capturedAt: new Date().toISOString(),
    entries: [...used.values()].sort((left, right) => left.code.localeCompare(right.code)),
  };
}

/* -------------------------------------------------------------- journals */

/**
 * The accounting entry for a posted run, from the pay codes' own GL mapping.
 * Debits and credits are derived from the lines, so a recalculated run
 * restates the journal instead of leaving a stale one behind it.
 */
/**
 * A cost of one payroll line split by the employee's Cost Allocation (15 Dec 2026): one part per row, labelled
 * '<Type>: <Name>'. Under 100% the rest stays on the Cost Center; over 100% the shares are scaled to 100%. The last
 * part takes the rounding, so the parts always add up to the amount. Without allocation rows: one part, no label.
 */
export function costAllocationParts(line = {}, amount = 0) {
  const rows = (line.costAllocation || []).filter(row => number(row.percentage) > 0);
  const value = round2(amount);
  if (!rows.length || !value) return [{ label: '', amount: value }];
  const total = sum(rows, row => row.percentage);
  const shares = rows.map(row => ({ label: `${row.type ? `${row.type}: ` : ''}${row.name}`, share: number(row.percentage) / Math.max(100, total) }));
  if (total < 100) shares.push({ label: `Cost Center: ${String(line.costCenter || '').trim() || 'Not set'}`, share: (100 - total) / 100 });
  let left = value;
  return shares.map((part, index) => {
    const partAmount = index === shares.length - 1 ? round2(left) : round2(value * part.share);
    left = round2(left - partAmount);
    return { label: part.label, amount: partAmount };
  });
}

/** The part of a payroll line a GL Breakdown splits the journal by ('' for Total as a whole). */
export function glBreakdownKey(line = {}, breakdown = '') {
  const value = field => String(line[field] || '').trim() || 'Not set';
  switch (breakdown) {
    case 'Per Employee': return `${line.employeeCode || ''} ${line.name || ''}`.trim() || 'Not set';
    case 'Per Department': return value('department');
    case 'Per Cost Center': return value('costCenter');
    case 'Per Site': case 'Per Location': return String(line.site || line.location || '').trim() || 'Not set';
    case 'Per Job Title': return value('position');
    case 'Per Job Level': return value('jobLevel');
    case 'Per Section': return String(line.section || line.division || '').trim() || 'Not set';
    default: return '';
  }
}

/**
 * The payroll journal. Each earning, bonus, deduction and loan posts to the GL Name › Sub-GL Name its
 * configuration (Services Information › Payroll) names, split by its GL Breakdown; anything with no GL set,
 * and basic pay, stays on the pay codes' accounts. The parts add up to the same totals, so it stays balanced.
 */
export function journalFor(result, payCodes = [], serviceConfig = {}) {
  const glOf = (code, side) => payCodes.find(row => row.code === code)?.[side] || (side === 'debitGl' ? '5100-100' : '2100-100');
  const totals = result.totals;
  const setupIn = (moduleKey, item) => (serviceConfig?.[moduleKey] || []).find(row => (item.code && row.code === item.code) || row.name === item.name)
    || (moduleKey === 'bonuses' ? (serviceConfig?.bonuses || []).find(row => row.type === item.name) : null);
  const buckets = new Map();
  const add = (side, account, description, amount) => {
    const value = round2(amount);
    if (!value) return;
    const key = `${side}|${account}|${description}`;
    const bucket = buckets.get(key) || { side, account, description, amount: 0 };
    bucket.amount = round2(bucket.amount + value);
    buckets.set(key, bucket);
  };
  const salaries = glOf('PAY-BASIC', 'debitGl');
  const post = (side, setup, itemName, line, amount, fallbackAccount, fallbackDescription) => {
    if (!setup?.glName) { add(side, fallbackAccount, fallbackDescription, amount); return; }
    const account = setup.subGlName ? `${setup.glName} › ${setup.subGlName}` : setup.glName;
    // A cost (debit) of an employee with Cost Allocation is split by it; the GL Breakdown applies otherwise.
    if (side === 'debit' && (line.costAllocation || []).length) {
      costAllocationParts(line, amount).forEach(part => add(side, account, `${itemName} · ${part.label}`, part.amount));
      return;
    }
    const split = glBreakdownKey(line, setup.glBreakdown);
    add(side, account, split ? `${itemName} · ${split}` : itemName, amount);
  };
  let allocatedEmployer = 0;
  (result.lines || []).filter(line => line.status === 'Computed').forEach(line => {
    let mapped = 0;
    (line.earnings || []).forEach(item => {
      const setup = setupIn('earnings', item);
      if (!setup?.glName || !number(item.amount)) return;
      post('debit', setup, item.name, line, item.amount);
      mapped += number(item.amount);
    });
    (line.bonuses || []).forEach(item => {
      const setup = setupIn('bonuses', item);
      if (!setup?.glName || !number(item.amount)) return;
      post('debit', setup, item.name, line, item.amount);
      mapped += number(item.amount);
    });
    // Basic pay and every earning or bonus with no GL of its own stay on salaries and wages.
    costAllocationParts(line, number(line.grossPay) - mapped).forEach(part => add('debit', salaries, part.label ? `Salaries and wages · ${part.label}` : 'Salaries and wages', part.amount));
    // The employer's statutory share is a cost too: split by the Cost Allocation where the employee has one.
    if ((line.costAllocation || []).length && number(line.statutory?.employerTotal)) {
      costAllocationParts(line, line.statutory.employerTotal).forEach(part => add('debit', '5300-100', `Employer statutory contributions · ${part.label}`, part.amount));
      allocatedEmployer = round2(allocatedEmployer + number(line.statutory.employerTotal));
    }
    let collected = 0;
    [['deductions', line.deductions], ['loans', line.loans]].forEach(([moduleKey, items]) => (items || []).forEach(item => {
      const setup = setupIn(moduleKey, item);
      if (!setup?.glName || !number(item.deducted)) return;
      post('credit', setup, item.name, line, item.deducted);
      collected += number(item.deducted);
    }));
    add('credit', '2130-100', 'Loan and deduction collections payable', sum(line.deductions || [], item => item.deducted) + sum(line.loans || [], item => item.deducted) - collected);
  });
  // The pay codes' own accounts first, then the configured GL accounts in account and description order.
  const order = bucket => [bucket.account === salaries || bucket.account === '2130-100' ? 0 : 1, bucket.account, bucket.description];
  const mappedEntries = [...buckets.values()].sort((a, b) => { const [x, y] = [order(a), order(b)]; return x[0] - y[0] || x[1].localeCompare(y[1]) || x[2].localeCompare(y[2]); }).map(bucket => ({ account: bucket.account, description: bucket.description, debit: bucket.side === 'debit' ? bucket.amount : 0, credit: bucket.side === 'credit' ? bucket.amount : 0 }));
  const debits = mappedEntries.filter(entry => entry.debit);
  const credits = mappedEntries.filter(entry => entry.credit);
  const entries = [
    ...(debits.length ? debits : [{ account: salaries, description: 'Salaries and wages', debit: totals.grossPay, credit: 0 }]),
    { account: '5300-100', description: 'Employer statutory contributions', debit: round2(totals.statutoryEmployer - allocatedEmployer), credit: 0 },
    { account: '2110-100', description: 'Withholding tax payable', debit: 0, credit: round2(totals.withholdingTax + (totals.taxForecast || 0)) },
    { account: '2120-100', description: 'Statutory contributions payable (EE + ER)', debit: 0, credit: round2(totals.statutoryEmployee + totals.statutoryEmployer) },
    ...(credits.length || (result.lines || []).length ? credits : [{ account: '2130-100', description: 'Loan and deduction collections payable', debit: 0, credit: round2(totals.deductions + totals.loans) }]),
    { account: glOf('PAY-BASIC', 'creditGl'), description: 'Net pay payable', debit: 0, credit: totals.netPay },
  ].filter(entry => entry.debit > 0 || entry.credit > 0 || entry.debit < 0 || entry.credit < 0);
  const debit = round2(sum(entries, entry => entry.debit));
  const credit = round2(sum(entries, entry => entry.credit));
  return { entries, debit, credit, balanced: Math.abs(debit - credit) < 0.01 };
}

/**
 * The bank file a posted run hands to the bank: one row per crediting
 * instruction, which is per bank account and not per employee.
 */
export function bankFileFor(result) {
  const currency = result.currency || 'PHP';
  const conversionRate = currency === 'PHP' ? 1 : Number(result.conversionRate) || 1;
  const convert = value => round2(number(value) / conversionRate);
  return result.lines.filter(line => line.status === 'Computed').flatMap(line => (line.bankSplits.length
    ? line.bankSplits
    : [{ bankName: 'Unassigned', accountNumber: '', percentOfNetPay: 100, amount: line.netPay }])
    .map(split => ({
      employeeCode: line.employeeCode, name: line.name,
      bankName: split.bankName, accountNumber: split.accountNumber,
      // A line paid in several currencies carries each split's own currency.
      ...(split.currency
        ? { currency: split.currency, amount: round2(split.amount), baseAmount: round2(split.baseAmount ?? split.amount), share: split.percentOfNetPay == null ? 'Full amount' : `${split.percentOfNetPay}% of PHP` }
        : { currency, amount: convert(split.amount), baseAmount: round2(split.amount), share: `${split.percentOfNetPay}%` }),
    })));
}

/** Year-to-date balances a posted run adds to the employee's payroll record. */
export function ytdContributionOf(line) {
  return {
    taxableEarnings: round2(line.basicPay + line.taxableEarnings + line.taxableBonus),
    basicEarnings: line.basicPay,
    nonTaxableEarnings: round2(line.nonTaxableEarnings + line.nonTaxableBonus),
    bonusPaid: round2(line.nonTaxableBonus + line.taxableBonus + (line.reclassifiedNonTaxable || 0)),
    taxWithheld: round2(line.withholdingTax + (line.taxForecast || 0)),
    sss: line.statutory.sssEmployee,
    philhealth: line.statutory.philhealthEmployee,
    hdmf: line.statutory.hdmfEmployee,
    netPay: line.netPay,
  };
}

/** Which pay period of the year a transaction is, 1-based, from its period end. */
export function periodNumberOf(transaction) {
  const perYear = PERIODS_PER_YEAR[transaction.paymentMode] || 24;
  const end = toIsoDate(transaction.periodEnd);
  const month = Number(end.slice(5, 7)) || 1;
  if (transaction.paymentMode === 'Monthly') return month;
  if (transaction.paymentMode === 'Semi-monthly') return month * 2 - (transaction.frequency === 'First Half' ? 1 : 0);
  const dayOfYear = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${end.slice(0, 4)}-01-01T00:00:00Z`)) / 86400000) + 1;
  return Math.min(perYear, Math.max(1, Math.ceil(dayOfYear / 365 * perYear)));
}

/* --------------------------------------------------------- assigned shift */

/**
 * The shift an employee works at the end of a period: the latest assignment that
 * has started and not yet ended. Timekeeping owns the assignment; payroll only
 * reads the hours it defines.
 */
export function shiftFor(assignments = [], employeeId, periodEnd) {
  const at = toIsoDate(periodEnd);
  return (assignments || [])
    .filter(item => item.employeeId === employeeId && number(item.workHours) > 0)
    .filter(item => (!item.startDate || toIsoDate(item.startDate) <= at) && (!item.endDate || toIsoDate(item.endDate) >= at))
    .sort((left, right) => String(toIsoDate(right.startDate)).localeCompare(String(toIsoDate(left.startDate))))[0] || null;
}

/* ------------------------------------------------------ custom forecast formula */

/**
 * The projected taxable income for the year from the transaction's custom forecast formula (Annex C 3.i-j):
 * { ok, projected, periodsLeft, inputs, formula } or { ok: false, reason }. The formula may read Atlas's payroll data,
 * this payroll's taxable income and the variables P&A added (Year to date, Projected for the year and the rest).
 */
export function customForecastFor({ code, library = [], context = {}, employee, transaction = {}, steps = [], taxableIncome = 0, runtime = {} }) {
  const formula = library.find(item => item.code === code);
  if (!code) return { ok: false, reason: 'no formula is chosen' };
  if (!formula) return { ok: false, reason: `${code} is not assigned to this company` };
  if (formula.notYetFrom) return { ok: false, reason: `${code} takes effect on ${formula.notYetFrom}` };
  if (formula.status === 'Inactive') return { ok: false, reason: `${code} is inactive` };
  const { left } = payrollsLeftInYear(transaction);
  const previous = employee.previousEmployer || {};
  const supplied = {
    ...runtime,
    taxable_income: taxableIncome, taxable_earnings: taxableIncome,
    basic_earnings_ytd: number(employee.ytd?.taxableEarnings), bonus_paid_ytd: number(employee.ytd?.bonusPaid), de_minimis_paid_ytd: number(employee.ytd?.deMinimisPaid),
    previous_employer_taxable: number(previous.grossTaxableIncome), previous_employer_tax_withheld: number(previous.taxWithheld),
    tax_schedule_periods: left, monthly_basic: number(employee.payroll?.monthlyRate ?? employee.monthlyBasic),
  };
  const extra = variableValuesFor(formula.expression, { variables: context.formulaVariables || [], library, references: context.references || [], steps, supplied, employee, context, transaction });
  if (extra.problems.length) return { ok: false, reason: extra.problems[0] };
  try {
    const all = { ...extra.values, ...supplied };
    const projected = round2(evaluateExpression(formula.expression, all, { library }));
    if (!Number.isFinite(projected) || projected < 0) return { ok: false, reason: 'it did not give a projected income of zero or more' };
    return { ok: true, projected, periodsLeft: left, formula, inputs: Object.fromEntries(Object.entries(all).filter(([key]) => formula.expression.includes(`{{${key}}}`))) };
  } catch (cause) { return { ok: false, reason: cause.message }; }
}

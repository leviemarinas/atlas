/**
 * The payroll computation engine.
 *
 * These tests exercise the pipeline end to end against the real roster, the
 * real punch record and the real statutory tables — not against fixtures the
 * engine could satisfy by accident. What they are protecting is the claim the
 * module makes: every figure is derived from a module that owns it, and every
 * step names the Computational Basis code that produced it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultHrmData } from '../src/hrmData.js';
import { employeeRoster, findRosterEmployee } from '../src/employeeRoster.js';
import { effectiveVersionIn, graduatedTax, seedStatutoryData, sssContribution } from '../src/statutorySchedules.js';
import { seedComputations } from '../src/computationCatalog.js';
import {
  OT_MULTIPLIERS,
  PERIODS_PER_YEAR,
  applyTakeHomePolicy,
  attendanceFor,
  bankFileFor,
  computeEmployeeLine,
  eligibilityFor,
  journalFor,
  runPayroll,
  workingDaysBetween,
  ytdContributionOf,
} from '../src/payrollEngine.js';

const hrm = defaultHrmData('ABC-PH-001');
const statutoryData = seedStatutoryData();

const baseTransaction = (overrides = {}) => ({
  transactionNumber: 'PR-2025-11-001',
  payrollType: 'Regular',
  paymentMode: 'Semi-monthly',
  year: 2025,
  month: 'November',
  frequency: 'Second Half',
  periodStart: '2025-11-16',
  periodEnd: '2025-11-30',
  timekeepingStart: '2025-11-01',
  timekeepingEnd: '2025-11-15',
  payoutDate: '2025-11-30',
  ...overrides,
  config: {
    workDaysPerYear: 261,
    workHoursPerDay: 8,
    computeAllowableDeduction: true,
    statutoryAgencies: { sss: true, philhealth: true, pagibig: true, sssWisp: true },
    statutorySchedule: 'Every payroll (split)',
    computeTax: true,
    computeBasicPayAdjustment: true,
    computeOvertimeAdjustment: true,
    computeAttendanceAdjustment: { absences: true, late: true, undertime: true },
    thirteenthMonth: { enabled: false, basis: 'Pre-defined (Computational Basis)', ntThreshold: 90000, bonusTypes: ['13th Month Pay'] },
    ...(overrides.config || {}),
  },
  population: { mode: 'Active/Inactive in 201', includeOnHold: false, included: [], excluded: [], ...(overrides.population || {}) },
  overrides: overrides.overrides || {},
});

const context = (overrides = {}) => ({
  employees: employeeRoster,
  salaryInformation: hrm.salaryInformation,
  timeLogs: hrm.timeLogs,
  loanSchedules: hrm.loanInquiries,
  registers: { earnings: [], deductions: [], bonuses: [], payCodes: [] },
  statutory: Object.fromEntries(Object.keys(statutoryData).map(agency => [agency, effectiveVersionIn(statutoryData, agency, '2025-11-30')])),
  policies: { takeHome: { enabled: true, autoDefer: true, thresholdType: 'Percentage', threshold: 20, base: 'Gross Pay' } },
  hierarchy: [],
  computations: seedComputations(),
  bonusCeiling: 90000,
  ...overrides,
});

const lineFor = (employeeId, transaction = baseTransaction(), ctx = context()) =>
  computeEmployeeLine({ employee: findRosterEmployee(employeeId), transaction, context: ctx });


/**
 * Computational Basis › Variables and Payroll amounts (16 Dec 2026): P&A creates variables and formulas and links a
 * formula to a payroll amount per company and effective date; payroll uses it, and locked amounts never link.
 */
import * as FV from '../src/formulaVariables.js';
import { evaluateExpression } from '../src/computationCatalog.js';

const RATE = { code: 'BAS-901', name: 'Daily rate with site factor', category: 'Basic Pay', expression: '{{monthly_basic}} * 12 / {{factor_days}} * {{site_factor}}', status: 'Active', version: '1.0' };
const SITE = { id: 'v1', code: 'site_factor', name: 'Site factor', dataType: 'Number', sourceKind: 'fixed', fixedValue: '1.1', status: 'Active' };
const link = (patch = {}) => ({ id: 'l1', amountCode: 'BAS-001', formulaCode: 'BAS-901', effectiveDate: '2025-11-01', status: 'Active', ...patch });
const linked = (links, variables = [SITE], formulas = [RATE]) => context({ computations: [...seedComputations(), ...formulas], formulaLinks: links, formulaVariables: [...FV.builtInVariables(), ...variables] });

test('a linked formula replaces the built-in daily rate, and the rates priced from it follow', () => {
  const plain = lineFor('EMP-1002');
  const line = lineFor('EMP-1002', baseTransaction(), linked([link()]));
  const step = line.steps.find(item => item.code === 'BAS-001' && item.linkedFormula);
  assert.ok(step, 'the daily rate step names the linked formula');
  assert.equal(step.linkedFormula, 'BAS-901');
  assert.equal(step.amount, Math.round(plain.rates.dailyRate * 1.1 * 100) / 100);
  assert.equal(step.builtInAmount, plain.rates.dailyRate);
  assert.equal(line.rates.dailyRate, step.amount);
  assert.ok(line.rates.hourlyRate > plain.rates.hourlyRate, 'hourly rate is priced from the linked daily rate');
});

test('a link starts on its effective date', () => {
  const line = lineFor('EMP-1002', baseTransaction(), linked([link({ effectiveDate: '2025-12-01' })]));
  assert.ok(!line.steps.some(item => item.linkedFormula));
});

test('a formula that cannot compute falls back to the built-in amount with a Warning', () => {
  const plain = lineFor('EMP-1002');
  const line = lineFor('EMP-1002', baseTransaction(), linked([link()], []));
  assert.equal(line.rates.dailyRate, plain.rates.dailyRate);
  assert.ok(line.exceptions.some(item => item.severity === 'Warning' && /Daily rate: the company formula BAS-901 could not be used/.test(item.message)));
});

test('an inactive or unassigned formula is not used', () => {
  const inactive = lineFor('EMP-1002', baseTransaction(), linked([link()], [SITE], [{ ...RATE, status: 'Inactive' }]));
  assert.ok(inactive.exceptions.some(item => /BAS-901 is inactive/.test(item.message)));
  const missing = lineFor('EMP-1002', baseTransaction(), linked([link()], [SITE], []));
  assert.ok(missing.exceptions.some(item => /not assigned to this company/.test(item.message)));
});

test('locked amounts never link: statutory, tax and totals', () => {
  const tax = { code: 'TAX-901', name: 'Zero tax', category: 'Tax', expression: '0', status: 'Active', version: '1.0' };
  const plain = lineFor('EMP-1001');
  const line = lineFor('EMP-1001', baseTransaction(), linked([link({ amountCode: 'TAX-002', formulaCode: 'TAX-901' }), link({ id: 'l2', amountCode: 'PAY-001', formulaCode: 'TAX-901' })], [], [tax]));
  assert.equal(line.withholdingTax, plain.withholdingTax);
  assert.equal(line.grossPay, plain.grossPay);
  assert.match(FV.linkProblem(link({ amountCode: 'GOV-001', formulaCode: 'TAX-901' }), { library: [tax] }), /SSS contribution cannot take a formula/);
});

test('a variable reads a fixed value, a reference row or an amount already computed', () => {
  const variables = [SITE,
    { code: 'meal_rate', sourceKind: 'reference', referenceCode: 'REF-MEAL', referenceKey: 'Daily', status: 'Active' },
    { code: 'ot_paid', sourceKind: 'result', resultCode: 'ERN-002', status: 'Active' }];
  const references = [{ code: 'REF-MEAL', entries: [{ key: 'Daily', value: '150' }] }];
  const steps = [{ code: 'ERN-002', amount: 500 }, { code: 'ERN-002', amount: 250.5 }];
  const { values, problems } = FV.variableValuesFor('{{site_factor}} + {{meal_rate}} + {{ot_paid}}', { variables, references, steps });
  assert.deepEqual(problems, []);
  assert.deepEqual(values, { site_factor: 1.1, meal_rate: 150, ot_paid: 750.5 });
});

test('variables are checked before they are saved', () => {
  const all = FV.builtInVariables();
  assert.match(FV.variableProblem({ ...FV.newVariable(), code: 'monthly_basic', name: 'x', fixedValue: '1' }, all), /already used/);
  assert.match(FV.variableProblem({ ...FV.newVariable(), code: 'Meal Rate', name: 'x' }, all), /small letters/);
  assert.match(FV.variableProblem({ ...FV.newVariable(), code: 'ern-001', name: 'x' }, all), /small letters|formula code/);
  assert.match(FV.variableProblem({ ...FV.newVariable(), code: 'meal_rate', name: 'Meal rate', fixedValue: '' }, all), /Type the number/);
  assert.match(FV.variableProblem({ ...FV.newVariable(), code: 'meal_rate', name: 'Meal rate', fixedValue: '150', minValue: '200', maxValue: '100' }, all), /lowest allowed cannot be more/);
  assert.equal(FV.variableProblem({ ...FV.newVariable(), code: 'meal_rate', name: 'Meal rate', fixedValue: '150' }, all), '');
  const saved = FV.saveVariable({ ...FV.newVariable(), code: 'meal_rate', name: 'Meal rate', fixedValue: '150' }, { rows: [], actor: 'Tester' });
  assert.ok(saved.ok && saved.record.id && saved.record.createdBy === 'Tester' && saved.record.updatedAt);
});

test('a formula upload is checked as a whole and adds new names as variables', () => {
  const grid = [['Name', 'Category', 'Formula', 'Description', 'Scope', 'Client', 'Effective Date'],
    ['Hazard pay', 'Earnings', '{{monthly_basic}} * {{hazard_pct}} / 100', '', 'Atlas standard', '', '01/01/2027'],
    ['Uniform', 'Deductions', '{{uniform_rate}}', '', '', '', '']];
  let n = 0;
  const makeDraft = category => ({ code: `${category.slice(0, 3).toUpperCase()}-9${n++}`, status: 'Inactive', isNew: true });
  const evaluate = (expression, values, library) => evaluateExpression(expression, values, { library });
  const good = FV.checkFormulaUpload(grid, { categories: [['Earnings'], ['Deductions']], variables: FV.builtInVariables(), makeDraft, evaluate });
  assert.equal(good.ok, true, good.message);
  assert.equal(good.rows[0].record.effectiveDate, '2027-01-01');
  assert.deepEqual(good.newVariables.map(item => item.code), ['hazard_pct', 'uniform_rate']);
  const bad = FV.checkFormulaUpload([...grid, ['Broken', 'Earnings', '({{monthly_basic}}', '', '', '', ''], ['Hazard pay', 'Bonus', '1', '', 'Client-specific', '', '']], { categories: [['Earnings'], ['Deductions']], variables: FV.builtInVariables(), makeDraft, evaluate });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /Failed to import 2 of 4 formulas, so nothing was imported/);
  assert.ok(bad.rows[3].problems.some(problem => /already exists/.test(problem)) && bad.rows[3].problems.some(problem => /Client is required/.test(problem)));
  assert.match(FV.checkFormulaUpload([['x']], {}).message, /No column headers/);
});

test('a variable upload is checked as a whole', () => {
  const grid = [FV.VARIABLE_UPLOAD_COLUMNS, ['meal_rate', 'Meal rate', 'Amount', 'Fixed Value', '150', '', '', '', '', 'Yes', '100', '300', '150', ''], ['rice', 'Rice subsidy', 'Amount', "From the employee's records", '', '', '', '', 'Rice Subsidy (amount)', 'No', '', '', '', ''], ['ot_paid', 'Overtime paid', 'Amount', 'Payroll result', '', '', '', 'ERN-002 Overtime pay', '', 'No', '', '', '', '']];
  const fieldOptions = [{ id: 'earning:Rice Subsidy', group: 'earning', label: 'Rice Subsidy (amount)', type: 'Amount' }];
  const good = FV.checkVariableUpload(grid, { variables: FV.builtInVariables(), fieldOptions });
  assert.equal(good.ok, true, good.message);
  assert.equal(good.rows[1].draft.moduleField, 'earning:Rice Subsidy');
  assert.equal(good.rows[2].draft.resultCode, 'ERN-002');
  const bad = FV.checkVariableUpload([...grid, ['meal_rate', 'Again', 'Amount', 'Fixed value', '1']], { variables: FV.builtInVariables(), fieldOptions });
  assert.match(bad.message, /Failed to import 1 of 4 variables/);
  assert.ok(bad.rows[3].problems.some(problem => /already used/.test(problem)));
});

test('the payroll amounts list locks statutory, tax, totals and policies', () => {
  const locked = FV.PAYROLL_AMOUNTS.filter(item => item.locked).map(item => item.code);
  ['GOV-001', 'GOV-002', 'GOV-003', 'TAX-002', 'MWE-001', 'PAY-001', 'PAY-002', 'THP-001'].forEach(code => assert.ok(locked.includes(code), code));
  assert.ok(FV.linkableAmounts().every(item => !item.locked));
  assert.ok(FV.DB_TABLES.some(item => item.table === 'FormulaVariable') && FV.DB_TABLES.some(item => item.table.startsWith('FormulaCompanyAssignment')));
});

test('the Formula Results report lists each amount a linked formula computed', async () => {
  const { payrollReport } = await import('../src/payrollRuns.js');
  const ctx = linked([link()]);
  const result = runPayroll({ transaction: baseTransaction(), context: ctx });
  const rows = payrollReport('formula-results').build(result, ctx);
  assert.ok(rows.length >= 1);
  const row = rows.find(item => item.employeeCode === findRosterEmployee('EMP-1002').code);
  assert.ok(row && row.formula === 'BAS-901' && row.version === '1.0' && row.linkedFrom === '2025-11-01');
  assert.ok(row.amountValue > row.builtInValue && /site_factor = 1.1/.test(row.inputs));
});

test('a formula chosen on the transaction wins over the company link, for that transaction only', () => {
  const half = { ...RATE, code: 'BAS-902', name: 'Half factor', expression: '{{monthly_basic}} * 12 / {{factor_days}} * 0.5' };
  const ctx = linked([link()], [SITE], [RATE, half]);
  const chosen = baseTransaction({ config: { formulaChoices: [{ amountCode: 'BAS-001', formulaCode: 'BAS-902', reason: 'Special run', by: 'Tester' }] } });
  const line = lineFor('EMP-1002', chosen, ctx);
  const step = line.steps.find(item => item.code === 'BAS-001' && item.linkedFormula);
  assert.equal(step.linkedFormula, 'BAS-902');
  assert.equal(step.linkedFrom, 'This transaction');
  assert.equal(step.chosenForRun, true);
  assert.equal(step.choiceReason, 'Special run');
  const other = lineFor('EMP-1002', baseTransaction(), ctx).steps.find(item => item.code === 'BAS-001' && item.linkedFormula);
  assert.equal(other.linkedFormula, 'BAS-901', 'another transaction keeps the company link');
});

test('a transaction choice on a locked amount is ignored, and a broken one falls back with a Warning', () => {
  const zero = { code: 'TAX-901', name: 'Zero', category: 'Tax', expression: '0', status: 'Active', version: '1.0' };
  const plain = lineFor('EMP-1001');
  const locked = lineFor('EMP-1001', baseTransaction({ config: { formulaChoices: [{ amountCode: 'TAX-002', formulaCode: 'TAX-901' }] } }), linked([], [], [zero]));
  assert.equal(locked.withholdingTax, plain.withholdingTax);
  const broken = lineFor('EMP-1002', baseTransaction({ config: { formulaChoices: [{ amountCode: 'BAS-001', formulaCode: 'BAS-901' }] } }), linked([], []));
  assert.ok(broken.exceptions.some(item => /the formula chosen for this transaction BAS-901 could not be used/.test(item.message)));
});

test('choosing formulas on a transaction needs Active assigned formulas and a reason', () => {
  const library = [RATE, { ...RATE, code: 'BAS-903', status: 'Inactive' }];
  assert.match(FV.runChoiceProblem([{ amountCode: 'BAS-001', formulaCode: 'BAS-901' }], { library }), /Give the reason/);
  assert.match(FV.runChoiceProblem([{ amountCode: 'GOV-001', formulaCode: 'BAS-901' }], { library, reason: 'x' }), /cannot take a formula/);
  assert.match(FV.runChoiceProblem([{ amountCode: 'BAS-001', formulaCode: 'BAS-903' }], { library, reason: 'x' }), /inactive/);
  assert.match(FV.runChoiceProblem([{ amountCode: 'BAS-001', formulaCode: 'BAS-999' }], { library, reason: 'x' }), /not assigned/);
  assert.equal(FV.runChoiceProblem([{ amountCode: 'BAS-001', formulaCode: 'BAS-901' }], { library, reason: 'Special run' }), '');
  assert.equal(FV.runChoiceProblem([], { library, reason: 'Back to the company setting' }), '');
});


test("a variable can read a number from the employee's records", async () => {
  const { defaultHrmData } = await import('../src/hrmData.js');
  const data = defaultHrmData('ABC-PH-001');
  const ethan = findRosterEmployee('EMP-1002');
  const ctx = { salaryInformation: data.salaryInformation, leaveBalances: data.leaveBalances };
  const read = id => FV.readModuleField(id, { employee: ethan, context: ctx, transaction: { payoutDate: '2025-11-30' } });
  assert.deepEqual([read('employee.monthlyBasic').value, read('earning:Rice Subsidy').value, read('loan:Company Emergency Loan:balance').value, read('deduction:Uniform Deduction:amount').value], [62000, 2000, 16666.68, 250]);
  assert.equal(read('employee.yearsOfService').value, 6.46);
  assert.equal(read('earning:Nope').found, false);
  const options = FV.moduleFieldOptions(data);
  assert.ok(options.some(item => item.id === 'earning:Rice Subsidy' && item.label === 'Rice Subsidy (amount)'));
  assert.ok(options.some(item => item.group === 'leave'));
  assert.equal(FV.moduleFieldLabel('loan:Company Emergency Loan:balance'), 'Company Emergency Loan (balance)');
  assert.equal(FV.codeFromName('Rice subsidy amount'), 'rice_subsidy_amount');
  assert.match(FV.variableProblem({ ...FV.newVariable(), code: 'rice', name: 'Rice', sourceKind: 'module', moduleField: '' }, []), /Choose which of the employee's records/);
});

test("payroll reads each employee's own record for a linked formula, and 0 or the Default when they do not have it", () => {
  const rice = { id: 'v2', code: 'rice', name: 'Rice subsidy', sourceKind: 'module', moduleField: 'earning:Rice Subsidy', status: 'Active' };
  const formula = { ...RATE, code: 'BAS-904', expression: '{{monthly_basic}} * 12 / {{factor_days}} + {{rice}} / 100' };
  const ctx = linked([link({ formulaCode: 'BAS-904' })], [rice], [formula]);
  const plain = lineFor('EMP-1002');
  const line = lineFor('EMP-1002', baseTransaction(), ctx);
  const salary = (ctx.salaryInformation || []).find(row => row.employeeId === 'EMP-1002');
  const own = (salary?.earnings || []).filter(item => item.earningName === 'Rice Subsidy').reduce((total, item) => total + Number(item.earningsAmount), 0);
  const step = line.steps.find(item => item.code === 'BAS-001' && item.linkedFormula);
  assert.equal(step.inputs.rice, own);
  assert.equal(step.amount, Math.round((plain.rates.dailyRate + own / 100) * 100) / 100);
  const missing = { ...rice, moduleField: 'earning:Not On Anyone', defaultValue: '50' };
  const other = lineFor('EMP-1002', baseTransaction(), linked([link({ formulaCode: 'BAS-904' })], [missing], [formula]));
  assert.equal(other.steps.find(item => item.code === 'BAS-001' && item.linkedFormula).inputs.rice, 50);
});

/* Year to date, Projected for the year and the custom forecast formula (16 Dec 2026). */
import { payrollYearOf, postedRunsInYear, ytdWindow } from '../src/payrollRuns.js';
import { graduatedTax as annualTaxOf } from '../src/statutorySchedules.js';

test('year to date follows the payroll calendar year, not the payout date', () => {
  const posted = (id, year, payout, periodEnd) => ({ id, year, payoutDate: payout, periodEnd, status: 'Posted', result: { lines: [] } });
  const runs = [posted('dec2', 2025, '2026-01-05', '2025-12-31'), posted('jan1', 2026, '2026-01-15', '2026-01-15'), posted('dec1', 2025, '2025-12-15', '2025-12-15')];
  const lastOf2025 = { id: 'adj', year: 2025, payoutDate: '2026-01-10', periodEnd: '2025-12-31', config: {} };
  const firstOf2026 = { id: 'jan2', year: 2026, payoutDate: '2026-01-31', periodEnd: '2026-01-31', config: {} };
  assert.equal(ytdWindow({}, lastOf2025).year, 2025);
  assert.deepEqual(postedRunsInYear(runs, lastOf2025).map(run => run.id).sort(), ['dec1', 'dec2'], 'the Dec 16-31 payroll paid in January counts in 2025');
  assert.deepEqual(postedRunsInYear(runs, firstOf2026).map(run => run.id), ['jan1'], '2026 starts again without the 2025 payrolls');
  assert.equal(payrollYearOf({ payoutDate: '2026-02-01' }), 2026, 'a transaction without a Year uses its payout year');
});

test('Year to date and Projected for the year read each employee, with the working shown', () => {
  const ethan = findRosterEmployee('EMP-1002');
  const transaction = baseTransaction();
  const ctx = { salaryInformation: hrm.salaryInformation, ytdItems: { 'EMP-1002': { 'earning:rice subsidy': 20000, 'loan:company emergency loan': 8333.32 } } };
  const read = (id, options = {}) => FV.readModuleField(id, { employee: ethan, context: ctx, transaction, options });
  assert.equal(FV.payrollsLeftInYear(transaction).left, 3, 'Nov second half: this one and the two December payrolls');
  assert.equal(read('ytd:basic').value, ethan.ytd.basicEarnings);
  const projected = read('forecast:basic');
  assert.equal(projected.value, Math.round((ethan.ytd.basicEarnings + 62000 * 12 / 24 * 3) * 100) / 100);
  assert.match(projected.explain, /Paid this year 620,000\.00 \+ 31,000\.00 × 3 payrolls = 713,000\.00/);
  assert.equal(read('ytd:item:earning:Rice Subsidy').value, 20000);
  assert.equal(read('forecast:item:earning:Rice Subsidy').value, 20000 + 2000 * 12 / 24 * 3, 'a monthly earning on the record, per payroll');
  const loan = read('forecast:item:loan:Company Emergency Loan');
  assert.equal(loan.value, Math.round((8333.32 + 2083.33 * 3) * 100) / 100);
  const withPrevious = FV.readModuleField('ytd:taxable', { employee: { ...ethan, previousEmployer: { grossTaxableIncome: 100000 } }, context: ctx, transaction, options: { includePreviousEmployer: true } });
  assert.equal(withPrevious.value, Math.round((ethan.ytd.taxableEarnings + 100000) * 100) / 100);
  assert.match(FV.variableProblem({ ...FV.newVariable(), code: 'gp', name: 'Gross projected', sourceKind: 'module', moduleField: 'forecast:gross', projectUsing: 'record' }, []), /not kept on the employee's record/);
  assert.equal(FV.moduleFieldLabel('forecast:item:loan:Company Emergency Loan'), 'Projected for the year › Company Emergency Loan (loan)');
  assert.ok(FV.moduleFieldOptions(hrm).some(item => item.id === 'ytd:item:earning:Rice Subsidy'));
});

test("a formula cannot read this payroll's amount that payroll works out after it", () => {
  const grossYear = { id: 'v9', code: 'gross_for_year', name: 'Gross pay for the year', sourceKind: 'module', moduleField: 'forecast:basic', projectUsing: 'payroll', status: 'Active' };
  const formula = { ...RATE, code: 'BAS-905', expression: '{{gross_for_year}} / 261' };
  const problem = FV.linkProblem({ amountCode: 'BAS-001', formulaCode: 'BAS-905', effectiveDate: '2025-11-01' }, { library: [formula], variables: [grossYear] });
  assert.match(problem, /reads Gross pay for the year, which needs Basic pay for the period of this payroll\. Payroll works that out after Daily rate/);
  assert.equal(FV.linkProblem({ amountCode: 'BAS-001', formulaCode: 'BAS-905', effectiveDate: '2025-11-01' }, { library: [formula], variables: [{ ...grossYear, projectUsing: 'record' }] }), '');
  assert.match(FV.runChoiceProblem([{ amountCode: 'BAS-001', formulaCode: 'BAS-905' }], { library: [formula], variables: [grossYear], reason: 'x' }), /works that out after/);
});

test('posted payroll lines add up per pay item', () => {
  const totals = FV.postedItemTotals([{ result: { lines: [{ employeeId: 'E1', status: 'Computed', earnings: [{ name: 'Rice Subsidy', amount: 1000 }], loans: [{ name: 'Car Loan', amount: 500 }] }] } }, { result: { lines: [{ employeeId: 'E1', status: 'Computed', earnings: [{ name: 'Rice Subsidy', amount: 1000 }] }] } }]);
  assert.deepEqual(totals, { E1: { 'earning:rice subsidy': 2000, 'loan:car loan': 500 } });
});

test('Custom Forecast Formula: the projected year goes on the BIR annual table, and a broken formula falls back', () => {
  const forecast = { code: 'TAX-901', name: 'Projected taxable income', category: 'Tax', expression: '{{basic_for_year}} * 1', status: 'Active', version: '1.0' };
  const basicYear = { id: 'v8', code: 'basic_for_year', name: 'Basic pay for the year', sourceKind: 'module', moduleField: 'forecast:basic', projectUsing: 'record', status: 'Active' };
  const ctx = context({ computations: [...seedComputations(), forecast], formulaVariables: [...FV.builtInVariables(), basicYear] });
  const transaction = baseTransaction({ config: { taxFormulaType: 'Custom Forecast Formula', forecastFormula: 'TAX-901' } });
  const line = lineFor('EMP-1002', transaction, ctx);
  const ethan = findRosterEmployee('EMP-1002');
  const projected = Math.round((ethan.ytd.basicEarnings + 31000 * 3) * 100) / 100;
  const step = line.steps.find(item => item.forecastFormula === 'TAX-901');
  assert.ok(step, 'the tax step names the forecast formula');
  const due = annualTaxOf(ctx.statutory.annualTax || ctx.statutory.tax, projected, 'Annual').tax;
  assert.equal(step.inputs.forecasted_annual_income, projected);
  assert.equal(line.withholdingTax, Math.round(Math.max(0, due - ethan.ytd.taxWithheld) / 3 * 100) / 100);
  assert.match(line.taxBasis, /Custom forecast formula TAX-901/);

  const broken = lineFor('EMP-1002', baseTransaction({ config: { taxFormulaType: 'Custom Forecast Formula', forecastFormula: 'TAX-999' } }), ctx);
  assert.ok(broken.exceptions.some(item => item.severity === 'Warning' && /TAX-999 could not be used .* government tax table was used/.test(item.message)));
  assert.equal(broken.withholdingTax, lineFor('EMP-1002', baseTransaction(), ctx).withholdingTax);
});

/* "The pay item it is used on" reads the pay item's own number (16 Dec 2026). */
import { defaultBindingForToken, evaluateBinding } from '../src/computationBindings.js';

test('a pay item variable reads the number on the pay item the formula is mapped to', () => {
  const amountVar = { id: 'v7', code: 'item_amount', name: 'Pay item amount', sourceKind: 'payItem', payItemModule: 'earnings', payItemField: 'defaultAmount', defaultValue: '100', status: 'Active' };
  const formula = { code: 'ERN-907', name: 'Double the pay item amount', category: 'Earnings', expression: '{{item_amount}} * 2', status: 'Active', version: '1.0' };
  assert.deepEqual(defaultBindingForToken('item_amount', [], [amountVar]), { kind: 'config', field: 'defaultAmount', fromVariable: true });
  assert.equal(defaultBindingForToken('item_amount', [{ key: 'workDays', label: 'Work Days' }], [amountVar]).kind, 'fixed', 'a setup without that number gets the Default');
  const rice = evaluateBinding({ record: { name: 'Rice Subsidy', computationCode: 'ERN-907', defaultAmount: '2000' }, library: [formula], variables: [amountVar] });
  assert.equal(rice.amount, 4000);
  const empty = evaluateBinding({ record: { name: 'Meal Allowance', computationCode: 'ERN-907', defaultAmount: '' }, library: [formula], variables: [amountVar] });
  assert.equal(empty.amount, 200, "an empty number on the pay item uses the variable's Default");
  assert.match(FV.variableProblem({ ...FV.newVariable(), code: 'x_amount', name: 'X', sourceKind: 'payItem', payItemField: '' }, []), /Choose which number on the pay item/);
  const groups = [{ moduleKey: 'earnings', label: 'Earning Configuration', fields: [{ key: 'defaultAmount', label: 'Amount' }] }];
  assert.equal(FV.payItemFieldLabel(amountVar, groups), 'Amount (Earning)');
});

/* 17 Dec 2026: exponent, and company formulas that replace a built-in from their Company assignment Effectivity Date. */
import { basicPayRates, formulaInForce, replacementRows, replacementsInForce } from '../src/formulaReplacements.js';

test('the expression builder supports an exponent', () => {
  assert.equal(evaluateExpression('2 ^ 3', {}), 8);
  assert.equal(evaluateExpression('{{a}} * 2 ^ 2', { a: 3 }), 12, 'binds tighter than ×');
  assert.equal(evaluateExpression('2 ^ 3 ^ 2', {}), 512, 'groups from the right');
  assert.equal(evaluateExpression('(1 + 0.05) ^ 2 * 100', {}), 110.25);
});

const ANNUAL13 = { code: 'RTE-901', name: 'Annual rate with 13th month', category: 'Basic Pay', expression: '{{monthly_basic}} * 13', status: 'Active', version: '1.0', replaces: 'RTE-001' };
const assigned = (formula, assignment) => ({ ...formula, assignment });
const replacing = (formulas) => context({ computations: [...seedComputations(), ...formulas], formulaReplacements: replacementRows(formulas), formulaVariables: FV.builtInVariables() });

test('a formula assigned with an Effectivity Date replaces the built-in annual rate from that date', () => {
  const plain = lineFor('EMP-1002');
  const formula = assigned(ANNUAL13, { effectivityDate: '2025-11-01', employeeGroup: null });
  const line = lineFor('EMP-1002', baseTransaction(), replacing([formula]));
  const annual = line.steps.find(item => item.code === 'RTE-001');
  assert.ok(annual?.linkedFormula === 'RTE-901', 'the annual rate step names the company formula');
  const monthly = plain.rates.dailyRate * 261 / 12;
  assert.ok(Math.abs(line.rates.dailyRate - Math.round(monthly * 13 / 261 * 100) / 100) < 0.02, 'the daily rate comes from monthly × 13');
  const before = lineFor('EMP-1002', baseTransaction(), replacing([assigned(ANNUAL13, { effectivityDate: '2025-12-01', employeeGroup: null })]));
  assert.equal(before.rates.dailyRate, plain.rates.dailyRate, 'before its Effectivity Date the built-in applies');
  assert.ok(!before.steps.some(item => item.code === 'RTE-001'));
});

test('the Employee Group of the assignment decides who the replacing formula covers', () => {
  const employee = findRosterEmployee('EMP-1002');
  const other = employee.group === 'Managers' ? 'Rank and File' : 'Managers';
  const rows = replacementRows([assigned(ANNUAL13, { effectivityDate: '2025-01-01', employeeGroup: FV.employeeGroupFromText(other) })]);
  assert.deepEqual(replacementsInForce(rows, '2025-11-30', employee), {});
  assert.equal(replacementsInForce(rows, '2025-11-30', { ...employee, group: other })['RTE-001'].formulaCode, 'RTE-901');
  assert.equal(replacementsInForce(rows, '2025-11-30')['RTE-001'].formulaCode, 'RTE-901', 'company-wide view lists it');
  assert.equal(formulaInForce(assigned(ANNUAL13, { effectivityDate: '2026-01-01' }), { asOf: '2025-12-31' }).inForce, false);
});

test('the Employee Masterfile Basic Pay rates follow a replacing formula in force', () => {
  const library = [assigned(ANNUAL13, { effectivityDate: '2026-01-01', employeeGroup: null })];
  const plain = basicPayRates({ amount: 30000, payType: 'Monthly', workDays: 261, workHours: 8 }, { library, asOf: '2025-12-31' });
  assert.equal(plain.annualRate, 360000);
  assert.equal(plain.replaced.length, 0);
  const rates = basicPayRates({ amount: 30000, payType: 'Monthly', workDays: 261, workHours: 8 }, { library, asOf: '2026-01-01' });
  assert.equal(rates.annualRate, 390000);
  assert.equal(rates.monthlyRate, 30000);
  assert.ok(Math.abs(rates.dailyRate - 390000 / 261) < 1e-9);
  assert.ok(Math.abs(rates.hourlyRate - 390000 / 261 / 8) < 1e-9);
  assert.equal(rates.replaced[0].formulaCode, 'RTE-901');
  const daily = basicPayRates({ amount: 645, payType: 'Daily', workDays: 313, workHours: 8 }, { library, asOf: '2026-01-01' });
  assert.equal(daily.dailyRate, 645, "a daily-paid employee's own rate is kept");
});

test('a mapped pay item formula applies only from its Effectivity Date', () => {
  const formula = { code: 'ERN-950', name: 'Rice x2', category: 'Earnings', expression: '1000 * 2', status: 'Active', version: '1.0', assignment: { effectivityDate: '2026-01-01', employeeGroup: null } };
  assert.equal(formulaInForce(formula, { asOf: '2025-11-30' }).inForce, false);
  assert.equal(formulaInForce(formula, { asOf: '2026-01-15' }).inForce, true);
});

test('Company assignment upload: every row is checked and nothing is saved when one fails', () => {
  const formulas = [{ code: 'BAS-001', name: 'Daily Rate', scope: 'Atlas standard' }, { code: 'CLT-001', name: 'Client only', scope: 'Client-specific', ownerCompanyId: 'B' }];
  const companies = [{ companyId: 'A', companyCode: 'ABC' }, { companyId: 'B', companyCode: 'XYZ' }];
  const header = FV.ASSIGNMENT_UPLOAD_COLUMNS;
  const good = FV.checkAssignmentUpload([header, ['BAS-001', 'ABC', 'Active', 'Rank and File, Supervisors', 'EMP-1002', '01/01/2027']], { formulas, companies });
  assert.equal(good.ok, true);
  assert.deepEqual(good.rows[0].patch.employeeGroup.groups, ['Rank and File', 'Supervisors']);
  assert.deepEqual(good.rows[0].patch.employeeGroup.names, ['EMP-1002']);
  assert.equal(good.rows[0].patch.effectivityDate, '2027-01-01');
  const bad = FV.checkAssignmentUpload([header, ['BAS-001', 'ABC', 'Active', '', '', '01/01/2027'], ['CLT-001', 'ABC', 'Active', '', '', ''], ['XXX-1', 'NOPE', 'Maybe', '', '', '13/40/2027']], { formulas, companies });
  assert.equal(bad.ok, false);
  assert.equal(bad.rows.length, 2);
  assert.match(bad.rows[0].problems.join(' '), /client-specific/);
  assert.match(bad.rows[0].problems.join(' '), /Effectivity Date is required/);
  assert.match(bad.rows[1].problems.join(' '), /not a formula/);
  assert.match(bad.rows[1].problems.join(' '), /not a company/);
  assert.equal(FV.employeeGroupText(FV.employeeGroupFromText('')), 'All Employee Group');
});

/* 17 Dec 2026 (later): a formula P&A made is never used before it starts; Masterfile allowances and loan interest;
   the Computational Basis filters. */
import { allowanceRates, effectivityOf, loanInterest, localDateOf } from '../src/formulaReplacements.js';
import { pickVersion } from '../src/formulaVersioning.js';
import { applyFilters } from '../src/cbFilters.js';

test('a formula P&A made starts on the later of its own first date and its Effectivity Date', () => {
  const made = { ...ANNUAL13, approval: { state: 'Approved', by: 'P&A Admin' }, firstEffectiveDate: '2026-12-17' };
  assert.equal(effectivityOf({ ...made, assignment: { effectivityDate: '2026-01-01' } }), '2026-12-17', 'an earlier assignment date cannot put it in force before it existed');
  assert.equal(effectivityOf({ ...made, assignment: { effectivityDate: '2027-01-01' } }), '2027-01-01');
  assert.equal(effectivityOf({ ...ANNUAL13, effectiveDate: '2026-01-01', assignment: { effectivityDate: '2025-01-01' } }), '2025-01-01', 'an Atlas baseline formula keeps its assignment date');
  assert.equal(formulaInForce({ ...made, assignment: { effectivityDate: '2026-01-01' } }, { asOf: '2026-12-16' }).inForce, false);
  assert.equal(replacementsInForce(replacementRows([{ ...made, assignment: { effectivityDate: '2026-01-01' } }]), '2026-12-16')['RTE-001'], undefined);
});

test('payroll does not use a version of a P&A formula before its first version starts', () => {
  const made = { ...ANNUAL13, approval: { state: 'Approved' }, effectiveDate: '2026-12-17' };
  const picked = pickVersion(made, [{ code: 'RTE-901', version: '1.0', effectiveDate: '2026-12-17', expression: made.expression }], null, '2025-11-30');
  assert.equal(picked.state, 'not yet');
  assert.equal(picked.item.status, 'Inactive');
  assert.equal(picked.item.notYetFrom, '2026-12-17');
  const baseline = pickVersion({ ...ANNUAL13, effectiveDate: '2026-12-17' }, [], null, '2025-11-30');
  assert.equal(baseline.state, 'current', 'Atlas baseline formulas are not stranded');
});

test('a formula chosen for one transaction must be in force on its payout date', () => {
  const library = [{ ...ANNUAL13, code: 'BAS-901', replaces: '', expression: '{{monthly_basic}} * 12 / 261', approval: { state: 'Approved' }, firstEffectiveDate: '2026-12-17', assignment: { effectivityDate: '2026-12-17' } }];
  assert.match(FV.runChoiceProblem([{ amountCode: 'BAS-001', formulaCode: 'BAS-901' }], { library, reason: 'x', asOf: '2025-11-30' }), /takes effect on 12\/17\/2026/);
  assert.equal(FV.runChoiceProblem([{ amountCode: 'BAS-001', formulaCode: 'BAS-901' }], { library, reason: 'x', asOf: '2026-12-31' }), '');
});

test('Variable Allowances rates and loan interest follow a replacing formula in force', () => {
  const allowance = { code: 'ALW-901', name: 'Allowance with 13th month', expression: '{{allowance_amount}} * 13', status: 'Active', replaces: 'ALW-001', assignment: { effectivityDate: '2026-01-01' } };
  assert.equal(allowanceRates({ amount: 2000, unitBasis: 'Monthly' }, { library: [allowance], asOf: '2025-12-31' }).annualRate, 24000);
  const rates = allowanceRates({ amount: 2000, unitBasis: 'Monthly', workDays: 261, workHours: 8 }, { library: [allowance], asOf: '2026-01-01' });
  assert.equal(rates.annualRate, 26000);
  assert.ok(Math.abs(rates.dailyRate - 26000 / 261) < 0.001, 'the daily rate follows the new annual rate');
  assert.equal(rates.replaced[0].formulaCode, 'ALW-901');
  const flat = { code: 'LON-901', name: 'Flat loan interest', expression: '{{loan_principal}} * {{loan_interest_rate}} / 100', status: 'Active', replaces: 'LON-001', assignment: { effectivityDate: '2026-01-01' } };
  assert.equal(loanInterest({ principal: 50000, rate: 6, terms: 24 }, { library: [flat], asOf: '2025-06-01' }).interest, 6000, 'built-in: 50,000 × 6% × 24 ÷ 12');
  assert.equal(loanInterest({ principal: 50000, rate: 6, terms: 24 }, { library: [flat], asOf: '2026-02-01' }).interest, 3000);
  assert.ok(FV.amountByCode('LON-001') && !FV.amountByCode('LON-001').locked && FV.amountByCode('LON-001').payroll === false);
});

test('saved stamps show the local day, and the Computational Basis filters combine like the Filter Table', () => {
  assert.equal(localDateOf('2026-12-17'), '2026-12-17');
  const rows = [{ code: 'BAS-001', category: 'Basic Pay', status: 'Active' }, { code: 'ERN-002', category: 'Earnings', status: 'Inactive' }, { code: 'ERN-003', category: 'Earnings', status: 'Active' }];
  const criteria = [{ key: 'code', kind: 'text' }, { key: 'category', kind: 'list' }, { key: 'status', kind: 'list', get: row => row.status }];
  assert.deepEqual(applyFilters(rows, criteria, { category: ['Earnings'], status: ['Active'] }).map(row => row.code), ['ERN-003']);
  assert.deepEqual(applyFilters(rows, criteria, { code: 'ern' }).map(row => row.code), ['ERN-002', 'ERN-003']);
  assert.equal(applyFilters(rows, criteria, {}).length, 3);
});

/* 17 Dec 2026 (later): statutory tables and reference tables read by range; one row in force per name or amount;
   Global Standard. */
import { effectiveVersionIn as versionIn } from '../src/statutorySchedules.js';
import { computationScope, FORMULA_SCOPES } from '../src/computationGovernance.js';

const statutoryOn = asOf => { const data = seedStatutoryData(); return Object.fromEntries(Object.keys(data).map(agency => [agency, versionIn(data, agency, asOf)])); };

test('a statutory table variable uses the row whose range holds each employee\'s amount', () => {
  const statutory = statutoryOn('2026-06-30');
  const wtax = { code: 'wtax', name: 'Withholding tax by table', sourceKind: 'statutory', statutoryAgency: 'tax', statutoryValue: 'tax', lookupToken: 'taxable_income' };
  const values = amount => FV.variableValuesFor('{{wtax}}', { variables: [wtax], supplied: { taxable_income: amount }, employee: { employeeId: 'E1' }, context: { statutory }, transaction: { paymentMode: 'Monthly' } });
  assert.equal(values(15000).values.wtax, 0, 'first bracket');
  assert.equal(values(40000).values.wtax, 3208.33, 'third bracket: fixed tax plus rate on the excess');
  const sss = FV.statutoryLookupValue({ statutoryAgency: 'sss', statutoryValue: 'employee' }, { statutory, amount: 30000 });
  assert.equal(sss.value, 1500);
  assert.match(FV.statutoryLookupValue({ statutoryAgency: 'sss', statutoryValue: 'employee' }, { statutory: {}, amount: 30000 }).reason, /no SSS Contribution Table is in force/);
  assert.equal(FV.variableProblem({ ...FV.newVariable(), code: 'wt', name: 'W', sourceKind: 'statutory', statutoryAgency: 'tax', statutoryValue: 'tax' }, []), 'Choose the amount that picks the row.');
});

test('a reference table can be read by range, and only one row may cover an amount', () => {
  const refs = [{ code: 'REF-901', version: '1.0', entries: [{ key: '0.00 - 10,000.00', value: '500' }, { key: '10,000.01 - 20,000.00', value: '800' }, { key: '20,000.01 and above', value: '1,200' }] }];
  const band = { code: 'band', name: 'Band', sourceKind: 'reference', referenceMode: 'range', referenceCode: 'REF-901', lookupToken: 'pay' };
  const pay = amount => ({ code: 'pay', name: 'Pay', sourceKind: 'fixed', fixedValue: String(amount) });
  const read = amount => FV.variableValuesFor('{{band}}', { variables: [band, pay(amount)], references: refs, employee: { employeeId: 'E1' } }).values.band;
  assert.equal(read(9999), 500); assert.equal(read(10000.005), 500, 'the centavo gap belongs to the lower row'); assert.equal(read(15000), 800); assert.equal(read(99999), 1200);
  assert.equal(FV.referenceRowsProblem(refs[0].entries), '');
  assert.match(FV.referenceRowsProblem([{ key: 'Employee rate', value: '5%' }, { key: 'employee rate ', value: '6%' }]), /is there twice/);
  assert.match(FV.referenceRowsProblem([{ key: '0 - 100', value: '1' }, { key: '100 - 200', value: '2' }]), /overlap/);
  assert.match(FV.referenceRangeValue([{ code: 'R', entries: [{ key: '0 - 100', value: '1' }, { key: '50 - 200', value: '2' }] }], 'R', 75).reason, /only one row may be in force/);
  assert.equal(FV.rowRange('Employee rate'), null);
});

test('Atlas standard is now called Global Standard, and old records and uploads still read', () => {
  assert.deepEqual([...FORMULA_SCOPES], ['Global Standard', 'Client-specific']);
  assert.equal(computationScope({ scope: 'Atlas standard' }), 'Global Standard');
});

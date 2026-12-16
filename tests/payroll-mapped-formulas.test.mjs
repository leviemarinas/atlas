import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * The payroll transaction uses a formula mapped on the company's Overtime,
 * Variable Allowance and Benefits & Leave records, and shares the values its
 * own steps work out (statutory rates and ceilings, tax rate, take-home base…)
 * with formulas mapped on later pay items. Nothing in those modules changes:
 * the transaction reads them. (2 Dec 2026)
 */
import { defaultHrmData } from '../src/hrmData.js';
import { employeeRoster, findRosterEmployee } from '../src/employeeRoster.js';
import { effectiveVersionIn, seedStatutoryData } from '../src/statutorySchedules.js';
import { seedComputations } from '../src/computationCatalog.js';
import { computeEmployeeLine } from '../src/payrollEngine.js';
import { ENGINE_SUPPLIED_FIELDS } from '../src/computationBindings.js';

const hrm = defaultHrmData('ABC-PH-001');
const statutoryData = seedStatutoryData();
const transaction = (overrides = {}) => ({
  transactionNumber: 'PR-TEST', payrollType: 'Regular', paymentMode: 'Semi-monthly', year: 2025, month: 'November', frequency: 'Second Half',
  periodStart: '2025-11-16', periodEnd: '2025-11-30', timekeepingStart: '2025-11-01', timekeepingEnd: '2025-11-15', payoutDate: '2025-11-30',
  ...overrides,
  config: {
    workDaysPerYear: 261, workHoursPerDay: 8, computeAllowableDeduction: true, statutoryAgencies: { sss: true, philhealth: true, pagibig: true, sssWisp: true },
    statutorySchedule: 'Every payroll (split)', computeTax: true, computeBasicPayAdjustment: true, computeOvertimeAdjustment: true,
    computeAttendanceAdjustment: { absences: true, late: true, undertime: true },
    thirteenthMonth: { enabled: false, basis: 'Pre-defined (Computational Basis)', ntThreshold: 90000, bonusTypes: ['13th Month Pay'] },
    ...(overrides.config || {}),
  },
  population: { mode: 'Active/Inactive in 201', includeOnHold: false, included: [], excluded: [] },
});
const context = (overrides = {}) => ({
  employees: employeeRoster, salaryInformation: hrm.salaryInformation, timeLogs: hrm.timeLogs, loanSchedules: hrm.loanInquiries,
  registers: { earnings: [], deductions: [], bonuses: [], payCodes: [] },
  statutory: Object.fromEntries(Object.keys(statutoryData).map(agency => [agency, effectiveVersionIn(statutoryData, agency, '2025-11-30')])),
  computations: seedComputations(), policies: {}, ...overrides,
});
const run = (employeeId, overrides = {}, txn = transaction()) => computeEmployeeLine({ employee: findRosterEmployee(employeeId), transaction: txn, context: context(overrides) });

const REST_DAY_OT = 'EMP-1004'; // approved Rest Day overtime in the November 2025 cut-off of the demo data
const restDay = line => line.earnings.find(item => item.name === 'Overtime — Rest Day');

test('a formula mapped on the Overtime record prices that overtime in the payroll transaction', () => {
  const builtIn = restDay(run(REST_DAY_OT));
  assert.ok(builtIn?.amount > 0, 'the demo employee has Rest Day overtime');
  const overtime = [{
    code: 'OT-RD', name: 'Rest Day Overtime', type: 'Rest Day', regularOvertime: '130', status: 'Active',
    computationCode: 'ERN-002',
    computationBindings: { hourly_rate: { kind: 'runtime' }, ot_hours: { kind: 'runtime' }, ot_rate: { kind: 'fixed', value: '2' } },
  }];
  const line = run(REST_DAY_OT, { serviceConfig: { overtime } });
  const mapped = restDay(line);
  assert.ok(mapped.amount > builtIn.amount, `the mapped 2× formula pays more than the built-in rate (${mapped.amount} > ${builtIn.amount})`);
  assert.equal(mapped.amount, Math.round(mapped.hours * 2 * line.steps.find(step => step.code === 'ERN-002' && step.source === 'Services Information binding').inputs.hourly_rate * 100) / 100);
});

test('an Overtime record with no formula keeps the built-in overtime', () => {
  const overtime = [{ code: 'OT-RD', name: 'Rest Day Overtime', type: 'Rest Day', regularOvertime: '130', status: 'Active' }];
  assert.equal(restDay(run(REST_DAY_OT, { serviceConfig: { overtime } })).amount, restDay(run(REST_DAY_OT)).amount);
  assert.ok(!run(REST_DAY_OT, { serviceConfig: { overtime } }).steps.some(step => step.source === 'Services Information binding'));
});

const VA_EMPLOYEE = 'EMP-1003';
const vaRun = serviceConfig => computeEmployeeLine({
  employee: findRosterEmployee(VA_EMPLOYEE),
  transaction: { ...transaction(), overrides: { [VA_EMPLOYEE]: { variableAllowances: [{ code: 'VA-001', hours: '10', rate: '50' }] } } },
  context: context({ variableAllowances: [{ code: 'VA-001', name: 'Hazard Allowance', taxable: 'Yes' }], ...(serviceConfig ? { serviceConfig } : {}) }),
}).earnings.find(item => item.name === 'Hazard Allowance');

test('a formula mapped on the Variable Allowance record prices the hours and rate entered on the transaction', () => {
  assert.equal(vaRun().amount, 500, '10 hours × ₱50, built in');
  const allowances = [{ code: 'VA-001', name: 'Hazard Allowance', status: 'Active', computationCode: 'ERN-005',
    computationBindings: { allowance_units: { kind: 'fixed', value: '10' }, allowance_unit_rate: { kind: 'fixed', value: '80' } } }];
  const mapped = vaRun({ allowances });
  assert.equal(mapped.amount, 800, 'the mapped formula: 10 × ₱80');
  assert.equal(mapped.source, 'Variable allowance (mapped formula)');
});

test('the payroll transaction supplies the values its steps work out to formulas mapped on later pay items', () => {
  for (const token of ['philhealth_rate', 'hdmf_rate', 'philhealth_ceiling', 'hdmf_ceiling', 'sss_ceiling', 'tax_rate', 'tax_offset', 'take_home_base', 'previous_employer_taxable', 'previous_employer_tax_withheld', 'old_daily_rate', 'new_daily_rate', 'working_days']) {
    assert.ok(ENGINE_SUPPLIED_FIELDS.includes(token), `${token} is supplied by payroll`);
  }
  // A company deduction mapped to the PhilHealth formula reads the rate and ceiling payroll looked up, not zeros.
  const id = 'EMP-1003';
  const salaryInformation = hrm.salaryInformation.map(info => (info.employeeId !== id ? info : {
    ...info, companyDeductions: [...(info.companyDeductions || []), { deductionName: 'PhilHealth Top-up', amountOfDeduction: 1, totalBalance: 99999, startDate: '2025-01-01', endDate: '2026-12-31' }],
  }));
  const deductions = [{ code: 'DED-PH', name: 'PhilHealth Top-up', status: 'Active', computationCode: 'GOV-002',
    computationBindings: { monthly_basic: { kind: 'runtime' }, philhealth_ceiling: { kind: 'runtime' }, philhealth_rate: { kind: 'runtime' } } }];
  const line = run(id, { salaryInformation, serviceConfig: { deductions } });
  const step = line.steps.find(item => item.code === 'GOV-002' && item.source === 'Services Information binding');
  assert.ok(step, 'the mapped deduction is priced by GOV-002');
  assert.equal(step.inputs.philhealth_rate, 0.025, 'the PhilHealth rate payroll looked up reached the formula');
  assert.ok(step.inputs.philhealth_ceiling > 0, 'and the ceiling of the PhilHealth table in force');
  assert.ok(step.amount > 1, `the deduction is the formula's result (${step.amount}), not the configured 1`);
});

test('the SSS, PhilHealth and HDMF steps record the variables their formulas name', () => {
  const line = run('EMP-1003');
  const sss = line.steps.find(step => step.code === 'GOV-001' && step.inputs.sss_msc !== undefined);
  assert.ok(sss, 'the SSS step is in the trace');
  for (const key of ['monthly_basic', 'sss_msc', 'sss_ceiling', 'sss_rate']) assert.ok(Number(sss.inputs[key]) > 0, `${key} is recorded`);
  assert.match(sss.detail, /SSS uses the contribution bracket/);
  assert.match(sss.detail, new RegExp(`MSC ₱${Number(sss.inputs.sss_msc).toLocaleString()}`), 'the MSC in the inputs is the one the detail names');
  const philhealth = line.steps.find(step => step.code === 'GOV-002');
  assert.ok(philhealth.inputs.philhealth_ceiling > 0 && philhealth.inputs.philhealth_rate > 0);
  const hdmf = line.steps.find(step => step.code === 'GOV-003');
  assert.ok(hdmf.inputs.hdmf_ceiling > 0 && hdmf.inputs.hdmf_rate > 0);
});

test('a per-day allowance can take its units from the days worked in the cut-off', () => {
  const id = 'EMP-1003';
  const earnings = [{ code: 'ALL-001', name: 'Meal Allowance', status: 'Active', computationCode: 'ERN-005',
    computationBindings: { allowance_units: { kind: 'runtime' }, allowance_unit_rate: { kind: 'fixed', value: '100' } } }];
  const line = run(id, { serviceConfig: { earnings } });
  const step = line.steps.find(item => item.code === 'ERN-005' && /Meal Allowance/.test(item.label));
  assert.ok(step, 'Meal Allowance is priced by ERN-005');
  assert.equal(step.inputs.allowance_units, line.attendance.daysWorked, 'units are the days worked');
  assert.equal(line.earnings.find(item => item.name === 'Meal Allowance').amount, line.attendance.daysWorked * 100);
});

test('provident and pension fund lines print BEN-002 and BEN-003 for reference, amounts from Payroll Controls (3 Dec 2026)', () => {
  const funds = [
    { code: 'PF-001', name: 'Employee Provident Fund', fundType: 'Provident Fund', basis: 'Basic Pay', employeeRate: 5, employerRate: 5 },
    { code: 'PEN-001', name: 'Company Pension Plan', fundType: 'Pension Fund', basis: 'Basic Pay', employeeRate: 0, employerRate: 8 },
  ];
  const line = run('EMP-1001', {}, transaction({ config: { funds } }));
  const provident = line.steps.find(step => step.code === 'BEN-002');
  const pension = line.steps.find(step => step.code === 'BEN-003');
  assert.ok(provident && pension, 'both fund lines are traced');
  assert.equal(provident.expression, '{{monthly_basic}} * {{provident_rate}}');
  assert.equal(provident.inputs.provident_rate, 0.05);
  assert.equal(provident.amount, Math.round(provident.inputs.fund_basis * 5) / 100);
  assert.equal(pension.amount, 0, 'the pension plan has no employee share');
  assert.equal(pension.inputs.employer_rate, 0.08);
  assert.match(pension.label, /PEN-001/);
});

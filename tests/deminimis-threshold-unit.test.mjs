import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultHrmData } from '../src/hrmData.js';
import { employeeRoster, findRosterEmployee } from '../src/employeeRoster.js';
import { agencyDefinitions, DM_UNIT_PERCENT, effectiveVersionIn, migrateDeMinimisRow, seedStatutoryData, seedVersion, semesterOf, splitDeMinimis } from '../src/statutorySchedules.js';
import { seedComputations } from '../src/computationCatalog.js';
import { computeEmployeeLine } from '../src/payrollEngine.js';

const hrm = defaultHrmData('ABC-PH-001');
const statutoryData = seedStatutoryData();

const transaction = (config = {}, overrides = {}) => ({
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
    ...config,
  },
  population: { mode: 'Active/Inactive in 201', includeOnHold: false, included: [], excluded: [] },
  overrides: {},
});

const context = (overrides = {}) => ({
  employees: employeeRoster,
  salaryInformation: hrm.salaryInformation,
  timeLogs: hrm.timeLogs,
  loanSchedules: hrm.loanInquiries,
  registers: { earnings: [], deductions: [], bonuses: [], payCodes: [] },
  statutory: Object.fromEntries(Object.keys(statutoryData).map(agency => [agency, effectiveVersionIn(statutoryData, agency, '2025-11-30')])),
  policies: { takeHome: { enabled: false } },
  hierarchy: [],
  computations: seedComputations(),
  bonusCeiling: 90000,
  ...overrides,
});

const lineFor = (employee, tx = transaction(), ctx = context()) => computeEmployeeLine({ employee, transaction: tx, context: ctx });

// De Minimis Threshold Unit, Per Day and Per Semester; Excess Treatment removed (10 Dec 2026).
const UNIFORM = 'Uniform and Clothing Allowance';
const paidBefore = (year, months = {}) => ({ [`EMP-1001|${UNIFORM}`]: { year, months } });
const withUniform = changes => {
  const statutory = context().statutory;
  return { ...statutory, deMinimis: { ...statutory.deMinimis, rows: statutory.deMinimis.rows.map(row => (row.benefitName === UNIFORM ? { ...row, ...changes } : row)) } };
};
const uniformLine = (ctx, tx = transaction()) => lineFor(findRosterEmployee('EMP-1001'), tx, context(ctx));
const nonTaxable = line => line.earnings.find(item => item.name === UNIFORM && item.classification === 'De Minimis')?.amount;

test('the 2026 De Minimis version follows Annex A with a Threshold Unit and no Excess Treatment', () => {
  const rows = Object.fromEntries(seedVersion('deMinimis', 2026).rows.map(row => [row.benefitCode, row]));
  assert.deepEqual([rows['DM-RICE'].ceiling, rows['DM-RICE'].frequency], [2500, 'Monthly']);
  assert.deepEqual([rows['DM-LAUNDRY'].ceiling, rows['DM-LAUNDRY'].frequency], [400, 'Monthly']);
  assert.deepEqual([rows['DM-MED'].ceiling, rows['DM-MED'].frequency], [2000, 'Semi-Annual']);
  assert.deepEqual([rows['DM-MEAL'].thresholdUnit, rows['DM-MEAL'].ceiling, rows['DM-MEAL'].frequency], [DM_UNIT_PERCENT, 30, 'Daily']);
  assert.equal(rows['DM-CBA'].thresholdUnit, 'Amount');
  assert.ok(Object.values(rows).every(row => !('excessTreatment' in row)));
  const fields = agencyDefinitions.deMinimis.fields.map(([key]) => key);
  assert.ok(fields.includes('thresholdUnit') && !fields.includes('excessTreatment'));
  assert.deepEqual(agencyDefinitions.deMinimis.fields.find(([key]) => key === 'frequency')[3], ['Annual', 'Semi-Annual', 'Monthly', 'Daily']);
});

test('saved De Minimis rows become Amount rows; untouched 2026 seed rows take the Annex A ceiling', () => {
  const old = { benefitCode: 'DM-RICE', benefitName: 'Rice Subsidy', ceiling: 30000, frequency: 'Annual', excessTreatment: 'Stop Payment' };
  assert.deepEqual(migrateDeMinimisRow(old, '2026-01-01'), { benefitCode: 'DM-RICE', benefitName: 'Rice Subsidy', thresholdUnit: 'Amount', ceiling: 2500, frequency: 'Monthly' });
  assert.deepEqual(migrateDeMinimisRow({ ...old, ceiling: 28000 }, '2026-01-01'), { benefitCode: 'DM-RICE', benefitName: 'Rice Subsidy', thresholdUnit: 'Amount', ceiling: 28000, frequency: 'Annual' }, 'an edited ceiling is kept');
  const meal2025 = migrateDeMinimisRow({ benefitCode: 'DM-MEAL', benefitName: 'Meal', ceiling: 30000, frequency: 'Annual' }, '2025-01-01');
  assert.deepEqual([meal2025.thresholdUnit, meal2025.ceiling], ['Amount', 30000], 'a 2025 version is not touched');
  const meal2026 = migrateDeMinimisRow({ benefitCode: 'DM-MEAL', benefitName: 'Meal', ceiling: 30000, frequency: 'Annual' }, '2026-01-01');
  assert.deepEqual([meal2026.thresholdUnit, meal2026.ceiling, meal2026.frequency], [DM_UNIT_PERCENT, 30, 'Daily']);
});

test('a % of Minimum Wage ceiling is that percent of the daily minimum wage, times the days for Per Day', () => {
  const version = seedVersion('deMinimis', 2026);
  const meal = splitDeMinimis(version, 'DM-MEAL', 500, 0, { minimumWage: 695, days: 2 });
  assert.deepEqual([meal.ceiling, meal.nonTaxable, meal.taxable], [417, 417, 83], '30% × ₱695 × 2 days');
  assert.equal(splitDeMinimis(version, 'DM-MEAL', 500, 0, { minimumWage: 0, days: 2 }).taxable, 500, 'no minimum wage: all taxable');
  assert.equal(splitDeMinimis(version, 'DM-RICE', 3000, 0).taxable, 500, 'the excess is always taxable');
  assert.equal(semesterOf('2026-03-31'), '2026-H1');
  assert.equal(semesterOf('2026-07'), '2026-H2');
});

test('a Per Semester basis counts only what payrolls of the same half year paid', () => {
  const statutory = withUniform({ frequency: 'Semi-Annual' });
  const earlierHalf = uniformLine({ statutory, deMinimisUsed: paidBefore(7000, { '2025-03': 7000 }) });
  assert.ok(nonTaxable(earlierHalf) > 0, 'January to June does not count against a November payroll');
  const sameHalf = uniformLine({ statutory, deMinimisUsed: paidBefore(7000, { '2025-08': 7000 }) });
  assert.equal(nonTaxable(sameHalf), 0, 'August already used the July to December threshold');
});

test('a Per Day % of Minimum Wage ceiling uses the Basic Pay place and the overtime days', () => {
  const statutory = withUniform({ thresholdUnit: DM_UNIT_PERCENT, ceiling: 30, frequency: 'Daily' });
  const employees = employeeRoster.map(employee => (employee.employeeId !== 'EMP-1001' ? employee
    : { ...employee, payroll: { ...employee.payroll, mweRegion: 'NCR', mweLocality: 'City', mweLocalityName: 'Manila' } }));
  const tx = transaction();
  const line = lineFor(employees.find(employee => employee.employeeId === 'EMP-1001'), tx, context({ statutory, employees, deMinimisUsed: {} }));
  const record = line.steps.find(step => step.code === 'DMN-001' && /Uniform/.test(step.detail));
  assert.ok(record, 'the threshold step is recorded');
  // Manila with no Sector: the lowest Manila rate (₱658); EMP-1001 has 2 days with approved overtime in the period.
  assert.match(record.detail, /₱394\.8 daily threshold \(30% of ₱658 minimum wage × 2 overtime\/night-shift days\)/);
  const noPlace = uniformLine({ statutory, deMinimisUsed: {} }, tx);
  assert.equal(nonTaxable(noPlace), 0, 'without a place there is no minimum wage, so nothing stays non-taxable');
  assert.ok(noPlace.exceptions.some(item => /no minimum wage was found/.test(item.message)));
});

// The De Minimis Leave Threshold is linked to the statutory Unused Leave Conversion row (Days), 10 Dec 2026.
import { deMinimisLeaveDays, withLeaveRow } from '../src/statutorySchedules.js';
import { leaveThresholdFor } from '../src/leaveThreshold.js';

test('the statutory table holds the leave days as an Unused Leave Conversion row in Days', () => {
  const leave2026 = seedVersion('deMinimis', 2026).rows.find(row => row.benefitCode === 'DM-LEAVE');
  assert.deepEqual([leave2026.benefitName, leave2026.thresholdUnit, leave2026.ceiling, leave2026.frequency], ['Unused Leave Conversion', 'Days', 12, 'Annual']);
  assert.equal(deMinimisLeaveDays(seedVersion('deMinimis', 2025)), 10, 'RR 11-2018 before 2026');
  const saved = { effectiveDate: '2026-01-01', rows: [{ id: 1, benefitCode: 'DM-RICE', benefitName: 'Rice Subsidy', ceiling: 2500, frequency: 'Monthly' }] };
  assert.equal(withLeaveRow(saved).rows.length, 2, 'a version saved without the row gets it');
  assert.equal(deMinimisLeaveDays({ ...saved, rows: [...saved.rows, { benefitCode: 'DM-LEAVE', benefitName: 'Unused Leave Conversion', thresholdUnit: 'Days', ceiling: 15 }] }), 15, 'P&A can change it');
  assert.equal(leaveThresholdFor([], '2026-03-31', deMinimisLeaveDays(saved)).days, 12);
});

// 14 Dec 2026 (client): Annual, Semi-Annual, Monthly, Daily; Region Wage on the Employee Record; Hold Date on a version.
test('the Ceiling Frequency choices are Annual, Semi-Annual, Monthly and Daily; older names are renamed', () => {
  const row = name => migrateDeMinimisRow({ benefitCode: 'X', benefitName: 'X', ceiling: 1, frequency: name, thresholdUnit: 'Amount' }, '2025-01-01').frequency;
  assert.deepEqual(['Per Semester', 'Per Day', 'Per Payroll', 'Annual', 'Monthly'].map(row), ['Semi-Annual', 'Daily', 'Monthly', 'Annual', 'Monthly']);
});

test('an employee who is not a minimum wage earner uses the Region Wage on the Employee Record', () => {
  const statutory = withUniform({ thresholdUnit: DM_UNIT_PERCENT, ceiling: 30, frequency: 'Daily' });
  const place = { mweRegion: 'NCR', mweLocality: 'City', mweLocalityName: 'Manila' };
  const regionWage = 'MWE-2026-005 · CAR · City · All Sectors';
  const run = payroll => {
    const employees = employeeRoster.map(employee => (employee.employeeId !== 'EMP-1001' ? employee : { ...employee, payroll: { ...employee.payroll, ...payroll } }));
    const line = lineFor(employees.find(employee => employee.employeeId === 'EMP-1001'), transaction(), context({ statutory, employees, deMinimisUsed: {} }));
    return line.steps.find(step => step.code === 'DMN-001' && /Uniform/.test(step.detail)).detail;
  };
  assert.match(run({ mwe: 'No', ...place, regionWage }), /30% of ₱470 minimum wage/, 'Baguio before its wage order: the old rate ₱470');
  assert.match(run({ mwe: 'Yes', ...place, regionWage }), /30% of ₱658 minimum wage/, 'a minimum wage earner keeps the place on Basic Pay');
  assert.match(run({ mwe: 'No', ...place }), /30% of ₱658 minimum wage/, 'no Region Wage: the place on Basic Pay');
});

test('a De Minimis version with a Hold Date is not used for payrolls dated on or after it', () => {
  const data = { deMinimis: [
    { id: 'a', code: 'DMN-2025-001', effectiveDate: '2025-01-01', status: 'Active', rows: [] },
    { id: 'b', code: 'DMN-2026-001', effectiveDate: '2026-01-01', status: 'Active', holdDate: '2026-11-30', rows: [] },
  ] };
  assert.equal(effectiveVersionIn(data, 'deMinimis', '2026-11-15').code, 'DMN-2026-001');
  assert.equal(effectiveVersionIn(data, 'deMinimis', '2026-11-30').code, 'DMN-2025-001', 'on the Hold Date it counts as Inactive');
});

test('Region Wage sits beside Office Location and payroll reads it from the Employee Record', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/EmployeeMasterfileModules.jsx', import.meta.url), 'utf8');
  assert.match(source, /\['officeLocation', 'Office Location'[^\n]*\n[^\n]*\n[^\n]*\n\s*\['regionWage', 'Region Wage \(Basis for OT Meal Threshold\)', 'select'/);
  const { withRegionWage } = await import('../src/payrollRuns.js');
  const storage = { getItem: key => (key === 'atlas-record-0000112345-v2' ? JSON.stringify({ regionWage: 'MWE-2026-005 · CAR' }) : null) };
  const [withWage, without] = withRegionWage([{ code: '0000112345', payroll: { mwe: 'No' } }, { code: '0000999999', payroll: {} }], storage);
  assert.equal(withWage.payroll.regionWage, 'MWE-2026-005 · CAR');
  assert.equal(without.payroll.regionWage, undefined);
});

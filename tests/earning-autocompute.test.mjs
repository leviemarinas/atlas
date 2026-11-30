/**
 * Earning Configuration › Auto-compute (30 Oct 2026): payroll works an earning out from its
 * Computation Basis, Unit and Work Days when the employee holds it with no amount typed.
 * A typed amount always wins; Negative Computation reverses the sign; an earning
 * "Included in computing the daily/hourly rate" raises the rate absences are priced at.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultHrmData } from '../src/hrmData.js';
import { employeeRoster, findRosterEmployee } from '../src/employeeRoster.js';
import { effectiveVersionIn, seedStatutoryData } from '../src/statutorySchedules.js';
import { seedComputations } from '../src/computationCatalog.js';
import { autoComputeEarning, computeEmployeeLine } from '../src/payrollEngine.js';
import { overlayMasterfile } from '../src/employeePayrollBridge.js';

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
const EMP = 'EMP-1003';
const withEarning = (row) => hrm.salaryInformation.map(info => (info.employeeId !== EMP ? info : { ...info, earnings: [...info.earnings, row] }));
const held = (name, amount) => ({ earningCode: 'ERN-T1', earningName: name, earningsAmount: amount || 0, classification: 'Taxable Allowance', frequency: 'Semi-monthly', periodStart: '2025-01-01', ...(amount === undefined ? { autoCompute: true } : {}) });
const line = (salaryInformation, earnings, txn = transaction()) => computeEmployeeLine({ employee: findRosterEmployee(EMP), transaction: txn, context: context({ salaryInformation, serviceConfig: { earnings } }) });
const earningOf = (result, name) => result.earnings.find(item => item.name === name);

test('the rate is the basis × 12 ÷ Work Days, then ÷ hours and ÷ 60 for the Unit', () => {
  const attendance = { rows: [{}], daysWorked: 8, paidLeaveDays: 0, hoursWorked: 61.5 };
  const base = { computationBasis: 'Current Basic Pay', workDays: '261' };
  const daily = autoComputeEarning({ setup: { ...base, unit: 'Daily' }, monthlyRate: 26100, attendance, workHours: 8 });
  assert.equal(daily.rate, 1200);
  assert.equal(daily.units, 8, 'Daily counts the days worked in the cut-off');
  const hourly = autoComputeEarning({ setup: { ...base, unit: 'Hourly' }, monthlyRate: 26100, attendance, workHours: 8 });
  assert.equal(hourly.rate, 150);
  assert.equal(hourly.units, 61.5);
  const minute = autoComputeEarning({ setup: { ...base, unit: 'Per Minute' }, monthlyRate: 26100, attendance, workHours: 8 });
  assert.equal(minute.rate, 2.5);
  assert.equal(minute.units, 3690);
});

test("the earning's own Work Days win over the employee's, and no timekeeping uses the period's working days", () => {
  const own = autoComputeEarning({ setup: { computationBasis: 'Current Basic Pay', unit: 'Daily', workDays: '313' }, monthlyRate: 31300, factorDays: 261, attendance: {}, periodWorkingDays: 11 });
  assert.equal(own.rate, 1200);
  assert.equal(own.units, 11);
  const employee = autoComputeEarning({ setup: { computationBasis: 'Current Basic Pay', unit: 'Daily' }, monthlyRate: 26100, factorDays: 261, attendance: {}, periodWorkingDays: 11 });
  assert.equal(employee.rate, 1200);
});

test('Amount is a rate per Unit; Previous Basic Pay and Variable Allowance read the Masterfile', () => {
  const amount = autoComputeEarning({ setup: { computationBasis: 'Amount', unit: 'Daily', defaultAmount: '150' }, attendance: {}, periodWorkingDays: 10 });
  assert.equal(amount.rate, 150);
  assert.equal(amount.units, 10);
  assert.match(autoComputeEarning({ setup: { computationBasis: 'Previous Basic Pay', unit: 'Daily' }, pay: {}, attendance: {} }).problem, /no earlier Basic Pay/);
  assert.equal(autoComputeEarning({ setup: { computationBasis: 'Previous Basic Pay', unit: 'Daily', workDays: '261' }, pay: { previousMonthlyRate: 21750 }, attendance: {}, periodWorkingDays: 1 }).rate, 1000);
  const entries = [
    { name: 'Lecture Fee', amount: '20000', unitBasis: 'Monthly', dateCreated: '01/01/2025' },
    { name: 'Lecture Fee', amount: '1000', unitBasis: 'Daily', workDays: '261', dateCreated: '06/01/2025' },
  ];
  const current = autoComputeEarning({ setup: { computationBasis: 'Current Taxable Variable Allowance per EE 201 Setup', variableAllowance: 'Lecture Fee', unit: 'Daily', workDays: '261' }, employee: { variableAllowanceEntries: entries }, attendance: {}, periodWorkingDays: 1 });
  assert.equal(current.rate, 1000, 'the latest entry: ₱1,000 a day');
  const previous = autoComputeEarning({ setup: { computationBasis: 'Previous Taxable Variable Allowance per EE 201 Setup', variableAllowance: 'Lecture Fee', unit: 'Daily', workDays: '261' }, employee: { variableAllowanceEntries: entries }, attendance: {}, periodWorkingDays: 1 });
  assert.equal(previous.rate, Number((20000 * 12 / 261).toFixed(4)), 'the entry before it: ₱20,000 a month');
});

test('the Earning Type picks the units: absences, lates and undertime count those, not days worked', () => {
  const attendance = { rows: [{}], daysWorked: 8, absentDays: 2, tardinessMinutes: 90, undertimeMinutes: 30, hoursWorked: 64 };
  const setup = type => ({ computationBasis: 'Current Basic Pay', unit: 'Daily', workDays: '261', type });
  assert.equal(autoComputeEarning({ setup: setup('Absences Adjustment'), monthlyRate: 26100, attendance }).units, 2);
  assert.equal(autoComputeEarning({ setup: { ...setup('Late'), unit: 'Per Minute' }, monthlyRate: 26100, attendance }).units, 90);
  assert.equal(autoComputeEarning({ setup: { ...setup('Undertime'), unit: 'Hourly' }, monthlyRate: 26100, attendance }).units, 0.5);
});

test('payroll computes a held earning with no amount, and a typed amount wins', () => {
  const setup = [{ code: 'ERN-T1', name: 'Site Allowance', autoCompute: 'Yes', computationBasis: 'Amount', defaultAmount: '100', unit: 'Daily', taxability: 'Taxable' }];
  const computed = earningOf(line(withEarning(held('Site Allowance')), setup), 'Site Allowance');
  assert.ok(computed, 'the earning is paid even though no amount was typed');
  assert.equal(computed.amount, computed.units * 100);
  assert.ok(computed.units > 0);
  assert.equal(computed.source, 'Auto-computed from Earning Configuration');
  const typed = earningOf(line(withEarning(held('Site Allowance', 777)), setup), 'Site Allowance');
  assert.equal(typed.amount, 777, 'a typed amount is paid as typed');
});

test('Negative Computation turns the computed amount negative', () => {
  const setup = [{ code: 'ERN-T1', name: 'Absence Allowance Adjustment', type: 'Absences Adjustment', autoCompute: 'Yes', computationBasis: 'Amount', defaultAmount: '200', unit: 'Daily', negativeComputation: 'Yes', taxability: 'Taxable' }];
  const result = line(withEarning(held('Absence Allowance Adjustment')), setup);
  const item = earningOf(result, 'Absence Allowance Adjustment');
  assert.ok(result.attendance.absentDays > 0);
  assert.equal(item.amount, -200 * result.attendance.absentDays);
});

test('an earning with no amount and no Auto-compute is flagged instead of paid silently as zero', () => {
  const result = line(withEarning(held('Site Allowance')), [{ code: 'ERN-T1', name: 'Site Allowance', autoCompute: 'No' }]);
  assert.ok(result.exceptions.some(item => /not set to Auto-compute/.test(item.message)));
});

test('an earning Included in computing the daily/hourly rate raises the absence rate', () => {
  const row = { earningCode: 'ERN-T2', earningName: 'Tax Shield Allowance', earningsAmount: 6000, classification: 'De Minimis', frequency: 'Monthly', periodStart: '2025-01-01' };
  const included = line(withEarning(row), [{ code: 'ERN-T2', name: 'Tax Shield Allowance', includedInRate: 'Yes' }]);
  const excluded = line(withEarning(row), [{ code: 'ERN-T2', name: 'Tax Shield Allowance', includedInRate: 'No' }]);
  const absences = result => result.deductions.find(item => item.name === 'Absences');
  assert.ok(absences(included).due > absences(excluded).due, 'absences are priced at the higher rate');
  const monthly = findRosterEmployee(EMP).payroll.monthlyRate;
  assert.equal(absences(included).due, Math.round((monthly + 6000) * 12 / 261 * 100) / 100 * included.attendance.absentDays);
});

test('the Masterfile marks a Fixed Earning with no amount for Auto-compute and passes the earlier Basic Pay', () => {
  const employee = findRosterEmployee(EMP);
  const store = { [employee.code]: {
    earnings: [{ code: 'ERN-T1', name: 'Site Allowance', amount: '', paymentMode: 'Semi-monthly', frequency: 'Every Payroll' }, { code: 'ERN-T3', name: 'Meal', amount: '500', paymentMode: 'Semi-monthly', frequency: 'Every Payroll' }],
    basicPay: [{ effectiveDate: '01/01/2025', payType: 'Monthly', amount: '20000', workDays: '261', workHours: '8' }, { effectiveDate: '06/01/2025', payType: 'Monthly', amount: '24000', workDays: '261', workHours: '8' }],
    allowances: [{ name: 'Lecture Fee', amount: '500', unitBasis: 'Daily' }],
  } };
  const out = overlayMasterfile({ employees: [employee], salaryInformation: hrm.salaryInformation, store, run: transaction() });
  const earnings = out.salaryInformation.find(info => info.employeeId === employee.employeeId).earnings;
  assert.equal(earnings.find(row => row.earningName === 'Site Allowance').autoCompute, true);
  assert.equal(earnings.find(row => row.earningName === 'Meal').autoCompute, undefined);
  const next = out.employees[0];
  assert.equal(next.payroll.monthlyRate, 24000);
  assert.equal(next.payroll.previousMonthlyRate, 20000);
  assert.equal(next.variableAllowanceEntries.length, 1);
});

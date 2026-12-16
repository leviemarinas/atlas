import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultHrmData } from '../src/hrmData.js';
import { employeeRoster, findRosterEmployee } from '../src/employeeRoster.js';
import { effectiveVersionIn, seedStatutoryData } from '../src/statutorySchedules.js';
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
const sample = () => findRosterEmployee('EMP-1002');
import { readFileSync } from 'node:fs';
import { DEFAULT_LEAVE_NON_TAXABLE_DAYS, leaveNonTaxableUsedFor, leaveThresholdFor } from '../src/leaveThreshold.js';

/**
 * 10 Dec 2026: the De Minimis leave threshold (non-taxable days of converted unused leave a year) is a company setting
 * in Company Information > Services Information > Payroll > De Minimis Leave Threshold. 12 days (Annex A) when none is set.
 */
const conversion = { leaveConversion: { enabled: true, leaveTypes: ['Vacation Leave'], window: { start: '2025-11-01', end: '2025-11-30' } } };
const converted = (employee, days) => ({ leaveBalances: [{ employeeId: employee.employeeId, leaveType: 'Vacation Leave', converted: days, conversionDate: '2025-11-10' }] });
const daysOf = (line, code) => line.earnings.filter(item => item.code === code).reduce((sum, item) => sum + (item.days || 0), 0);

test('the threshold in force is the active record with the latest Effective Date on or before the date', () => {
  const records = [
    { code: 'DLT-001', days: '12', effectiveDate: '2025-01-01', status: 'Active' },
    { code: 'DLT-002', days: '30', effectiveDate: '2026-01-01', status: 'Active' },
    { code: 'DLT-003', days: '40', effectiveDate: '2026-06-01', status: 'Inactive' },
  ];
  assert.equal(leaveThresholdFor(records, '2025-11-30').days, 12);
  assert.equal(leaveThresholdFor(records, '2026-07-15').code, 'DLT-002', 'an inactive record is ignored');
  assert.deepEqual(leaveThresholdFor([], '2026-01-01'), { days: DEFAULT_LEAVE_NON_TAXABLE_DAYS, code: '', effectiveDate: '', configured: false, statutoryDays: 12 });
  assert.equal(leaveThresholdFor([], '2025-11-30', 10).days, 10, 'without a company record the statutory days apply');
  assert.equal(leaveThresholdFor(records, '2026-07-15', 12).statutoryDays, 12);
  assert.equal(DEFAULT_LEAVE_NON_TAXABLE_DAYS, 12);
});

test('payroll keeps converted leave non-taxable up to the company threshold', () => {
  const employee = sample();
  const line = lineFor(employee, transaction(conversion), context({ ...converted(employee, 35), serviceConfig: { leaveThreshold: [{ code: 'DLT-001', days: '30', effectiveDate: '2025-01-01', status: 'Active' }] } }));
  assert.equal(daysOf(line, 'LVC-NT'), 30);
  assert.equal(daysOf(line, 'LVC-TX'), 5);
  assert.ok(line.exceptions.some(item => /De Minimis leave threshold 30 days a year \(DLT-001; statutory 10 days\)/.test(item.message)));
});

test('days already used earlier in the year reduce what stays non-taxable', () => {
  const employee = sample();
  const line = lineFor(employee, transaction(conversion), context({ ...converted(employee, 5), leaveNonTaxableUsed: { [employee.employeeId]: 9 } }));
  assert.equal(daysOf(line, 'LVC-NT'), 1, 'the 2025 statutory 10 days less 9 used');
  assert.equal(daysOf(line, 'LVC-TX'), 4);
  const usedUp = lineFor(employee, transaction(conversion), context({ ...converted(employee, 5), leaveNonTaxableUsed: { [employee.employeeId]: 10 } }));
  assert.equal(daysOf(usedUp, 'LVC-NT'), 0);
  assert.equal(daysOf(usedUp, 'LVC-TX'), 5);
});

test('Used Threshold counts non-taxable days of earlier payrolls of the year from Draft on', () => {
  const lineWith = days => ({ status: 'Computed', employeeId: 'E1', earnings: [{ code: 'LVC-NT', days }, { code: 'LVC-TX', days: 99 }] });
  const runs = [
    { id: 'a', status: 'Draft', periodEnd: '2026-03-15', result: { lines: [lineWith(4)] } },
    { id: 'b', status: 'Posted', periodEnd: '2026-05-31', result: { lines: [lineWith(2)] } },
    { id: 'c', status: 'Open', periodEnd: '2026-06-15', result: { lines: [lineWith(7)] } },
    { id: 'd', status: 'Cancelled', periodEnd: '2026-06-15', result: { lines: [lineWith(7)] } },
    { id: 'e', status: 'Posted', periodEnd: '2025-12-31', result: { lines: [lineWith(7)] } },
  ];
  assert.deepEqual(leaveNonTaxableUsedFor(runs, { id: 'x', periodStart: '2026-07-01', periodEnd: '2026-07-15' }), { E1: 6 });
});

test('the De Minimis Leave Threshold card sits in Services Information > Payroll and payroll reads it', () => {
  const services = readFileSync(new URL('../src/serviceModules.jsx', import.meta.url), 'utf8');
  assert.match(services, /leaveThreshold: \{\n\s+title: 'De Minimis Leave Threshold'/);
  assert.match(services, /\{ key: 'leaveThreshold', short: 'De Minimis Leave Threshold'/);
  assert.match(services, /defaults: \{ get days\(\) \{ return String\(statutoryLeaveDays\(\)\); \}, type: 'Annual'/);
  assert.match(services, /key: 'statutoryDays', label: 'Statutory Days'/);
  assert.match(readFileSync(new URL('../src/PayrollProcessing.jsx', import.meta.url), 'utf8'), /leaveThreshold: readServiceConfiguration\('leaveThreshold', companyId\)/);
  assert.match(readFileSync(new URL('../src/payrollRuns.js', import.meta.url), 'utf8'), /leaveNonTaxableUsed: leaveNonTaxableUsedFor\(storedRuns, run\)/);
});

test('Vacation Leave takes the non-taxable days first, then the other leaves in HRM order (14 Dec 2026)', () => {
  const employee = sample();
  const tx = transaction({ leaveConversion: { enabled: true, leaveTypes: ['Vacation Leave', 'Sick Leave'], window: { start: '2025-11-01', end: '2025-11-30' } } });
  const leaveBalances = [
    { employeeId: employee.employeeId, leaveType: 'Sick Leave', converted: 8, conversionDate: '2025-11-10' },
    { employeeId: employee.employeeId, leaveType: 'Vacation Leave', converted: 10, conversionDate: '2025-11-10' },
  ];
  const line = lineFor(employee, tx, context({ leaveBalances, serviceConfig: { leaveThreshold: [{ code: 'DLT-001', days: '12', effectiveDate: '2025-01-01', status: 'Active' }] } }));
  const days = (type, code) => line.earnings.filter(item => item.code === code && item.name.includes(type)).reduce((sum, item) => sum + (item.days || 0), 0);
  assert.equal(days('Vacation Leave', 'LVC-NT'), 10, 'all 10 VL days stay non-taxable');
  assert.equal(days('Sick Leave', 'LVC-NT'), 2, 'Sick Leave gets the 2 days left');
  assert.equal(days('Sick Leave', 'LVC-TX'), 6);
});

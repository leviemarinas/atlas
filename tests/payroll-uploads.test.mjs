import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * Uploading Time & Attendance and pay items per employee to a payroll
 * transaction (3 Dec 2026). The upload lives on the transaction: it replaces
 * the punch figures it gives for that employee in this run and changes nothing
 * in Timekeeping or the other modules.
 */
import { defaultHrmData } from '../src/hrmData.js';
import { employeeRoster, findRosterEmployee } from '../src/employeeRoster.js';
import { effectiveVersionIn, seedStatutoryData } from '../src/statutorySchedules.js';
import { seedComputations } from '../src/computationCatalog.js';
import { computeEmployeeLine, withUploadedAttendance } from '../src/payrollEngine.js';
import { ATTENDANCE_COLUMNS, applyPayrollBatch, parseAttendanceUpload, parsePayrollBatch, rollbackPayrollBatch } from '../src/payrollBatch.js';

const hrm = defaultHrmData('ABC-PH-001');
const statutoryData = seedStatutoryData();
const roster = employeeRoster;
const transaction = (overrides = {}) => ({
  transactionNumber: 'PR-TEST', payrollType: 'Regular', paymentMode: 'Semi-monthly', year: 2025, month: 'November', frequency: 'Second Half',
  periodStart: '2025-11-16', periodEnd: '2025-11-30', timekeepingStart: '2025-11-01', timekeepingEnd: '2025-11-15', payoutDate: '2025-11-30',
  config: {
    workDaysPerYear: 261, workHoursPerDay: 8, computeAllowableDeduction: true, statutoryAgencies: { sss: true, philhealth: true, pagibig: true, sssWisp: true },
    statutorySchedule: 'Every payroll (split)', computeTax: true, computeBasicPayAdjustment: true, computeOvertimeAdjustment: true,
    computeAttendanceAdjustment: { absences: true, late: true, undertime: true },
    thirteenthMonth: { enabled: false, basis: 'Pre-defined (Computational Basis)', ntThreshold: 90000, bonusTypes: ['13th Month Pay'] },
  },
  population: { mode: 'Active/Inactive in 201', includeOnHold: false, included: [], excluded: [] },
  ...overrides,
});
const context = () => ({
  employees: roster, salaryInformation: hrm.salaryInformation, timeLogs: hrm.timeLogs, loanSchedules: hrm.loanInquiries,
  registers: { earnings: [], deductions: [], bonuses: [], payCodes: [] },
  statutory: Object.fromEntries(Object.keys(statutoryData).map(agency => [agency, effectiveVersionIn(statutoryData, agency, '2025-11-30')])),
  computations: seedComputations(), policies: {},
});
const header = ATTENDANCE_COLUMNS.map(([label]) => label).join(',');
const EMP = 'EMP-1004'; // approved Rest Day overtime in the November cut-off of the demo data
const code = roster.find(row => row.employeeId === EMP).code;

test('an attendance file is validated as a whole: roster, numbers, duplicates and at least one figure', () => {
  const bad = parseAttendanceUpload(`${header}\n9999999999,10,,,,,,,,,,\n${code},-1,,,,,,,,,,\n${code},,,,,,,,,,,`, { employees: roster });
  assert.equal(bad.entries.length, 0, 'nothing is accepted while any row fails');
  assert.ok(bad.errors.some(error => /not in the roster/.test(error)));
  assert.ok(bad.errors.some(error => /Days Worked must be a number of 0 or more/.test(error)));
  assert.ok(bad.errors.some(error => /appears twice/.test(error)));
  assert.ok(bad.errors.some(error => /at least one attendance figure/.test(error)));
  const good = parseAttendanceUpload(`${header}\n${code},9,1,30,0,,0,,,,,`, { employees: roster });
  assert.deepEqual(good.errors, []);
  assert.deepEqual(good.entries[0].values, { daysWorked: 9, absentDays: 1, tardinessMinutes: 30, undertimeMinutes: 0, Regular: 0 });
});

test('uploaded figures replace the punch figures they give; a blank keeps the punch value', () => {
  const punches = { daysWorked: 10, absentDays: 0, tardinessMinutes: 5, undertimeMinutes: 0, overtimeByType: { Regular: 2, 'Rest Day': 3 }, overtimeHours: 5 };
  const merged = withUploadedAttendance(punches, { absentDays: 2, 'Rest Day': 0, Holiday: 4, source: 'Batch att.xlsx' });
  assert.equal(merged.daysWorked, 10, 'a blank Days Worked keeps the punch value');
  assert.equal(merged.absentDays, 2);
  assert.deepEqual(merged.overtimeByType, { Regular: 2, Holiday: 4 }, 'Rest Day OT set to 0 is removed, Holiday OT added');
  assert.equal(merged.overtimeHours, 6);
  assert.equal(merged.source, 'Batch att.xlsx');
  assert.equal(withUploadedAttendance(punches, undefined).source, 'Punch record');
});

test('a committed attendance upload changes the payroll line, and a rollback restores the punches', () => {
  const builtIn = computeEmployeeLine({ employee: findRosterEmployee(EMP), transaction: transaction(), context: context() });
  const restDay = line => line.earnings.find(item => item.name === 'Overtime — Rest Day')?.amount || 0;
  assert.ok(restDay(builtIn) > 0, 'the punch record has Rest Day overtime');
  const { entries } = parseAttendanceUpload(`${header}\n${code},,2,,,,,0,,,,`, { employees: roster });
  const overrides = applyPayrollBatch({}, entries, roster, 'att.xlsx');
  const uploaded = computeEmployeeLine({ employee: findRosterEmployee(EMP), transaction: transaction({ overrides }), context: context() });
  assert.equal(restDay(uploaded), 0, 'the uploaded 0 Rest Day hours replace the punched overtime');
  assert.equal(uploaded.attendance.absentDays, 2);
  assert.equal(uploaded.attendance.source, 'Batch att.xlsx');
  assert.ok(uploaded.exceptions.some(item => /Time & Attendance uploaded/.test(item.message)));
  const rolledBack = rollbackPayrollBatch(overrides, 'att.xlsx');
  assert.equal(rolledBack[EMP].attendance, undefined, 'the rollback removes the uploaded attendance');
  const restored = computeEmployeeLine({ employee: findRosterEmployee(EMP), transaction: transaction({ overrides: rolledBack }), context: context() });
  assert.equal(restDay(restored), restDay(builtIn));
});

test('pay items per employee: a Loan row is a loan, and an Earning takes its taxability from Earning Configuration', () => {
  const csv = 'Employee Code,Pay Item Type,Pay Item,Amount\n'
    + `${code},Loan,Salary Loan,1000\n${code},Earning,Rice Subsidy,1500\n${code},Earning,Sample allowance,200`;
  const { entries, errors } = parsePayrollBatch(csv, { employees: roster });
  assert.deepEqual(errors, []);
  const setups = [{ code: 'ERN-RS', name: 'Rice Subsidy', taxability: 'Non-taxable', classification: 'De Minimis' }];
  const overrides = applyPayrollBatch({}, entries, roster, 'items.xlsx', setups);
  const loan = overrides[EMP].deductions.find(row => row.name === 'Salary Loan');
  assert.equal(loan.group, 'Loan');
  assert.equal(loan.due, 1000);
  const rice = overrides[EMP].earnings.find(row => row.name === 'Rice Subsidy');
  assert.equal(rice.classification, 'De Minimis', 'non-taxable per its Earning Configuration');
  assert.equal(rice.code, 'ERN-RS');
  assert.equal(overrides[EMP].earnings.find(row => row.name === 'Sample allowance').classification, 'Taxable Allowance', 'an earning with no configuration is taxable');
});

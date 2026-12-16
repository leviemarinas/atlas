/**
 * 15 Dec 2026: payroll splits an employee's cost by the Cost Allocation saved in Employee Masterfile › Payroll Entries.
 * Without allocation rows the whole cost stays on the employee's Cost Center (the journal is unchanged).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { costAllocationParts, journalFor } from '../src/payrollEngine.js';
import { defaultHrmData } from '../src/hrmData.js';
import { employeeRoster, findRosterEmployee } from '../src/employeeRoster.js';
import { effectiveVersionIn, seedStatutoryData } from '../src/statutorySchedules.js';
import { seedComputations } from '../src/computationCatalog.js';
import { computeEmployeeLine } from '../src/payrollEngine.js';
import { costAllocationRows, overlayMasterfile } from '../src/employeePayrollBridge.js';

const ALLOC = [{ type: 'Department', name: 'Marketing', percentage: 35 }, { type: 'Job Title', name: 'Payroll Specialist', percentage: 20 }, { type: 'Site', name: 'Makati', percentage: 45 }];
const line = (extra = {}) => ({
  status: 'Computed', employeeCode: '001', name: 'Ana Cruz', department: 'IT', costCenter: 'CC-IT', grossPay: 30000,
  earnings: [{ code: 'ERN-T', name: 'Transportation Allowance', amount: 2000 }], bonuses: [], deductions: [{ name: 'HMO Premium', deducted: 500 }], loans: [],
  statutory: { employerTotal: 2000 }, ...extra,
});
const run = lines => {
  const totals = { grossPay: lines.reduce((t, l) => t + l.grossPay, 0), statutoryEmployer: lines.reduce((t, l) => t + l.statutory.employerTotal, 0), statutoryEmployee: 1500 * lines.length, withholdingTax: 3000 * lines.length, taxForecast: 0, deductions: 500 * lines.length, loans: 0 };
  totals.netPay = totals.grossPay - totals.statutoryEmployee - totals.withholdingTax - totals.deductions;
  return { lines, totals };
};
const config = { earnings: [{ code: 'ERN-T', name: 'Transportation Allowance', glBreakdown: 'Per Department', glName: 'Allowances Expense' }], deductions: [{ name: 'HMO Premium', glBreakdown: 'Per Employee', glName: 'HMO Payable' }] };
const find = (entries, account, description) => entries.find(entry => entry.account === account && entry.description === description);

test('a cost is split by the allocation rows and the parts add up to it', () => {
  const parts = costAllocationParts({ costAllocation: ALLOC }, 1000.01);
  assert.deepEqual(parts.map(part => part.label), ['Department: Marketing', 'Job Title: Payroll Specialist', 'Site: Makati']);
  assert.deepEqual(parts.map(part => part.amount), [350, 200, 450.01], 'the last part takes the rounding');
  assert.deepEqual(costAllocationParts({}, 500), [{ label: '', amount: 500 }], 'no allocation: one part');
});

test('under 100% the rest stays on the Cost Center; over 100% the shares are scaled', () => {
  const under = costAllocationParts({ costCenter: 'CC-IT', costAllocation: [{ type: 'Site', name: 'Makati', percentage: 60 }] }, 1000);
  assert.deepEqual(under, [{ label: 'Site: Makati', amount: 600 }, { label: 'Cost Center: CC-IT', amount: 400 }]);
  const over = costAllocationParts({ costAllocation: [{ type: 'Site', name: 'A', percentage: 75 }, { type: 'Site', name: 'B', percentage: 75 }] }, 1000);
  assert.deepEqual(over.map(part => part.amount), [500, 500]);
});

test('the journal splits salaries, mapped earnings and the employer share; credits are not split', () => {
  const { entries, balanced } = journalFor(run([line({ costAllocation: ALLOC })]), [], config);
  assert.ok(balanced);
  assert.equal(find(entries, '5100-100', 'Salaries and wages · Department: Marketing').debit, 9800, '35% of 28,000');
  assert.equal(find(entries, '5100-100', 'Salaries and wages · Site: Makati').debit, 12600);
  assert.equal(find(entries, 'Allowances Expense', 'Transportation Allowance · Job Title: Payroll Specialist').debit, 400, 'allocation replaces the GL Breakdown for a cost');
  assert.equal(find(entries, '5300-100', 'Employer statutory contributions · Department: Marketing').debit, 700);
  assert.equal(find(entries, '5300-100', 'Employer statutory contributions'), undefined, 'nothing left unallocated');
  assert.equal(find(entries, 'HMO Payable', 'HMO Premium · 001 Ana Cruz').credit, 500, 'a deduction (credit) keeps its GL Breakdown');
});

test('an employee without allocation keeps the journal as before', () => {
  const { entries, balanced } = journalFor(run([line(), line({ employeeCode: '002', name: 'Ben Reyes', costAllocation: ALLOC })]), [], config);
  assert.ok(balanced);
  assert.equal(find(entries, '5100-100', 'Salaries and wages').debit, 28000);
  assert.equal(find(entries, 'Allowances Expense', 'Transportation Allowance · IT').debit, 2000);
  assert.equal(find(entries, '5300-100', 'Employer statutory contributions').debit, 2000, 'only the unallocated employee stays on one line');
});

test('payroll reads the Cost Allocation once it is saved for the employee', () => {
  assert.deepEqual(costAllocationRows([{ type: 'Site', name: 'Makati', percentage: '45%' }, { type: 'Site', name: 'Zero', percentage: '0' }, { type: 'Site', name: 'Old', percentage: '10', status: 'Inactive' }]), [{ type: 'Site', name: 'Makati', percentage: 45 }]);
  const employees = [{ employeeId: 'E1', code: '001' }, { employeeId: 'E2', code: '002' }];
  const { employees: next } = overlayMasterfile({ employees, store: { '001': { costAllocation: ALLOC } }, run: { periodEnd: '2026-11-30' } });
  assert.equal(next[0].costAllocation.length, 3);
  assert.equal(next[1].costAllocation, undefined);
});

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

test('the payroll line carries the allocation and warns when it is not 100%', () => {
  const employee = { ...findRosterEmployee('EMP-1002'), costAllocation: [{ type: 'Site', name: 'Makati', percentage: 60 }] };
  const line = lineFor(employee);
  assert.equal(line.costAllocation.length, 1);
  assert.ok(line.exceptions.some(item => item.severity === 'Warning' && /Cost Allocation totals 60%\. The other 40% stays on the Cost Center/.test(item.message)));
  const full = lineFor({ ...employee, costAllocation: ALLOC });
  assert.ok(!full.exceptions.some(item => /Cost Allocation/.test(item.message)));
});

test('the Cost Center saved on the Employee Record replaces the roster one', async () => {
  const { withRegionWage } = await import('../src/payrollRuns.js');
  const storage = { getItem: key => (key === 'atlas-record-001-v2' ? JSON.stringify({ costCenter: 'Payroll Operations' }) : null) };
  const [saved, other] = withRegionWage([{ code: '001', costCenter: 'CC-IT-01' }, { code: '002', costCenter: 'CC-FIN-01' }], storage);
  assert.equal(saved.costCenter, 'Payroll Operations');
  assert.equal(other.costCenter, 'CC-FIN-01');
});

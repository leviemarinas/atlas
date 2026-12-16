import assert from 'node:assert/strict';
import test from 'node:test';

/** 15 Dec 2026: Cost Allocation saved in Employee Masterfile › Payroll Entries reaches the payroll journal. */
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {}, length: 0, key: () => null };
const { defaultHrmData } = await import('../src/hrmData.js');
const { findRosterEmployee } = await import('../src/employeeRoster.js');
const { runPayroll, journalFor } = await import('../src/payrollEngine.js');
const { buildPayrollContext } = await import('../src/payrollRuns.js');
const bridge = await import('../src/employeePayrollBridge.js');

const hrm = defaultHrmData('ABC-PH-001');
const run = {
  id: 'r1', companyId: 'default', transactionNumber: 'PR-2025-11-001', payrollType: 'Regular', paymentMode: 'Semi-monthly', year: 2025, month: 'November', frequency: 'Second Half',
  periodStart: '2025-11-16', periodEnd: '2025-11-30', timekeepingStart: '2025-11-01', timekeepingEnd: '2025-11-15', payoutDate: '2025-11-30',
  config: { workDaysPerYear: 261, workHoursPerDay: 8, statutoryAgencies: { sss: true, philhealth: true, pagibig: true, sssWisp: true }, statutorySchedule: 'Every payroll (split)', computeTax: true },
  population: { mode: 'Active/Inactive in 201', includeOnHold: false, included: [], excluded: [] }, overrides: {},
};
const storageWith = store => ({ getItem: key => (key === bridge.EMPLOYEE_PAYROLL_KEY ? JSON.stringify(store) : key.startsWith('atlas-payroll-runs-v1') ? '[]' : null), setItem() {}, removeItem() {} });
const ethan = findRosterEmployee('EMP-1002');
const journalWith = store => {
  const context = buildPayrollContext({ companyId: 'default', run, hrmData: hrm, storage: storageWith(store), serviceConfig: {}, registers: {} });
  const result = runPayroll({ transaction: run, context });
  return { result, journal: journalFor(result, []) };
};

test('a saved Cost Allocation splits that employee\'s salaries and employer share in the journal', () => {
  const plain = journalWith({});
  const split = journalWith({ [ethan.code]: { costAllocation: [
    { id: 1, type: 'Department', name: 'Marketing', percentage: '35' }, { id: 2, type: 'Job Title', name: 'Payroll Specialist', percentage: '20' }, { id: 3, type: 'Site', name: 'Makati', percentage: '45' },
  ] } });
  const line = split.result.lines.find(item => item.employeeId === ethan.employeeId);
  assert.equal(line.costAllocation.length, 3);
  assert.ok(split.journal.balanced, `debits ${split.journal.debit} credits ${split.journal.credit}`);
  assert.equal(split.journal.debit, plain.journal.debit, 'the split moves the cost, it does not change it');
  const parts = split.journal.entries.filter(entry => entry.description.startsWith('Salaries and wages · '));
  assert.deepEqual(parts.map(entry => entry.description.split(' · ')[1]), ['Department: Marketing', 'Job Title: Payroll Specialist', 'Site: Makati']);
  const employeeCost = line.grossPay;
  assert.equal(Math.round(parts.reduce((total, entry) => total + entry.debit, 0) * 100), Math.round(employeeCost * 100));
});

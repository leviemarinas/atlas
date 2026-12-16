// 11 Dec 2026: Accumulated Payment (Computed) and Total Balance on Masterfile Fixed Deductions and Loans have values from the
// amount and the schedule, even with no Principal, Interest, Total Deductions or Number of Deductions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduledPayouts, payoutsMade, totalOfLoan, totalOfDeduction, accumulatedComputed, overlayMasterfile } from '../src/employeePayrollBridge.js';

const semi = { paymentMode: 'Semi-monthly', frequency: 'Every Payroll', startDate: '2026-01-01' };

test('Semi-monthly pays on the 15th and the last day; First Half / Second Half pick one', () => {
  assert.deepEqual(scheduledPayouts(semi, '2026-02-28'), ['2026-01-15', '2026-01-31', '2026-02-15', '2026-02-28']);
  assert.deepEqual(scheduledPayouts({ ...semi, frequency: 'Second Half' }, '2026-02-28'), ['2026-01-31', '2026-02-28']);
  assert.deepEqual(scheduledPayouts({ ...semi, periodStart: 'Second Half' }, '2026-01-31'), ['2026-01-31']);
  assert.equal(scheduledPayouts({ paymentMode: 'Monthly', frequency: 'Every Payroll', startDate: '2026-01-01' }, '2026-06-30').length, 6);
  assert.equal(scheduledPayouts({ paymentMode: 'Weekly', frequency: 'Every Payroll', startDate: '2026-01-01' }, '2026-01-31').length, 4);
  assert.equal(scheduledPayouts({ paymentMode: 'One-time', startDate: '2026-01-01' }, '2026-12-31').length, 1);
  assert.deepEqual(scheduledPayouts(semi, ''), []);
});

test('Payouts made stop at the End Date and the day before the Hold Date', () => {
  assert.equal(payoutsMade(semi, '2026-03-31'), 6);
  assert.equal(payoutsMade({ ...semi, endDate: '2026-02-15' }, '2026-03-31'), 3);
  assert.equal(payoutsMade({ ...semi, holdDate: '2026-02-15' }, '2026-03-31'), 2);
});

test('Loan with no Principal or Interest: Total = Amortization x payouts from Start to End Date', () => {
  const loan = { ...semi, amount: '1000', endDate: '2026-06-30' };
  assert.equal(totalOfLoan(loan), 12000);
  assert.equal(totalOfLoan({ ...loan, principal: '10000', interest: '500' }), 10500);
  assert.equal(totalOfLoan({ ...semi, amount: '1000' }), 0);
  assert.equal(accumulatedComputed(loan, 12000, '2026-03-31'), 6000);
  // Never more than what is left after Accumulated Payment (Manual).
  assert.equal(accumulatedComputed({ ...loan, accumulatedManual: '8000' }, 12000, '2026-03-31'), 4000);
  assert.equal(accumulatedComputed({ ...semi, amount: '' }, 12000, '2026-03-31'), null);
});

test('Deduction with no Total or Number of Deductions: Amount x payouts to End Date, else open-ended', () => {
  const ded = { ...semi, amount: '500', endDate: '2026-12-31' };
  assert.equal(totalOfDeduction(ded), 12000);
  assert.equal(totalOfDeduction({ ...ded, count: '10' }), 5000);
  assert.equal(totalOfDeduction({ ...ded, endDate: '', total: '3000' }), 3000);
  assert.equal(totalOfDeduction({ ...semi, amount: '500' }), 0);
  assert.equal(accumulatedComputed({ ...semi, amount: '500' }, 0, '2026-03-31'), 3000);
});

test('Payroll collects a loan with no Principal and an open-ended deduction', () => {
  const store = { E1: {
    loans: [{ ...semi, amount: '1000', endDate: '2026-06-30', payItem: 'Salary Loan', code: 'L1', accumulatedComputed: '6000', accumulatedManual: '0' }],
    deductions: [{ ...semi, amount: '500', name: 'Cooperative Dues', accumulated: '3000' }],
  } };
  const out = overlayMasterfile({ employees: [{ employeeId: 1, code: 'E1', name: 'A' }], salaryInformation: [{ employeeId: 1, employeeCode: 'E1' }], store, run: { payoutDate: '2026-04-15', periodEnd: '2026-04-15' } });
  const loan = out.loanSchedules.find(row => row.loanName === 'Salary Loan');
  assert.equal(loan.balance, 6000);
  assert.equal(loan.status, 'ACTIVE');
  const ded = out.salaryInformation[0].companyDeductions[0];
  assert.equal(ded.openEnded, true);
});

test('Masterfile: Principal optional on Loans, Total Deductions optional, a filled-in total is worked out again', async () => {
  const { readFileSync } = await import('node:fs');
  const masterfile = readFileSync(new URL('../src/EmployeeMasterfile.jsx', import.meta.url), 'utf8');
  assert.match(masterfile, /loans: \['payItem', 'loanSource', 'terms', 'dateGranted', 'principal'\]/);
  assert.match(masterfile, /deductions: \['principal', 'count', 'total', 'dateGranted'\]/);
  assert.match(masterfile, /draft\.total === draft\.totalAuto\) draft = \{ \.\.\.draft, total: '' \}/);
  assert.match(masterfile, /accumulatedComputed\(draft, totalLoan, todayIso\(\)\)/);
  assert.match(masterfile, /accumulatedComputed\(draft, total, todayIso\(\)\)/);
});

test('De Minimis: a benefit with no threshold stays non-taxable, and Fixed Earnings says so (11 Dec 2026)', async () => {
  const { readFileSync } = await import('node:fs');
  const masterfile = readFileSync(new URL('../src/EmployeeMasterfile.jsx', import.meta.url), 'utf8');
  assert.match(masterfile, /— the whole amount stays non-taxable\./);
  assert.doesNotMatch(masterfile, /will be treated as taxable/);
});

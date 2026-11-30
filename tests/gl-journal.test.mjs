/**
 * The payroll journal (Payroll Processing › Journal & bank file) posts each pay item to the GL Name and
 * Sub-GL Name its configuration names, split by its GL Breakdown, and stays balanced.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { glBreakdownKey, journalFor } from '../src/payrollEngine.js';

const line = (code, name, department, extra = {}) => ({
  status: 'Computed', employeeCode: code, name, department, costCenter: 'CC-1', position: 'Analyst',
  grossPay: 30000, earnings: [{ code: 'ERN-T', name: 'Transportation Allowance', amount: 2000 }], bonuses: [],
  deductions: [{ name: 'HMO Premium', deducted: 500 }, { name: 'Absences', deducted: 300 }], loans: [{ name: 'Salary Loan', deducted: 1000 }],
  ...extra,
});
const result = lines => ({
  lines,
  totals: {
    grossPay: lines.reduce((total, row) => total + row.grossPay, 0), statutoryEmployer: 2000, statutoryEmployee: 1500, withholdingTax: 3000, taxForecast: 0,
    deductions: lines.reduce((total, row) => total + row.deductions.reduce((s, item) => s + item.deducted, 0), 0),
    loans: lines.reduce((total, row) => total + row.loans.reduce((s, item) => s + item.deducted, 0), 0),
    netPay: 0,
  },
});
const withNet = run => { const { totals } = run; totals.netPay = totals.grossPay - totals.statutoryEmployee - totals.withholdingTax - totals.deductions - totals.loans; return run; };
const config = {
  earnings: [{ code: 'ERN-T', name: 'Transportation Allowance', glBreakdown: 'Per Department', glName: 'Allowances Expense', subGlName: 'Transportation' }],
  deductions: [{ name: 'HMO Premium', glBreakdown: 'Per Employee', glName: 'HMO Payable' }],
  loans: [{ name: 'Salary Loan', glBreakdown: 'Total as a whole', glName: 'Employee Receivable', subGlName: 'Salary Loans' }],
};

test('each pay item posts to its GL Name › Sub-GL Name, split by its GL Breakdown', () => {
  const run = withNet(result([line('001', 'Ana Cruz', 'IT'), line('002', 'Ben Reyes', 'IT'), line('003', 'Cy Lim', 'Finance')]));
  const { entries } = journalFor(run, [], config);
  const find = (account, description) => entries.find(entry => entry.account === account && entry.description === description);
  assert.equal(find('Allowances Expense › Transportation', 'Transportation Allowance · IT').debit, 4000, 'Per Department adds the two IT employees');
  assert.equal(find('Allowances Expense › Transportation', 'Transportation Allowance · Finance').debit, 2000);
  assert.equal(find('HMO Payable', 'HMO Premium · 001 Ana Cruz').credit, 500, 'Per Employee gives each employee a line');
  assert.equal(find('Employee Receivable › Salary Loans', 'Salary Loan').credit, 3000, 'Total as a whole is one line');
  assert.equal(find('5100-100', 'Salaries and wages').debit, 3 * 28000, 'basic pay and unmapped items stay on salaries and wages');
  assert.equal(find('2130-100', 'Loan and deduction collections payable').credit, 900, 'deductions with no GL (Absences) stay on the collections account');
});

test('the journal stays balanced with or without GL setup', () => {
  const run = withNet(result([line('001', 'Ana Cruz', 'IT'), line('003', 'Cy Lim', 'Finance')]));
  const mapped = journalFor(run, [], config);
  const plain = journalFor(run, []);
  assert.ok(mapped.balanced, `debits ${mapped.debit} credits ${mapped.credit}`);
  assert.ok(plain.balanced);
  assert.equal(mapped.debit, plain.debit);
  assert.equal(plain.entries.find(entry => entry.description === 'Salaries and wages').debit, 60000, 'no GL setup: the whole gross on salaries and wages');
});

test('GL Breakdown keys come from the payroll line', () => {
  const row = line('001', 'Ana Cruz', 'IT', { division: 'Apps' });
  assert.equal(glBreakdownKey(row, 'Total as a whole'), '');
  assert.equal(glBreakdownKey(row, 'Per Employee'), '001 Ana Cruz');
  assert.equal(glBreakdownKey(row, 'Per Cost Center'), 'CC-1');
  assert.equal(glBreakdownKey(row, 'Per Job Title'), 'Analyst');
  assert.equal(glBreakdownKey(row, 'Per Section'), 'Apps');
  assert.equal(glBreakdownKey(row, 'Per Job Level'), 'Not set');
});

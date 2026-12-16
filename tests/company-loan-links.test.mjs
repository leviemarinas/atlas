// 10 Dec 2026: saved Masterfile loans no longer hide a loan approved later (the Phase 1 loan self-request is unchanged).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { overlayMasterfile } from '../src/employeePayrollBridge.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('saved Masterfile loans no longer hide a loan approved later', () => {
  const employees = [{ employeeId: 'E1', code: 'EMP-1', name: 'Ana' }];
  const loanSchedules = [
    { id: 'TRX-1', transactionNumber: 'TRX-1', employeeId: 'E1', loanName: 'Employee Salary Loan', loanType: 'Company Loan', deductionAmount: 1000, balance: 10000, status: 'ACTIVE', authorityToDeduct: { acknowledged: false } },
    { id: 'TRX-2', transactionNumber: 'TRX-2', employeeId: 'E1', loanName: 'Emergency Assistance', loanType: 'Company Loan', deductionAmount: 500, balance: 5000, status: 'ACTIVE' },
  ];
  // Loans was saved when only TRX-1 was approved; TRX-2 was approved after.
  const row = { code: 'TRX-1', payItem: 'Employee Salary Loan', loanSource: 'Company Loan', amount: '1200', principal: '12000', interest: '0', accumulatedManual: '0', accumulatedComputed: '0' };
  const store = { 'EMP-1': { loans: [row], loansSeen: ['TRX-1'] } };
  const { loanSchedules: out } = overlayMasterfile({ employees, loanSchedules, store, run: { payoutDate: '2026-12-15' } });
  assert.equal(out.length, 2, 'the Masterfile row replaces TRX-1 and TRX-2 still counts');
  const fromMasterfile = out.find(row => row.transactionNumber === 'TRX-1');
  assert.equal(fromMasterfile.deductionAmount, 1200);
  assert.deepEqual(fromMasterfile.authorityToDeduct, { acknowledged: false }, 'still needs the employee to sign');
  assert.ok(out.some(row => row.transactionNumber === 'TRX-2'));
});

test('a loan removed in the Masterfile stays removed, and an old save keeps the Masterfile rows only', () => {
  const employees = [{ employeeId: 'E1', code: 'EMP-1', name: 'Ana' }];
  const loanSchedules = [{ id: 'TRX-1', transactionNumber: 'TRX-1', employeeId: 'E1', loanName: 'Employee Salary Loan', loanType: 'Company Loan', deductionAmount: 1000, balance: 10000, status: 'ACTIVE' }];
  const removed = overlayMasterfile({ employees, loanSchedules, store: { 'EMP-1': { loans: [], loansSeen: ['TRX-1'] } }, run: { payoutDate: '2026-12-15' } });
  assert.equal(removed.loanSchedules.length, 0);
  const oldSave = overlayMasterfile({ employees, loanSchedules, store: { 'EMP-1': { loans: [] } }, run: { payoutDate: '2026-12-15' } });
  assert.equal(oldSave.loanSchedules.length, 0);
  assert.match(read('../src/EmployeeMasterfile.jsx'), /key === 'loans' \? \{ loansSeen:/);
});

test('payroll links a requested loan to the Company Loan of its type and ranks it there', async () => {
  const { collectionItemsFor, configuredCompanyLoanFor } = await import('../src/payrollEngine.js');
  const companyLoans = [
    { code: 'CL-001', name: 'Employee Salary Loan', type: 'Salary Loan', status: 'Active' },
    { code: 'CL-002', name: 'Emergency Assistance', type: 'Emergency Loan', status: 'Active' },
    { code: 'CL-004', name: 'Calamity Help', type: 'Calamity Loan', status: 'Active' },
    { code: 'CL-009', name: 'Old Emergency', type: 'Emergency Loan', status: 'Inactive' },
  ];
  const of = loanName => configuredCompanyLoanFor({ loanName, loanType: 'Company Loan' }, companyLoans)?.code || null;
  assert.equal(of('Emergency Loan'), 'CL-002');
  assert.equal(of('Salary Loan'), 'CL-001');
  assert.equal(of('Calamity Assistance'), 'CL-004');
  assert.equal(of('Employee Salary Loan'), 'CL-001', 'a configured name matches itself');
  assert.equal(of('Medical Assistance'), null, 'no Medical type');
  assert.equal(configuredCompanyLoanFor({ loanName: 'Salary Loan', loanType: 'Government Loan' }, companyLoans), null);
  const hierarchy = [{ name: 'Emergency Assistance', rank: 3, group: 'Loan', kind: 'Company' }, { name: 'Employee Salary Loan', rank: 7, group: 'Loan', kind: 'Company' }];
  const loanSchedules = [
    { id: 'TRX-1', transactionNumber: 'TRX-1', employeeId: 'E1', loanName: 'Emergency Loan', loanType: 'Company Loan', deductionAmount: 500, balance: 5000, status: 'ACTIVE' },
    { id: 'TRX-2', transactionNumber: 'TRX-2', employeeId: 'E1', loanName: 'Medical Assistance', loanType: 'Company Loan', deductionAmount: 500, balance: 5000, status: 'ACTIVE' },
  ];
  const items = collectionItemsFor({ salary: {}, loanSchedules, transaction: { payoutDate: '2026-12-15' }, employee: { employeeId: 'E1', code: 'EMP-1' }, hierarchy, companyLoans });
  const emergency = items.find(item => item.code === 'TRX-1');
  assert.equal(emergency.name, 'Emergency Loan', 'the request keeps its name');
  assert.equal(emergency.rank, 3);
  assert.equal(emergency.configuredLoan, 'CL-002 Emergency Assistance');
  assert.match(emergency.source, /Company Loan Management · CL-002 Emergency Assistance/);
  assert.equal(items.find(item => item.code === 'TRX-2').rank, 40, 'no match keeps the default place');
});

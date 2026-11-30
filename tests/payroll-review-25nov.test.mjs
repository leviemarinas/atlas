/**
 * Rules agreed in the Payroll Transaction reviews of 25 Nov 2026 that payroll carries out:
 * the automatic Hold Dates set when a payroll is posted (a used-up De Minimis threshold, a final pay) and
 * taken back when it is re-opened; retro pay when an earning's Effectivity Date is before its Start month;
 * and De Minimis usage counting from Draft, not Open.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const memory = () => { const data = new Map(); return { getItem: key => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, String(value)), removeItem: key => data.delete(key), get length() { return data.size; }, key: index => [...data.keys()][index] ?? null }; };
globalThis.localStorage = memory();

const { applyPostingHolds, releasePostingHolds, readEmployeePayrollStore, writeEmployeePayrollStore } = await import('../src/employeePayrollBridge.js');
const { earningItemsFor } = await import('../src/payrollEngine.js');
const { deMinimisUsedFor } = await import('../src/payrollRuns.js');

const roster = [{ employeeId: 'EMP-1', code: '0001' }, { employeeId: 'EMP-2', code: '0002' }];
const run = (lines, extra = {}) => ({ transactionNumber: 'PR-2026-11-001', status: 'Posted', postedAt: '2026-11-16T09:00:00Z', result: { lines }, ...extra });

test('posting a payroll that uses up a De Minimis threshold holds the earning from the posting date', () => {
  const storage = memory();
  writeEmployeePayrollStore({ '0001': { earnings: [{ id: 1, name: 'Clothing Allowance', holdDate: '' }, { id: 2, name: 'Salary', holdDate: '' }] } }, storage);
  const held = applyPostingHolds(run([{ employeeId: 'EMP-1', status: 'Computed', earnings: [{ name: 'Clothing Allowance', classification: 'De Minimis', amount: 1000, ceiling: 8000, usedToDate: 7000 }] }]), { roster, storage });
  assert.equal(held.length, 1);
  const rows = readEmployeePayrollStore(storage)['0001'].earnings;
  assert.equal(rows[0].holdDate, '2026-11-16');
  assert.equal(rows[0].autoHold.by, 'PR-2026-11-001');
  assert.equal(rows[1].holdDate, '', 'an earning that is not De Minimis is left alone');
});

test('no Hold Date while some of the threshold remains, and an existing Hold Date is kept', () => {
  const storage = memory();
  writeEmployeePayrollStore({ '0001': { earnings: [{ id: 1, name: 'Clothing Allowance', holdDate: '' }, { id: 2, name: 'Rice Subsidy', holdDate: '2026-10-01' }] } }, storage);
  applyPostingHolds(run([{ employeeId: 'EMP-1', status: 'Computed', earnings: [
    { name: 'Clothing Allowance', classification: 'De Minimis', amount: 1000, ceiling: 8000, usedToDate: 2000 },
    { name: 'Rice Subsidy', classification: 'De Minimis', amount: 2500, ceiling: 30000, usedToDate: 27500 },
  ] }]), { roster, storage });
  const rows = readEmployeePayrollStore(storage)['0001'].earnings;
  assert.equal(rows[0].holdDate, '');
  assert.equal(rows[1].holdDate, '2026-10-01');
});

test('a posted final pay holds every pay item of the employee; re-opening it takes the holds back', () => {
  const storage = memory();
  writeEmployeePayrollStore({ '0002': { earnings: [{ id: 1, name: 'Meal Allowance', holdDate: '' }], deductions: [{ id: 1, name: 'Coop', holdDate: '' }], loans: [{ id: 1, payItem: 'SSS Salary Loan', holdDate: '' }] } }, storage);
  const posted = run([{ employeeId: 'EMP-2', status: 'Computed', finalPay: true, earnings: [] }], { transactionNumber: 'FP-001', postedAt: '2026-11-30T10:00:00Z' });
  const held = applyPostingHolds(posted, { roster, storage });
  assert.equal(held.length, 3);
  const store = readEmployeePayrollStore(storage)['0002'];
  assert.deepEqual([store.earnings[0].holdDate, store.deductions[0].holdDate, store.loans[0].holdDate], ['2026-11-30', '2026-11-30', '2026-11-30']);
  const released = releasePostingHolds(posted, { storage });
  assert.equal(released.length, 3);
  const after = readEmployeePayrollStore(storage)['0002'];
  assert.equal(after.earnings[0].holdDate, '');
  assert.equal(after.earnings[0].autoHold, undefined);
});

test('an employee never edited in the Masterfile is held through the default rows', () => {
  const storage = memory();
  applyPostingHolds(run([{ employeeId: 'EMP-1', status: 'Computed', finalPay: true, earnings: [] }]), { roster, storage, defaultsFor: (code, key) => (key === 'earnings' ? [{ id: 1, name: 'Salary', holdDate: '' }] : []) });
  assert.equal(readEmployeePayrollStore(storage)['0001'].earnings[0].holdDate, '2026-11-16');
});

test('only a posted payroll sets holds', () => {
  const storage = memory();
  writeEmployeePayrollStore({ '0001': { earnings: [{ id: 1, name: 'Clothing Allowance', holdDate: '' }] } }, storage);
  assert.deepEqual(applyPostingHolds({ ...run([{ employeeId: 'EMP-1', status: 'Computed', finalPay: true, earnings: [] }]), status: 'Draft' }, { roster, storage }), []);
});

test('an earning effective before its Start month is paid retro pay in the first payroll of the Start month', () => {
  const salary = { earnings: [{ earningCode: 'E1', earningName: 'Laundry Allowance', classification: 'Taxable Allowance', frequency: 'Semi-monthly', earningsAmount: 1000, periodStart: '2026-11-01', retroFrom: '2026-10-01' }] };
  const first = earningItemsFor({ salary, transaction: { paymentMode: 'Semi-monthly', frequency: 'First Half', periodStart: '2026-11-01', periodEnd: '2026-11-15' }, employee: { code: '0001' } });
  const retro = first.find(item => item.name === 'Laundry Allowance (retro)');
  assert.ok(retro, 'the November 1-15 payroll pays retro pay');
  assert.equal(retro.amount, 2000, 'two semi-monthly periods in October');
  const second = earningItemsFor({ salary, transaction: { paymentMode: 'Semi-monthly', frequency: 'Second Half', periodStart: '2026-11-16', periodEnd: '2026-11-30' }, employee: { code: '0001' } });
  assert.equal(second.find(item => item.name === 'Laundry Allowance (retro)'), undefined, 'retro pay is paid once');
});

test('an earning effective within its Start month begins on its Effectivity Date', () => {
  const salary = { earnings: [{ earningCode: 'E1', earningName: 'Laundry Allowance', classification: 'Taxable Allowance', frequency: 'Semi-monthly', earningsAmount: 1000, periodStart: '2026-11-18', retroFrom: '' }] };
  const firstHalf = earningItemsFor({ salary, transaction: { paymentMode: 'Semi-monthly', frequency: 'First Half', periodStart: '2026-11-01', periodEnd: '2026-11-15' }, employee: { code: '0001' } });
  assert.equal(firstHalf.length, 0, 'not paid before 18 Nov');
  const secondHalf = earningItemsFor({ salary, transaction: { paymentMode: 'Semi-monthly', frequency: 'Second Half', periodStart: '2026-11-16', periodEnd: '2026-11-30' }, employee: { code: '0001' } });
  assert.equal(secondHalf[0].amount, 1000, 'paid in the second half, where 18 Nov falls');
});

test('De Minimis usage counts payrolls from Draft on, never an Open one', () => {
  const line = amount => ({ employeeId: 'EMP-1', status: 'Computed', earnings: [{ name: 'Rice Subsidy', classification: 'De Minimis', amount }] });
  const runs = [
    { id: 'a', status: 'Open', periodEnd: '2026-11-15', result: { lines: [line(2000)] } },
    { id: 'b', status: 'Draft', periodEnd: '2026-10-31', result: { lines: [line(1500)] } },
  ];
  assert.equal(deMinimisUsedFor(runs, { id: 'now', periodStart: '2026-11-16', periodEnd: '2026-11-30' })['EMP-1|Rice Subsidy'].year, 1500);
});

/**
 * Company Loan › Terms: an employee's loan taken from a loan setup runs for that setup's Terms, so its
 * End Date (which payroll stops collecting at) is the Start Date + Terms months − 1 day.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { loanEndFromTerms } from '../src/employeePayrollBridge.js';

test('the End Date is the Start Date plus the Terms in months, less a day', () => {
  assert.equal(loanEndFromTerms('01/01/2026', 12), '12/31/2026');
  assert.equal(loanEndFromTerms('03/15/2026', 6), '09/14/2026');
  assert.equal(loanEndFromTerms('2026-01-31', 1), '2026-02-27', 'ISO in, ISO out; a month after 31 Jan rolls into March, less a day');
  assert.equal(loanEndFromTerms('11/01/2026', 24), '10/31/2028');
});

test('no Start Date or no Terms gives no End Date', () => {
  assert.equal(loanEndFromTerms('', 12), '');
  assert.equal(loanEndFromTerms('01/01/2026', 0), '');
});

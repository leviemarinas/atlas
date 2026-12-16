import test from 'node:test';
import assert from 'node:assert/strict';
import { maternityDaysInPeriod, runtimeFieldsFor } from '../src/payrollEngine.js';
import { ENGINE_SUPPLIED_FIELDS } from '../src/computationBindings.js';

const employee = { code: '0000112346', employeeId: 'E-1' };
const claim = { employee: '0000112346 - Sophia Ramirez', benefitType: 'Maternity — live birth (105 days)', startDate: '2026-09-01', days: '105', status: 'Approved' };

test('maternity days are the approved claim days that fall in the cut-off', () => {
  assert.equal(maternityDaysInPeriod([claim], employee, { periodStart: '2026-09-01', periodEnd: '2026-09-15' }), 15);
  // 105 days from 1 Sep end on 14 Dec.
  assert.equal(maternityDaysInPeriod([claim], employee, { periodStart: '2026-12-01', periodEnd: '2026-12-15' }), 14);
  assert.equal(maternityDaysInPeriod([claim], employee, { periodStart: '2026-12-16', periodEnd: '2026-12-31' }), 0);
});

test('filed claims, sickness claims and other employees do not count', () => {
  const period = { periodStart: '2026-09-01', periodEnd: '2026-09-15' };
  assert.equal(maternityDaysInPeriod([{ ...claim, status: 'Filed' }], employee, period), 0);
  assert.equal(maternityDaysInPeriod([{ ...claim, benefitType: 'Sickness', days: '5' }], employee, period), 0);
  assert.equal(maternityDaysInPeriod([claim], { code: '0000999999' }, period), 0);
});

test('payroll supplies maternity_days to mapped formulas', () => {
  assert.ok(ENGINE_SUPPLIED_FIELDS.includes('maternity_days'));
  const runtime = runtimeFieldsFor({ employee, context: { registers: { sssBenefits: [claim] } }, transaction: { periodStart: '2026-09-16', periodEnd: '2026-09-30' } });
  assert.equal(runtime.maternity_days, 15);
});

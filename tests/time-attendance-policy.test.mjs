/**
 * Services Information › Payroll › Time & Attendance: attendance is measured against the company's
 * schedule (Start/End Time, Grace Minutes, Break Minutes, Core Hours, Rounding Rule, Approval Required?)
 * instead of only the minutes written on each time log.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { attendanceFor, roundAttendanceMinutes, timePolicyFor } from '../src/payrollEngine.js';

const transaction = { timekeepingStart: '2026-03-01', timekeepingEnd: '2026-03-15' };
const log = (date, timeIn, timeOut, extra = {}) => ({ employeeId: 'E1', date, timeIn, timeOut, tardinessMinutes: 0, undertimeMinutes: 0, workedHours: 8, status: 'Present', ...extra });
const policy = (extra = {}) => ({ code: 'TNA-001', name: 'Standard Work Hours', type: 'Work Hours', status: 'Active', effectiveDate: '2026-01-01', startTime: '08:00', endTime: '17:00', breakMinutes: '60', coreHours: '8', graceMinutes: '5', roundingRule: 'None', approvalRequired: 'Yes', ...extra });
const employee = { employeeId: 'E1', code: '001', group: 'Rank and File', department: 'IT' };

test('late counts from the Start Time, none within the Grace Minutes, the whole lateness once past them', () => {
  const rules = timePolicyFor([policy()], employee, '2026-03-15');
  const result = attendanceFor([log('2026-03-02', '08:04', '17:00'), log('2026-03-03', '08:20', '17:00')], 'E1', transaction, rules);
  assert.equal(result.rows[0].tardinessMinutes, 0, '4 minutes late is within the 5 grace minutes');
  assert.equal(result.rows[1].tardinessMinutes, 20, 'past the grace, all 20 minutes count');
  assert.equal(result.tardinessMinutes, 20);
  assert.equal(result.daysLate, 1);
});

test('undertime is time before the End Time, and the Break Minutes come off the hours worked', () => {
  const rules = timePolicyFor([policy()], employee, '2026-03-15');
  const result = attendanceFor([log('2026-03-02', '08:00', '16:30')], 'E1', transaction, rules);
  assert.equal(result.undertimeMinutes, 30);
  assert.equal(result.hoursWorked, 7.5, '8:00 to 16:30 less a 60-minute break');
});

test('the Rounding Rule applies to late and undertime minutes', () => {
  assert.equal(roundAttendanceMinutes(17, 'Nearest 5 minutes'), 15);
  assert.equal(roundAttendanceMinutes(18, 'Nearest 5 minutes'), 20);
  assert.equal(roundAttendanceMinutes(22, 'Nearest 15 minutes'), 15);
  assert.equal(roundAttendanceMinutes(29, 'Round down'), 15);
  assert.equal(roundAttendanceMinutes(16, 'Round up'), 30);
  assert.equal(roundAttendanceMinutes(17, 'None'), 17);
  const rules = timePolicyFor([policy({ roundingRule: 'Nearest 15 minutes' })], employee, '2026-03-15');
  assert.equal(attendanceFor([log('2026-03-02', '08:22', '17:00')], 'E1', transaction, rules).tardinessMinutes, 15);
});

test('Flexible Time has no late; a day short of the Core Hours is undertime', () => {
  const rules = timePolicyFor([policy({ code: 'TNA-004', type: 'Flexible Time', coreHours: '8' })], employee, '2026-03-15');
  const result = attendanceFor([log('2026-03-02', '10:00', '18:30')], 'E1', transaction, rules);
  assert.equal(result.tardinessMinutes, 0);
  assert.equal(result.undertimeMinutes, 30, '10:00 to 18:30 less the break is 7.5 hours of 8');
});

test('break, core hours and rounding come from their own policy types when the company set those up', () => {
  const rules = timePolicyFor([
    policy(),
    policy({ code: 'TNA-002', type: 'Break Hours', breakMinutes: '30' }),
    policy({ code: 'TNA-005', type: 'Rounding', roundingRule: 'Round up' }),
  ], employee, '2026-03-15');
  assert.equal(rules.breakMinutes, 30);
  assert.equal(rules.roundingRule, 'Round up');
  assert.deepEqual(rules.sources, ['TNA-001', 'TNA-002', 'TNA-005']);
});

test('Approval Required? No counts overtime unless it was turned down', () => {
  const rows = [log('2026-03-02', '08:00', '19:00', { overtimeHours: 2, overtimeStatus: 'Pending' }), log('2026-03-03', '08:00', '19:00', { overtimeHours: 2, overtimeStatus: 'Rejected' })];
  assert.equal(attendanceFor(rows, 'E1', transaction, timePolicyFor([policy()], employee, '2026-03-15')).overtimeHours, 0, 'approval required: pending overtime does not count');
  assert.equal(attendanceFor(rows, 'E1', transaction, timePolicyFor([policy({ approvalRequired: 'No' })], employee, '2026-03-15')).overtimeHours, 2);
});

test('no policy in effect, an inactive one or one for others leaves the recorded minutes as they are', () => {
  const recorded = [log('2026-03-02', '08:20', '17:00', { tardinessMinutes: 7 })];
  assert.equal(attendanceFor(recorded, 'E1', transaction, null).tardinessMinutes, 7);
  assert.equal(timePolicyFor([policy({ effectiveDate: '2026-06-01' })], employee, '2026-03-15'), null, 'not yet in effect');
  assert.equal(timePolicyFor([policy({ status: 'Inactive' })], employee, '2026-03-15'), null);
  assert.equal(timePolicyFor([policy({ type: 'Rounding' })], employee, '2026-03-15'), null, 'rounding alone is not a schedule');
});

/**
 * De Minimis leave threshold (10 Dec 2026): how many days of converted unused leave stay non-taxable in a year.
 * The company keeps it in Company Information > Services Information > Payroll > De Minimis Leave Threshold, as dated
 * records; payroll uses the Active record with the latest Effective Date on or before the period end. With none set,
 * the Annex A figure of 12 days a year applies.
 */
export const DEFAULT_LEAVE_NON_TAXABLE_DAYS = 12;

const number = value => (Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * The threshold in force on `asOf`: { days, code, effectiveDate, configured, statutoryDays }. Without a company record
 * the statutory days apply: the Unused Leave Conversion row of the De Minimis statutory table (linked 10 Dec 2026).
 */
export function leaveThresholdFor(records = [], asOf = new Date().toISOString().slice(0, 10), statutoryDays = DEFAULT_LEAVE_NON_TAXABLE_DAYS) {
  const statutory = statutoryDays === null || statutoryDays === undefined || !Number.isFinite(Number(statutoryDays)) ? DEFAULT_LEAVE_NON_TAXABLE_DAYS : Number(statutoryDays);
  const inForce = (records || [])
    .filter(row => (row.status || 'Active') === 'Active' && row.days !== '' && row.days !== undefined && row.days !== null && Number.isFinite(Number(row.days)))
    .filter(row => !row.effectiveDate || String(row.effectiveDate) <= String(asOf || '9999-12-31'))
    .sort((left, right) => String(right.effectiveDate || '').localeCompare(String(left.effectiveDate || '')))[0];
  return inForce
    ? { days: Math.max(0, number(inForce.days)), code: inForce.code || '', effectiveDate: inForce.effectiveDate || '', configured: true, statutoryDays: statutory }
    : { days: statutory, code: '', effectiveDate: '', configured: false, statutoryDays: statutory };
}

/**
 * Non-taxable leave days earlier payrolls of the same year already paid each employee (the Used Threshold of the
 * leave threshold). As with the other De Minimis benefits, a transaction counts from Draft on; Open and Cancelled do not.
 */
export function leaveNonTaxableUsedFor(runs = [], run = {}) {
  const year = String(run.periodEnd || '').slice(0, 4);
  const totals = {};
  if (!year) return totals;
  runs
    .filter(row => row.id !== run.id && !['Cancelled', 'Open'].includes(row.status) && row.result && String(row.periodEnd || '').slice(0, 4) === year)
    .filter(row => !run.periodStart || String(row.periodEnd) < String(run.periodStart))
    .forEach(row => (row.result.lines || []).filter(line => line.status === 'Computed').forEach(line => (line.earnings || [])
      .filter(item => item.code === 'LVC-NT')
      .forEach(item => { totals[line.employeeId] = (totals[line.employeeId] || 0) + number(item.days); })));
  return totals;
}

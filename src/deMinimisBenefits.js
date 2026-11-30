/**
 * The De Minimis Benefits reference table (Reference Table > Generic Information) is the one list of benefit names.
 * The threshold versions (Core > Statutory Tables > De Minimis) pick their Benefit Name from it, and an earning set
 * up as De Minimis in Earning Configuration picks its De Minimis Benefit from the version in effect. So:
 *  - a benefit a threshold version or an earning uses cannot be deleted;
 *  - renaming a benefit carries the new name to the threshold versions, the earnings and the employees' entries.
 */
import { STATUTORY_STORAGE_KEY, readStatutoryData } from './statutoryService.js';

/** The benefits of Annex A (effective 15 days after 22 Dec 2025), in the order of the threshold version. */
export const DE_MINIMIS_BENEFIT_NAMES = Object.freeze([
  'Rice Subsidy',
  'Uniform and Clothing Allowance',
  'Medical Cash Allowance to Dependents',
  'Laundry Allowance',
  'Meal Allowance (overtime / night shift)',
  'Employee Achievement Award',
  'Christmas and Anniversary Gifts',
  'Actual Medical Assistance',
  'CBA and Productivity Incentive Schemes',
]);

const same = (left, right) => String(left || '').trim().toLowerCase() === String(right || '').trim().toLowerCase();
const keysStartingWith = (storage, prefix) => {
  const keys = [];
  for (let index = 0; index < (storage?.length || 0); index += 1) {
    const key = storage.key(index);
    if (key && key.startsWith(prefix)) keys.push(key);
  }
  return keys;
};
const readJson = (storage, key, fallback) => { try { return JSON.parse(storage.getItem(key)) ?? fallback; } catch { return fallback; } };

/** Where a benefit is used: the threshold versions that list it and the earnings set up with it. */
export function deMinimisBenefitUsage(name, storage = globalThis.localStorage) {
  const versions = (readStatutoryData().deMinimis || []).filter(version => (version.rows || []).some(row => same(row.benefitName, name))).map(version => version.code);
  const earnings = keysStartingWith(storage, 'atlas-service-earnings:')
    .flatMap(key => readJson(storage, key, []))
    .filter(item => item && item.classification === 'De Minimis' && same(item.deMinimisBenefit, name))
    .map(item => item.name);
  return { versions, earnings: [...new Set(earnings)] };
}

/** Carries a renamed benefit to the threshold versions, the earnings set up with it and the employees' entries. */
export function renameDeMinimisBenefit(from, to, storage = globalThis.localStorage) {
  if (!from || !to || from === to) return 0;
  let changed = 0;
  const data = readStatutoryData();
  if ((data.deMinimis || []).some(version => (version.rows || []).some(row => same(row.benefitName, from)))) {
    data.deMinimis = data.deMinimis.map(version => ({ ...version, rows: (version.rows || []).map(row => (same(row.benefitName, from) ? (changed += 1, { ...row, benefitName: to }) : row)) }));
    storage.setItem(STATUTORY_STORAGE_KEY, JSON.stringify(data));
  }
  keysStartingWith(storage, 'atlas-service-earnings:').forEach(key => {
    const rows = readJson(storage, key, []);
    if (!Array.isArray(rows) || !rows.some(item => same(item?.deMinimisBenefit, from))) return;
    storage.setItem(key, JSON.stringify(rows.map(item => (same(item?.deMinimisBenefit, from) ? (changed += 1, { ...item, deMinimisBenefit: to }) : item))));
  });
  const store = readJson(storage, 'atlas-employee-payroll-data-v4', {});
  let storeChanged = false;
  Object.values(store || {}).forEach(entries => {
    if (!Array.isArray(entries?.earnings)) return;
    entries.earnings = entries.earnings.map(row => (same(row.deMinimisBenefit, from) ? (storeChanged = true, changed += 1, { ...row, deMinimisBenefit: to }) : row));
  });
  if (storeChanged) storage.setItem('atlas-employee-payroll-data-v4', JSON.stringify(store));
  return changed;
}

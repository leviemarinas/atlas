/**
 * The De Minimis benefit names, kept with the thresholds in Core > Statutory Tables > De Minimis (since 10 Dec 2026).
 * Before that they were a Generic reference table (Reference Table > Generic Information > De Minimis Benefit);
 * that table is retired and its saved names are carried here the first time the list is read.
 *
 * The threshold versions pick their Benefit Name from this list, and an earning set up as De Minimis in
 * Earning Configuration picks its De Minimis Benefit from the version in effect. So:
 *  - a benefit a threshold version or an earning uses cannot be deleted;
 *  - renaming a benefit carries the new name to the threshold versions, the earnings and the employees' entries.
 * Only P&A writes the list (the screen checks the role, as it does for the versions).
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
  // Linked to Services Information > Payroll > De Minimis Leave Threshold (10 Dec 2026): its statutory days.
  'Unused Leave Conversion',
]);
/** Set once the Unused Leave Conversion name has been added to a list saved before it existed. */
const LEAVE_NAME_ADDED_KEY = 'atlas-deminimis-benefits-leave-added';

export const DE_MINIMIS_BENEFITS_KEY = 'atlas-deminimis-benefits-v1';
/** The retired reference table's id and the reference stores it may still sit in. */
const RETIRED_REFERENCE_ID = 'de-minimis-benefits';
const REFERENCE_KEYS = ['atlas-reference-tables-v4', 'atlas-reference-tables-v3'];
export const BENEFIT_NAME_MAX = 100;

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

/** The names the retired reference table held (its active rows), or [] when it was never saved. */
function namesFromReferenceTable(storage) {
  for (const key of REFERENCE_KEYS) {
    const tables = readJson(storage, key, null);
    if (!Array.isArray(tables)) continue;
    const table = tables.find(item => item?.id === RETIRED_REFERENCE_ID);
    if (table) return (table.rows || []).filter(row => (row.status || 'Active') === 'Active').map(row => String(row.name || '').trim()).filter(Boolean);
    return [];
  }
  return [];
}

/**
 * The benefit list, oldest first: [{ id, name }]. The first read builds it from the retired reference table's
 * saved names plus any Annex A benefit missing from them (as that table did), and saves it.
 */
export function readDeMinimisBenefits(storage = globalThis.localStorage) {
  const saved = readJson(storage, DE_MINIMIS_BENEFITS_KEY, null);
  if (Array.isArray(saved)) {
    let rows = saved.filter(row => row && String(row.name || '').trim());
    // A list saved before 10 Dec 2026 gets Unused Leave Conversion once; deleting it later keeps it deleted.
    if (!readJson(storage, LEAVE_NAME_ADDED_KEY, false)) {
      if (!rows.some(row => same(row.name, 'Unused Leave Conversion'))) rows = [...rows, { id: `dmb-${rows.length + 1}-leave`, name: 'Unused Leave Conversion' }];
      try { storage?.setItem(DE_MINIMIS_BENEFITS_KEY, JSON.stringify(rows)); storage?.setItem(LEAVE_NAME_ADDED_KEY, 'true'); } catch { /* read-only storage */ }
    }
    return rows;
  }
  const carried = namesFromReferenceTable(storage);
  const names = [...carried, ...DE_MINIMIS_BENEFIT_NAMES.filter(name => !carried.some(item => same(item, name)))];
  const unique = names.filter((name, index) => names.findIndex(other => same(other, name)) === index);
  const rows = unique.map((name, index) => ({ id: `dmb-${index + 1}`, name }));
  try { storage?.setItem(DE_MINIMIS_BENEFITS_KEY, JSON.stringify(rows)); } catch { /* read-only storage keeps the list in memory */ }
  return rows;
}

export function writeDeMinimisBenefits(rows, storage = globalThis.localStorage) {
  storage.setItem(DE_MINIMIS_BENEFITS_KEY, JSON.stringify(rows));
  return rows;
}

/** The names a De Minimis threshold row can take. */
export function deMinimisBenefitNames(storage = globalThis.localStorage) {
  return readDeMinimisBenefits(storage).map(row => row.name);
}

/** Atlas's checks on a benefit name: required, at most 100 characters, and not already in the list. Returns '' when it passes. */
export function benefitNameProblem(name, rows, id) {
  const value = String(name || '').trim();
  if (!value) return 'Name is required';
  if (value.length > BENEFIT_NAME_MAX) return `Name must be at most ${BENEFIT_NAME_MAX} characters`;
  if (rows.some(row => row.id !== id && same(row.name, value))) return 'Name already exists';
  return '';
}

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

/**
 * Adds a benefit ({ name }) or renames one ({ id, name }). Returns { error } or { rows, renamedFrom, carried }.
 * A rename is carried to the threshold versions, the earnings and the employees' entries.
 */
export function saveDeMinimisBenefit(entry, storage = globalThis.localStorage) {
  const rows = readDeMinimisBenefits(storage);
  const error = benefitNameProblem(entry?.name, rows, entry?.id);
  if (error) return { error };
  const name = String(entry.name).trim();
  if (!entry.id) {
    const highest = Math.max(0, ...rows.map(row => Number(String(row.id).replace(/\D/g, '')) || 0));
    return { rows: writeDeMinimisBenefits([...rows, { id: `dmb-${highest + 1}`, name }], storage), renamedFrom: '', carried: 0 };
  }
  const current = rows.find(row => row.id === entry.id);
  if (!current) return { error: 'This benefit no longer exists' };
  const renamedFrom = current.name !== name ? current.name : '';
  const carried = renamedFrom ? renameDeMinimisBenefit(renamedFrom, name, storage) : 0;
  return { rows: writeDeMinimisBenefits(rows.map(row => (row.id === entry.id ? { ...row, name } : row)), storage), renamedFrom, carried };
}

/** Deletes a benefit no threshold version or earning uses. Returns { error } or { rows }. */
export function deleteDeMinimisBenefit(id, storage = globalThis.localStorage) {
  const rows = readDeMinimisBenefits(storage);
  const target = rows.find(row => row.id === id);
  if (!target) return { rows };
  const usage = deMinimisBenefitUsage(target.name, storage);
  const where = [...usage.versions.map(code => `threshold version ${code}`), ...usage.earnings.map(name => `the earning ${name}`)];
  if (where.length) return { error: `${target.name} is used by ${where.join(', ')}, so it cannot be deleted.` };
  return { rows: writeDeMinimisBenefits(rows.filter(row => row.id !== id), storage) };
}

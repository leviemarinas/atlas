/** The matching of the Computational Basis Filter Table (17 Dec 2026); the screen part is CbFilter.jsx. */

export const isSet = value => (Array.isArray(value) ? value.length > 0 : Boolean(String(value ?? '').trim()));

/** Rows that meet every criterion that has a value. */
export function applyFilters(rows = [], criteria = [], filters = {}) {
  return rows.filter(row => criteria.every(criterion => {
    const wanted = filters[criterion.key];
    if (!isSet(wanted)) return true;
    const raw = criterion.get ? criterion.get(row) : row[criterion.key];
    const values = (Array.isArray(raw) ? raw : [raw]).map(value => String(value ?? ''));
    if (criterion.kind === 'text') return values.some(value => value.toLowerCase().includes(String(wanted).trim().toLowerCase()));
    return wanted.some(choice => values.some(value => value.toLowerCase() === String(choice).toLowerCase()));
  }));
}

/**
 * The Filter of the Computational Basis lists (17 Dec 2026), built like Earning Configuration's: a Filter button next to
 * Search that opens the same Filter Table (one collapsible row per criterion, ticked values or typed text, applied
 * together with Apply Filter). The button is highlighted while a filter is applied.
 *
 * A criterion is { key, label, kind: 'list' | 'text', options, get(row) }. `get` gives the row's value (or values) for it.
 */
import { useState } from 'react';
import { SlidersHorizontal } from '@phosphor-icons/react';
import { FilterTableDialog } from './serviceModules.jsx';

import { applyFilters, isSet } from './cbFilters.js';

export { applyFilters };

/** The Filter button and its Filter Table. `filters` and `setFilters` are the screen's own state. */
export function FilterControl({ criteria, filters, setFilters }) {
  const [open, setOpen] = useState(false);
  const applied = Object.values(filters || {}).filter(isSet).length;
  return <>
    <button type="button" className={`filter-button ${applied ? 'applied' : ''}`} onClick={() => setOpen(true)} aria-label={applied ? `Filter, ${applied} applied` : 'Filter'}><SlidersHorizontal /> Filter{applied ? ` (${applied})` : ''}</button>
    {applied > 0 && <button type="button" className="link-button filter-clear" onClick={() => setFilters({})}>Clear filter</button>}
    {open && <FilterTableDialog def={{ filterCriteria: criteria.map(({ get, ...rest }) => rest), steps: [] }} filters={filters} onApply={setFilters} onClose={() => setOpen(false)} />}
  </>;
}

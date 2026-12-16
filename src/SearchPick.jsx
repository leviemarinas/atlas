/**
 * A dropdown the user can type into to narrow the list (17 Dec 2026). `options` are
 * `{ value, label, group? }`; the value is always one of them. Shown like the other
 * search lists in the mock-up (Employee Names, searchable selects on pay item setups).
 */
import { useState } from 'react';

export function SearchPick({ options = [], value, onChange, label, placeholder = 'Search or select', disabled = false }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const chosen = options.find(option => option.value === value);
  const needle = query.trim().toLowerCase();
  const groups = [...new Set(options.map(option => option.group || ''))];
  const sorted = [...options].sort((a, b) => groups.indexOf(a.group || '') - groups.indexOf(b.group || ''));
  const matches = sorted.filter(option => !needle || `${option.label} ${option.value} ${option.group || ''}`.toLowerCase().includes(needle)).slice(0, 80);
  let lastGroup = null;
  return <div className="search-select search-pick">
    <input type="text" role="combobox" aria-expanded={open} aria-label={label} autoComplete="off" disabled={disabled}
      value={open ? query : (chosen?.label || '')} placeholder={options.length ? placeholder : 'Nothing to select yet'}
      onChange={event => { setQuery(event.target.value); setOpen(true); }}
      onFocus={() => { setQuery(''); setOpen(true); }} onBlur={() => setOpen(false)}
      onKeyDown={event => { if (event.key === 'Enter' && open && matches[0]) { event.preventDefault(); onChange(matches[0].value); setOpen(false); } if (event.key === 'Escape') setOpen(false); }} />
    {open && <ul className="name-search-list" role="listbox">
      {matches.map(option => {
        const heading = option.group && option.group !== lastGroup ? option.group : null;
        lastGroup = option.group || lastGroup;
        return [heading && <li key={`g:${heading}`} className="search-pick-group" aria-hidden="true">{heading}</li>,
          <li key={option.value} role="option" aria-selected={option.value === value}
            onMouseDown={event => { event.preventDefault(); onChange(option.value); setOpen(false); }}>{option.label}</li>];
      })}
      {!matches.length && <li className="empty">{needle ? `Nothing matches “${query.trim()}”.` : 'Nothing to select yet.'}</li>}
    </ul>}
  </div>;
}

/**
 * A ranked list the user reorders by dragging: press on a row, drag it up or
 * down and let go. The rows move out of the way while it is dragged and the
 * number is the rank. Works with a mouse, a pen or a finger. With the keyboard,
 * Alt + ↑ / ↓ moves the focused row.
 * Used by the Bonus, Deduction and Company Loan Hierarchies and by the bonus
 * order on a payroll transaction.
 */
import { useRef, useState } from 'react';

const moved = (items, from, to) => {
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
};

export function DraggableOrder({ items, onChange, onRemove, label = 'Order' }) {
  const listRef = useRef(null);
  const [drag, setDrag] = useState(null); // { from, to } while a row is held
  const shown = drag ? moved(items, drag.from, drag.to) : items;
  const commit = (from, to) => { if (from !== to) onChange(moved(items, from, to)); };

  const start = (event, index) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ from: index, to: index });
  };
  const follow = event => {
    if (!drag || !listRef.current) return;
    const rows = [...listRef.current.children];
    let to = rows.findIndex(row => { const box = row.getBoundingClientRect(); return event.clientY < box.top + box.height / 2; });
    if (to === -1) to = rows.length - 1;
    if (to !== drag.to) setDrag({ ...drag, to });
  };
  const drop = () => { if (drag) commit(drag.from, drag.to); setDrag(null); };

  return <ol ref={listRef} className={`ranked-bonus-rows draggable-order${drag ? ' is-dragging' : ''}`} aria-label={label}>
    {shown.map((name, index) => <li
      key={name}
      tabIndex={0}
      className={drag && items[drag.from] === name ? 'dragging' : ''}
      aria-label={`${index + 1}. ${name}. Drag to move it, or press Alt and an arrow key.`}
      onPointerDown={event => start(event, items.indexOf(name))}
      onPointerMove={follow}
      onPointerUp={drop}
      onPointerCancel={() => setDrag(null)}
      onKeyDown={event => {
        if (!event.altKey) return;
        if (event.key === 'ArrowUp' && index > 0) { event.preventDefault(); commit(index, index - 1); }
        if (event.key === 'ArrowDown' && index < items.length - 1) { event.preventDefault(); commit(index, index + 1); }
      }}
    >
      <span className="drag-grip" aria-hidden="true">⠿</span>
      <span className="ranked-bonus-rank">{index + 1}</span>
      <span className="ranked-bonus-name">{name}</span>
      {onRemove && <button type="button" onClick={() => onRemove(name)} aria-label={`Remove ${name}`}>×</button>}
    </li>)}
  </ol>;
}

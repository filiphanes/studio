/**
 * Drag-and-drop reordering of a vertical list by a grip handle, instead of ↑/↓ buttons. Pure DOM, no imports
 * (schema-form uses it and is imported by Node tests too); nothing runs at import time.
 *
 *   sortable(list, { item: '.row', handle: '.grip', onMove(from, to) })
 *
 * - Only a press on a handle makes its row draggable, for that one drag: inputs in the row keep their text
 *   selection, and a nested sortable list (an array inside an array item) moves only its own rows.
 * - Dropping on the upper or lower half of a row puts the dragged row before or after it. `onMove` gets the
 *   row's index and its final index; the caller writes the new order and re-renders.
 * - Keyboard: Alt+↑ / Alt+↓ on a focused handle moves the row one step, and focus follows it.
 * Rows are the list's direct children that match `item`.
 */
export function sortable(list, { item, handle, onMove }) {
  let from = -1;
  const rows = () => [...list.children].filter((c) => c.matches(item));
  const own = (el) => {
    const row = el?.closest?.(item);
    return row && row.parentElement === list ? row : null;
  };
  const clearMarks = () => list.querySelectorAll(':scope > .reorder-before, :scope > .reorder-after').forEach((x) => x.classList.remove('reorder-before', 'reorder-after'));
  const release = () => {
    for (const r of rows()) r.removeAttribute('draggable');
  };
  const refocus = (to) =>
    requestAnimationFrame(() => {
      const row = rows()[to];
      (row && [...row.querySelectorAll(handle)].find((h) => own(h) === row))?.focus();
    });

  const onPointerDown = (e) => {
    const h = e.target.closest?.(handle);
    const row = h && own(h);
    if (!row) return;
    row.draggable = true;
    addEventListener('pointerup', release, { once: true });
  };
  const onDragStart = (e) => {
    if (e.target.parentElement !== list || !e.target.draggable) return;
    e.stopPropagation(); // an outer list (or panel) must not treat this as its own drag
    from = rows().indexOf(e.target);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(from));
    e.target.classList.add('reorder-dragging');
  };
  const onDragOver = (e) => {
    if (from < 0) return;
    const row = own(e.target);
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    clearMarks();
    if (!row) return;
    const r = row.getBoundingClientRect();
    row.classList.add(e.clientY > r.top + r.height / 2 ? 'reorder-after' : 'reorder-before');
  };
  const onDrop = (e) => {
    if (from < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const row = own(e.target);
    const all = rows();
    let to = row ? all.indexOf(row) + (row.classList.contains('reorder-after') ? 1 : 0) : all.length;
    if (from < to) to -= 1; // the dragged row leaves its place first
    const was = from;
    from = -1;
    clearMarks();
    if (to !== was && to >= 0) onMove(was, to);
  };
  const onDragEnd = (e) => {
    e.target.classList?.remove('reorder-dragging');
    from = -1;
    clearMarks();
    release();
  };
  const onKeyDown = (e) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    const h = e.target.closest?.(handle);
    const row = h && own(h);
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    const i = rows().indexOf(row);
    const to = i + (e.key === 'ArrowUp' ? -1 : 1);
    if (to < 0 || to >= rows().length) return;
    onMove(i, to);
    refocus(to);
  };

  list.addEventListener('pointerdown', onPointerDown);
  list.addEventListener('dragstart', onDragStart);
  list.addEventListener('dragover', onDragOver);
  list.addEventListener('drop', onDrop);
  list.addEventListener('dragend', onDragEnd);
  list.addEventListener('keydown', onKeyDown);
  return () => {
    list.removeEventListener('pointerdown', onPointerDown);
    list.removeEventListener('dragstart', onDragStart);
    list.removeEventListener('dragover', onDragOver);
    list.removeEventListener('drop', onDrop);
    list.removeEventListener('dragend', onDragEnd);
    list.removeEventListener('keydown', onKeyDown);
  };
}

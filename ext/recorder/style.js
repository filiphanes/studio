/** Styles of the recorder panel. The shell kit (sc-view, sc-sec, sc-list, sc-row, sc-empty) and the shared table and
 *  header controls carry the rest. */
export const CSS = String.raw`
/* The panel body is the optional patterns strip above the event table; the table takes the rest. */
.rec-body > .sc-tbl.fill {
  flex: 1;
  height: auto;
}

/* Patterns: the watched-key list, shown by the header's Patterns toggle. */
.rec-patterns {
  flex: 0 1 auto;
  min-height: 0;
  max-height: 40%;
  overflow: auto;
  background: var(--bg);
}
.rec-patterns[hidden] {
  display: none;
}
.rec-patterns-count {
  color: var(--text-faint);
  font: 11px/1 var(--mono);
}
.rec-pattern {
  flex: 1;
  min-width: 0;
  align-self: stretch;
  padding: 0;
  overflow: hidden;
  border: 0;
  background: transparent;
  color: var(--accent);
  font: 12px/28px var(--mono);
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: text;
}
.rec-pattern:hover {
  background: var(--header);
}
.rec-pattern:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.rec-pattern .inline-edit {
  font: 12px/1 var(--mono);
}
.rec-time {
  color: var(--text-faint);
}
.rec-key {
  color: var(--accent);
}
.rec-val {
  color: var(--text-dim);
}
.rec-rev {
  color: var(--text-faint);
  font-size: 11px;
}
.rec-del .rec-val {
  color: var(--err-text);
  font-style: italic;
}
.rec-initial {
  opacity: 0.72;
}
`;

/** Styles of the recorder panel. The shared table and header controls carry the rest. */
export const CSS = String.raw`
/* The panel body: the optional patterns strip above the event table. */
.rec-body {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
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
  border-bottom: 1px solid var(--border);
}
.rec-patterns[hidden] {
  display: none;
}
.rec-patterns-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 26px;
  padding: 0 4px 0 7px;
  background: var(--header);
  border-bottom: 1px solid var(--border);
}
.rec-patterns-title {
  color: var(--text-dim);
  font: 600 10.5px/1 var(--sans);
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.rec-patterns-count {
  color: var(--text-faint);
  font: 11px/1 var(--mono);
}
.rec-patterns-add {
  margin-left: auto;
}
.rec-pattern-row {
  display: flex;
  align-items: stretch;
  border-bottom: 1px solid var(--border);
}
.rec-pattern-row:last-child {
  border-bottom: 0;
}
.rec-pattern {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 7px;
  overflow: hidden;
  border: 0;
  background: transparent;
  color: var(--accent);
  font: 12px/1 var(--mono);
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: text;
}
.rec-pattern:hover {
  background: var(--header);
}
.rec-pattern .inline-edit {
  font: 12px/1 var(--mono);
}
.rec-pattern-remove {
  flex: 0 0 38px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
}
.rec-pattern-remove:hover {
  background: var(--header);
  color: var(--err-text);
}
.rec-patterns-empty {
  padding: 7px;
  color: var(--text-faint);
  font-size: 12px;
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

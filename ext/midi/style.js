/** Styles of the MIDI panel; injected once per page when it mounts. The shell kit carries the layout and the rows. */
export const CSS = String.raw`
.midi-dev-h {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 2px 5px 2px 8px;
  border-bottom: 1px solid var(--border);
}
.midi-dev-h > .sc-input {
  flex: 1;
  min-width: 0;
}
.midi-state {
  color: var(--text-dim);
  font-size: 11px;
  white-space: nowrap;
}
.midi-dev-b {
  padding: 3px 5px 4px;
}
.midi-tc {
  display: flex;
  align-items: center;
  gap: 6px;
}
.midi-port {
  cursor: default;
}
`;

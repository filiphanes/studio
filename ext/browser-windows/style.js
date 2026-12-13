/** Styles of the Browser windows panel; injected once per page when it mounts. The shell kit (sc-view, sc-scroll, sc-sec,
 *  sc-banner, sc-empty, sc-card, sc-field) carries the layout; these are the window cards. */
export const CSS = String.raw`
.disp-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-height: 0;
}
.disp-card-h {
  display: flex;
  align-items: center;
  gap: 1px;
  padding: 2px 5px;
  border-bottom: 1px solid var(--border);
}
.disp-card-h sc-led {
  flex: none;
}
.disp-card-b {
  padding: 3px 5px 4px;
}
.disp-card.is-running {
  border-left: 3px solid var(--ok);
}
.disp-card.is-starting {
  border-left: 3px solid var(--warn);
}
.disp-card.is-error {
  border-left: 3px solid var(--err);
}
.disp-status-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin-top: 4px;
  padding-top: 3px;
  border-top: 1px solid var(--border);
}
.disp-state {
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.disp-card.is-error .disp-state {
  color: var(--err-text);
}
.disp-check {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-dim);
  font-size: 12px;
  white-space: nowrap;
}
.disp-warn {
  flex: none;
  display: grid;
  place-items: center;
  color: var(--warn);
  font-size: 13px;
  cursor: help;
}
.disp-inline {
  display: flex;
  align-items: center;
  gap: 1px;
  min-width: 0;
}
.disp-inline > .disp-screen-select {
  flex: 1;
  min-width: 0;
}
.disp-act {
  color: var(--text-dim);
  background: transparent;
}
.disp-act:hover {
  background: var(--header-2);
  color: var(--text);
}
.disp-act.del:hover {
  background: color-mix(in srgb, var(--err) 30%, transparent);
  color: var(--text);
}
.disp-act:disabled {
  opacity: 0.3;
  cursor: default;
}
.disp-act .sc-ico {
  width: 12px;
  height: 12px;
}
.disp-url {
  width: 100%;
}
`;

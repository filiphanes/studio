/** Styles of the Displays panel; injected once per page when it mounts. */
export const CSS = String.raw`
.bi-disp {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  outline: none;
  container-type: inline-size;
}
.disp-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.disp-notice {
  margin: 4px 6px 0;
  padding: 5px 7px;
  border: 1px solid var(--border);
  border-radius: 0;
  background: var(--bg-deep);
  color: var(--text-dim);
  font-size: 11.5px;
  line-height: 1.4;
}
.disp-notice[hidden] {
  display: none;
}
.disp-notice > div + div {
  margin-top: 3px;
}
.disp-notice .is-error {
  color: var(--err-text);
}
.disp-notice .is-warn {
  color: var(--warn);
}
.disp-notice .is-info {
  color: var(--text-dim);
}
.disp-sec {
  padding: 4px 6px 6px;
  border-bottom: 1px solid var(--border);
}
.disp-sec:last-child {
  border-bottom: 0;
}
.disp-sec-h {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 6px;
  color: var(--text-faint);
  font: 700 9.5px/1 var(--sans);
  letter-spacing: 0.14em;
  text-transform: uppercase;
}
.disp-grow {
  flex: 1;
  min-width: 0;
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
.disp-list {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.disp-card {
  margin-bottom: 4px;
}
.disp-card:last-child {
  margin-bottom: 0;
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
  border-left: 3px solid var(--accent);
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
  color: #fff;
}
.disp-act:disabled {
  opacity: 0.3;
  cursor: default;
}
.disp-act .sc-ico {
  width: 12px;
  height: 12px;
}
.disp-empty {
  padding: 4px 0 2px;
  color: var(--text-faint);
  font-size: 12px;
}
.disp-url {
  width: 100%;
}
`;

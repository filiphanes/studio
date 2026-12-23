/** Styles of the OSC panel; injected once per page when it mounts. The shell kit carries the layout and the rows. */
export const CSS = String.raw`
.osc-dev-h {
  display: flex;
  align-items: center;
  gap: 1px;
  padding: 2px 5px;
  border-bottom: 1px solid var(--border);
}
.osc-dev-h > .sc-input {
  flex: 1;
  min-width: 0;
}
.osc-dev-b {
  padding: 3px 5px 4px;
}
.osc-host {
  display: flex;
  gap: 1px;
  width: 100%;
}
.osc-host > :first-child {
  flex: 1;
  min-width: 0;
}
.osc-host > :last-child {
  flex: 0 0 72px;
  min-width: 0;
}
`;

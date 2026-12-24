/** Styles of the shell panels (moved with them from public/styles.css); injected once per page by useStyle(). */
export const CSS = String.raw`
.web {
  height: 100%;
  display: flex;
}
.bi-ext {
  height: 100%;
  min-height: 0;
}
.bi-ext .sc-tbl-row.st-crashed {
  border-left: 2px solid var(--err);
}
.bi-ext .sc-tbl-row.st-disabled {
  opacity: 0.65;
}
.ext-name {
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ext-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  max-height: 2.7em;
  overflow: hidden;
  white-space: normal;
  color: var(--text-dim);
  font-size: 12px;
  line-height: 1.35;
}
.ext-panels {
  color: var(--text-dim);
  font-size: 12px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.ext-outs {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  min-width: 0;
}
.ext-outs .chip {
  height: 18px;
  padding: 0 5px;
  font-size: 10.5px;
}
.bi-mon .mon-time {
  color: var(--text-faint);
}
.bi-mon .mon-key {
  color: var(--accent);
}
.bi-mon .mon-data {
  color: var(--text-dim);
}
.tree-row {
  display: flex;
  align-items: center;
  height: 20px;
  padding-inline: calc(2px + var(--depth) * 12px) 6px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}
/* A long list draws only what is in view; the first screenful always draws. */
.tree-row:nth-child(n + 80) {
  content-visibility: auto;
  contain-intrinsic-size: auto none auto 20px;
}
.tree-row:hover {
  background: var(--panel-2);
}
.tree-row.is-sel {
  background: var(--select);
}
.tree-row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.tree-fold {
  flex: none;
  display: grid;
  place-items: center;
  align-self: stretch;
  width: 16px;
  color: var(--text-faint);
}
.tree-row:not([aria-expanded]) > .tree-fold {
  visibility: hidden;
}
.tree-row[aria-expanded='true'] > .tree-fold > .sc-ico {
  rotate: 90deg;
}
.tree-name {
  flex: none;
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tree-row.is-field > .tree-name {
  color: var(--accent);
}
.tree-value {
  flex: 1;
  min-width: 0;
  margin-left: 10px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-faint);
}
.value-raw {
  display: block;
  width: 100%;
  height: auto;
  field-sizing: content;
  min-height: 60px;
  resize: vertical;
  font-size: 12px;
  line-height: 1.45;
  white-space: pre;
}
.hx-status {
  display: flex;
  align-items: center;
  gap: 6px;
}
.hx-err {
  color: var(--err-text);
}
.bi-clock {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 100%;
  padding: 8px;
  container-type: inline-size;
}
.tc-label {
  font: 700 10px/1 var(--sans);
  letter-spacing: 0.16em;
  color: var(--text-faint);
}
.tc {
  font-size: clamp(22px, 13cqi, 76px);
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0.02em;
  color: var(--text);
}
.tc-date {
  font-size: 13px;
  color: var(--text-dim);
}
.tc-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
}
.tc-tblock {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tc-timer {
  font-size: clamp(16px, 6cqi, 32px);
  color: var(--text-dim);
}
.bi-clock.running .tc-timer {
  color: var(--ok);
}
.web-stage {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: grid;
  place-items: center;
  container-type: size;
  background: var(--bg-deep);
}
.web-frame {
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
}
.web-stage.aspect .web-frame {
  width: min(100cqw, calc(100cqh * 16 / 9));
  height: auto;
  aspect-ratio: 16 / 9;
  outline: 1px solid var(--border-strong);
}
.web-frame[hidden],
.web-empty[hidden] {
  display: none;
}
.web-empty {
  max-width: 520px;
  padding: 16px;
  text-align: center;
}
.web-empty-title {
  font-weight: 700;
  margin-bottom: 4px;
}
.web-empty-sub {
  font-size: 13px;
  color: var(--text-faint);
  margin-bottom: 10px;
}
.web-empty-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  justify-content: center;
}
.bi-sc {
  height: 100%;
  min-height: 0;
}
.sc-tbl-row.tr-inactive .sc-title {
  color: var(--text-dim);
}
.sc-run {
  all: unset;
  flex: none;
  display: grid;
  place-items: center;
  width: 21px;
  height: 21px;
  border-radius: 0;
  color: var(--ok);
  font-size: 11px;
  cursor: pointer;
}
.sc-run:hover,
.sc-run:focus-visible {
  background: var(--header-2);
  color: var(--text);
}
.sc-run:disabled {
  color: var(--text-faint);
  border-color: var(--border);
  cursor: default;
  opacity: 0.5;
}
.sc-title {
  font-size: 13.5px;
  font-weight: 600;
}
.sc-desc {
  font-size: 12px;
  color: var(--text-dim);
  margin-top: 1px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-command-detail {
  color: var(--text-dim);
  font-size: 13px;
  line-height: 1.45;
  white-space: pre-wrap;
}
.sc-scope {
  font-size: 11px;
}
.sc-id,
.sc-idle {
  font-size: 11px;
  color: var(--text-faint);
}
.sc-keys {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.sc-key {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 20px;
  padding: 0 2px 0 5px;
  border-radius: 0;
  border: 1px solid var(--border-strong);
  background: var(--bg-deep);
}
.sc-key kbd {
  font: 600 12px var(--mono);
  color: var(--text);
}
.sc-key.clash {
  border-color: var(--warn);
}
.sc-key.clash kbd {
  color: var(--warn);
}
.sc-key.recording {
  padding: 0 8px;
  border-color: var(--accent);
  color: var(--accent);
  font-size: 12px;
  animation: blink 1s steps(2) infinite;
}
.sc-x,
.sc-add,
.sc-reset {
  all: unset;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 0;
  color: var(--text-faint);
  cursor: pointer;
  font-size: 13px;
}
.sc-add,
.sc-reset {
  width: 22px;
  height: 22px;
  background: var(--header-2);
}
.sc-x:hover,
.sc-add:hover,
.sc-reset:hover,
.sc-x:focus-visible,
.sc-add:focus-visible,
.sc-reset:focus-visible {
  color: var(--text);
  background: var(--header-2);
}
.sc-x .sc-ico,
.sc-add .sc-ico,
.sc-reset .sc-ico {
  width: 11px;
  height: 11px;
}
`;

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
.ext-title {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  font-weight: 700;
}
.ext-title > span:first-child {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ext-ver,
.ext-id {
  flex: none;
  font-size: 11px;
  font-weight: 400;
  color: var(--text-faint);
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
.ext-meta {
  margin-top: 2px;
  color: var(--text-faint);
  font-size: 11px;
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
.bi-section {
  font: 700 10px/1 var(--sans);
  letter-spacing: 0.14em;
  color: var(--text-faint);
}
.bi-section {
  padding: 6px 8px 4px;
}
.bi-mon .mon-time {
  color: var(--text-faint);
}
.bi-mon .mon-subject {
  color: var(--accent);
}
.bi-mon .mon-data {
  color: var(--text-dim);
}
.bi-kv-detail {
  display: flex;
  flex-direction: column;
  gap: 0;
}
.bi-kv-modes {
  display: flex;
  gap: 1px;
  align-self: flex-start;
  padding: 1px;
  border: 1px solid var(--border);
  border-radius: 0;
}
.bi-kv-mode {
  all: unset;
  padding: 1px 6px;
  border-radius: 0;
  font: 11px var(--sans);
  color: var(--text-faint);
  cursor: pointer;
}
.bi-kv-mode[aria-pressed='true'] {
  background: var(--header-2);
  color: var(--text);
}
.bi-kv-mode:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.bi-kv-form .sf-form {
  max-width: 680px;
}
.bi-kv-json {
  max-height: 320px;
  overflow: auto;
}
.kv-key {
  color: var(--accent);
}
.kv-rev {
  color: var(--text-faint);
  font-size: 11px;
}
.kv-val {
  color: var(--text-faint);
}
.bi-health {
  padding-bottom: 10px;
}
.bi-health .sc-tbl {
  border: 1px solid var(--border);
  border-radius: 0;
}
.bi-health .sc-tbl + .bi-section {
  padding-top: 14px;
}
.bi-health-manage {
  margin: 6px 8px 0;
  align-self: flex-start;
}
.hx-name {
  font-weight: 600;
}
.hx-status {
  display: flex;
  align-items: center;
  gap: 6px;
}
.hx-meta {
  color: var(--text-faint);
  font-size: 11px;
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

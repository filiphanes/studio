/**
 * Lyrics stage, shared by the OBS output page and the program monitor.
 * Built on the presenter kit's stage core (crossfade, fit, modes). Only the
 * look and the text rendering live here.
 */
import { createStageCore, shrinkToFit } from '/presenter.js';

const CSS = `
.lyr-stage { position:relative; overflow:hidden; container-type:size; color:#fff; background:#000;
  font-family: var(--lyrics-font, var(--stage-font, "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif)); }
.lyr-stage.transparent { background:transparent; }
.lyr-stage-text { position:absolute; inset:6cqh 6cqw; display:flex; align-items:center; justify-content:center; text-align:center;
  white-space:pre-line; font-weight:600; line-height:1.28; font-size:calc(var(--fit,1) * 7.2cqh);
  text-shadow: 0 0.06em 0.3em rgba(0,0,0,.75); transition: opacity .22s ease; }
.lyr-stage.lower .lyr-stage-text { inset:auto 5cqw 5cqh; min-height:22cqh; padding:2.2cqh 3cqw; font-size:calc(var(--fit,1) * 5cqh);
  background: linear-gradient(rgba(10,12,16,.72), rgba(10,12,16,.86)); border-radius:1cqh; }
.lyr-stage.lower .lyr-stage-text:empty { background:transparent; }
.lyr-stage-text.fade { opacity:0; }
`;

export const liveText = (live) => (live && !live.blank && live.index >= 0 ? (live.text ?? '') : '');

export function createStage(el, { mode = 'full', background = 'black' } = {}) {
  return createStageCore(el, {
    stageClass: 'lyr-stage',
    innerClass: 'lyr-stage-text',
    cssId: 'lyr-stage-css',
    css: CSS,
    mode,
    background,
    keyOf: liveText,
    render: (inner, live) => (inner.textContent = liveText(live)),
    fit: (inner) => shrinkToFit(inner, () => inner.scrollHeight > inner.clientHeight + 1 || inner.scrollWidth > inner.clientWidth + 1, { min: 0.35 }),
  });
}

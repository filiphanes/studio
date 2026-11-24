/**
 * Bible stage, shared by the OBS output page and the program monitor.
 * Built on the presenter kit's stage core (crossfade, fit, modes). Only the look,
 * the reference + verses layout and the optional parallel column live here.
 */
import { createStageCore, shrinkToFit } from '/presenter.js';

const CSS = `
.scr-stage { position:relative; overflow:hidden; container-type:size; color:#fff; background:#000;
  font-family: var(--bible-font, var(--stage-font, "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif)); }
.scr-stage.transparent { background:transparent; }
.scr-box { position:absolute; display:flex; gap:4cqw; transition:opacity .25s ease; }
.scr-box.fade { opacity:0; }
.scr-col { flex:1; min-width:0; display:flex; flex-direction:column; gap:1.4cqh; }
.scr-ref { font-weight:800; letter-spacing:.01em; font-size:calc(var(--fit,1) * 4.6cqh); text-shadow:0 .06em .25em rgba(0,0,0,.8); }
.scr-ref small { font-weight:600; opacity:.6; font-size:.7em; margin-left:.6em; letter-spacing:.08em; }
.scr-text { font-weight:500; line-height:1.3; font-size:calc(var(--fit,1) * 5.6cqh); text-shadow:0 .06em .3em rgba(0,0,0,.8); }
.scr-text sup { font-size:.55em; opacity:.7; margin-right:.2em; font-weight:700; }
.scr-stage.full .scr-box { inset:7cqh 6cqw; align-items:center; text-align:center; }
.scr-stage.full .scr-ref { order:2; font-size:calc(var(--fit,1) * 4cqh); opacity:.85; }
.scr-stage.lower .scr-box { left:4cqw; right:4cqw; bottom:5cqh; max-height:46cqh; padding:2.4cqh 2.8cqw; border-radius:1cqh;
  background:linear-gradient(rgba(12,14,20,.78), rgba(12,14,20,.9)); border-left:.6cqh solid var(--bible-accent, var(--stage-accent, #3b82f6)); }
.scr-stage.lower .scr-box.parallel { max-height:74cqh; }
.scr-stage.lower .scr-box:empty { display:none; }
.scr-stage.lower .scr-text { font-size:calc(var(--fit,1) * 4.4cqh); }
.scr-stage.lower .scr-ref { font-size:calc(var(--fit,1) * 3.4cqh); color:#cfe0ff; }
`;

const visible = (live) => !!(live && !live.blank && live.verses?.length);

function column(ref, translation, verses, numbers) {
  const col = document.createElement('div');
  col.className = 'scr-col';
  const r = document.createElement('div');
  r.className = 'scr-ref';
  r.textContent = ref;
  if (translation) {
    const s = document.createElement('small');
    s.textContent = translation;
    r.append(s);
  }
  const t = document.createElement('div');
  t.className = 'scr-text';
  verses.forEach((v, i) => {
    if (numbers && verses.length > 1) {
      const sup = document.createElement('sup');
      sup.textContent = v.n;
      t.append(sup);
    }
    t.append(document.createTextNode(v.text + (i < verses.length - 1 ? ' ' : '')));
  });
  col.append(r, t);
  return col;
}

export function createStage(el, { mode = 'lower', background = 'black', numbers = true } = {}) {
  const core = createStageCore(el, {
    stageClass: 'scr-stage',
    innerClass: 'scr-box',
    cssId: 'scr-stage-css',
    css: CSS,
    mode,
    background,
    keyOf: (live) => (visible(live) ? JSON.stringify([live.ref, live.ref2, live.verses, live.verses2, numbers]) : ''),
    render: (box, live) => {
      box.classList.toggle('parallel', !!live.verses2?.length);
      box.append(column(live.ref, live.verses2 ? live.translation : '', live.verses, numbers));
      if (live.verses2?.length) box.append(column(live.ref2, live.translation2, live.verses2, numbers));
    },
    fit: (box, stage) => {
      const limit = stage.clientHeight * (stage.classList.contains('full') ? 0.86 : box.classList.contains('parallel') ? 0.74 : 0.46);
      const cols = () => box.querySelectorAll('.scr-col');
      shrinkToFit(box, () => box.scrollHeight > box.clientHeight + 1 || box.offsetHeight > limit || [...cols()].some((c) => c.scrollHeight > box.clientHeight + 1));
    },
  });
  return {
    ...core,
    setNumbers(v) {
      numbers = !!v;
      core.refresh();
    },
  };
}

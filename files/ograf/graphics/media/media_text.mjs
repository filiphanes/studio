// ===============================================================
// media_text.mjs — MEDIA TEXT (TASK 169)
//
// A TEXT cue: plain words on screen — no template to build. The cue
// kind `text` (manifest v_procue.kind) is portable: CasparCG shows this very
// graphic through its HTML producer, OBS puts the words into a prepared
// Text source, the web renderer plays it in the compositor.
// Fields: text, size (% of the frame width), color, background (empty =
// none), font, align, position. GO shows it, STOP hides it; typing in the
// Inspector updates it in place.
// ===============================================================
import BaseGraphic from '../_runtime.mjs';

const ALIGN = ['left', 'center', 'right'];

class Graphic extends BaseGraphic {
  constructor() {
    super();
    this.type = 'media-text';
    this.stage.innerHTML = `
      <style>
        .ograf-MT { max-width: 96vw; white-space: pre-line; line-height: 1.15; box-sizing: border-box; }
        .ograf-MT:empty { display: none; }
      </style>
      <div class="ograf-MT"></div>`;
  }

  render(data) {
    const d = data || {};
    const el = this.q('.ograf-MT');
    if (!el) return;
    const pick = (key, fallback) => {
      const v = d[key] !== undefined ? d[key] : this.get(key, fallback);
      return v === undefined || v === null || String(v) === '' ? fallback : v;
    };
    const size = parseFloat(String(pick('size', 5)).replace(',', '.'));
    const align = String(pick('align', 'center'));
    const bg = String(pick('background', ''));
    el.textContent = String(d.text !== undefined ? d.text : this.get('text', ''));
    el.style.fontSize = (Number.isFinite(size) && size > 0 ? size : 5) + 'vw';
    el.style.color = String(pick('color', '#ffffff'));
    el.style.fontFamily = String(pick('font', 'Arial, sans-serif'));
    el.style.textAlign = ALIGN.includes(align) ? align : 'center';
    el.style.background = bg;
    el.style.padding = bg ? '0.5vw 1.2vw' : '0';
  }
}

export default Graphic;

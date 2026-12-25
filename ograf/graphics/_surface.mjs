// ===============================================================
// _surface.mjs — one iframe engine for the web-surface graphics
//
// webpage (a page URL), map (a location), pdf (a page of a PDF) and
// media_html (a page URL or a snippet of html) all show foreign content
// in one iframe. This module is that iframe: it creates it lazily inside
// a full-frame container, keeps the empty-state message and the PDF page
// counter, and takes the frame down without leaving a page loading (or
// playing) behind.
//
// The rule that matters at show time: render() only rewrites the iframe
// when the page it points at changes (the URL, or the PDF page), so
// editing an unrelated field never reloads it. Comparisons use the exact
// strings we set with setAttribute (never the resolved .src property),
// and a surface only ever has one iframe.
//
// A surface always fills the frame: the base's position and margin do not
// apply (the compositor still moves/scales the whole layer).
//
// Modes (constructor opts.mode):
//   url   url field                  -> iframe src, no sandbox
//   html  url field                  -> iframe src, no sandbox
//         else html field            -> iframe srcdoc, sandbox="allow-scripts"
//   pdf   url field + #page=N        -> iframe src, .ograf-pg shows N / total
//   map   an http(s) embed URL as-is, else a Google Maps embed built from
//         query + zoom (1-21)
// ===============================================================
import BaseGraphic from './_base.mjs';

const MAP_EMBED = 'https://www.google.com/maps';
const MAP_ZOOM = { def: 12, min: 1, max: 21 };

// parseInt that cannot produce NaN and stays inside the zoom range.
function zoomLevel(v) {
  const n = parseInt(v, 10);
  if (!isFinite(n)) return MAP_ZOOM.def;
  return Math.min(MAP_ZOOM.max, Math.max(MAP_ZOOM.min, n));
}

// `#page=N` is how a browser PDF viewer opens a given page. Replace an
// existing page fragment and keep any other fragment (zoom, viewport).
function pageUrl(url, page) {
  const frag = '#page=' + page;
  return /#page=\d+/.test(url) ? url.replace(/#page=\d+/, frag) : url + frag;
}

class SurfaceGraphic extends BaseGraphic {
  /**
   * @param {string} type  the OGraf graphic type (webpage, map, pdf, media-html)
   * @param {{ mode?: 'url'|'html'|'pdf'|'map', hint?: string }} [opts]
   *   mode defaults to 'url'; hint is the empty-state message.
   */
  constructor(type, opts = {}) {
    super();
    this.type = type;
    this.mode = opts.mode || 'url';
    this.hintText = opts.hint || '';
    this.__frameEl = null;  // the one iframe, created on first content
    this.__hintEl = null;   // the empty-state message, created on first hint
    this.__pgEl = null;     // the PDF page counter
    this.__src = '';        // the src attribute we last set ('' = absent)
    this.__srcdoc = '';     // the srcdoc attribute we last set ('' = absent)
    const bg = this.mode === 'html' ? 'transparent'
      : this.mode === 'pdf' ? '#333'
        : this.mode === 'map' ? '#dfe6ee'
          : '#fff';
    this.stage.innerHTML = `
      <style>
        .ograf-surface { position: absolute; inset: 0; overflow: hidden;
                         background: ${bg}; }
        /* the page fills the frame (an unstyled iframe is 300 x 150) */
        .ograf-surface iframe { position: absolute; inset: 0; width: 100%; height: 100%;
                                border: 0; display: block; background: transparent; }
        .ograf-surface iframe[hidden] { display: none; }
        .ograf-surface-hint { position: absolute; inset: 0; display: flex;
                              align-items: center; justify-content: center;
                              box-sizing: border-box; padding: 2vw; text-align: center;
                              color: rgba(255,255,255,.55); font: 16px/1.3 Arial, sans-serif;
                              letter-spacing: .05em; text-transform: uppercase;
                              text-shadow: 0 0 .4vw rgba(0,0,0,.75); }
        .ograf-surface-hint[hidden] { display: none; }
        .ograf-pg { position: absolute; right: 1vw; bottom: 1vw;
                    padding: .2vw .6vw; border-radius: .4vw;
                    background: rgba(0,0,0,.55); color: rgba(255,255,255,.85);
                    font: 1vw/1.2 Arial, sans-serif; pointer-events: none; }
        .ograf-pg[hidden] { display: none; }
      </style>
      <div class="ograf-surface"></div>`;
    this.surface = this.q('.ograf-surface');
  }

  // A page has no page margins: it fills the frame whatever the base's
  // position and margin say.
  applyPosition() {
    super.applyPosition();
    if (!this.stage) return;
    const st = this.stage.style;
    st.margin = '0';
    st.padding = '0';
    st.width = '100%';
    st.height = '100%';
  }

  // Empty-state message inside the frame. `hint('')` hides it again. A
  // hidden page is blanked, so it cannot keep playing under the message.
  hint(text) {
    const msg = text === null || text === undefined ? '' : String(text);
    if (!this.surface) return;
    if (msg) {
      if (!this.__hintEl || !this.__hintEl.isConnected) {
        this.__hintEl = document.createElement('div');
        this.__hintEl.className = 'ograf-surface-hint';
        this.surface.appendChild(this.__hintEl);
      }
      if (this.__hintEl.textContent !== msg) this.__hintEl.textContent = msg;
      this.__hintEl.hidden = false;
      if (this.__frameEl) this.__frameEl.hidden = true;
      this.__blank();
    } else {
      if (this.__hintEl) this.__hintEl.hidden = true;
      if (this.__frameEl) this.__frameEl.hidden = false;
    }
  }

  render(data) {
    if (!this.surface) return;
    const d = data || {};
    if (this.mode === 'map') this.__renderMap(d);
    else if (this.mode === 'pdf') this.__renderPdf(d);
    else if (this.mode === 'html') this.__renderHtml(d);
    else this.__renderUrl(d);
  }

  async dispose() {
    const f = this.__frameEl;
    if (f) {
      try {
        // stop the page before dropping the element: src first, srcdoc may
        // still be the live document (and win over src)
        f.setAttribute('src', 'about:blank');
        f.removeAttribute('srcdoc');
        f.remove();
      } catch (e) { /* already detached */ }
    }
    this.__frameEl = null;
    this.__hintEl = null;
    this.__pgEl = null;
    this.__src = '';
    this.__srcdoc = '';
    this.surface = null;
    return super.dispose();
  }

  // ---- internals ---------------------------------------------------

  // This update's value for a field, else the merged data (a delta that
  // does not mention the field must not look like an empty value).
  __val(d, key, fallback) {
    const v = d[key];
    return v === undefined || v === null ? this.get(key, fallback) : v;
  }

  // The one iframe, appended on first use.
  __frame() {
    if (this.__frameEl) return this.__frameEl;
    const f = document.createElement('iframe');
    f.className = 'ograf-surface-frame';
    f.setAttribute('allowfullscreen', 'true');
    f.setAttribute('title', String(this.type || 'surface').replace(/-/g, ' '));
    this.__src = '';
    this.__srcdoc = '';
    this.surface.appendChild(f);
    this.__frameEl = f;
    return f;
  }

  // Take the current page down without touching the element or the hint.
  __blank() {
    const f = this.__frameEl;
    if (!f || (this.__src === 'about:blank' && !this.__srcdoc)) return;
    if (this.__srcdoc) {
      f.removeAttribute('srcdoc');
      this.__srcdoc = '';
    }
    f.removeAttribute('sandbox');
    f.setAttribute('src', 'about:blank');
    this.__src = 'about:blank';
  }

  // Point the frame at a page URL (no sandbox: a normal page needs its origin).
  __setUrl(f, src) {
    if (this.__srcdoc) {
      f.removeAttribute('srcdoc');
      this.__srcdoc = '';
    }
    if (f.hasAttribute('sandbox')) f.removeAttribute('sandbox');
    if (this.__src === src) return;
    f.setAttribute('src', src);
    this.__src = src;
  }

  // Point the frame at inline markup (sandboxed: scripts yes, our page no).
  __setDoc(f, html) {
    if (this.__src) {
      f.removeAttribute('src');
      this.__src = '';
    }
    if (f.getAttribute('sandbox') !== 'allow-scripts') f.setAttribute('sandbox', 'allow-scripts');
    if (this.__srcdoc === html) return;
    f.setAttribute('srcdoc', html);
    this.__srcdoc = html;
  }

  __renderUrl(d) {
    const src = this.url(this.__val(d, 'url'));
    if (!src) {
      this.hint(this.hintText);
      return;
    }
    this.hint('');
    this.__setUrl(this.__frame(), src);
  }

  __renderHtml(d) {
    const url = this.url(this.__val(d, 'url'));
    if (url) {
      this.hint('');
      this.__setUrl(this.__frame(), url);
      return;
    }
    const html = String(this.__val(d, 'html', '') || '');
    if (!html.trim()) {
      this.hint(this.hintText);
      return;
    }
    this.hint('');
    this.__setDoc(this.__frame(), html);
  }

  __renderPdf(d) {
    const base = this.url(this.__val(d, 'url'));
    if (!base) {
      this.hint(this.hintText);
      this.__pageLabel('');
      return;
    }
    const total = Math.max(0, parseInt(this.__val(d, 'numberOfPages'), 10) || 0);
    const page = Math.max(1, parseInt(this.__val(d, 'currentPage'), 10) || 1);
    this.hint('');
    this.__setUrl(this.__frame(), pageUrl(base, page));
    this.__pageLabel(total > 0 ? page + ' / ' + total : '');
  }

  __renderMap(d) {
    const raw = String(this.__val(d, 'url', '') || '').trim();
    if (/^(https?:)?\/\//i.test(raw)) {
      // an operator-supplied embed URL wins as-is
      this.hint('');
      this.__setUrl(this.__frame(), this.url(raw));
      return;
    }
    // a place name pasted into the URL field is still a location
    const loc = String(this.__val(d, 'query', '') || '').trim() || raw;
    if (!loc) {
      this.hint(this.hintText);
      return;
    }
    this.hint('');
    const src = MAP_EMBED + '?q=' + encodeURIComponent(loc)
      + '&z=' + zoomLevel(this.__val(d, 'zoom'))
      + '&output=embed';
    this.__setUrl(this.__frame(), src);
  }

  // Small "current / total" counter over a PDF; empty text hides it.
  __pageLabel(text) {
    const msg = text === null || text === undefined ? '' : String(text);
    if (!this.surface) return;
    if (!msg) {
      if (this.__pgEl) this.__pgEl.hidden = true;
      return;
    }
    if (!this.__pgEl || !this.__pgEl.isConnected) {
      this.__pgEl = document.createElement('div');
      this.__pgEl.className = 'ograf-pg';
      this.surface.appendChild(this.__pgEl);
    }
    if (this.__pgEl.textContent !== msg) this.__pgEl.textContent = msg;
    this.__pgEl.hidden = false;
  }
}

export default SurfaceGraphic;

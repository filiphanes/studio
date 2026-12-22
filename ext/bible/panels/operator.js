/**
 * Bible Operator panel (./operator.js), built with VanJS from the shared modules.
 *
 * REFERENCE: type "Jn 3,16-18" or "1 Kor 13" and press Enter to go live, or click verses.
 *   Shift+click extends the selection into a range; Alt+click selects without going live.
 *   Shift+Enter (or +) puts what is typed into the Rundown instead: "Jn 3,16-18; Rim 8,28" is one cue per passage.
 * WORDS: full-text search in the translation.
 * Keys (panel focused, outside inputs): → ↓ Space next · ← ↑ previous · H blank · Esc clear.
 */
export const icon = 'bible'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import * as commands from '@studio/commands';
const CSS = `
.scr { outline:none; }
.scr-tsel { width:82px; min-width:52px; flex:0 1 82px; }
.scr-q { flex:0 1 220px; }
.scr-per { width:58px; min-width:46px; flex:0 1 58px; }
.scr-seg { display:flex; flex:none; height:max(24px, var(--target)); border:1px solid var(--border); border-radius:0; overflow:hidden; }
.scr-seg button { display:inline-flex; align-items:center; padding:0 5px; height:100%; font:700 10.5px var(--sans); letter-spacing:.1em; color:var(--text-faint); cursor:pointer; }
.scr-seg button:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-status { display:flex; align-items:center; gap:1px; padding:3px 6px; border-bottom:1px solid var(--border); min-width:0; }
.scr-h { font-weight:700; font-size:14px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:none; max-width:50%; }
.scr-chaps { display:flex; gap:0; overflow-x:auto; min-width:0; flex:1; scrollbar-width:thin; }
/* The passage on air, pinned right while the operator browses elsewhere. Red = live, amber = blanked. */
.scr-tally { flex:none; max-width:42%; height:18px; padding:0 5px; border:1px solid var(--tally); border-radius:0;
  background:var(--tally); color:#fff; font:700 10px/1 var(--sans); letter-spacing:.06em; text-transform:uppercase;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer; }
.scr-tally:hover { border-color:color-mix(in srgb, var(--tally) 78%, #fff); background:color-mix(in srgb, var(--tally) 84%, #fff); }
.scr-tally:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-tally.blank { border-color:var(--warn); background:var(--warn); color:var(--on-warn); }
.scr-tally.blank:hover { border-color:color-mix(in srgb, var(--warn) 78%, #fff); background:color-mix(in srgb, var(--warn) 84%, #fff); }
.scr-tally.neutral { border-color:var(--border-strong); background:var(--bg-deep); color:var(--text-dim); }
.scr-tally[hidden] { display:none; }
.scr-chip { flex:none; min-width:22px; text-align:center; font:600 11.5px var(--mono); color:var(--text-dim); background:var(--bg-deep); }
.scr-chip:hover { color:var(--text); background:var(--panel-2); }
.scr-chip.is-active { background:var(--accent-fill); color:#fff; }
.scr-chip:focus-visible { outline:2px solid var(--accent); }
.scr-books { display:flex; flex-wrap:wrap; gap:0; padding:6px; }
.scr-books .scr-chip { font-family:var(--sans); padding:0 7px; }
.scr-sugg { display:flex; flex-wrap:wrap; gap:0; padding:4px 6px 0; }
.scr-verses { padding:4px 0 10px; }
.scr-v { all:unset; box-sizing:border-box; display:grid; grid-template-columns:32px 1fr; gap:7px; width:100%; padding:4px 8px 4px 5px; cursor:pointer; border-left:3px solid transparent; font-size:14px; line-height:1.4; position:relative; }
.scr-v:hover { background:var(--panel-2); }
.scr-v:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-v .n { font:700 11.5px/1.9 var(--mono); color:var(--text-faint); text-align:right; }
.scr-v.sel { background:var(--select); border-left-color:var(--accent); }
.scr-v.live { background:color-mix(in srgb, var(--tally) 26%, transparent); border-left-color:var(--tally); }
.scr-v.live .n { color:var(--err); }
.scr-v.live.blanked { border-left-color:var(--warn); background:color-mix(in srgb, var(--warn) 12%, transparent); }
.scr-v.up { border-left-color:color-mix(in srgb, var(--ok) 65%, transparent); }
.scr-hit { all:unset; box-sizing:border-box; display:block; width:100%; padding:4px 8px; cursor:pointer; border-bottom:1px solid color-mix(in srgb, var(--text) 4%, transparent); }
.scr-hit:hover { background:var(--panel-2); }
.scr-hit:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-hit b { font:700 11.5px var(--mono); color:var(--accent); margin-right:7px; }
.scr-hit span { font-size:13.5px; }
.scr-count { padding:10px 8px; font-size:12.5px; color:var(--text-faint); }
`;



export function mount(el, ctx) {
  const van = ctx.van;
  const { cx } = ctx.ui;
  const { div, button, span, input, b } = van.tags;
  const saved = ctx.state.get();
  // State is the interface: taking a passage and switching the translation are parameter writes the backend
  // applies (bible/ref, bible/translation, bible/translation2); next/prev/blank/clear are its commands.
  const put = (key, value) => ctx.kv.write(key, value, { message: (err) => msg('error', { error: err.message }) });
  const refOf = (book, chapter, from, to) => `${book} ${chapter},${from}${to > from ? `-${to}` : ''}`;
  const takeRef = (book, chapter, from, to) => put('bible/ref', refOf(book, chapter, from, to));
  /** Drag a passage into the Rundown: a Bible verse cue (`contributes.rundown.cue.verse`). */
  const dragRef = (e, ref, title) => ctx.ui.cueDrag(e, { item: 'bible.verse', value: ref, title });
  /** The same cue with a click (the context menu's "Add to the Rundown"). */
  const addToRundown = async (ref, title) => {
    const res = await ctx.ui.addCue({ item: 'bible.verse', value: ref, title });
    if (res) ctx.toast?.(msg('added', { title, rundown: res.rundown ?? '' }), 'info');
    else if (!ctx.ui.canAddCue()) ctx.toast?.(msg('noRundown'), 'warn');
  };
  /**
   * Prepare without going live: every reference in the typed text ("Jn 3,16-18; Rim 8,28", one per line from pasted
   * notes) becomes a verse cue, in order; with nothing typed, the selected verses. Each is resolved first, so a cue
   * holds the canonical reference and a readable title.
   */
  const addTyped = async () => {
    const parts = q.val.split(/[;\n]+/).map((x) => x.trim()).filter(Boolean);
    if (!parts.length) {
      const v = view.val;
      const s = sel.val;
      if (!v || !s) return ctx.toast?.(msg('addNothing'), 'warn');
      return addToRundown(refOf(v.book, v.chapter, s.from, s.to), `${v.bookName} ${v.chapter},${s.from}${s.to > s.from ? `-${s.to}` : ''}`);
    }
    if (!ctx.ui.canAddCue()) return ctx.toast?.(msg('noRundown'), 'warn');
    const missed = [];
    let added = 0;
    let rundown = '';
    for (const part of parts) {
      const r = await api.lookup({ q: part, t: t.val }).catch(() => null);
      if (!r?.book) {
        missed.push(part);
        continue;
      }
      // A chapter alone ("1 Kor 13") is the whole chapter.
      const from = r.verse ?? 1;
      const to = r.verse ? r.verse + (r.vcount ?? 1) - 1 : r.verses?.length || 1;
      const res = await ctx.ui.addCue({ item: 'bible.verse', value: refOf(r.book, r.chapter, from, to), title: `${r.bookName} ${r.chapter},${from}${to > from ? `-${to}` : ''}` });
      if (res) {
        added++;
        rundown = res.rundown ?? rundown;
      }
    }
    if (added) ctx.toast?.(msg('addedMany', { n: added, rundown }), 'info');
    if (missed.length) ctx.toast?.(msg('notFound', { refs: missed.join('; ') }), 'warn');
    if (added && !missed.length) {
      q.val = '';
      qInput.value = '';
    }
  };
  /** A passage's context menu (right-click, a long press, the menu key): take it, or put it in the Rundown. */
  const passageMenu = (node, passage) =>
    ctx.ui.contextMenu(node, () => {
      const { book, chapter, from, to, title } = passage();
      return [
        { icon: 'play', label: msg('take'), onClick: () => takeRef(book, chapter, from, to) },
        { icon: 'plus', label: msg('addToRundown'), onClick: () => addToRundown(refOf(book, chapter, from, to), title) },
      ];
    });
  // Reads are requests to the backend's Zenoh endpoints.
  const api = {
    translations: () => ctx.bus.request('bible/@translations'),
    lookup: (params) => ctx.bus.request('bible/@lookup', params),
    search: (params) => ctx.bus.request('bible/@search', params),
  };
  const msg = ctx.t; // message lookup (`t` is the selected-translation state below)

  const translations = van.state([]);
  const t = van.state('');
  const t2 = van.state('');
  const mode = van.state(saved.mode ?? 'ref');
  const q = van.state('');
  const view = van.state(null); // lookup result
  const sel = van.state(null); // { from, to } highlighted (not live)
  const hits = van.state(null);
  const live = van.state(null);
  const error = van.state('');
  const backendOnline = van.state(ctx.backend.online);
  let wasOnline = backendOnline.val;
  ctx.backend.onChange((up) => {
    backendOnline.val = up;
    if (up && !wasOnline) loadTranslations();
    wasOnline = up;
  });
  let anchor = null;

  const books = () => translations.val.find((x) => x.id === t.val)?.books ?? [];
  const liveHere = (n) => {
    const l = live.val;
    const v = view.val;
    return !!(l?.verses?.length && v && l.book === v.book && l.chapter === v.chapter && n >= l.verse && n < l.verse + l.vcount);
  };

  // ── data ──
  async function loadTranslations() {
    try {
      const res = await api.translations();
      translations.val = res.translations ?? [];
      if (!translations.val.some((x) => x.id === t.val)) t.val = res.default ?? translations.val[0]?.id ?? '';
      syncSelects();
      error.val = '';
    } catch {
      error.val = msg('common.backendDown');
    }
  }

  let seq = 0;
  async function lookup(params) {
    const my = ++seq;
    try {
      const res = await api.lookup({ t: t.val, ...params });
      if (my !== seq) return;
      if (!res.book) {
        view.val = null;
        return;
      }
      view.val = res;
      sel.val = res.verse ? { from: res.verse, to: res.verse + (res.vcount ?? 1) - 1 } : null;
      if (res.verse) anchor = res.verse;
      error.val = '';
      if (res.verse) requestAnimationFrame(() => el.querySelector(`.scr-v[data-n="${res.verse}"]`)?.scrollIntoView({ block: 'center' }));
    } catch (err) {
      error.val = err.message;
    }
  }

  async function search(text) {
    const my = ++seq;
    if (!text.trim()) return (hits.val = null);
    try {
      const res = await api.search({ q: text, t: t.val, limit: 80 });
      if (my === seq) hits.val = res;
    } catch (err) {
      error.val = err.message;
    }
  }

  let timer = null;
  const onInput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => (mode.val === 'ref' ? q.val.trim() && lookup({ q: q.val }) : search(q.val)), 130);
  };

  const showRange = (from, to) => {
    const v = view.val;
    if (!v) return;
    takeRef(v.book, v.chapter, from, to);
  };

  const setTranslation = (id, which) => {
    (which === 2 ? t2 : t).val = id;
    syncSelects();
    put(which === 2 ? 'bible/translation2' : 'bible/translation', which === 2 ? t2.val || null : t.val);
    if (view.val) lookup({ book: view.val.book, chapter: view.val.chapter });
  };

  // The live passage tally: return the panel to it without touching bible/ref, so a blanked output
  // stays blanked and an on-air passage keeps its range.
  const returnLive = () => {
    const l = live.val;
    if (!l?.book) return;
    mode.val = 'ref';
    ctx.state.set({ mode: 'ref' });
    if (l.t && l.t !== t.val) setTranslation(l.t, 1);
    lookup({ book: l.book, chapter: l.chapter });
  };

  // ── views ──
  // Raw input, not ctx.header.addInput: Enter, ArrowDown (to the verses) and the placeholder follow the mode,
  // and addInput's Escape would clear the field, which the panel does not do today.
  const qInput = input({
    class: 'sc-input scr-q',
    type: 'search',
    placeholder: () => msg(mode.val === 'ref' ? 'refPlaceholder' : 'searchPlaceholder'),
    'aria-label': msg('inputAria'),
    oninput: (e) => {
      q.val = e.target.value;
      onInput();
    },
    onkeydown: (e) => {
      // Enter goes live; Shift+Enter prepares it as cues instead.
      if (e.key === 'Enter' && e.shiftKey && mode.val === 'ref') {
        e.preventDefault();
        addTyped();
      } else if (e.key === 'Enter' && mode.val === 'ref' && q.val.trim()) put('bible/ref', q.val.trim());
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        el.querySelector('.scr-v, .scr-hit')?.focus();
      }
    },
  });

  // The header selects are updated explicitly (no reactive re-render): options follow the translations,
  // the values follow the two parameters, whoever changed them.
  const translationOptions = () => translations.val.map((x) => ({ value: x.id, label: `${x.id.toUpperCase()} · ${x.name}` }));
  const syncSelects = () => {
    tSel.setOptions(translationOptions());
    tSel.value = t.val;
    t2Sel.setOptions([{ value: '', label: msg('parallelNone') }, ...translationOptions()]);
    t2Sel.value = t2.val;
  };

  // One persistent tally node, a readout in the header: the node and its keyboard handler stay.
  const tally = button({ type: 'button', class: 'scr-tally', hidden: true, onclick: () => returnLive() });
  const syncTally = () => {
    const l = live.val;
    tally.hidden = !l?.verses?.length;
    if (tally.hidden) return;
    tally.className = cx('scr-tally', l.blank && 'blank', !l.blank && l.visible && 'live', !l.blank && !l.visible && 'neutral');
    tally.textContent = l.pages > 1 ? `${l.ref} · ${l.page}/${l.pages}` : l.ref;
    const label = msg(l.blank ? 'tally.blankTitle' : 'tally.onAirTitle', { ref: l.ref });
    tally.title = label;
    tally.setAttribute('aria-label', label);
  };
  const hadNext = commands.has('bible.next');
  const offNext = commands.handle(
    'bible.next',
    (_e, combo) => {
      if (combo === 'space') return returnLive();
      // Arrows stay NEXT while the tally holds focus; only Space activates the tally itself.
      return ctx.commands.request('bible.next').catch((err) => ctx.toast?.(msg('commands.failed', { command: msg('commands.next'), error: err.message }), 'error'));
    },
    { element: tally },
  );
  ctx.addDisposer(() => {
    offNext();
    if (!hadNext) commands.undefine('bible.next');
  });

  const Status = () => {
    const v = view.val;
    return div(
      { class: 'scr-status' },
      v ? span({ class: 'scr-h' }, `${v.bookName} ${v.chapter}`) : span({ class: 'scr-h' }, msg(mode.val === 'ref' ? 'books' : 'search')),
      v && mode.val === 'ref'
        ? div(
            { class: 'scr-chaps' },
            Array.from({ length: v.chapters }, (_, i) =>
              ctx.ui.Btn({ class: 'scr-chip', size: 'xs', active: i + 1 === v.chapter, label: String(i + 1), onClick: () => lookup({ book: v.book, chapter: i + 1 }) }),
            ),
          )
        : div({ class: 'scr-chaps' }),
    );
  };

  const Body = () => {
    if (!backendOnline.val) return ctx.ui.Empty(msg('common.backendDown'));
    if (error.val) return ctx.ui.Banner({ level: 'err' }, error.val);
    if (mode.val === 'search') {
      const r = hits.val;
      if (!r) return ctx.ui.Empty(msg('searchHint'));
      if (!r.hits.length) return ctx.ui.Empty(msg('noVerses'));
      return div(
        {},
        div({ class: 'scr-count' }, msg('hits', { n: r.hits.length, ms: r.ms })),
        r.hits.map((hit) => {
          const node = button(
            {
              class: 'scr-hit',
              title: msg('hitTitle'),
              draggable: 'true',
              ondragstart: (e) => dragRef(e, refOf(hit.book, hit.chapter, hit.verse, hit.verse), hit.ref),
              onclick: () => {
                mode.val = 'ref';
                ctx.state.set({ mode: 'ref' });
                lookup({ book: hit.book, chapter: hit.chapter }).then(() => {
                  sel.val = { from: hit.verse, to: hit.verse };
                  requestAnimationFrame(() => el.querySelector(`.scr-v[data-n="${hit.verse}"]`)?.scrollIntoView({ block: 'center' }));
                });
              },
              ondblclick: () => takeRef(hit.book, hit.chapter, hit.verse, hit.verse),
            },
            b(hit.ref),
            span(hit.text),
          );
          passageMenu(node, () => ({ book: hit.book, chapter: hit.chapter, from: hit.verse, to: hit.verse, title: hit.ref }));
          return node;
        }),
      );
    }
    const v = view.val;
    if (!v) {
      const list = q.val.trim() ? [] : books();
      return list.length
        ? div({ class: 'scr-books' }, list.map((bk) => ctx.ui.Btn({ class: 'scr-chip', size: 'xs', title: bk.name, label: bk.name, onClick: () => lookup({ book: bk.id, chapter: 1 }) })))
        : ctx.ui.Empty(msg(q.val.trim() ? 'noBook' : 'loading'));
    }
    return div(
      {},
      v.suggestions?.length > 1
        ? div(
            { class: 'scr-sugg' },
            v.suggestions.map((s) => ctx.ui.Btn({ class: 'scr-chip', size: 'xs', active: s.id === v.book, label: s.name, onClick: () => lookup({ book: s.id, chapter: v.chapter }) })),
          )
        : null,
      div(
        { class: 'scr-verses' },
        v.verses.map((verse) => {
          const node = button(
            {
              class: () => {
                const s = sel.val;
                const isLive = liveHere(verse.n);
                const l = live.val;
                // The verse right after the live range is next — same vocabulary as the Lyrics panel.
                const next = l?.verses?.length && !l.blank ? (l.verse ?? 0) + (l.vcount ?? 1) : -1;
                return cx('scr-v', isLive && 'live', isLive && l?.blank && 'blanked', !isLive && verse.n === next && 'up', !isLive && s && verse.n >= s.from && verse.n <= s.to && 'sel');
              },
              'data-n': verse.n,
              title: msg('verseTitle'),
              draggable: 'true',
              // The selected range when the drag starts inside it, else this verse.
              ondragstart: (e) => {
                const s = sel.val;
                const [from, to] = s && verse.n >= s.from && verse.n <= s.to ? [s.from, s.to] : [verse.n, verse.n];
                dragRef(e, refOf(v.book, v.chapter, from, to), `${v.bookName} ${v.chapter},${from}${to > from ? `-${to}` : ''}`);
              },
              onclick: (e) => {
                // Alt: select only (to prepare a passage for the Rundown without taking it live).
                if (e.altKey) {
                  const from = e.shiftKey && anchor ? Math.min(anchor, verse.n) : verse.n;
                  const to = e.shiftKey && anchor ? Math.max(anchor, verse.n) : verse.n;
                  if (!e.shiftKey) anchor = verse.n;
                  sel.val = { from, to };
                  return;
                }
                if (e.shiftKey && anchor) {
                  const from = Math.min(anchor, verse.n);
                  const to = Math.max(anchor, verse.n);
                  sel.val = { from, to };
                  showRange(from, to);
                } else {
                  anchor = verse.n;
                  sel.val = { from: verse.n, to: verse.n };
                  showRange(verse.n, verse.n);
                }
              },
            },
            span({ class: 'n' }, String(verse.n)),
            span(verse.text),
          );
          // The selected range when the verse is inside it (like a drag), else this verse.
          passageMenu(node, () => {
            const s = sel.val;
            const [from, to] = s && verse.n >= s.from && verse.n <= s.to ? [s.from, s.to] : [verse.n, verse.n];
            return { book: v.book, chapter: v.chapter, from, to, title: `${v.bookName} ${v.chapter},${from}${to > from ? `-${to}` : ''}` };
          });
          return node;
        }),
      ),
    );
  };

  const root = div({ class: 'sc-view scr', tabindex: '0' }, Status, div({ class: 'sc-scroll' }, Body));
  ctx.ui.injectCss('bible-panel', CSS);
  van.add(el, root);

  // Header, in AGENTS.md order: context selects, search, readout (the passage on air), view toggle, spacer, transport.
  const tSel = ctx.header.addSelect({ title: msg('translation'), onChange: (id) => setTranslation(id, 1) });
  const t2Sel = ctx.header.addSelect({ title: msg('parallelTitle'), onChange: (id) => setTranslation(id, 2) });
  tSel.el.classList.add('scr-tsel');
  t2Sel.el.classList.add('scr-tsel');
  tSel.el.setAttribute('aria-label', msg('translation'));
  t2Sel.el.setAttribute('aria-label', msg('parallel'));
  ctx.header.add(qInput);
  ctx.header.addButton({ icon: 'plus', title: msg('addTyped'), onClick: () => addTyped() });
  // How many verses of a longer passage are on screen at a time (bible/per; NEXT shows the next ones).
  const perSel = ctx.header.addSelect({
    title: msg('perTitle'),
    options: [0, 1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: n ? msg('perN', { n }) : msg('perAll') })),
    onChange: (v) => put('bible/per', Number(v)),
  });
  perSel.el.classList.add('scr-per');
  perSel.el.setAttribute('aria-label', msg('perTitle'));
  ctx.kv.watch('bible/per', (_k, v) => (perSel.value = String(Number.isInteger(v) ? v : 0)));
  ctx.header.add(tally);
  ctx.header.add(
    div(
      { class: 'scr-seg', role: 'tablist', 'aria-label': msg('mode.ref') + ' / ' + msg('mode.search') },
      ['ref', 'search'].map((m) =>
        button(
          {
            class: () => cx('sc-btn sc-btn-xs', mode.val === m && 'is-active'),
            role: 'tab',
            'aria-selected': () => String(mode.val === m),
            onclick: () => {
              mode.val = m;
              ctx.state.set({ mode: m });
              onInput();
              qInput.focus();
            },
          },
          msg(`mode.${m}`),
        ),
      ),
    ),
  );
  ctx.header.addSpacer();
  const transport = ctx.presenter.transport(ctx, 'bible');
  ctx.commands.define({ id: 'bible.search', scope: 'panel', keys: ['/'] });
  ctx.commands.handle('bible.search', () => qInput.focus());
  ctx.kv.watch('bible/live', (_k, v) => {
    const prev = live.val;
    const cur = view.val;
    live.val = v ?? null;
    syncTally();
    transport.setBlank(v?.blank);
    // When next/prev crosses a chapter boundary, follow it, but only if the operator was viewing the live chapter.
    if (v?.book && cur && v.book === cur.book && v.chapter === cur.chapter) anchor = v.verse; // shift+click extends from the live verse
    const wasHere = prev?.book && cur && prev.book === cur.book && prev.chapter === cur.chapter;
    if (wasHere && v?.book && (v.book !== cur.book || v.chapter !== cur.chapter) && mode.val === 'ref') lookup({ book: v.book, chapter: v.chapter });
    // Nothing shown yet (the live record arrived after the translations loaded): show the live chapter.
    else if (!cur && !prev && v?.book && translations.val.length && mode.val === 'ref') lookup({ book: v.book, chapter: v.chapter });
  });
  // The selectors follow the parameters, not a per-station copy: a switch on one station reaches every panel.
  ctx.kv.watch('bible/translation', (_k, v) => {
    const id = typeof v === 'string' ? v : '';
    if (!id || id === t.val) return;
    t.val = id;
    syncSelects();
    if (view.val && mode.val === 'ref') lookup({ book: view.val.book, chapter: view.val.chapter });
  });
  ctx.kv.watch('bible/translation2', (_k, v) => {
    const id = typeof v === 'string' ? v : '';
    if (id === t2.val) return;
    t2.val = id;
    syncSelects();
    if (view.val && mode.val === 'ref') lookup({ book: view.val.book, chapter: view.val.chapter });
  });
  ctx.bus.on('status', (s) => s === 'online' && loadTranslations());
  loadTranslations().then(() => {
    const l = live.val;
    if (l?.book) lookup({ book: l.book, chapter: l.chapter });
  });
  return () => clearTimeout(timer);
}

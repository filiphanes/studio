/**
 * Bible Operator panel (./operator.js), built with VanJS from the shared modules.
 *
 * REFERENCE: type "Jn 3,16-18" or "1 Kor 13" and press Enter to go live, or click verses.
 *   Shift+click extends the selection into a range.
 * WORDS: full-text search through web-overlays' prebuilt binary index.
 * Keys (panel focused, outside inputs): → ↓ Space next · ← ↑ previous · B blank · Esc clear.
 */
const CSS = `
.scr { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; container-type:inline-size; }
.scr-hdr { display:contents; }
.scr-hdr select, .scr-q { box-sizing:border-box; height:20px; border-radius:3px; border:1px solid var(--border); background:var(--bg-deep); color:var(--text); font:12px var(--sans); padding:0 6px; }
.scr-hdr select { width:82px; min-width:52px; flex:0 1 82px; }
.scr-q { flex:1 1 140px; min-width:70px; font:600 12px var(--sans); }
.scr-q:focus, .scr-hdr select:focus { outline:none; border-color:var(--accent); }
.scr-seg { display:flex; flex:none; border:1px solid var(--border); border-radius:3px; overflow:hidden; }
.scr-seg button { all:unset; padding:0 6px; height:18px; line-height:18px; font:700 10px var(--sans); letter-spacing:.1em; color:var(--text-faint); cursor:pointer; }
.scr-seg button.on { background:var(--accent); color:#fff; }
.scr-seg button:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-status { display:flex; align-items:center; gap:10px; padding:6px 10px; border-bottom:1px solid var(--border); min-width:0; }
.scr-h { font-weight:700; font-size:14px; white-space:nowrap; }
.scr-chaps { display:flex; gap:2px; overflow-x:auto; min-width:0; flex:1; scrollbar-width:thin; }
.scr-chip { all:unset; flex:none; min-width:22px; padding:3px 6px; text-align:center; border-radius:3px; font:600 11px var(--mono); color:var(--text-dim); background:var(--bg-deep); cursor:pointer; }
.scr-chip:hover { color:var(--text); background:var(--panel-2); }
.scr-chip.on { background:var(--accent); color:#fff; }
.scr-chip:focus-visible { outline:2px solid var(--accent); }
.scr-body { flex:1; min-height:0; overflow:auto; }
.scr-books { display:flex; flex-wrap:wrap; gap:4px; padding:10px; }
.scr-books .scr-chip { font-family:var(--sans); padding:5px 9px; }
.scr-sugg { display:flex; flex-wrap:wrap; gap:4px; padding:6px 10px 0; }
.scr-verses { padding:6px 0 12px; }
.scr-v { all:unset; box-sizing:border-box; display:grid; grid-template-columns:34px 1fr; gap:8px; width:100%; padding:5px 12px 5px 6px; cursor:pointer; border-left:3px solid transparent; font-size:13.5px; line-height:1.45; position:relative; }
.scr-v:hover { background:var(--panel-2); }
.scr-v:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-v .n { font:700 11px/1.9 var(--mono); color:var(--text-faint); text-align:right; }
.scr-v.sel { background:var(--select); border-left-color:var(--accent); }
.scr-v.live { background:color-mix(in srgb, var(--tally) 26%, transparent); border-left-color:var(--tally); }
.scr-v.live .n { color:#fca5a5; }
.scr-v.live.blanked { border-left-color:var(--warn); background:color-mix(in srgb, var(--warn) 12%, transparent); }
.scr-v.up { border-left-color:color-mix(in srgb, var(--ok) 65%, transparent); }
.scr-hit { all:unset; box-sizing:border-box; display:block; width:100%; padding:6px 12px; cursor:pointer; border-bottom:1px solid rgba(255,255,255,.04); }
.scr-hit:hover { background:var(--panel-2); }
.scr-hit:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-hit b { font:700 11px var(--mono); color:#93c5fd; margin-right:8px; }
.scr-hit span { font-size:13px; }
.scr-hint { padding:14px 12px; font-size:12px; color:var(--text-faint); }
.scr-err { color:#fca5a5; }
`;


import { apiFetch } from '@studio/http';

export function mount(el, ctx) {
  const van = ctx.van;
  const { cx } = ctx.ui;
  const { div, button, span, input, select, option, style, b } = van.tags;
  const saved = ctx.state.get();
  // Show-affecting commands run as actions (the backend executes them); this panel forwards the
  // passage / reference / translation it carries as the action payload.
  const act = (action, value) => ctx.actions.run(`bible.${action}`, value);
  const base = '/bible/v1';
  // Reads are filesystem lookups over the bundled Bible data → HTTP (GET), not request/reply.
  const api = {
    translations: () => apiFetch(`${base}/translations`),
    lookup: (params) => apiFetch(`${base}/lookup`, { query: params }),
    search: (params) => apiFetch(`${base}/search`, { query: params }),
  };
  const msg = ctx.t; // message lookup (`t` is the selected-translation state below)

  const translations = van.state([]);
  const t = van.state(saved.t ?? '');
  const t2 = van.state(saved.t2 ?? '');
  const mode = van.state(saved.mode ?? 'ref');
  const q = van.state('');
  const view = van.state(null); // lookup result
  const sel = van.state(null); // { from, to } highlighted (not live)
  const hits = van.state(null);
  const live = van.state(null);
  const error = van.state('');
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
      error.val = '';
    } catch {
      error.val = msg('backendDown');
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
    act('show', { t: t.val, t2: t2.val || null, book: v.book, chapter: v.chapter, verse: from, vcount: to - from + 1 });
  };

  const setTranslation = (id, which) => {
    (which === 2 ? t2 : t).val = id;
    ctx.state.set({ t: t.val, t2: t2.val });
    act('translation', { t: t.val, t2: t2.val || null });
    if (view.val) lookup({ book: view.val.book, chapter: view.val.chapter });
  };

  // ── views ──
  const qInput = input({
    class: 'scr-q',
    type: 'search',
    placeholder: () => msg(mode.val === 'ref' ? 'refPlaceholder' : 'searchPlaceholder'),
    'aria-label': msg('inputAria'),
    oninput: (e) => {
      q.val = e.target.value;
      onInput();
    },
    onkeydown: (e) => {
      if (e.key === 'Enter' && mode.val === 'ref' && q.val.trim()) act('ref', { q: q.val, t: t.val, t2: t2.val || null });
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        el.querySelector('.scr-v, .scr-hit')?.focus();
      }
    },
  });

  const TSelect = (state, which, allowNone) =>
    select(
      {
        'aria-label': msg(which === 2 ? 'parallel' : 'translation'),
        title: msg(which === 2 ? 'parallelTitle' : 'translation'),
        onchange: (e) => setTranslation(e.target.value, which),
      },
      allowNone ? option({ value: '', selected: !state.val }, msg('parallelNone')) : null,
      translations.val.map((x) => option({ value: x.id, selected: x.id === state.val }, `${x.id.toUpperCase()} · ${x.name}`)),
    );

  // Lives in the pane header: [translation][parallel][reference / search input][REF|WORDS] | transport.
  const Bar = [
    span({ class: 'scr-hdr' }, () => TSelect(t, 1, false)),
    span({ class: 'scr-hdr' }, () => TSelect(t2, 2, true)),
    qInput,
    span({ class: 'scr-hdr' }, () =>
      div(
        { class: 'scr-seg', role: 'tablist', 'aria-label': msg('mode.ref') + ' / ' + msg('mode.search') },
        ['ref', 'search'].map((m) =>
          button(
            {
              class: mode.val === m ? 'on' : '',
              role: 'tab',
              'aria-selected': String(mode.val === m),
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
    ),
  ];

  const Status = () => {
    const v = view.val;
    return div(
      { class: 'scr-status' },
      v ? span({ class: 'scr-h' }, `${v.bookName} ${v.chapter}`) : span({ class: 'scr-h' }, msg(mode.val === 'ref' ? 'books' : 'search')),
      v && mode.val === 'ref'
        ? div(
            { class: 'scr-chaps' },
            Array.from({ length: v.chapters }, (_, i) =>
              button({ class: cx('scr-chip', i + 1 === v.chapter && 'on'), onclick: () => lookup({ book: v.book, chapter: i + 1 }) }, String(i + 1)),
            ),
          )
        : div({ class: 'scr-chaps' }),
    );
  };

  const Body = () => {
    if (error.val) return div({ class: 'scr-hint scr-err' }, error.val);
    if (mode.val === 'search') {
      const r = hits.val;
      if (!r) return div({ class: 'scr-hint' }, msg('searchHint'));
      if (!r.hits.length) return div({ class: 'scr-hint' }, msg('noVerses'));
      return div(
        {},
        div({ class: 'scr-hint' }, msg('hits', { n: r.hits.length, ms: r.ms })),
        r.hits.map((hit) =>
          button(
            {
              class: 'scr-hit',
              title: msg('hitTitle'),
              onclick: () => {
                mode.val = 'ref';
                ctx.state.set({ mode: 'ref' });
                lookup({ book: hit.book, chapter: hit.chapter }).then(() => {
                  sel.val = { from: hit.verse, to: hit.verse };
                  requestAnimationFrame(() => el.querySelector(`.scr-v[data-n="${hit.verse}"]`)?.scrollIntoView({ block: 'center' }));
                });
              },
              ondblclick: () => act('show', { t: t.val, t2: t2.val || null, book: hit.book, chapter: hit.chapter, verse: hit.verse, vcount: 1 }),
            },
            b(hit.ref),
            span(hit.text),
          ),
        ),
      );
    }
    const v = view.val;
    if (!v) {
      const list = q.val.trim() ? [] : books();
      return list.length
        ? div({ class: 'scr-books' }, list.map((bk) => button({ class: 'scr-chip', title: bk.name, onclick: () => lookup({ book: bk.id, chapter: 1 }) }, bk.name)))
        : div({ class: 'scr-hint' }, msg(q.val.trim() ? 'noBook' : 'loading'));
    }
    return div(
      {},
      v.suggestions?.length > 1
        ? div(
            { class: 'scr-sugg' },
            v.suggestions.map((s) => button({ class: cx('scr-chip', s.id === v.book && 'on'), onclick: () => lookup({ book: s.id, chapter: v.chapter }) }, s.name)),
          )
        : null,
      div(
        { class: 'scr-verses' },
        v.verses.map((verse) =>
          button(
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
              onclick: (e) => {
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
          ),
        ),
      ),
    );
  };

  const root = div(
    {
      class: 'scr',
      tabindex: '0',

    },
    Status,
    div({ class: 'scr-body' }, Body),
  );
  van.add(el, style(CSS), root);

  for (const node of Bar) ctx.header.add(node);
  ctx.header.addSeparator();
  const transport = ctx.presenter.transport(ctx, 'bible');
  ctx.actions.define({ id: 'bible.search', scope: 'panel', keys: ['/'] });
  ctx.presenter.bindActions(ctx, { 'bible.search': () => qInput.focus() });

  ctx.kv.watch('bible.live', (_k, v) => {
    const prev = live.val;
    const cur = view.val;
    live.val = v ?? null;
    transport.setBlank(v?.blank);
    // The translation selectors are output controls, not a per-station preference: follow the live record so a
    // station that joins after someone switched translation shows (and continues from) the same one.
    let translationChanged = false;
    if (v?.t && v.t !== t.val) {
      t.val = v.t;
      translationChanged = true;
    }
    if (v && 't2' in v && (v.t2 ?? '') !== t2.val) {
      t2.val = v.t2 ?? '';
      translationChanged = true;
    }
    if (translationChanged) {
      ctx.state.set({ t: t.val, t2: t2.val });
      if (view.val && mode.val === 'ref') lookup({ book: view.val.book, chapter: view.val.chapter });
    }
    // When next/prev crosses a chapter boundary, follow it, but only if the operator was viewing the live chapter.
    if (v?.book && cur && v.book === cur.book && v.chapter === cur.chapter) anchor = v.verse; // shift+click extends from the live verse
    const wasHere = prev?.book && cur && prev.book === cur.book && prev.chapter === cur.chapter;
    if (wasHere && v?.book && (v.book !== cur.book || v.chapter !== cur.chapter) && mode.val === 'ref') lookup({ book: v.book, chapter: v.chapter });
  });
  ctx.bus.subscribe('bible.error', (error) => ctx.toast?.(msg('error', { error }), 'error'));
  ctx.bus.on('status', (s) => s === 'online' && loadTranslations());
  loadTranslations().then(() => {
    const l = live.val;
    if (l?.book) lookup({ book: l.book, chapter: l.chapter });
  });
  return () => clearTimeout(timer);
}

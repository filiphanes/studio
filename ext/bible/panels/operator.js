/**
 * Bible Operator panel (./operator.js), built with VanJS from the shared modules.
 *
 * REFERENCE: type "Jn 3,16-18" or "1 Kor 13" and press Enter to go live, or click verses.
 *   Shift+click extends the selection into a range; Alt+click selects without going live.
 *   Shift+Enter (or +) puts what is typed into the Rundown instead: "Jn 3,16-18; Rim 8,28" is one cue per passage.
 * WORDS, a field of its own: full-text search in the translation.
 * The verses scroll with the live one until the operator scrolls them by hand (ctx.ui.followLive, as in Lyrics).
 * Keys (panel focused, outside inputs): → ↓ Space next · ← ↑ previous · H blank · Esc clear.
 */
export const icon = 'bible'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import * as commands from '@studio/commands';
const CSS = `
.scr { outline:none; }
/* The header's choices are as wide as their short value (SEB, 2); their menus say the rest. */
.tb-btn.scr-pick { flex:none; min-width:24px; justify-content:center; padding:0 5px; background:var(--bg-deep); color:var(--text); }
.scr-q, .scr-words { flex:0 1 150px; min-width:88px; }
.scr-status { flex:none; min-width:0; border-bottom:1px solid var(--border); }
.scr-h { padding:4px 6px; font-weight:700; font-size:14px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.scr-chaps { display:flex; gap:1px; overflow-x:auto; min-width:0; scrollbar-width:none; }
/* The output is blanked: the way back to its passage, as in Lyrics. */
.scr-tally { flex:none; height:18px; padding:0 5px; border:1px solid var(--warn); border-radius:0;
  background:var(--warn); color:var(--on-warn); font:700 10px/1 var(--sans); letter-spacing:.06em; text-transform:uppercase; white-space:nowrap; cursor:pointer; }
.scr-tally:hover { border-color:color-mix(in srgb, var(--warn) 78%, #fff); background:color-mix(in srgb, var(--warn) 84%, #fff); }
.scr-tally:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-tally[hidden] { display:none; }
.scr-chip { flex:none; min-width:22px; text-align:center; font:600 11.5px var(--mono); color:var(--text-dim); background:var(--bg-deep); }
.scr-chaps .scr-chip { min-width:max(34px, var(--target)); height:max(32px, var(--target)); font-size:13px; }
.scr-chip:hover { color:var(--text); background:var(--panel-2); }
.scr-chip.is-active { background:var(--accent-fill); color:#fff; }
.scr-chip:focus-visible { outline:2px solid var(--accent); }
.scr-books { display:flex; flex-wrap:wrap; gap:0; padding:6px; }
.scr-books .scr-chip { font-family:var(--sans); padding:0 7px; }
.scr-sugg { display:flex; flex-wrap:wrap; gap:0; padding:4px 6px 0; }
.scr-verses { padding:4px 0 10px; }
.scr-v { all:unset; box-sizing:border-box; display:grid; grid-template-columns:auto 1fr; gap:6px; width:100%; padding:4px 8px 4px 3px; cursor:pointer; border-left:3px solid transparent; font-size:14px; line-height:1.4; position:relative; }
.scr-v:hover { background:var(--panel-2); }
.scr-v:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.scr-v .n { min-width:calc(var(--digits, 2) * 1ch); font:700 11.5px/1.9 var(--mono); color:var(--text-faint); text-align:right; }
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
`;



export function mount(el, ctx) {
  const van = ctx.van;
  const { cx } = ctx.ui;
  const { div, button, span, input, b } = van.tags;
  // State is the interface: taking a passage and switching the translation are parameter writes the backend
  // applies (bible/ref, bible/translation, bible/translation2); next/prev/blank/clear are its commands.
  const put = (key, value) => ctx.kv.write(key, value, { message: (err) => msg('error', { error: err.message }) });
  const refOf = (book, chapter, from, to) => `${book} ${chapter},${from}${to > from ? `-${to}` : ''}`;
  /** A passage as the operator reads it: "John 3,16-18". */
  const titleOf = (v, from, to) => `${v.bookName} ${v.chapter},${from}${to > from ? `-${to}` : ''}`;
  const take = (ref) => {
    follow.resume();
    put('bible/ref', ref);
  };
  const takeRef = (book, chapter, from, to) => take(refOf(book, chapter, from, to));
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
      if (!v || !s) return;
      return addToRundown(refOf(v.book, v.chapter, s.from, s.to), titleOf(v, s.from, s.to));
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
      const res = await ctx.ui.addCue({ item: 'bible.verse', value: refOf(r.book, r.chapter, from, to), title: titleOf(r, from, to) });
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
  const mode = van.state('ref'); // what the list shows: 'ref' (a chapter) | 'words' (the verses found)
  const q = van.state('');
  const words = van.state('');
  const view = van.state(null); // lookup result
  const sel = van.state(null); // { from, to } highlighted (not live)
  const picked = van.state(null); // the selection while it is the newest: the heading names it until the live passage moves
  van.derive(() => (picked.val = sel.val));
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

  // The list follows the live passage's first verse; a verse looked up or found is shown instead.
  const scroller = div({ class: 'sc-scroll' });
  const verseRow = (n) => scroller.querySelector(`.scr-v[data-n="${n}"]`);
  const follow = ctx.ui.followLive(scroller, () => (liveHere(live.val?.verse) ? verseRow(live.val.verse) : null));

  // ── data ──
  async function loadTranslations() {
    try {
      const res = await api.translations();
      translations.val = res.translations ?? [];
      if (!translations.val.some((x) => x.id === t.val)) t.val = res.default ?? translations.val[0]?.id ?? '';
      syncTranslations();
      error.val = '';
    } catch {
      error.val = msg('common.backendDown');
    }
  }

  /** Whether two answers show the same: all but the verse asked for. */
  const sameChapter = (a, b) => JSON.stringify({ ...a, verse: 0, vcount: 0 }) === JSON.stringify({ ...b, verse: 0, vcount: 0 });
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
      const before = view.val;
      if (!sameChapter(before, res)) view.val = res; // else its rows stay: only the selection moves
      if (before?.book !== res.book || before.chapter !== res.chapter) follow.restart();
      sel.val = res.verse ? { from: res.verse, to: res.verse + (res.vcount ?? 1) - 1 } : null;
      if (res.verse) anchor = res.verse;
      error.val = '';
      if (res.verse) follow.show(() => verseRow(res.verse));
      else follow.update();
    } catch (err) {
      error.val = err.message;
    }
  }

  let searchSeq = 0;
  async function search(text) {
    const my = ++searchSeq;
    if (!text.trim()) return (hits.val = null);
    try {
      const res = await api.search({ q: text, t: t.val, limit: 80 });
      if (my !== searchSeq) return;
      hits.val = res;
      error.val = '';
    } catch (err) {
      error.val = err.message;
    }
  }

  let timer = null;
  const later = (fn) => {
    clearTimeout(timer);
    timer = setTimeout(fn, 130);
  };
  const show = (what) => {
    if (mode.val === what) return;
    mode.val = what;
    follow.update();
  };
  /** The chapter and the found verses again, in the translation chosen now. */
  const reload = () => {
    if (view.val) lookup({ book: view.val.book, chapter: view.val.chapter });
    if (words.val.trim()) search(words.val);
  };

  const showRange = (from, to) => {
    const v = view.val;
    if (!v) return;
    takeRef(v.book, v.chapter, from, to);
  };

  const setTranslation = (id, which) => {
    (which === 2 ? t2 : t).val = id;
    syncTranslations();
    put(which === 2 ? 'bible/translation2' : 'bible/translation', which === 2 ? t2.val || null : t.val);
    reload();
  };

  // The tally's click: return the panel to the live passage without touching bible/ref, so the output stays blanked.
  const returnLive = () => {
    const l = live.val;
    if (!l?.book) return;
    show('ref');
    if (l.t && l.t !== t.val) setTranslation(l.t, 1);
    follow.resume();
    lookup({ book: l.book, chapter: l.chapter });
  };

  // ── views ──
  // Two fields, each with its own text: a reference shows its chapter, words list the verses that have them. The list
  // shows what the field used last asks for; emptying the words brings the chapter back. Raw inputs, not
  // ctx.header.addInput: Enter, ArrowDown (to the verses) and Escape have their own meaning here.
  const searchField = ({ label, onType, onFocus, onKey = () => {}, ...rest }) =>
    input({
      ...rest,
      type: 'search',
      spellcheck: false,
      'aria-label': label,
      oninput: (e) => onType(e.target.value),
      onfocus: onFocus,
      onkeydown: (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          el.querySelector('.scr-v, .scr-hit')?.focus();
        } else onKey(e);
      },
    });
  const qInput = searchField({
    class: 'sc-input scr-q',
    label: msg('ref'),
    placeholder: msg('refPlaceholder'),
    title: msg('refTitle'),
    onFocus: () => show('ref'),
    onType: (text) => {
      q.val = text;
      show('ref');
      later(() => text.trim() && lookup({ q: text }));
    },
    onKey: (e) => {
      // Enter goes live; Shift+Enter prepares it as cues instead.
      if (e.key !== 'Enter') return;
      if (e.shiftKey) {
        e.preventDefault();
        addTyped();
      } else if (q.val.trim()) take(q.val.trim());
    },
  });
  const wordsInput = searchField({
    class: 'sc-input scr-words',
    label: msg('words'),
    placeholder: msg('words'),
    title: msg('wordsTitle'),
    onFocus: () => words.val.trim() && show('words'),
    onType: (text) => {
      words.val = text;
      show(text.trim() ? 'words' : 'ref');
      later(() => search(text));
    },
  });

  /** A header choice as wide as its short value; its menu has the full names, and so has its tooltip. */
  const pick = (title, items) => {
    const btn = ctx.header.addMenu({ title, items });
    btn.el.classList.add('scr-pick');
    return (short, full = short) => {
      btn.setLabel(short);
      btn.setTitle(full ? `${title}: ${full}` : title);
      btn.el.setAttribute('aria-label', btn.el.title);
    };
  };
  // The choices follow the parameters, whoever changed them.
  const nameOf = (id) => translations.val.find((x) => x.id === id)?.name ?? id;
  const translationItems = (current, which) => translations.val.map(({ id }) => ({ label: `${id.toUpperCase()} · ${nameOf(id)}`, active: id === current, onClick: () => setTranslation(id, which) }));
  const syncTranslations = () => {
    showT(t.val.toUpperCase() || '—', nameOf(t.val));
    showT2(t2.val.toUpperCase() || '—', t2.val ? nameOf(t2.val) : msg('parallelNone'));
  };

  // The tally warns that the output is blanked (amber), also while the operator browses another passage. What is on air
  // is the red verse in the list, never a second readout. One persistent node: its keyboard handler stays.
  const tally = button({ type: 'button', class: 'scr-tally', hidden: true, onclick: () => returnLive() }, msg('tally.blank'));
  const syncTally = () => {
    const l = live.val;
    tally.hidden = !(l?.verses?.length && l.blank);
    if (tally.hidden) return;
    const label = msg('tally.blankTitle', { ref: l.ref });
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

  /** The heading: the chapter with the verses picked last, else the live ones when they are in it. */
  const heading = () => {
    const v = view.val;
    if (!v) return msg('books');
    const l = live.val;
    const at = picked.val ?? (liveHere(l?.verse) ? { from: l.verse, to: l.verse + l.vcount - 1 } : null);
    return at ? titleOf(v, at.from, at.to) : `${v.bookName} ${v.chapter}`;
  };
  // The chapters, then the passage as the heading of the verses below it.
  let chaps = null; // the chapter row on screen: a new one keeps its place, so the buttons stay under the finger
  const Chapters = (v) => {
    const old = chaps?.dataset.book === v.book ? chaps : null;
    const left = old?.scrollLeft ?? 0;
    const row = div(
      { class: 'scr-chaps', 'data-book': v.book },
      Array.from({ length: v.chapters }, (_, i) =>
        ctx.ui.Btn({ class: 'scr-chip', size: 'xs', active: i + 1 === v.chapter, label: String(i + 1), onClick: () => lookup({ book: v.book, chapter: i + 1 }) }),
      ),
    );
    ctx.ui.wheelAcross(row);
    chaps = row;
    requestAnimationFrame(() => {
      row.scrollLeft = left;
      const box = row.getBoundingClientRect();
      const at = row.children[v.chapter - 1]?.getBoundingClientRect();
      if (at && (at.left < box.left || at.right > box.right)) row.scrollLeft += at.left - box.left - (box.width - at.width) / 2;
    });
    return row;
  };
  const Status = () => {
    const v = view.val;
    return div({ class: 'scr-status', hidden: () => mode.val !== 'ref' }, v ? Chapters(v) : null, div({ class: 'scr-h' }, heading));
  };

  const Body = () => {
    if (!backendOnline.val) return ctx.ui.Empty(msg('common.backendDown'));
    if (error.val) return ctx.ui.Banner({ level: 'err' }, error.val);
    if (mode.val === 'words') {
      const r = hits.val;
      if (!r) return div(); // the first answer is on its way
      if (!r.hits.length) return ctx.ui.Empty(msg('noVerses'));
      return div(
        {},
        r.hits.map((hit) => {
          const node = button(
            {
              class: 'scr-hit',
              title: msg('hitTitle'),
              draggable: 'true',
              ondragstart: (e) => dragRef(e, refOf(hit.book, hit.chapter, hit.verse, hit.verse), hit.ref),
              onclick: () => {
                show('ref');
                lookup({ book: hit.book, chapter: hit.chapter }).then(() => {
                  sel.val = { from: hit.verse, to: hit.verse };
                  follow.show(() => verseRow(hit.verse));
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
        { class: 'scr-verses', style: `--digits:${String(v.verses.at(-1)?.n ?? '').length}` }, // the numbers take the width of the longest
        v.verses.map((verse) => {
          const node = button(
            {
              class: () => {
                const s = sel.val;
                const isLive = liveHere(verse.n);
                const l = live.val;
                // The verse right after the live range is next — same vocabulary as the Lyrics panel.
                const next = l?.verses?.length && !l.blank && l.book === v.book && l.chapter === v.chapter ? (l.verse ?? 0) + (l.vcount ?? 1) : -1;
                return cx('scr-v', isLive && 'live', isLive && l?.blank && 'blanked', !isLive && verse.n === next && 'up', !isLive && s && verse.n >= s.from && verse.n <= s.to && 'sel');
              },
              'data-n': verse.n,
              title: msg('verseTitle'),
              draggable: 'true',
              // The selected range when the drag starts inside it, else this verse.
              ondragstart: (e) => {
                const s = sel.val;
                const [from, to] = s && verse.n >= s.from && verse.n <= s.to ? [s.from, s.to] : [verse.n, verse.n];
                dragRef(e, refOf(v.book, v.chapter, from, to), titleOf(v, from, to));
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
            return { book: v.book, chapter: v.chapter, from, to, title: titleOf(v, from, to) };
          });
          return node;
        }),
      ),
    );
  };

  const root = div({ class: 'sc-view scr', tabindex: '0' }, Status, scroller);
  van.add(scroller, Body);
  ctx.ui.injectCss('bible-panel', CSS);
  van.add(el, root);

  // Header, in AGENTS.md order: context selects, the two search fields, the BLANK tally, spacer, transport.
  const showT = pick(msg('translation'), () => translationItems(t.val, 1));
  const showT2 = pick(msg('parallel'), () => [{ label: msg('parallelNone'), active: !t2.val, onClick: () => setTranslation('', 2) }, ...translationItems(t2.val, 2)]);
  syncTranslations();
  ctx.header.add(qInput);
  ctx.header.addButton({ icon: 'plus', title: msg('addTyped'), onClick: () => addTyped() });
  ctx.header.add(wordsInput);
  // How many verses of a longer passage are on screen at a time (bible/per; NEXT shows the next ones).
  let per = 0;
  const showPer = pick(msg('perTitle'), () => [0, 1, 2, 3, 4, 5].map((n) => ({ label: n ? String(n) : msg('perAll'), active: n === per, onClick: () => put('bible/per', n) })));
  const syncPer = () => {
    const value = per ? String(per) : '∞';
    showPer(value, per ? value : msg('perAll'));
  };
  syncPer();
  ctx.kv.watch('bible/per', (_k, v) => {
    per = Number.isInteger(v) ? v : 0;
    syncPer();
  });
  ctx.header.add(tally);
  ctx.header.addSpacer();
  const transport = ctx.presenter.transport(ctx, 'bible');
  ctx.commands.define({ id: 'bible.search', scope: 'panel', keys: ['/'] });
  ctx.commands.handle('bible.search', () => qInput.focus());
  ctx.kv.watch('bible/live', (_k, v) => {
    const prev = live.val;
    const cur = view.val;
    live.val = v ?? null;
    if (liveHere(v?.verse) && (prev?.ref !== v.ref || prev?.vcount !== v.vcount)) picked.val = null;
    syncTally();
    transport.setBlank(v?.blank);
    // When next/prev crosses a chapter boundary, follow it, but only if the operator was viewing the live chapter.
    if (v?.book && cur && v.book === cur.book && v.chapter === cur.chapter) anchor = v.verse; // shift+click extends from the live verse
    follow.update();
    const wasHere = prev?.book && cur && prev.book === cur.book && prev.chapter === cur.chapter;
    if (wasHere && v?.book && (v.book !== cur.book || v.chapter !== cur.chapter)) lookup({ book: v.book, chapter: v.chapter });
    // Nothing shown yet (the live record arrived after the translations loaded): show the live chapter.
    else if (!cur && !prev && v?.book && translations.val.length) lookup({ book: v.book, chapter: v.chapter });
  });
  // The selectors follow the parameters, not a per-station copy: a switch on one station reaches every panel.
  ctx.kv.watch('bible/translation', (_k, v) => {
    const id = typeof v === 'string' ? v : '';
    if (!id || id === t.val) return;
    t.val = id;
    syncTranslations();
    reload();
  });
  ctx.kv.watch('bible/translation2', (_k, v) => {
    const id = typeof v === 'string' ? v : '';
    if (id === t2.val) return;
    t2.val = id;
    syncTranslations();
    reload();
  });
  ctx.bus.on('status', (s) => s === 'online' && loadTranslations());
  loadTranslations().then(() => {
    const l = live.val;
    if (l?.book) lookup({ book: l.book, chapter: l.chapter });
  });
  return () => clearTimeout(timer);
}

/**
 * Lyrics Verses panel (./LyricsOperator): the loaded song as a plain top-down list.
 * Click a verse to send it live. Empty slides frame the song (before the first verse, after the last) and step
 * like verses, so NEXT clears the screen at the end. A Rundown cue loads songs during the service; the header search
 * loads an ad-hoc song (title, folder or lyric line) without leaving the panel.
 *
 * Header: song search, the section-label toggle (off by default, saved per panel), then the presenter transport
 * shared with the Bible (ctx.presenter.transport): previous, NEXT and BLANK (the two controls used all service)
 * and clear (held). The loaded song is a heading above the verses.
 * Commands (see the manifest; keys are reassignable in the Commands panel): H blank (anywhere) · with the panel
 * focused: → ↓ Space PgDn next, ← ↑ PgUp previous, Esc clear, / focuses the song search. Clicking a verse sends it live.
 */
export const icon = 'lyrics'; // the panel menu reads this literal (core/src/manifest.rs discover_panels)
export const role = 'operate';
import * as commands from '@studio/commands';
import { lyrics, songSearch } from '../common.js';

export function mount(el, ctx) {
  const { van, t, ui } = ctx;
  const { autocomplete, cx } = ui;
  const { div, span, button } = van.tags;
  const L = lyrics(ctx); // injects the shared panel CSS

  const current = van.state(null);
  const live = van.state(null);
  const showLabels = van.state(!!ctx.state.get().labels);

  /** The live slide of the loaded song (-1: cleared before its first verse), or null when it is not the live song. */
  const liveIndexHere = () => (live.val && current.val && live.val.path === current.val.path ? (live.val.index ?? -1) : null);

  // Ad-hoc song search behind the header field: the Rundown is the show order, but a requested song
  // must still be loadable without building a cue. The search helper is shared with the Cue editor.
  const songOptions = songSearch(ctx);

  const Verses = () => {
    const c = current.val;
    if (!c) return ui.Empty(t('pickSong'));
    if (!c.sections.length) return ui.Empty(t('noSections'));
    // A song is framed by two empty slides, steps like any verse (the backend's -1 and `count`): the operator
    // clears the screen before the first verse and after the last one with NEXT/PREV or a click. A song whose
    // own first or last section is already empty keeps it as that frame.
    const n = c.sections.length;
    const startsEmpty = !(c.sections[0]?.text ?? '').trim();
    const endsEmpty = !(c.sections[n - 1]?.text ?? '').trim();
    // The playhead is read inside the binding: Verses() stays bound only to the loaded song, so a step/blank
    // restyles the affected rows instead of rebuilding every verse node.
    const rowClass = (i, ...extra) => () => {
      const li = liveIndexHere();
      const isLive = li === i;
      const isNext = li !== null && li + 1 === i;
      return cx('lyr-v', ...extra, isLive && 'live', isLive && live.val?.blank && 'blanked', isNext && 'next');
    };
    const EmptySlide = (i, title) => div({ class: rowClass(i, 'empty'), 'data-index': String(i), tabindex: '-1', title, onclick: () => clickVerse(i) });
    return div(
      {},
      startsEmpty ? null : EmptySlide(-1, t('blankSlide')),
      c.sections.map((s, i) =>
        div(
          { class: rowClass(i), 'data-index': String(i), tabindex: '-1', title: t('sendLive'), onclick: () => clickVerse(i) },
          () => (showLabels.val && s.name ? div({ class: 'lbl' }, s.name) : span({ hidden: true })),
          div({ class: 'txt' }, s.text),
        ),
      ),
      endsEmpty ? null : EmptySlide(n, t('endSlide')),
    );
  };

  // The loaded song: a heading above the verse list, folder · format · verse count in its tooltip.
  const songTitle = span({ class: 'lyr-title' }, t('noSong'));
  const songHead = div({ class: 'lyr-head empty' }, songTitle);
  // The tally warns that the output is blanked (amber), also while the operator browses another song.
  // Clicking it loads the blanked song back into the panel. A live song elsewhere shows no tally.
  let jumpToLive = false;
  const songOfLive = (l) => l?.title || l?.path || t('tally.onAir');
  const verseOfLive = (l) => {
    const n = (l?.index ?? 0) + 1;
    const label = t('tally.verse', { n });
    return l?.name ? `${l.name} · ${label}` : label;
  };
  const jumpToLiveSong = () => {
    const l = live.val;
    if (!l?.path) return;
    jumpToLive = true;
    L.load(l.path);
  };
  const tally = button({ type: 'button', class: 'lyr-tally', hidden: true, onclick: jumpToLiveSong });
  songHead.append(tally);
  // Space is the panel's NEXT shortcut, so the button would never receive it: a handler scoped to the
  // tally itself makes Space (and Enter, natively) jump back instead of stepping the live verse.
  const hadNext = commands.has('lyrics.next');
  const offNext = commands.handle(
    'lyrics.next',
    (_e, combo) => {
      if (combo === 'space') return jumpToLiveSong();
      // Arrows stay NEXT while the tally holds focus; only Space activates the tally itself.
      return ctx.commands.request('lyrics.next').catch((err) => ctx.toast?.(t('commands.failed', { command: t('commands.next'), error: err.message }), 'error'));
    },
    { element: tally },
  );
  ctx.addDisposer(() => {
    offNext();
    if (!hadNext) commands.undefine('lyrics.next');
  });
  const showTally = () => {
    const l = live.val;
    const active = !!l && l.index >= 0 && !!l.text;
    const blank = active && !!l.blank;
    tally.hidden = !blank;
    if (tally.hidden) return;
    tally.classList.add('blank');
    tally.textContent = t('tally.blank');
    const label = t('tally.blankTitle', { title: songOfLive(l), verse: verseOfLive(l) });
    tally.title = label;
    tally.setAttribute('aria-label', label);
  };
  const showSong = (c) => {
    songTitle.textContent = c?.title ?? t('noSong');
    songHead.classList.toggle('empty', !c);
    songTitle.title = c ? `${c.title}\n${c.folder} · ${c.format} · ${t('verses', { n: c.sections.length })}` : '';
    if (!jumpToLive || !c || live.val?.path !== c.path) return;
    // The tally was clicked: reveal the live verse in the reloaded list. It stays blank if it was blanked.
    jumpToLive = false;
    requestAnimationFrame(() => {
      const row = el.querySelectorAll('.lyr-v .txt')[live.val?.index ?? -1]?.closest('.lyr-v');
      row?.scrollIntoView({ block: 'nearest' });
      panelRoot.focus({ preventScroll: true });
    });
  };

  const scroller = div({ class: 'sc-scroll' }, Verses);
  const panelRoot = div({ class: 'sc-view lyr-panel', tabindex: '0' }, songHead, scroller);

  // ── follow the live verse ──
  // Each step scrolls the live verse near the top, so the verses after it are in view. Scrolling by hand
  // (wheel, touch, the scrollbar) pauses that: the operator can read ahead without the list jumping back.
  // Following resumes once the live verse is in view again, on a verse click, and when a song loads.
  let follow = true;
  let manual = false; // a hand scroll is in progress; decided when it settles
  const liveRow = () => {
    const v = live.val;
    if (!v || v.path !== current.val?.path) return null;
    return el.querySelector(`.lyr-v[data-index="${v.index ?? -1}"]`);
  };
  const inView = (row) => {
    const r = row.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    return r.top >= s.top - 1 && r.bottom <= s.bottom + 1;
  };
  const followLive = () => {
    const row = liveRow();
    if (!row || !follow) return;
    // A little of the previous verse stays visible above, so the step reads as a step.
    const lead = Math.min(scroller.clientHeight * 0.18, 56);
    const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - lead;
    scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  };
  const handScroll = () => {
    manual = true;
    follow = false;
  };
  scroller.addEventListener('wheel', handScroll, { passive: true });
  scroller.addEventListener('touchmove', handScroll, { passive: true });
  scroller.addEventListener('pointerdown', (e) => e.target === scroller && handScroll()); // the scrollbar
  const settle = () => {
    if (!manual) return;
    manual = false;
    const row = liveRow();
    follow = !row || inView(row);
  };
  if ('onscrollend' in scroller) scroller.addEventListener('scrollend', settle);
  else scroller.addEventListener('scroll', ctx.ui.debounce(settle, 150));

  // A plain div row never takes focus on click, and the verse click re-renders state: put focus on the
  // panel root so panel-scoped keys (→/Space = next) keep working right after a mouse selection.
  const clickVerse = (i) => {
    follow = true;
    L.take(i);
    requestAnimationFrame(() => panelRoot.contains(document.activeElement) || panelRoot.focus({ preventScroll: true }));
  };

  van.add(el, panelRoot);

  const search = ctx.header.addInput({
    type: 'search',
    placeholder: t('search.placeholder'),
    title: t('search.title'),
    grow: false,
  });
  search.el.classList.add('lyr-search');
  const ac = autocomplete(search.el, songOptions, {
    onPick: (song) => {
      search.el.value = ''; // the field is a search box, not the loaded path
      L.load(song.value);
    },
  });
  ctx.addDisposer(() => ac.close());
  ctx.commands.define({ id: 'lyrics.searchSongs', scope: 'panel', keys: ['/'] });
  ctx.commands.handle('lyrics.searchSongs', () => search.focus());
  const setLabels = (v) => {
    showLabels.val = v;
    ctx.state.set({ labels: v });
  };
  const labelsToggle = ctx.header.addToggle({ icon: 'labels', title: t('labelsTitle'), value: showLabels.val, onChange: setLabels });
  const transport = ctx.presenter.transport(ctx, 'lyrics'); // ‹ NEXT › BLANK ■, shared with the Bible
  // Show commands live in the backend (requests on lyrics/@command/<id>). This one is a view preference:
  // define it while the panel is mounted.
  ctx.commands.define({ id: 'lyrics.labels' });
  ctx.commands.handle('lyrics.labels', () => setLabels((labelsToggle.value = !labelsToggle.value)));
  ctx.kv.watch('lyrics/current', (_k, v) => {
    if (v?.path !== current.val?.path) {
      follow = true; // a new song starts at the top and follows its live verse
      scroller.scrollTop = 0;
    }
    current.val = v ?? null;
    showSong(current.val);
    showTally();
  });
  ctx.kv.watch('lyrics/live', (_k, v) => {
    live.val = v ?? null;
    transport.setBlank(v?.blank);
    showTally();
    requestAnimationFrame(followLive);
  });
}

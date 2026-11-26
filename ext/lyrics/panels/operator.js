/**
 * Lyrics Verses panel (./LyricsOperator): the loaded song as a plain top-down list.
 * Click a verse to send it live. A Rundown cue loads songs during the service; the header search
 * loads an ad-hoc song (title, folder or lyric line) without leaving the panel.
 *
 * Header: song search, the section-label toggle (off by default, saved per panel), ◀ previous, NEXT and
 * BLANK (the two controls used all service) and ⌫ clear (held). The loaded song is a heading above the verses.
 * Commands (see the manifest; keys are reassignable in the Commands panel): H blank (anywhere) · with the panel
 * focused: → ↓ Space PgDn next, ← ↑ PgUp previous, Esc clear, / focuses the song search. Clicking a verse sends it live.
 */
export const icon = 'lyrics'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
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

  const liveIndexHere = () => (live.val && current.val && live.val.path === current.val.path ? live.val.index : -1);

  // Ad-hoc song search behind the header field: the Rundown is the show order, but a requested song
  // must still be loadable without building a cue. The search helper is shared with the Cue editor.
  const songOptions = songSearch(ctx);

  const Verses = () => {
    const c = current.val;
    if (!c) return div({ class: 'lyr-hint' }, t('pickSong'));
    if (!c.sections.length) return div({ class: 'lyr-hint' }, t('noSections'));
    // Songs that do not start with an empty slide get one, so the operator can clear the screen
    // before the first verse without touching the transport.
    const startsEmpty = !(c.sections[0]?.text ?? '').trim();
    return div(
      {},
      startsEmpty ? null : div({ class: 'lyr-v empty', tabindex: '-1', title: t('blankSlide'), onclick: () => ctx.commands.run('lyrics.blank', true) }),
      c.sections.map((s, i) =>
        div(
          {
            // The playhead is read inside the binding: Verses() stays bound only to the loaded song, so a
            // step/blank restyles the two affected rows instead of rebuilding every verse node.
            class: () => {
              const li = liveIndexHere();
              const isLive = li === i;
              const isNext = li >= 0 && li + 1 === i;
              return cx('lyr-v', isLive && 'live', isLive && live.val?.blank && 'blanked', isNext && 'next');
            },
            tabindex: '-1',
            title: t('sendLive'),
            onclick: () => clickVerse(i),
          },
          () => (showLabels.val && s.name ? div({ class: 'lbl' }, s.name) : span({ hidden: true })),
          div({ class: 'txt' }, s.text),
        ),
      ),
    );
  };

  // The loaded song: a heading above the verse list, folder · format · verse count in its tooltip.
  const songTitle = span({ class: 'lyr-title' }, t('noSong'));
  const songHead = div({ class: 'lyr-head empty' }, songTitle);
  // The tally keeps the program output visible while the operator browses another song: red when that
  // song is on air, amber when the output is blanked. Clicking it loads the live song back into the panel.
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
      return ctx.bus.request('command.lyrics.next', null).catch((err) => ctx.toast?.(t('commands.failed', { command: t('commands.next'), error: err.message }), 'error'));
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
    const away = active && l.path !== current.val?.path;
    tally.hidden = !(blank || away);
    if (tally.hidden) return;
    tally.classList.toggle('blank', blank);
    tally.textContent = blank ? t('tally.blank') : songOfLive(l);
    const label = t(blank ? 'tally.blankTitle' : 'tally.onAirTitle', { title: songOfLive(l), verse: verseOfLive(l) });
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

  const panelRoot = div({ class: 'lyr-panel', tabindex: '0' }, songHead, div({ class: 'lyr-scroll' }, Verses));
  // A plain div row never takes focus on click, and the verse click re-renders state: put focus on the
  // panel root so panel-scoped keys (→/Space = next) keep working right after a mouse selection.
  const clickVerse = (i) => {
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
  const prevBtn = ctx.header.addButton({ icon: 'chevronLeft', title: t('common.prevTitle'), onClick: () => ctx.commands.run('lyrics.prev') });
  // The promoted transport: NEXT is the one button a nervous operator must not miss. It shares the
  // chevron family with PREV (the accent and label carry the promotion, not a play triangle).
  const nextBtn = ctx.header.addButton({ icon: 'chevronRight', label: t('common.next'), title: t('common.nextTitle'), onClick: () => ctx.commands.run('lyrics.next') });
  nextBtn.el.classList.add('lyr-next-hdr');
  const blankBtn = ctx.header.addButton({ icon: 'stop', label: t('common.blank'), title: t('common.blankTitle'), onClick: () => ctx.commands.run('lyrics.blank') });
  blankBtn.el.classList.add('lyr-blank-hdr');
  const clearBtn = ctx.header.addButton({ icon: 'stop', title: t('common.clear'), hold: true, onClick: () => ctx.commands.run('lyrics.clear') });
  // Tooltips carry the live shortcut (keymap overrides included); the ctx releases the listener on unmount.
  const syncTitles = () => {
    prevBtn.setTitle(ctx.commands.titleFor(t('common.prevTitle'), 'lyrics.prev'));
    nextBtn.setTitle(ctx.commands.titleFor(t('common.nextTitle'), 'lyrics.next'));
    blankBtn.setTitle(ctx.commands.titleFor(t('common.blankTitle'), 'lyrics.blank'));
    clearBtn.setTitle(ctx.commands.titleFor(t('common.clear'), 'lyrics.clear'));
  };
  syncTitles();
  ctx.commands.onChange(syncTitles);
  // Show commands live in the backend (requests on command.lyrics.<id>). This one is a view preference:
  // define it while the panel is mounted.
  ctx.commands.define({ id: 'lyrics.labels' });
  ctx.commands.handle('lyrics.labels', () => setLabels((labelsToggle.value = !labelsToggle.value)));
  ctx.kv.watch('lyrics.current', (_k, v) => {
    current.val = v ?? null;
    showSong(current.val);
    showTally();
  });
  ctx.kv.watch('lyrics.live', (_k, v) => {
    live.val = v ?? null;
    blankBtn.setActive(!!v?.blank);
    showTally();
    requestAnimationFrame(() => {
      // The virtual empty slide shifts the NodeList by one: only real verses carry .txt.
      const row = el.querySelectorAll('.lyr-v .txt')[v?.index ?? -1]?.closest('.lyr-v');
      if (row && v?.path === current.val?.path) row.scrollIntoView({ block: 'nearest' });
    });
  });
}

/**
 * Lyrics Verses panel (./LyricsOperator): the loaded song as a plain top-down list.
 * Click a verse to send it live. A Rundown cue loads songs during the service; the header search
 * loads an ad-hoc song (title, folder or lyric line) without leaving the panel.
 *
 * Header: song search, the section-label toggle (off by default, saved per panel), ◀ previous verse
 * and ⌫ clear (held). The footer carries the two controls used all service: NEXT VERSE (the biggest
 * control in the room) and BLANK, each with its keyboard hint.
 * Commands (see the manifest; keys are reassignable in the Commands panel): H blank (anywhere) · with the panel
 * focused: → ↓ Space PgDn next, ← ↑ PgUp previous, Esc clear, / focuses the song search. Clicking a verse sends it live.
 */
export const icon = 'lyrics'; // the panel menu reads this literal (core/hub/manifest.go discoverPanels)
import { lyrics } from '../common.js';

export function mount(el, ctx) {
  const { van, t, ui } = ctx;
  const { autocomplete, cx, keyLabel } = ui;
  const { div, span, button } = van.tags;
  const L = lyrics(ctx); // injects the shared panel CSS

  const current = van.state(null);
  const live = van.state(null);
  const showLabels = van.state(!!ctx.state.get().labels);

  const liveIndexHere = () => (live.val && current.val && live.val.path === current.val.path ? live.val.index : -1);

  // Ad-hoc song search behind the header field: the Rundown is the show order, but a requested song
  // must still be loadable without building a cue. The run is cancelled by the next keystroke.
  let searchTimer = 0;
  let searchSeq = 0;
  const songOptions = (q) =>
    new Promise((resolve) => {
      const text = String(q).trim();
      clearTimeout(searchTimer);
      if (!text) return resolve([]);
      const seq = ++searchSeq;
      searchTimer = setTimeout(async () => {
        try {
          const r = await L.search(text, 12);
          if (seq !== searchSeq) return;
          const results = Array.isArray(r?.results) ? r.results : [];
          resolve(
            results.length
              ? results.map((s) => ({ value: s.path, label: s.title, hint: s.folder, title: s.snippet ? `${s.path}\n${s.snippet}` : s.path }))
              : [{ label: r?.indexed < r?.total ? t('noMatchesIndexing', { done: r.indexed, total: r.total }) : t('noMatches'), disabled: true }],
          );
        } catch {
          if (seq === searchSeq) resolve([{ label: t('common.backendDown'), disabled: true }]);
        }
      }, 180);
    });

  /** The first bound key of a command as a kbd chip ("→", "H"), so the hint always matches reality. */
  const hint = (commandId) => {
    const key = ctx.commands.keysFor?.(commandId)?.[0];
    return key ? span({ class: 'kbd', 'aria-hidden': 'true' }, keyLabel(key)) : null;
  };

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
      c.sections.map((s, i) => {
        const li = liveIndexHere();
        const isLive = li === i;
        const isNext = li >= 0 && li + 1 === i;
        return div(
          {
            class: () => cx('lyr-v', isLive && 'live', isLive && live.val?.blank && 'blanked', isNext && 'next'),
            tabindex: '-1',
            title: t('sendLive'),
            onclick: () => clickVerse(i),
          },
          () => (showLabels.val && s.name ? div({ class: 'lbl' }, s.name) : span({ hidden: true })),
          div({ class: 'txt' }, s.text),
        );
      }),
    );
  };

  // The promoted transport: NEXT is the one button a nervous operator must not miss.
  const blankBtn = ctx.ui.Btn({ class: 'lyr-blank', title: t('common.blankTitle'), label: t('common.blank'), onClick: () => ctx.commands.run('lyrics.blank') }, hint('lyrics.blank'));
  const nextBtn = ctx.ui.Btn({ class: 'lyr-next', title: t('common.nextTitle'), label: t('common.next'), onClick: () => ctx.commands.run('lyrics.next') }, hint('lyrics.next'));

  const panelRoot = div(
    { class: 'lyr-panel', tabindex: '0' },
    div({ class: 'lyr-scroll' }, Verses),
    div({ class: 'lyr-foot' }, blankBtn, nextBtn),
  );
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
  ctx.header.addSeparator();
  const setLabels = (v) => {
    showLabels.val = v;
    ctx.state.set({ labels: v });
  };
  const labelsToggle = ctx.header.addToggle({ icon: '¶', title: t('labelsTitle'), value: showLabels.val, onChange: setLabels });
  ctx.header.addSeparator();
  ctx.header.addButton({ icon: '◀', title: t('common.prevTitle'), onClick: () => ctx.commands.run('lyrics.prev') });
  ctx.header.addButton({ icon: '⌫', title: t('common.clear'), hold: true, onClick: () => ctx.commands.run('lyrics.clear') });
  // The loaded song: title in the header, folder · format · verse count in its tooltip.
  ctx.header.addSeparator();
  const songTitle = ctx.header.addText(t('noSong'));
  songTitle.el.classList.add('lyr-hdr-title');
  const showSong = (c) => {
    songTitle.set(c?.title ?? t('noSong'));
    songTitle.el.title = c ? `${c.title}\n${c.folder} · ${c.format} · ${t('verses', { n: c.sections.length })}` : '';
  };
  // The panel-scoped shortcuts (→ Space PgDn next, ← PgUp prev, Esc clear) belong to this panel, but the
  // backend command has no element of its own, so a key press could never resolve to it. Claim them here
  // and forward to the backend command (a request on its subject); the transport buttons keep working.
  for (const id of ['next', 'prev', 'clear'])
    ctx.commands.handle(`lyrics.${id}`, () => ctx.bus.request(`command.lyrics.${id}`).catch((err) => ctx.toast?.(t('error', { error: err.message }), 'error')));
  // Show commands live in the backend (requests on command.lyrics.<id>). This one is a view preference:
  // define it while the panel is mounted.
  ctx.commands.define({ id: 'lyrics.labels' });
  ctx.commands.handle('lyrics.labels', () => setLabels((labelsToggle.value = !labelsToggle.value)));
  ctx.kv.watch('lyrics.current', (_k, v) => {
    current.val = v ?? null;
    showSong(current.val);
  });
  ctx.kv.watch('lyrics.live', (_k, v) => {
    live.val = v ?? null;
    blankBtn.classList.toggle('active', !!v?.blank);
    requestAnimationFrame(() => {
      // The virtual empty slide shifts the NodeList by one: only real verses carry .txt.
      const row = el.querySelectorAll('.lyr-v .txt')[v?.index ?? -1]?.closest('.lyr-v');
      if (row && v?.path === current.val?.path) row.scrollIntoView({ block: 'nearest' });
    });
  });
}

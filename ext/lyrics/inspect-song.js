/**
 * The Inspector's song editor (`"contributes": { "shell.inspector": … }`, kind `lyrics.song`): the whole song as one text,
 * of the song that is selected in the Library, or of "Edit lyrics…" there and in the Song panel (common.js `edit`; `verse` in
 * the selection is where the caret goes, `create` a song that has no file yet).
 *
 *  - The text is the song's file, or its verses as plain text when the file is in another format; the backend puts those
 *    back into the file, which keeps its format (backend.js `open`, `save`; write.js). What is typed is read with the
 *    library's own reader (format.js), so the verse count is what the song will have.
 *  - Nothing is written before Save (the header, or Ctrl/⌘+S): the stage screen shows the loaded song, and a saved
 *    change to the verse on air is on the screen at once. The title is red while the song is on air.
 *  - The panel is the text: the title stands in the pane header (its tooltip has the path and the verse count), and how
 *    to write a song is behind the "?" there. Opened while typing, that help leaves the caret and the keys to the text.
 *  - The title is a field: Enter, or leaving it, renames the song at once, Escape leaves it as it was. The unsaved text,
 *    the cues and the song on air follow the new name.
 *  - Unsaved text stays in this browser tab (sessionStorage; the panel's own state is part of the shared layout), so
 *    picking something else, or a reload, loses nothing: the song opens with it again.
 *  - A song somebody else changed meanwhile: with nothing unsaved here the new text is shown, else a line offers their
 *    version or this one. The backend refuses a save made from an older file, so neither is lost by accident.
 */
import { comboFromEvent } from '@studio/commands';
import { SONG_KIND, lyrics } from './common.js';
import { readSong, toSections } from './format.js';

const CSS = `
.sc-input.lyr-ed-title { flex:1 1 72px; min-width:72px; padding:0 7px 0 5px; border:0; border-left:3px solid transparent; background:transparent; font-weight:700; text-overflow:ellipsis; }
.sc-input.lyr-ed-title:enabled:hover { background:var(--panel-2); }
.sc-input.lyr-ed-title.live { border-left-color:var(--tally); background:color-mix(in srgb, var(--tally) 22%, transparent); }
.sc-input.lyr-ed-title:focus { background:var(--bg-deep); box-shadow:inset 0 -2px 0 var(--accent); }
.sc-input.lyr-ed-title:disabled { opacity:1; }
textarea.sc-input.lyr-ed-text { flex:1; min-height:6lh; resize:none; padding:4px 7px; border:0; font:13px/1.35 var(--sans); tab-size:2; }
.picker.lyr-ed-help { max-width:min(300px, calc(100vw - 16px)); padding:7px 9px; font:12px/1.4 var(--sans); white-space:normal; }
.lyr-ed-help p { margin:0; }
.lyr-ed-help p + p { margin-top:5px; }
.lyr-ed .sc-banner { flex-wrap:wrap; }
.lyr-ed .sc-banner > span { flex:1 1 140px; }
`;

const DRAFT = 'studio.lyrics.draft:';
/** The unsaved text of a song in this tab: { text, base } (`base`: the file it was typed over). */
const drafts = {
  get(path) {
    try {
      return JSON.parse(sessionStorage.getItem(DRAFT + path));
    } catch {
      return null;
    }
  },
  set(path, draft) {
    try {
      draft ? sessionStorage.setItem(DRAFT + path, JSON.stringify(draft)) : sessionStorage.removeItem(DRAFT + path);
    } catch {
      /* no storage: the text lives as long as the editor shows it */
    }
  },
  /** A song, or a folder and the songs in it, has another path. */
  move(from, to, folder = false) {
    if (from === to) return;
    let paths = [];
    try {
      paths = Object.keys(sessionStorage).filter((key) => key.startsWith(DRAFT)).map((key) => key.slice(DRAFT.length));
    } catch {
      /* no storage */
    }
    for (const path of paths) {
      if (path !== from && !(folder && path.startsWith(`${from}/`))) continue;
      drafts.set(to + path.slice(from.length), drafts.get(path));
      drafts.set(path, null);
    }
  },
};

export function mount(el, ctx) {
  const { t, ui } = ctx;
  const { h } = ui;
  ui.injectCss('lyrics-song-editor', CSS);
  const L = lyrics(ctx);
  const helpId = `lyr-ed-help-${ctx.instanceId}`;

  let song = null; // the song as opened: { path, title, folder, format, text, base }
  let conflict = null; // 'changed' | 'deleted': the file is not the one this text was made from
  let saving = false;
  let live = null; // lyrics/live
  let opening = 0; // which song is shown: it counts them
  let turn = Promise.resolve();
  /** One request that changes the song, or reads it again, at a time. */
  const inTurn = (fn) => (turn = turn.then(fn).catch((err) => ctx.reportError(err)));

  const area = h('textarea', { class: 'sc-input lyr-ed-text', 'aria-describedby': helpId });
  const notice = h('div', {});
  const editor = h('div', { class: 'sc-view lyr-ed', hidden: true }, notice, area);
  const empty = h('div', {});
  el.append(editor, empty);

  const dirty = () => !!song && area.value !== song.text;
  /** The verses of the text as typed, each with where its words start (`at`). */
  const verses = (text = area.value) => toSections(readSong(text, { format: song.format }));

  // ── header ──
  const title = ctx.header.add(h('input', { class: 'sc-input lyr-ed-title', type: 'text', 'aria-label': t('songs.renameSong'), autocomplete: 'off', spellcheck: false, disabled: true }));
  title.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    // The header is outside this view, where its shortcuts end (public/commands.js): the field answers Save itself.
    const saves = ctx.commands.keysFor('lyrics.saveSong').includes(comboFromEvent(e));
    if (e.key === 'Escape') title.value = song?.title ?? '';
    else if (e.key !== 'Enter' && !saves) return;
    e.preventDefault();
    area.focus(); // leaving the field renames
    if (saves) save();
  });
  title.addEventListener('blur', () => rename());
  const helpBtn = ctx.header.addButton({ icon: 'help', title: t('editor.help') }).el;
  const help = ctx.header.add(h('div', { id: helpId, class: 'picker lyr-ed-help', popover: 'auto' }));
  helpBtn.popoverTargetElement = help;
  helpBtn.addEventListener('mousedown', (e) => e.preventDefault()); // the caret stays in the text
  help.addEventListener('beforetoggle', (e) => {
    if (e.newState !== 'open') return;
    help.classList.toggle('on-hover', document.activeElement === area); // typing goes on, with its shortcuts (public/commands.js)
    requestAnimationFrame(() => ui.placePicker(helpBtn, help, { align: 'end' }));
  });
  area.addEventListener('blur', () => help.matches(':popover-open') && help.hidePopover());
  const revertBtn = ctx.header.addButton({ icon: 'undo', title: t('editor.revert'), confirm: true, disabled: true, onClick: () => revert() });
  const saveBtn = ctx.header.addButton({ icon: 'check', label: t('editor.save'), disabled: true, pin: true, onClick: () => save() });
  ctx.commands.define({ id: 'lyrics.saveSong', scope: 'panel', keys: ['ctrl+s', 'meta+s'] });
  ctx.commands.handle('lyrics.saveSong', () => save());
  const saveTitle = () => saveBtn.setTitle(ctx.commands.titleFor(t('editor.saveTitle'), 'lyrics.saveSong'));
  ctx.commands.onChange(saveTitle);
  saveTitle();

  const onAir = () => live?.path === song.path && live.index > 0;
  const showButtons = () => {
    const n = song ? verses().length : 0;
    title.title = song ? [t('editor.rename'), song.path, t('verses', { n }), onAir() && t('editor.onAir')].filter(Boolean).join('\n') : '';
    const can = dirty() && n > 0 && !saving;
    saveBtn.setDisabled(!can);
    saveBtn.setActive(can);
    revertBtn.setDisabled(!dirty() || saving);
  };
  const showNotice = () => {
    if (!conflict) return notice.replaceChildren();
    notice.replaceChildren(
      ui.Banner(
        { level: 'warn' },
        h('span', {}, t(conflict === 'deleted' ? 'editor.deleted' : song.base == null ? 'editor.taken' : 'editor.changed')),
        conflict === 'deleted' ? null : ui.Btn({ label: t('editor.useTheirs'), size: 'sm', confirm: true, onClick: () => useTheirs() }),
        ui.Btn({ label: t(conflict === 'deleted' ? 'editor.saveAgain' : 'editor.useMine'), size: 'sm', confirm: conflict !== 'deleted', onClick: () => save({ force: true }) }),
      ),
    );
  };
  const showHead = () => {
    if (document.activeElement !== title) title.value = song.title;
    area.setAttribute('aria-label', song.title);
    title.classList.toggle('live', onAir());
    const names = verses().map((s) => s.name).filter(Boolean);
    const name = names.find((n, i) => names.indexOf(n) < i) ?? names[0] ?? t('editor.chorus'); // one sung again is the best example
    help.replaceChildren(
      ...[onAir() && t('editor.onAir'), t(song.format === 'markdown' ? 'editor.helpMarkdown' : song.format === 'chordpro' ? 'editor.helpChordpro' : 'editor.helpText', { name })]
        .filter(Boolean)
        .map((line) => h('p', {}, line)),
    );
  };
  const show = () => {
    editor.hidden = helpBtn.hidden = title.disabled = !song;
    empty.hidden = !!song;
    if (song) (showHead(), showNotice());
    else title.classList.remove('live');
    showButtons();
  };

  // ── the text, and what is unsaved of it ──
  const keepDraft = () => song && drafts.set(song.path, dirty() ? { text: area.value, base: song.base } : null);
  const keepSoon = ui.debounce(keepDraft, 250);
  const countSoon = ui.debounce(showButtons, 120);
  area.addEventListener('input', () => {
    keepSoon();
    countSoon();
  });
  /** New text in the field; the caret stays where it was (a fix saved elsewhere must not throw the reader away). */
  const setText = (text) => {
    if (area.value === text) return;
    const { selectionStart, selectionEnd, scrollTop } = area;
    area.value = text;
    area.setSelectionRange(selectionStart, selectionEnd);
    area.scrollTop = scrollTop;
  };

  const failed = (err) => ctx.toast?.(t('songs.failed', { error: err.message }), 'error');

  async function open(item) {
    const path = item.kind === SONG_KIND ? item.id : null;
    if (song && song.path === path) return goTo(item);
    leave();
    const me = ++opening;
    if (!path) {
      empty.replaceChildren(ui.Empty(t('editor.none')));
      return show();
    }
    let opened;
    try {
      opened = await L.open(path, { create: !!item.create || !!drafts.get(path) });
    } catch (err) {
      if (me !== opening) return;
      empty.replaceChildren(ui.Empty(t('editor.cannotOpen', { error: err.message })));
      return show();
    }
    if (me !== opening) return;
    const draft = drafts.get(path);
    song = opened;
    title.value = song.title; // also over a name typed for the song before
    area.value = draft?.text ?? song.text;
    if (draft && draft.base !== song.base) {
      conflict = song.base == null ? 'deleted' : 'changed';
      song = { ...song, base: draft.base };
    }
    show();
    goTo(item);
  }
  /** The song is no longer the one shown: what is unsaved stays in the tab. */
  function leave() {
    keepSoon.cancel();
    countSoon.cancel();
    keepDraft();
    song = null;
    conflict = null;
    title.value = '';
  }

  /** The caret at the start of a verse, right after the operator asked for it (not when a layout shows the editor again). */
  function goTo({ verse, asked }) {
    if (!(Date.now() - asked < 3000)) return;
    const at = verse == null ? 0 : (verses()[verse]?.at ?? 0);
    area.setSelectionRange(at, at);
    area.blur();
    area.focus(); // brings the caret into view
  }

  async function save({ force = false } = {}) {
    if (!song || saving || (!force && (!dirty() || !verses().length))) return;
    const me = opening;
    saving = true;
    showButtons();
    await inTurn(() => me === opening && saveNow(me, force));
    saving = false;
    showButtons();
  }
  async function saveNow(me, force) {
    const from = song;
    const text = area.value;
    try {
      const saved = await L.save({ path: from.path, text, base: from.base, ...(force ? { force } : {}) });
      if (drafts.get(from.path)?.text === text) drafts.set(from.path, null);
      if (me !== opening) return; // another song is shown by now
      conflict = null;
      // A format may name a verse in its own way (`[Refrén]` is `[C1]` in OpenLyrics): then the text is shown as saved.
      const sung = (words) => JSON.stringify(verses(words).map((s) => [s.name, s.text]));
      const asTyped = sung(saved.text) === sung(text);
      song = { ...saved, text: asTyped ? text : saved.text };
      if (!asTyped && area.value === text) setText(saved.text);
      keepDraft(); // typed while it was saved
      show();
    } catch (err) {
      if (me !== opening) return failed(err);
      if (err.code === 'exists') conflict = 'changed';
      else if (err.code === 'not-found') conflict = 'deleted';
      else failed(err);
      showNotice();
    }
  }
  /** The name in the title field becomes the song's, at once: also in the file, when its format holds the title. */
  async function rename() {
    const to = title.value.trim();
    if (!song || !to || to === song.title) return void (title.value = song?.title ?? '');
    const [me, was] = [opening, song.path];
    await inTurn(async () => {
      const from = me === opening ? song.path : was;
      try {
        const res = await L.retitle(from, to);
        drafts.move(from, res.path);
        const draft = drafts.get(res.path);
        if (draft && draft.base === res.was) drafts.set(res.path, { ...draft, base: res.base });
        if (me !== opening) return;
        song = { ...song, path: res.path, title: res.title, folder: res.folder, base: song.base === res.was ? res.base : song.base };
        select(res.path, { create: res.base == null });
      } catch (err) {
        failed(err);
        if (me !== opening) return;
      }
      show(); // on a refusal the name it has
    });
  }
  function revert() {
    if (!song) return;
    if (conflict) return useTheirs();
    setText(song.text);
    keepDraft();
    showButtons();
  }
  async function useTheirs() {
    const from = song;
    try {
      const theirs = await L.open(from.path);
      if (song !== from) return;
      song = theirs;
      conflict = null;
      setText(song.text);
      keepDraft();
      show();
    } catch (err) {
      failed(err);
    }
  }

  // ── changes made elsewhere ──
  /** The selection names the song by its path: it follows a rename. */
  const select = (path, { create = false } = {}) => {
    const item = ctx.selection.get('lyrics');
    if (item.kind === SONG_KIND && item.id !== path) ctx.selection.set({ kind: SONG_KIND, id: path, create });
  };
  const sync = ui.debounce(() => inTurn(readAgain), 150);
  async function readAgain() {
    const from = song;
    if (!from) return;
    const now = await L.open(from.path, { create: true }).catch(() => null);
    if (!now || song !== from) return;
    if (now.base === from.base) {
      if (now.title !== from.title) (song = { ...from, title: now.title }), showHead();
      return;
    }
    if (now.base != null && !dirty()) {
      song = now;
      conflict = null;
      setText(song.text);
      return show();
    }
    conflict = now.base == null ? 'deleted' : 'changed';
    showNotice();
  }
  ctx.bus.subscribe('event/lyrics/changed', (e) => (!e?.data?.path || e.data.path === song?.path) && sync());
  ctx.bus.subscribe('event/lyrics/deleted', sync);
  ctx.bus.subscribe('event/lyrics/renamed', (e) => {
    const { from, to, folder } = e?.data ?? {};
    if (!from || !to) return;
    drafts.move(from, to, folder);
    if (!song || !(song.path === from || (folder && song.path.startsWith(`${from}/`)))) return;
    song = { ...song, path: to + song.path.slice(from.length) };
    keepDraft();
    select(song.path);
    sync();
  });
  ctx.backend.onChange((up) => up && (song ? sync() : open(ctx.selection.get('lyrics'))));
  ctx.kv.watch('lyrics/live', (_k, v) => {
    const was = live;
    live = v ?? null;
    if (song && (was?.path !== live?.path || was?.index > 0 !== live?.index > 0)) (showHead(), showButtons());
  });

  ctx.selection.on((_item, { ext }) => ext === 'lyrics' && open(ctx.selection.get('lyrics')));
  open(ctx.selection.get('lyrics'));
  return () => {
    sync.cancel();
    leave();
    opening++;
  };
}

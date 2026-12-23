/** Who is in a VCA, its name, and whether its members' faders and sends are linked: a view of the Mixer, in the place of the faders. */
import { VCA, stripLabel, stripsOf } from './model.js';
import { createWriter, pickButton } from './ui.js';
import { LINKS, canJoin } from './vca.js';

/** `desk` the followed desk (ui.js); `onToggle` runs when it opens or closes. → { el, shown, open(n), close(), update() } */
export function vcaEditor(ctx, { desk, onToggle }) {
  const { h, Btn } = ctx.ui;
  const { t } = ctx;
  let n = null;
  let strips = []; // as pressed: ahead of KV while a set is on its way, so quick presses build on each other
  let drawn = '';
  const param = (leaf) => `${VCA}/${n}/${leaf}`;
  const get = (leaf) => desk.get(param(leaf));
  const writer = createWriter(ctx, desk, () => update());

  const title = h('b');
  const name = h('input', { class: 'sc-input', type: 'text', maxlength: 32, 'aria-label': t('vca.name'), placeholder: t('vca.name'), autocomplete: 'off', spellcheck: false });
  name.addEventListener('change', () => writer.send(param('name'), name.value.trim()));
  const links = LINKS.map((leaf) => {
    const button = Btn({ label: t(`vca.${leaf}`), icon: 'link', title: t(`vca.${leaf}.title`), onClick: () => writer.send(param(leaf), get(leaf) !== true) });
    button.dataset.link = leaf;
    return [leaf, button];
  });
  const picks = h('div', { class: 'wm-picks' });
  const el = h('div', { class: 'wm-edit', hidden: true }, h('header', {}, title, name, ...links.map(([, button]) => button), h('span', { class: 'sc-grow' }), Btn({ label: t('layer.done'), icon: 'check', onClick: () => editor.close() })), h('div', { class: 'sc-hint' }, t('vca.hint')), picks);

  function press(id) {
    strips = strips.includes(id) ? strips.filter((s) => s !== id) : [...strips, id];
    writer.send(param('strips'), strips);
    update();
  }
  function update() {
    if (n === null || !desk.about) return;
    if (!writer.busy(param('strips'))) strips = get('strips') ?? [];
    title.textContent = stripLabel(VCA, n);
    if (document.activeElement !== name && !writer.busy(param('name'))) name.value = get('name') ?? '';
    for (const [leaf, button] of links) {
      const linked = get(leaf) === true;
      button.classList.toggle('on', linked);
      button.setAttribute('aria-pressed', String(linked));
      button.disabled = writer.busy(param(leaf));
    }
    const list = stripsOf(desk.about).filter(([kind]) => canJoin(desk.about, kind));
    const now = JSON.stringify([n, strips, list.map(([kind, i]) => [kind, i, desk.get(`${kind}/${i}/name`), desk.get(`${kind}/${i}/color`)])]);
    if (now === drawn) return;
    drawn = now;
    const focused = document.activeElement?.dataset?.pick;
    picks.replaceChildren(...list.map((s) => pickButton(ctx, desk, s, { on: strips.includes(s.join('/')), onPress: () => press(s.join('/')) })));
    if (focused) picks.querySelector(`[data-pick="${focused}"]`)?.focus();
  }
  const show = (next) => {
    if (n === next) return;
    n = next;
    update();
    onToggle();
  };
  const editor = {
    el,
    get shown() {
      return n !== null;
    },
    open: show,
    close: () => show(null),
    update,
  };
  return editor;
}

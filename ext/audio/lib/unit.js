/**
 * One strip or effect unit, opened: while the panel is visible the backend mirrors all of it (`audio/<desk>/@open/<kind>/<n>/<view>`)
 * and publishes what it has as `audio/<desk>/def/<kind>/<n>`. The forms here are drawn from those definitions, so another desk, model or
 * firmware shows what it has, and no panel names a range or a choice.
 */
import { recordForm } from '@studio/schema-form';
import { inTempo, tapButton } from './tap.js';
import { createWriter } from './ui.js';

export const UNIT_CSS = `
.wc-body { flex:1; min-width:0; overflow:auto; background:var(--panel); container-type:inline-size; }
.wc-grid { display:grid; grid-template-columns:1fr; gap:1px; }
@container (min-width:480px) { .wc-grid { grid-template-columns:repeat(2, minmax(0, 1fr)); } }
@container (min-width:1080px) { .wc-grid { grid-template-columns:repeat(4, minmax(0, 1fr)); } }
.wc-sec { outline:1px solid var(--border); padding:0 0 4px; min-width:0; }
.wc-sec.wide { grid-column:1 / -1; }
.wc-sec > .sc-sec-h, .wc-sec > summary { display:flex; align-items:center; gap:6px; min-height:32px; margin:0; padding:0 6px; font:700 10.5px/1 var(--sans); letter-spacing:.12em; text-transform:uppercase; color:var(--text-faint); }
.wc-tap { min-width:88px; min-height:30px; touch-action:manipulation; user-select:none; -webkit-user-select:none; }
.wc-tap:active { background:var(--accent-fill); }
.wc-sec .sf-slider, .wc-sec .sf-form select, .wc-sec .sf-form input[type=text] { --cell-h:30px; min-height:30px; }
`;

/**
 * `{ at: [kind, n] | null, def, desk, writer, usable, use(at), reset(), param(leaf), get(leaf), send(leaf, value), busy(leaf), draw() }`. `onDef` runs
 * when there are other definitions, `onChange` when something it shows may differ; `also` matches further parameters that count as that.
 */
export function openUnit(ctx, desk, { onDef, onChange, also }) {
  let at = null;
  let def = null;
  const writer = createWriter(ctx, desk, () => onChange());
  const id = ctx.ui.viewId(ctx);
  const updateToken = ctx.ui.holdToken(ctx, () => (at ? desk.key(`@open/${at.join('/')}/${id}`) : null));
  const defined = () => `def/${at.join('/')}`;
  const unit = {
    desk,
    get at() {
      return at;
    },
    get def() {
      return def;
    },
    get usable() {
      return desk.usable;
    },
    /** What copying starts from: every value it has, or none while it is being read. */
    get source() {
      return at && { strip: at, leaves: def && Object.keys(def).filter((leaf) => unit.get(leaf) !== undefined).map((leaf) => [leaf, unit.get(leaf)]) };
    },
    writer,
    draw: onChange,
    param: (leaf) => `${at.join('/')}/${leaf}`,
    get: (leaf) => desk.get(unit.param(leaf)),
    send: (leaf, value) => writer.send(unit.param(leaf), value),
    busy: (leaf) => writer.busy(unit.param(leaf)),
    /** Opens another one; false when it is open already. */
    use(next) {
      if (at?.join('/') === next.join('/')) return false;
      at = next;
      updateToken();
      def = desk.get(defined()) ?? null;
      onDef();
      return true;
    },
    /** Another desk is there by now: what is open is read anew. */
    reset: () => (at = null),
  };
  desk.watch('**', (param, value) => {
    if (!at) return;
    if (param === defined()) {
      // Loaded, or the desk gave a processor other parameters. A definition that goes (the desk is away) leaves the last.
      if (value) {
        def = value;
        onDef();
      }
    } else if (!param.startsWith(unit.param('')) && !also.test(param)) return;
    onChange();
  });
  return unit;
}

/** The catalog's name for a parameter: by its path, or its last part. One it lacks keeps the desk's. */
export const nameOf = (t, leaf) => (t(`param.${leaf}`) !== `param.${leaf}` ? `param.${leaf}` : `param.${leaf.split('/').at(-1)}`);

/** A form over some parameters: `{ el, update(), dispose() }`. A value that arrives while the operator holds a control waits until it is let go. */
export function unitForm(ctx, unit, leaves) {
  const { t } = ctx;
  const { def } = unit;
  const schema = { type: 'object', properties: Object.fromEntries(leaves.map((leaf) => [leaf, { title: leaf.split('/').at(-1), ...def[leaf], titleKey: nameOf(t, leaf) }])) };
  const values = () => Object.fromEntries(leaves.map((leaf) => [leaf, unit.get(leaf)]).filter(([, v]) => v !== undefined));
  let shown = values();
  const taps = new Map(leaves.filter((leaf) => inTempo(leaf, def[leaf])).map((leaf) => [leaf, tapButton(ctx, unit, leaf)]));
  const f = recordForm(schema, shown, { idPrefix: `audio-${ctx.instanceId}-${leaves[0]?.replace(/\W/g, '-')}`, t, fieldActions: (leaf) => taps.get(leaf)?.el ?? null, onChange: ([leaf], value) => unit.send(leaf, value) });
  let held = false;
  f.el.addEventListener('pointerdown', (e) => e.button === 0 && (held = true), true);
  const letGo = () => {
    if (held) setTimeout(() => ((held = false), unit.draw()), 50);
  };
  window.addEventListener('pointerup', letGo);
  window.addEventListener('pointercancel', letGo);
  // End and Home would take a gain to its limit in one press.
  f.el.addEventListener('keydown', (e) => (e.key === 'End' || e.key === 'Home') && e.target.matches('.sf-slider') && (e.preventDefault(), e.stopPropagation()), true);
  return {
    el: f.el,
    update() {
      f.el.inert = !unit.usable;
      for (const tap of taps.values()) tap.update();
      if (held || leaves.some(unit.busy)) return;
      const next = values();
      if (JSON.stringify(next) === JSON.stringify(shown)) return;
      shown = next;
      f.set(next);
    },
    dispose() {
      window.removeEventListener('pointerup', letGo);
      window.removeEventListener('pointercancel', letGo);
    },
  };
}

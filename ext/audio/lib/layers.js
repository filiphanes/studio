/**
 * The layers made here: `config/audio/layers/<id>` { name, order, strips: ['ch/1', …], to }, the same on every station. `to` is
 * what the faders are the sends to ('bus/3'); without it they are the strips' own. One that feeds a bus is somebody's monitor
 * mix, and the Mix panel shows it and nothing else.
 */
import { parseStrip } from './model.js';

const LAYERS = 'config/audio/layers/';

/** `onLayers(layers)` once they are read, also when there are none, and whenever they change; in order: { id, layer: true, label, order, strips, to }. */
export function followLayers(ctx, onLayers) {
  let read = false;
  const update = ctx.ui.rafThrottle(() => {
    if (!read) return;
    onLayers(
      ctx.kv
        .entries(`${LAYERS}*`)
        .map(({ key, value }) => ({ id: key.slice(LAYERS.length), layer: true, label: value.name, order: value.order ?? 0, strips: (value.strips ?? []).map(parseStrip).filter(Boolean), to: parseStrip(value.to) }))
        .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label)),
    );
  });
  ctx.kv.watch(`${LAYERS}*`, update).ready.then(() => {
    read = true;
    update();
  });
}

export const storeLayer = (ctx, { id, label, order, strips, to }) => ctx.kv.write(LAYERS + id, { name: label, order, strips: strips.map((s) => s.join('/')), ...(to && { to: to.join('/') }) });
export const deleteLayer = (ctx, { id }) => ctx.kv.delete(LAYERS + id);

/** Only a bus: the main mix, a matrix or an effect is nobody's own. */
export const isMonitor = (layer) => layer.to?.[0] === 'bus';

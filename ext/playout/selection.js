/**
 * The playout view of a panel's layout selection (`ctx.selection`), shared by Inputs, Channels, Outputs,
 * Layers and Audio and edited by the Inspector's playout editor (inspect-item.js).
 *
 * An item is an input (`playout.input`), a channel's record (`playout.channel`), a channel's output
 * (`playout.output`), one of its layers (`playout.layer`) or its master (`playout.master`). Panels see the old
 * short kinds (`input`, `channel`, `output`, `layer`, `master`) through `selection.get()`. The channel belongs to
 * the selection, so the Inspector follows the item even when the panel that picked it switches channels; a
 * panel's own channel stays its own (`ctx.state`). `focus` is the selecting domain of a layer (`video` from
 * Layers, `audio` from Audio), which only decides which group of the Inspector's layer sections comes first.
 */

const EMPTY = Object.freeze({ kind: null, channel: null, id: null, focus: 'video' });

/** Whether a selection snapshot names this item. Pass null/undefined for the fields the kind does not use. */
export const isSelected = (sel, kind, channel, id) => sel.kind === kind && sel.channel === (channel ?? null) && sel.id === (id ?? null);

/** The selection API of one panel (listeners are released with it). */
export function playoutSelection(ctx) {
  const get = () => {
    const s = ctx.selection.get('playout');
    if (!s.kind?.startsWith('playout.')) return EMPTY;
    return { kind: s.kind.slice('playout.'.length), channel: s.channel ?? null, id: s.id ?? null, focus: s.focus === 'audio' ? 'audio' : 'video' };
  };
  const set = (kind, channel, id, focus = 'video') => ctx.selection.set({ kind: `playout.${kind}`, channel: channel ?? null, id: id ?? null, focus });
  const selection = {
    get,
    on: (fn) => ctx.selection.on((_cur, { ext }) => ext === 'playout' && fn(get())),
  };
  return {
    selection,
    isSelected,
    /** Pick a shared input (inputs are global; no channel). */
    selectInput: (id) => set('input', null, id),
    /** Pick a channel's record (the Channels panel); the Inspector edits its format, order and tally. */
    selectChannel: (channel) => set('channel', channel, null),
    /** Pick one output of a channel. */
    selectOutput: (channel, id) => set('output', channel, id),
    /** Pick one layer of a channel (the same item in Layers and Audio); `focus` orders the Inspector's sections. */
    selectLayer: (channel, id, { focus = 'video' } = {}) => set('layer', channel, Number.isInteger(id) ? id : null, focus === 'audio' ? 'audio' : 'video'),
    /** Pick a channel's master strip. */
    selectMaster: (channel) => set('master', channel, null, 'audio'),
    /** Nothing selected (of playout). */
    clearSelection: () => ctx.selection.clear('playout'),
  };
}

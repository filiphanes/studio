/**
 * Selection shared by the playout panels (Inputs, Channels, Outputs, Layers, Audio, Inspector).
 *
 * The one deliberate module-level state a playout panel page keeps, like OGraf's source selection: an item is
 * an input (`kind: 'input'`), a channel's record (`kind: 'channel'`), a channel's output (`kind: 'output'`),
 * one of its layers (`kind: 'layer'`) or its master (`kind: 'master'`). Panels of one page share this module
 * instance, so a row picked in Inputs, Channels, Outputs, Layers or Audio shows up in the Inspector at once.
 * The channel belongs to the selection, so the Inspector follows the item even when the panel that picked it
 * switches channels; a panel's own channel stays its own (`ctx.state`). `focus` is the selecting domain of a
 * layer (`video` from Layers, `audio` from Audio), which only decides which group of the Inspector's layer
 * sections comes first.
 */
import { createStore } from '@studio/ui-kit';

export const selection = createStore({ kind: null, channel: null, id: null, focus: 'video' });

/** Pick a shared input (inputs are global; no channel). */
export const selectInput = (id) => selection.set({ kind: 'input', channel: null, id: id ?? null, focus: 'video' });

/** Pick a channel's record (the Channels panel); the Inspector edits its format, order and tally. */
export const selectChannel = (channel) => selection.set({ kind: 'channel', channel: channel ?? null, id: null, focus: 'video' });

/** Pick one output of a channel. */
export const selectOutput = (channel, id) => selection.set({ kind: 'output', channel: channel ?? null, id: id ?? null, focus: 'video' });

/** Pick one layer of a channel (the same item in Layers and Audio); `focus` orders the Inspector's sections. */
export const selectLayer = (channel, id, { focus = 'video' } = {}) =>
  selection.set({ kind: 'layer', channel: channel ?? null, id: Number.isInteger(id) ? id : null, focus: focus === 'audio' ? 'audio' : 'video' });

/** Pick a channel's master strip. */
export const selectMaster = (channel) => selection.set({ kind: 'master', channel: channel ?? null, id: null, focus: 'audio' });

/** Nothing selected. */
export const clearSelection = () => selection.set({ kind: null, channel: null, id: null, focus: 'video' });

/** Whether a selection snapshot names this item. Pass null/undefined for the fields the kind does not use. */
export const isSelected = (sel, kind, channel, id) =>
  sel.kind === kind && sel.channel === (channel ?? null) && sel.id === (id ?? null);

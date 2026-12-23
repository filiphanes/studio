/**
 * What of a strip can be copied to another one or kept as a preset, in parts an engineer chooses from.
 *
 * It is a list of what may travel, so a parameter nobody thought of stays where it is. Left out on purpose: phantom power
 * (it can damage a device), mute and solo (what is heard now), what a strip is patched to and its inserts (an input
 * or an effect there is one of), and what feeds an effect. `patch` is a patch's own, for the Routing panel alone.
 */
export const PARTS = {
  filter: /^filter\//,
  gate: /^gate(key)?\//,
  dyn: /^(dyn(key|xo)?|loudness)\//,
  eq: /^[pg]?eq\//,
  delay: /^(delay\/|input\/dly)/,
  automix: /^automix\//,
  input: /^input\/(gain|trim|invert|bal)$/,
  sends: /^send\//,
  groups: /^(dcas|mutegroups|tags)$/,
  level: /^(fader|pan|wid)$/,
  label: /^(name|color|icon)$/,
  effect: /^(model$|mix$|par\/)/,
  patch: /^(to\/|alt$)/,
};
/** What a copy starts with: the sound of the strip, and nothing that changes a mix or a gain. */
export const SOUND = ['filter', 'gate', 'dyn', 'eq', 'effect'];

/** The part a parameter belongs to, or null for one that stays. A name with `_` is what the desk shows or listens to. */
export const partOf = (leaf) => (/(^|\/)_/.test(leaf) ? null : (Object.keys(PARTS).find((part) => PARTS[part].test(leaf)) ?? null));

/** The values of these parts: { "<leaf>": value } out of [[leaf, value]]. */
export const pick = (entries, parts) => Object.fromEntries(entries.filter(([leaf, value]) => value !== undefined && parts.includes(partOf(leaf))));

/** A change of these gives the processor other parameters, so they go to the desk before the rest. */
export const SHAPES = /(^|\/)(model|dlymode)$/;

export const PRESETS = 'config/audio/presets/';

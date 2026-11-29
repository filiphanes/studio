/**
 * Graph ids and pad names of the playout graphs (GSTREAMER.md §2.3, §2.5). Shared by the graph builders
 * (graphs.js) and the layer mapping (layers.js), so both name the same engine objects. Pure: no I/O.
 *
 * A graph id is `playout=<kind>=<ids…>`, with `=` as the separator (ids never contain `=`). Kinds: `in` (an input),
 * `ly` (a layer side's producer), `ch` (a channel mixer), `sub` (a range sub-mix, T32), `out` (an output) and
 * `wr` (a WHEP relay). A layer side feeds the channel mixer's request pad `sink_<2n + (side b ? 1 : 0)>`: the pad
 * name is a pure function of the layer and side, so it is stable across takes. Layer numbers are integers ≥ 1 (T20).
 */

/** The channel graph's mixer element (`glvideomixer`, A11) and its audiomixer, as named in the spec's channel graph. */
export const MIXER = 'mix';
export const AUDIO_MIXER = 'amix';

export const inputGraphId = (input) => `playout=in=${input}`;
export const layerGraphId = (channel, layer, side) => `playout=ly=${channel}=${layer}=${side}`;
export const channelGraphId = (channel) => `playout=ch=${channel}`;
/** The sub-mix of a channel's layers `[min, max]`, a route range or an output range (T32). */
export const subGraphId = (channel, min, max) => `playout=sub=${channel}=${min}=${max}`;
export const outputGraphId = (channel, output) => `playout=out=${channel}=${output}`;

/** The request pad of a layer side on the channel mixers (video and audio alike). */
export const layerPad = (layer, side) => `sink_${layer * 2 + (side === 'b' ? 1 : 0)}`;

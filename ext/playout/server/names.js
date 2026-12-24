/**
 * The names of the playout primitives: one KV key token per Producer, Channel and Consumer, and the
 * intersink/intersrc producer names they publish and read. Pure: no I/O.
 *
 * A Producer id is `in=<i>` for a shared input or `ly=<c>=<n>=<side>` for a layer's clip/page producer. A
 * Channel id is the playout channel id. A Consumer id is `out=<c>=<o>` for an output or `wr=<target>` for a WHEP
 * relay. A Sampler id is `px=<extension>=<entry>=<id>`. `=` is the separator; ids never contain it.
 */

/** The ChannelSpec's mixer and audio mixer element names (channel.rs). */
export const MIXER = 'mix';
export const AUDIO_MIXER = 'amix';

/** A shared input's Producer id. */
export const inputProducerId = (input) => `in=${input}`;
/** A layer side's own Producer id. */
export const layerProducerId = (channel, layer, side) => `ly=${channel}=${layer}=${side}`;
/** A Channel's id (the playout channel id). */
export const channelId = (channel) => channel;
/** A channel layer's typed runtime record (`gst/channel/<c>/layer/<n>`). */
export const layerRuntimeKey = (channel, layer) => `gst/channel/${channelId(channel)}/layer/${layer}`;
/** A channel's master runtime record (`gst/channel/<c>/master`). */
export const masterRuntimeKey = (channel) => `gst/channel/${channelId(channel)}/master`;
/** An output's Consumer id. */
export const consumerId = (channel, output) => `out=${channel}=${output}`;
/** The Sampler id of what an extension's `playout.sampler` entry asks for in the record `id`. */
export const samplerId = (extension, entry, id) => `px=${extension}=${entry}=${id}`;

/** The request pad of a layer side on the channel mixers (video and audio alike). */
export const layerPad = (layer, side) => `sink_${layer * 2 + (side === 'b' ? 1 : 0)}`;

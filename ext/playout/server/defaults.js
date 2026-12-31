/**
 * The defaults and enums the playout server uses, derived from manifest.json and its English catalog: the
 * manifest is the declaration, so a schema default, enum or kind label changes there without another copy in code.
 */
import fs from 'node:fs';
import { defaultsFor } from '@studio/schema-registry';

const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const catalog = JSON.parse(fs.readFileSync(new URL('../locales/en.json', import.meta.url), 'utf8'));

const input = manifest.properties['playout/input/*'].properties;
const output = manifest.properties['playout/*/output/*'].properties;
const channelSchema = manifest.properties['channel/playout/*'];
const gateSchema = manifest.properties['playout/*/layer/*/gate'];
const compSchema = manifest.properties['playout/*/layer/*/comp'];
const eqSchema = manifest.properties['playout/*/layer/*/eq'];
const masterSchema = manifest.properties['playout/*/masterProcessor'];

/** The schemas of an input's and an output's fields, for the bounds the graph builder checks. */
export const INPUT_FIELDS = input;
export const OUTPUT_FIELDS = output;

/** The full frame (transform default), in the playout record's field names. */
export const TRANSFORM_DEFAULTS = Object.freeze(defaultsFor(manifest.properties['playout/*/layer/*/transform'], manifest));
/** The defaults of a wipe (manifest `$defs.transition.wipe`). */
export const WIPE_DEFAULTS = Object.freeze(defaultsFor(manifest.$defs.transition.properties.wipe, manifest));
/** The defaults of a layer's take transition (`$defs.transition`), in seconds. */
export const TAKE_TRANSITION_DEFAULTS = Object.freeze(defaultsFor(manifest.$defs.transition, manifest));

/** Every input and output record's defaults, by the manifest's property schema. */
export const INPUT_DEFAULTS = Object.freeze(defaultsFor(manifest.properties['playout/input/*'], manifest) ?? {});
export const OUTPUT_DEFAULTS = Object.freeze(defaultsFor(manifest.properties['playout/*/output/*'], manifest) ?? {});

/** The first channel (`config.channels[0]` over the channel schema defaults). */
export const DEFAULT_CHANNEL = Object.freeze({
  ...defaultsFor(channelSchema, manifest),
  ...Object.fromEntries(Object.entries(manifest.config?.channels?.[0] ?? {}).filter(([key]) => key !== 'id')),
});

/** The kinds of inputs and outputs, in the manifest's order. */
export const INPUT_KINDS = Object.freeze([...(input.kind.enum ?? [])]);
export const OUTPUT_KINDS = Object.freeze([...(output.kind.enum ?? [])]);

const labelOf = (kindSchema, kind) => catalog[kindSchema['x-ui']?.labels?.[kind] ?? `kind.${kind}`] ?? kind;
/** A kind's English name for generated record names, from the manifest's kind schemas and the catalog. */
export const KIND_LABELS = Object.freeze({
  ...Object.fromEntries(INPUT_KINDS.map((kind) => [kind, labelOf(input.kind, kind)])),
  ...Object.fromEntries(OUTPUT_KINDS.map((kind) => [kind, labelOf(output.kind, kind)])),
});

/** The enums and defaults of the stream, DeckLink, AES67 and text records, from the manifest. */
export const SRT_MODES = Object.freeze(input.mode.enum.filter((mode) => mode !== 'auto'));
export const SRT_PBKKEYLENS = Object.freeze([...input.pbkeylen.enum]);
export const SRT_PASSPHRASE_MIN = input.passphrase.minLength;
export const SRT_PASSPHRASE_MAX = input.passphrase.maxLength;
export const NDI_BANDWIDTH_MIN = input.bandwidth.minimum;
export const NDI_BANDWIDTH_MAX = input.bandwidth.maximum;
export const NDI_DEFAULT_BANDWIDTH = input.bandwidth.default;
export const STREAM_MODES = Object.freeze([...manifest.$defs.streamMode.enum]);
export const STREAM_DEFAULT = manifest.$defs.streamMode.default;
export const SCREEN_OUTPUT_MODES = Object.freeze([...(output.screenMode?.enum ?? [])]);
export const DECKLINK_MODES = Object.freeze([...manifest.$defs.decklinkMode.enum]);
export const DECKLINK_VIDEO_FORMATS = Object.freeze([...manifest.$defs.decklinkVideoFormat.enum]);
export const DECKLINK_CONNECTIONS = Object.freeze([...manifest.$defs.decklinkConnection.enum]);
export const DECKLINK_AUDIO_CHANNELS = Object.freeze([...output.audioChannels.enum]);
export const DECKLINK_KEYERS = Object.freeze([...output.keyer.enum]);
export const DECKLINK_DEFAULT_OUTPUT_MODE = output.decklinkMode.default;
export const DECKLINK_DEFAULT_INPUT_MODE = input.decklinkMode.default;
export const AES67_ENCODINGS = Object.freeze([...input.encoding.enum]);
export const AES67_SAMPLE_RATES = Object.freeze([...input.sampleRate.enum]);
export const TEXT_ALIGNS = Object.freeze([...input.align.enum]);
export const AES67_DEFAULT = Object.freeze({
  address: input.address.default,
  port: input.port.default,
  encoding: input.encoding.default,
  channels: input.channels.default,
  sampleRate: input.sampleRate.default,
  payload: input.payload.default,
  latency: 10, // the schema's latency default is the stream's; AES67's own is 10 ms
});

/** The neutral audio records and the enums the graph builder maps, from the manifest's defaults and schemas. */
export const GATE_DEFAULT = Object.freeze(defaultsFor(gateSchema, manifest));
export const COMP_DEFAULT = Object.freeze(defaultsFor(compSchema, manifest));
export const EQ_DEFAULT = Object.freeze(defaultsFor(eqSchema, manifest));
export const MASTER_PROCESSOR_DEFAULT = Object.freeze(defaultsFor(masterSchema, manifest));
export const EQ_TYPES = Object.freeze([...eqSchema.properties.bands.items.properties.type.enum]);
export const EQ_BANDS = eqSchema.properties.bands.minItems;
export const MASTER_PRESETS = Object.freeze([...masterSchema.properties.preset.enum]);

const recordingFormat = manifest.properties['config/playout/recording'].properties.format;
/** The recording formats, their default and labels, from the manifest's config/playout/recording.format. */
export const DEFAULT_RECORDING_FORMAT = recordingFormat.default;
export const RECORDING_FORMAT_LABELS = Object.freeze({ ...(recordingFormat.gddOptions?.labels ?? {}) });

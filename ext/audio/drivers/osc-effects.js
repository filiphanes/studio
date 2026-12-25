/**
 * The effect models of the X32, M32, X-Air and M-Air: their names, and what each of an effect's up to 64 numbered values is
 * (`/fx/1/par/01…`). Which model a slot holds decides what its numbers mean, so a slot's parameters are known only once its
 * model is.
 *
 * Ranges and steps are the X-Air parameter list's, choices the X32 document's ("Effects Parameters"); where the two disagree
 * the X32 has its own row below.
 */
const [YES, HZ, MS, DB, PCT] = [true, 'Hz', 'ms', 'dB', '%'];

/** Third-octave bands of the graphic equalisers, by the frequency in Hz. */
export const GEQ_HZ = [20, 25, 31, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];

// A row: [name, YES] a switch, [name, [choices]], or [name, first, last, steps, unit]; negative steps: evenly spaced by ratio.
// A null row is a number the effect does not use.
const pre = ['preDelay', 0, 200, 101, MS];
const loCut = ['loCut', 10, 500, -51, HZ];
const hiCut = ['hiCut', 200, 20000, -51, HZ];
const level = ['level', -12, 12, 49, DB];
const outGain = ['outGain', -12, 12, 49, DB];
const gain = ['gain', -12, 12, 49, DB];
const mix = ['mix', 0, 100, 51, PCT];
const damping = ['damping', 1000, 20000, -25, HZ];
const damp = ['damping', 1000, 20000, -51, HZ];
const bass = ['bassMultiply', 0.25, 4, -53];
const percent = (name, steps = 51) => [name, 0, 100, steps, PCT];
const both = (name, steps = 101, unit = PCT) => [name, -100, 100, steps, unit];
const balance = both('balance', 41, '');
const phase = ['phase', 0, 180, 37, '°'];
const modDepth = percent('depth', 21);
const wave = percent('wave', 21);
const ON = ['on', YES];
const FACTORS = ['1/4', '3/8', '1/2', '2/3', '1', '4/3', '3/2', '2', '3'];
const PATTERNS = ['1/4', '1/3', '3/8', '1/2', '2/3', '3/4', '1', '1/4X', '1/3X', '3/8X', '1/2X', '2/3X', '3/4X', '1X'];
const TIME = ['time', 1, 3000, 3000, MS];
const DELAY = [TIME, ['pattern', PATTERNS], ['feedHiCut', 1000, 20000, -51, HZ], percent('feedback'), percent('crossFeed'), balance];
const CHAMBER = [balance, pre, ['decay', 0.1, 5, -51, 's'], ['size', 2, 100, 50], damp, loCut, mix];
const envelope = [['attack', 10, 1000, -51, MS], ['hold', 1, 2000, -51, MS], ['release', 10, 1000, -51, MS]];
const echo = [['echoLeft', 0, 1200, 241, MS], ['echoRight', 0, 1200, 241, MS], both('echoFeedLeft'), both('echoFeedRight')];
const rich = (size, diffusion = percent('diffusion', 26)) => [pre, ['decay', 0.3, 29, -51, 's'], ['size', 4, size, (size - 4) / (size === 76 ? 2 : 1) + 1, 'm'], damping, diffusion, level, loCut, hiCut, bass, ['spread', 0, 50, 51]];
const knob = (name, steps = 101) => [name, 0, 10, steps];
const geq = (levelOf = 'geq/level') => [...GEQ_HZ.map((hz) => [`geq/${hz}`, -15, 15, 61, DB]), [levelOf, -15, 15, 61, DB]];

const PROGRAM_EQ = [ON, gain, knob('loBoost'), ['loFreq', ['20 Hz', '30 Hz', '60 Hz', '100 Hz']], knob('loAttenuation'), knob('hiWidth'), knob('hiBoost'), ['hiFreq', ['3 kHz', '4 kHz', '5 kHz', '8 kHz', '10 kHz', '12 kHz', '16 kHz']], knob('hiAttenuation'), ['hiAttenuationFreq', ['5 kHz', '10 kHz', '20 kHz']], ['transformer', YES]];
const MID_EQ = [
  ON,
  gain,
  ['loFreq', ['200 Hz', '300 Hz', '500 Hz', '700 Hz', '1 kHz']],
  knob('loBoost'),
  ['midFreq', ['200 Hz', '300 Hz', '500 Hz', '700 Hz', '1 kHz', '1.5 kHz', '2 kHz', '3 kHz', '4 kHz', '5 kHz', '7 kHz']],
  knob('midCut'),
  ['hiFreq', ['1.5 kHz', '2 kHz', '3 kHz', '4 kHz', '5 kHz']],
  knob('hiBoost'),
  ['transformer', YES],
];
const FAIR = [['inGain', -20, 0, 41, DB], knob('threshold'), ['time', 1, 6, 6], percent('bias'), ['outGain', -18, 6, 49, DB], both('balance', 41)];
const LEISURE = [ON, ['gain', 0, 100, 51], ['peakReduction', 0, 100, 51], ['mode', ['COMP', 'LIM']], ['outGain', -18, 6, 49, DB]];
const ULTIMO = [ON, ['inGain', -48, 0, 49, DB], ['outGain', -48, 0, 49, DB], ['attack', 1, 7, 61], ['release', 1, 7, 61], ['ratio', ['4', '8', '12', '20', 'ALL']]];
const MAXER = [ON, knob('loContour', 51), knob('process', 51), outGain];
const SUB = [ON, ['range', ['LO', 'MID', 'HI']], percent('dry'), percent('octave1'), percent('octave2')];
const ENHANCE = [percent('bassGain'), ['bassFreq', 1, 50, 50], percent('midGain'), ['midQ', 1, 50, 50], percent('hiGain'), ['hiFreq', 1, 50, 50], ['solo', YES]];
const EXCITE = [['tune', 1000, 10000, -51, HZ], percent('peak'), percent('zeroFill'), ['timbre', -50, 50, 51], percent('harmonics'), mix, ['solo', YES]];
const AMP = [...['preamp', 'buzz', 'punch', 'crunch', 'drive', 'level', 'low', 'high'].map((name) => knob(name, 41)), ['cabinet', YES]];
const DRIVE = [percent('drive', 21), ['evenHarmonics', 0, 50, 26, PCT], ['oddHarmonics', 0, 50, 26, PCT], gain, ['loCut', 20, 200, -51, HZ], ['hiCut', 4000, 20000, -51, HZ], ['loGain', -12, 12, 49, DB], ['loFreq', 50, 400, -51, HZ], ['hiGain', -12, 12, 49, DB], ['hiFreq', 1000, 10000, -51, HZ]];
const DESIGN = [both('attack'), both('sustain'), ['gain', -24, 24, 97, DB]];
const trim = (name) => [name, -10, 10, 41, DB];
const COMBINE = [
  ON,
  ['bandSolo', ['OFF', '1', '2', '3', '4', '5']],
  mix,
  ['attack', 0, 19, 20],
  ['release', 20, 3000, -51, MS],
  ['autoRelease', YES],
  ['balanceSpeed', 1, 10, 10],
  ['balanceOn', YES],
  ['crossover', -50, 50, 51],
  ['slope', ['12 dB', '48 dB']],
  ['ratio', ['1.1', '1.2', '1.3', '1.5', '1.7', '2', '2.5', '3', '3.5', '4', '5', '7', '10', 'LIM']],
  ['threshold', -40, 0, 81, DB],
  trim('gain'),
  ...[1, 2, 3, 4, 5].flatMap((n) => [trim(`band${n}Threshold`), trim(`band${n}Gain`), [`band${n}Lock`, YES]]),
  ['meter', ['GR', 'SBC', 'PEAK']],
];
const pitch = [['semitones', -12, 12, 25], ['cents', -50, 50, 101], ['delay', 1, 500, -101, MS]];
const voice = [...pitch, percent('gain'), both('pan', 41)];

/** Two mono effects in one slot: the parameters of side A, then of side B. */
const side = (name, rows) => rows.map((row) => row && [`${name}/${row[0]}`, ...row.slice(1)]);
const dual = (rows) => [...side('a', rows), ...side('b', rows)];

/** Model → [its name, its parameters], in the order of the desk's own numbers for them. */
const EFFECTS = {
  HALL: ['Hall Reverb', [pre, ['decay', 0.2, 5, -51, 's'], ['size', 2, 100, 50], damping, ['diffusion', 1, 30, 30], level, loCut, hiCut, ['bassMultiply', 0.5, 2, -51], ['spread', 0, 50, 51], ['shape', 0, 250, 51], ['modSpeed', 0, 100, 21]]],
  AMBI: ['Ambience', [pre, ['decay', 0.2, 7.3, -51, 's'], ['size', 2, 100, 50], damping, ['diffusion', 1, 30, 30], level, loCut, hiCut, percent('modulation'), percent('tailGain')]],
  RPLT: ['Rich Plate Reverb', [...rich(39), ['attack', 0, 100, 51], percent('spin', 21), ...echo]],
  ROOM: ['Room Reverb', [...rich(76), ['shape', 0, 250, 51], percent('spin', 21), ...echo]],
  CHAM: ['Chamber Reverb', [...rich(76), ['shape', 0, 250, 51], percent('spin', 21), ['reflectionLeft', 0, 500, 101, MS], ['reflectionRight', 0, 500, 101, MS], percent('reflectionGainLeft'), percent('reflectionGainRight')]],
  PLAT: ['Plate Reverb', [pre, ['decay', 0.5, 10, -51, 's'], ['size', 2, 100, 50], damping, ['diffusion', 1, 30, 30], level, loCut, hiCut, ['bassMultiply', 0.5, 2, -51], ['crossover', 10, 500, -51, HZ], ['modDepth', 1, 50, 50], ['modSpeed', 0, 100, 21]]],
  VREV: ['Vintage Reverb', [['preDelay', 0, 120, 61, MS], ['decay', 0.4, 4.5, 42, 's'], percent('modulation'), ['vintage', YES], ['position', ['FRONT', 'REAR']], level, loCut, ['hiCut', 10000, 20000, -51, HZ], ['loMultiply', 0.5, 2, -51], ['hiMultiply', 0.25, 1, -51]]],
  VRM: ['Vintage Room', [['reverbDelay', 0, 200, 101, MS], ['decay', 0.1, 20, -51, 's'], ['size', 2, 100, 50], ['density', 1, 30, 30], percent('reflectionLevel'), level, ['loMultiply', 0.1, 10, -51], ['hiMultiply', 0.1, 10, -51], loCut, hiCut, ['reflectionLeft', 0, 200, 101, MS], ['reflectionRight', 0, 200, 101, MS], ['freeze', YES]]],
  GATE: ['Gated Reverb', [pre, ['decay', 140, 1000, 51, MS], ['attack', 0, 30, 31], ['density', 1, 50, 50], ['spread', 0, 100, 51], level, loCut, ['hiShelfFreq', 200, 20000, -51, HZ], ['hiShelfGain', -30, 0, 61, DB], ['diffusion', 1, 30, 30]]],
  RVRS: ['Reverse Reverb', [pre, ['decay', 140, 1000, -51, MS], ['rise', 0, 50, 51], ['diffusion', 1, 30, 30], ['spread', 0, 100, 51], level, loCut, ['hiShelfFreq', 200, 20000, -51, HZ], ['hiShelfGain', -30, 0, 61, DB]]],
  DLY: ['Stereo Delay', [mix, TIME, ['mode', ['ST', 'X', 'M']], ['factorLeft', FACTORS], ['factorRight', FACTORS], both('offset', 201, MS), loCut, hiCut, ['feedLoCut', 10, 500, -51, HZ], percent('feedLeft'), percent('feedRight'), ['feedHiCut', 200, 20000, -51, HZ]]],
  '3TAP': ['3-Tap Delay', [TIME, percent('gain'), both('pan', 41), percent('feedback'), loCut, hiCut, ...['A', 'B'].flatMap((tap) => [[`factor${tap}`, FACTORS], percent(`gain${tap}`), both(`pan${tap}`, 41)]), ['crossFeed', YES], ['mono', YES], ['dry', YES]]],
  '4TAP': ['Rhythm Delay', [TIME, percent('gain'), percent('feedback'), loCut, hiCut, ['spread', 0, 6, 7], ...['A', 'B', 'C'].flatMap((tap) => [[`factor${tap}`, FACTORS], percent(`gain${tap}`)]), ['crossFeed', YES], ['mono', YES], ['dry', YES]]],
  CRS: ['Stereo Chorus', [['speed', 0.05, 5, -101, HZ], percent('depthLeft', 21), percent('depthRight', 21), ['delayLeft', 0.5, 50, -51, MS], ['delayRight', 0.5, 50, -51, MS], mix, loCut, hiCut, phase, wave, percent('spread', 21)]],
  FLNG: ['Stereo Flanger', [['speed', 0.05, 5, -101, HZ], percent('depthLeft', 21), percent('depthRight', 21), ['delayLeft', 0.5, 20, -51, MS], ['delayRight', 0.5, 20, -51, MS], mix, loCut, hiCut, phase, ['feedLoCut', 10, 500, -51, HZ], ['feedHiCut', 200, 20000, -51, HZ], ['feedback', -90, 90, 37, PCT]]],
  PHAS: ['Stereo Phaser', [['speed', 0.05, 5, -101, HZ], percent('depth'), ['resonance', 0, 80, 41, PCT], ['base', 0, 50, 26], ['stages', 2, 12, 11], mix, ['wave', -50, 50, 21], phase, both('envelope', 41), ...envelope]],
  DIMC: ['Dimension-C', [ON, ['mode', ['M', 'ST']], ['dry', YES], ...[1, 2, 3, 4].map((n) => [`switch${n}`, YES])]],
  FILT: ['Mood Filter', [['speed', 0.05, 20, -151, HZ], percent('depth'), percent('resonance', 21), ['base', 20, 15000, -101, HZ], ['mode', ['LP', 'HP', 'BP', 'NO']], mix, ['wave', ['TRI', 'SIN', 'SAW', 'SAW-', 'RMP', 'SQU', 'RND']], phase, both('envelope'), ['attack', 10, 250, -51, MS], ['release', 10, 500, -51, MS], percent('drive'), ['poles', ['2POL', '4POL']], ['sideChain', YES]]],
  ROTA: ['Rotary Speaker', [['loSpeed', 0.1, 4, -101, HZ], ['hiSpeed', 2, 10, -101, HZ], percent('acceleration'), percent('distance'), both('balance', 41), mix, ['motor', ['RUN', 'STOP']], ['speed', ['SLOW', 'FAST']]]],
  PAN: ['Tremolo / Panner', [['speed', 0.05, 5, -101, HZ], phase, ['wave', -50, 50, 21], modDepth, percent('envelopeSpeed', 21), percent('envelopeDepth', 21), ...envelope]],
  SUB: ['Suboctaver', dual(SUB)],
  'D/RV': ['Delay + Chamber', [...DELAY, ...CHAMBER.slice(1)]],
  'CR/R': ['Chorus + Chamber', [['speed', 0.05, 4, -101, HZ], modDepth, ['delay', 0.5, 50, -51, MS], phase, wave, ...CHAMBER]],
  'FL/R': ['Flanger + Chamber', [['speed', 0.05, 4, -101, HZ], modDepth, ['delay', 0.5, 20, -51, MS], phase, ['feedback', -90, 90, 37, PCT], ...CHAMBER]],
  'D/CR': ['Delay + Chorus', [...DELAY, ['speed', 0.05, 4, -101, HZ], modDepth, ['delay', 0.5, 50, -51, MS], phase, wave, mix]],
  'D/FL': ['Delay + Flanger', [...DELAY, ['speed', 0.05, 4, -101, HZ], modDepth, ['delay', 0.5, 20, -51, MS], phase, ['flangerFeedback', -90, 90, 37, PCT], mix]],
  MODD: ['Modulation Delay', [TIME, ['factor', ['1', '1/2', '2/3', '3/2']], percent('feedback'), ['feedLoCut', 10, 500, -51, HZ], ['feedHiCut', 200, 20000, -51, HZ], modDepth, ['speed', 0.05, 10, -101, HZ], ['order', ['PAR', 'SER']], ['reverb', ['AMB', 'CLUB', 'HALL']], ['decay', 1, 10, 19], damp, balance, mix]],
  GEQ2: ['Dual Graphic EQ', dual(geq())],
  GEQ: ['Stereo Graphic EQ', geq()],
  TEQ2: ['Dual TrueEQ', dual(geq())],
  TEQ: ['Stereo TrueEQ', geq()],
  DES2: ['Dual De-Esser', [['a/low', 0, 50, 51], ['a/high', 0, 50, 51], ['b/low', 0, 50, 51], ['b/high', 0, 50, 51], ['a/voice', ['FEM', 'MALE']], ['b/voice', ['FEM', 'MALE']]]],
  DES: ['Stereo De-Esser', [['lowLeft', 0, 50, 51], ['highLeft', 0, 50, 51], ['lowRight', 0, 50, 51], ['highRight', 0, 50, 51], ['voice', ['FEM', 'MALE']], ['mode', ['ST', 'M/S']]]],
  P1A: ['Stereo Xtec EQ1', PROGRAM_EQ],
  P1A2: ['Dual Xtec EQ1', dual(PROGRAM_EQ)],
  PQ5: ['Stereo Xtec EQ5', MID_EQ],
  PQ5S: ['Dual Xtec EQ5', dual(MID_EQ)],
  WAVD: ['Wave Designer', dual(DESIGN)],
  LIM: ['Precision Limiter', [['inGain', 0, 18, 37, DB], ['outGain', -18, 0, 37, DB], percent('squeeze'), ['knee', 0, 10, 11, DB], ['attack', 0.05, 1, -51, MS], ['release', 20, 2000, -51, MS], ['stereoLink', YES], ['autoGain', YES]]],
  CMB: ['Combinator', COMBINE],
  CMB2: ['Dual Combinator', dual(COMBINE)],
  FAC: ['Fair Comp', [ON, ...FAIR]],
  FAC1M: ['M/S Fair Comp', [ON, ...side('a', FAIR), ...side('b', FAIR)]],
  FAC2: ['Dual Fair Comp', dual([ON, ...FAIR])],
  LEC: ['Leisure Comp', LEISURE],
  LEC2: ['Dual Leisure Comp', dual(LEISURE)],
  ULC: ['Ultimo Comp', ULTIMO],
  ULC2: ['Dual Ultimo Comp', dual(ULTIMO)],
  ENH2: ['Dual Enhancer', dual([outGain, ...ENHANCE])],
  ENH: ['Stereo Enhancer', [outGain, percent('spread'), ...ENHANCE]],
  EXC2: ['Dual Exciter', dual(EXCITE)],
  EXC: ['Stereo Exciter', EXCITE],
  IMG: ['Stereo Imager', [both('balance'), both('monoPan'), both('stereoPan'), ['shelfGain', 0, 12, 25, DB], ['shelfFreq', 100, 1000, -25, HZ], ['shelfQ', 1, 10, -25], outGain]],
  EDI: ['Edison EX1', [ON, ['input', ['ST', 'M/S']], ['output', ['ST', 'M/S']], ['stereoSpread', -50, 50, 51], ['lowMidSpread', -50, 50, 51], ['balance', -50, 50, 51], ['centerDistance', -50, 50, 51], outGain]],
  SON: ['Sound Maxer', dual(MAXER)],
  AMP2: ['Dual Guitar Amp', dual(AMP)],
  AMP: ['Stereo Guitar Amp', AMP],
  DRV2: ['Dual Tube Stage', dual(DRIVE)],
  DRV: ['Stereo Tube Stage', DRIVE],
  PIT2: ['Dual Pitch Shifter', [...side('a', voice), mix, ...side('b', voice), ['hiCut', 2000, 20000, -51, HZ]]],
  PIT: ['Stereo Pitch', [...pitch, loCut, ['hiCut', 2000, 20000, -51, HZ], mix]],
};

/** What the X32 document gives otherwise: a mix for each voice, and a number left out of the M/S compressor. */
const X32_ONLY = {
  FAC1M: [ON, ...side('a', FAIR), null, ...side('b', FAIR)],
  PIT2: [...side('a', [...voice, mix]), ...side('b', [...voice, mix]), ['hiCut', 2000, 20000, -51, HZ]],
  PIT: [...voice, mix],
};

export const MODELS = Object.keys(EFFECTS);
/** The second half of an X32's rack takes no reverbs or delays, and numbers its models otherwise. */
export const INSERT_MODELS = ['GEQ2', 'GEQ', 'TEQ2', 'TEQ', 'DES2', 'DES', 'P1A', 'P1A2', 'PQ5', 'PQ5S', 'WAVD', 'LIM', 'FAC', 'FAC1M', 'FAC2', 'LEC', 'LEC2', 'ULC', 'ULC2', 'ENH2', 'ENH', 'EXC2', 'EXC', 'IMG', 'EDI', 'SON', 'AMP2', 'AMP', 'DRV2', 'DRV', 'PHAS', 'FILT', 'PAN', 'SUB'];
export const MODEL_NAMES = Object.fromEntries(MODELS.map((model) => [model, EFFECTS[model][0]]));

/** The parameters of a model as [name, number, row]. */
export const parametersOf = (type, model) =>
  ((type === 'x32' && X32_ONLY[model]) || EFFECTS[model]?.[1] || []).map((row, i) => row && [row[0], i + 1, row.slice(1)]).filter(Boolean);

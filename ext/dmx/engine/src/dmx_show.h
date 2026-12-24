#ifndef DMX_SHOW_H
#define DMX_SHOW_H

/*
 * dmx_show — the operator-facing lighting data model, layered on top of
 * the dmxe DAG engine (c/dag/dmxe.c).
 *
 * While dmxe is a low-level node-graph builder (vectors over a float
 * arena), dmx_show is the *show* the lighting designer actually edits:
 * fixture types, patching, groups, presets, cuelists, cues and effects.
 * dmx_show_compile() walks that show and emits a dmxe_engine_t graph
 * that, each tick, composites every fixture channel and writes DMX.
 *
 * ── Terminology ──────────────────────────────────────────────────────
 * The vocabulary is a pragmatic blend, cross-referenced so operators
 * coming from any console can find their bearings:
 *
 *   BlinderKitten      GrandMA3            ChamSys
 *   ─────────────      ──────────          ───────
 *   ChannelFamily      —                   —             (a group of ChannelTypes)
 *   ChannelType        feature attribute   channel       (the parameter identity)
 *   FixtureType        fixture type /      fixture
 *                      preset type          personality
 *   Fixture            channel (exec)      fixture (patched)
 *   FixturePatch       (patch line)        universe/dimmer
 *   Group              Group               Group           (stored selection)
 *   Preset             Preset              Palette        (stored channel values)
 *   Cuelist            Sequence            Cue list        (ordered cues)
 *   Cue                Cue                 Cue             (a stored look + timing)
 *   Effect             Effect              Shape           (running modulation)
 *   EffectRow          Effect layer        Shape row
 *   EffectParam        — (per-attribute)   —
 *   buddying/wings     MAtricks (blocks/   —
 *                      wings/phase)
 *   Grand Master       Grand Master        Grand Master
 *   Programmer         Programmer          Programmer
 *   tracking           tracking            tracking
 *
 * BK's `ChannelType`/`SubFixture`/`Effect` term set is the structural
 * backbone (it is what the .olga loader and the TS show-model speak); the
 * MA3/ChamSys names are kept as inline aliases in comments so an operator
 * can map between consoles without renaming concepts.
 *
 * ── Editing model ────────────────────────────────────────────────────
 * A show is built by calling the `dmx_show_add_*` / `dmx_show_*_set_*`
 * builders. These mutate the show's flat arrays and return the index of
 * the new object (or DMX_ID_NONE on a bad argument). After any structural
 * change the operator recompiles with dmx_show_compile(); the previous
 * engine, if any, is destroyed.
 *
 * ── Live controls (no recompile) ────────────────────────────────────
 * Once compiled, the following change between ticks without rebuilding
 * the graph — they write into live arena scalars / value buffers that the
 * compiled nodes re-read every tick:
 *
 *   dmx_show_grand_master()        global grand master fader
 *   dmx_show_cuelist_go()          trigger the compiled crossfade ("go")
 *   dmx_show_cuelist_goto()        load a cue's target + trigger go
 *   dmx_show_cuelist_off()         release a cuelist back to base
 *   dmx_show_cuelist_level()       cuelist master fader (how much of it there is)
 *   dmx_show_effect_level()         how much of an effect there is (0 = stopped)
 *   dmx_show_set_channel_type_default()  channel-type default value
 *                                  (home value — rewrites the base arena)
 *   dmx_show_programmer_set/clear   programmer values (snap via a reserved
 *                                  cuelist slot — highest priority)
 *
 * Editing the show structure (add a fixture/cue/effect row, repatch)
 * requires dmx_show_compile() again.
 *
 * ── v0 scope note ───────────────────────────────────────────────────
 * This is the first show layer over the DAG engine. It implements the
 * common core: patching, groups, presets, cuelists with crossfades,
 * effects (place, time, curve, colors, mix), grand master and a
 * programmer. Tracking is modelled as `none` (untracked) at the blend
 * level: a cuelist has the attributes its cue has a value for, and a Go
 * crossfades to them from what the cuelist had; the others it gives back
 * to what is under it. Tracked/call semantics (§BK 6.2) are deferred:
 * there an attribute the cue leaves out would stay, and only -1 release it.
 * 16-bit fine channels are supported; 24-bit is not, yet.
 */

#include "dag/dmxe.h"

#ifdef __cplusplus
extern "C" {
#endif

/* ── Ids & sizes ───────────────────────────────────────────────────────
   Object `id`s are operator-assigned, 1-based numbers (DMX convention).
   Internally they map to dense array indices; dmx_show_*_find() does the
   lookup. DMX_ID_NONE (0) is the invalid sentinel. */

typedef uint32_t dmx_id_t;
#define DMX_ID_NONE ((dmx_id_t)0)

/* Engine sizing hints (arena/cuelist caps). */
#define DMX_SHOW_MAX_CUELISTS  (DMXE_MAX_CLISTS)  /* 32: one slot is reserved for the programmer */

/* DMX universe capacity: the model, the compiled engine's wire buffers,
   and the server's /wire enumeration all agree on this bound. The OSC
   Query metadata (osc_query.c) and the leaf write validation (osc_leaf.c)
   reference the SAME constant — one source of truth. */
#define DMX_MAX_UNIVERSES      16

/* Largest fixture set a group selection can span (dense index cap). */
#define DMX_SHOW_MAX_FIXTURES  2048

/* ── Enums ───────────────────────────────────────────────────────────── */

/* Blend priority of a ChannelType (§BK 3.4). GrandMA3 "HTP/LTP";
   ChamSys "LTP/HTP". */
typedef enum {
    DMX_BLEND_LTP  = 0,   /* latest takes precedence (positions, colors) */
    DMX_BLEND_HTP  = 1,   /* highest takes precedence  (intensities)       */
    DMX_BLEND_MIN  = 2,   /* minimum                                       */
    DMX_BLEND_MULT = 3    /* multiply                                       */
} dmx_blend_t;

/* DMX resolution of a fixture-type channel slot. */
typedef enum {
    DMX_RES_8BIT  = 0,
    DMX_RES_16BIT = 1
} dmx_res_t;

/* Cuelist playback mode (§BK 6.2). GrandMA3 sequence modes;
   ChamSys cue/chase/sFX. */
typedef enum {
    DMX_CL_NORMAL   = 0,   /* theatrical cue list */
    DMX_CL_CHASER   = 1,   /* stepped chase (loops) */
    DMX_CL_SOLO     = 2,   /* mutually exclusive within a solo pool */
    DMX_CL_OVERRIDE = 3    /* highest-priority override */
} dmx_cl_mode_t;

/* Tracking semantics (§BK 6.2). v0 blend implements DMX_TRACK_NONE only. */
typedef enum {
    DMX_TRACK_NONE     = 0,
    DMX_TRACK_CUELIST  = 1,
    DMX_TRACK_CALL     = 2
} dmx_track_t;

/* What an effect row does with a channel (c = the level it has for it now, 0..1;
   at effect size 0 every mode leaves the channel alone). ABSOLUTE and ATTRACTED set a
   level, so the programmer replaces it; RELATIVE and SCALE change the level
   that is there, the programmer's too. */
typedef enum {
    DMX_EFF_RELATIVE  = 0,   /* value + (c - origin) * size                    */
    DMX_EFF_ABSOLUTE  = 1,   /* origin + (c - origin) * size                   */
    DMX_EFF_ATTRACTED = 2,   /* from the value to c, by size                   */
    DMX_EFF_SCALE     = 3    /* value * c, by size: a dimmer for colors       */
} dmx_eff_mode_t;

/* Which way an effect row runs through time. */
typedef enum {
    DMX_EFF_FORWARD  = 0,
    DMX_EFF_BACKWARD = 1,
    DMX_EFF_BOUNCE   = 2,   /* there and back in one cycle */
    DMX_EFF_STILL    = 3    /* not at all: where its phase is */
} dmx_eff_dir_t;

/* What the channel of an effect row takes of a color. */
typedef enum {
    DMX_EFF_NO_COLOR = 0,   /* its level is the curve itself */
    DMX_EFF_RED      = 1,
    DMX_EFF_GREEN    = 2,
    DMX_EFF_BLUE     = 3,
    DMX_EFF_WHITE    = 4,   /* the least of the three */
    DMX_EFF_LEVEL    = 5    /* the most of the three */
} dmx_eff_color_t;

/* Preset scope (§BK 5.2). Affects how a preset applies across fixtures. */
typedef enum {
    DMX_PRESET_SUBFIXTURE    = 0,   /* exact recorded subfixtures only    */
    DMX_PRESET_FIXTURE_TYPE  = 1,   /* same fixture type as a recorded one */
    DMX_PRESET_SAME_CHANNELS = 2    /* any subfixture with these channel types */
} dmx_preset_scope_t;

/* Selection target for a group line / cue command. */
typedef enum {
    DMX_SEL_FIXTURE = 0,
    DMX_SEL_GROUP   = 1
} dmx_sel_target_t;

/* ── Show object ─────────────────────────────────────────────────────── */

typedef struct dmx_show_s dmx_show_t;

/* An engine holds a compiled dmxe_engine_t plus the integer handles the
   live-control functions write to. Obtained from dmx_show_compile();
   destroyed by dmx_show_destroy(). */
typedef struct dmx_show_engine_s dmx_show_engine_t;

/* ── Lifecycle ───────────────────────────────────────────────────────── */

dmx_show_t       *dmx_show_create(void);
void              dmx_show_destroy(dmx_show_t *s);
const char       *dmx_show_error(const dmx_show_t *s);   /* NULL when ok */
void              dmx_show_clear_error(dmx_show_t *s);   /* clear after a successful op */

/* ── Universes ─────────────────────────────────────────────────────────
   Universes are the DMX output ports (1-based).  They have a name for
   console display; the default is "Universe {n}".  Names live in the
   show model (reset by /demo), but do not affect engine compilation. */
const char *dmx_show_universe_name(const dmx_show_t *s, uint32_t universe);
void        dmx_show_universe_set_name(dmx_show_t *s, uint32_t universe,
                                       const char *name);

/* ── DMX output interfaces ────────────────────────────────────────────
   An interface transmits one engine universe's wire buffer to a network
   protocol stream (Art-Net v1). Configuration storage like universe
   names: no engine-compile impact, lives in the show model (persisted,
   reset by /demo). `host` is a dotted IPv4 destination (broadcast
   "2.255.255.255" for Art-Net); `net`/`subnet`/`art_uni` are the
   Art-Net address; `universe` is the SOURCE engine universe (1-based,
   1..DMX_MAX_UNIVERSES). Returns the dense index or DMX_ID_NONE. */
dmx_id_t dmx_show_interface_add(dmx_show_t *s, dmx_id_t id, const char *name,
                                 const char *protocol, const char *host,
                                 uint16_t dst_port, int net, int subnet,
                                 int art_uni, int universe);

/* ── Channel families & channel types ──────────────────────────────────
   A ChannelFamily ("Color", "Position", "Dimmers") owns a set of
   ChannelTypes. ChannelTypes carry only identity + blend + grand-master
   reactivity (§BK 4.2); range/resolution live per fixture type. Returns
   the dense index or DMX_ID_NONE. */

dmx_id_t dmx_show_add_family(dmx_show_t *s, dmx_id_t id, const char *name,
                             dmx_blend_t default_blend, int react_gm);

dmx_id_t dmx_show_add_channel_type(dmx_show_t *s, dmx_id_t id,
                                   dmx_id_t family_id, const char *name,
                                   dmx_blend_t blend, int react_gm,
                                   float default_value);

/* ── Fixture types ──────────────────────────────────────────────────────
   FixtureType (= MA3 "fixture type" / ChamSys "personality") lists the
   real DMX channel slots. Channels are 1-based dmxChannel offsets within
   the fixture footprint; resolution controls 8/16-bit slot width. */

dmx_id_t dmx_show_add_fixture_type(dmx_show_t *s, dmx_id_t id, const char *name);

/* Append a channel slot to fixture type `ft_id`: drives `channel_type_id`
   in subfixture `sub_id` (0 = whole-fixture/main body, ≥1 = a cell), at
   DMX offset `dmx_channel` (1-based within the footprint). */
int dmx_show_ft_add_channel(dmx_show_t *s, dmx_id_t ft_id, dmx_id_t channel_type_id,
                            int sub_id, int dmx_channel, dmx_res_t res,
                            int invert, int killed_by_swop, float default_value);

/* ── Fixtures (patched instances) ──────────────────────────────────────
   A Fixture (MA3 "channel" / ChamSys "fixture") is one physical light:
   a fixtureType patched at `universe` (1-based) : `address` (1-based, 1..512)
   on its interface. §BK 4.4 / 4.6. */

dmx_id_t dmx_show_add_fixture(dmx_show_t *s, dmx_id_t id, const char *name,
                              dmx_id_t ft_id, int universe, int address);

/* ── Groups (stored selections) ────────────────────────────────────────
   A Group is an ordered list of selection lines (§BK 5.1). Each line adds
   ("+") or removes ("-") a fixture range / group range to the running
   selection, a range from its first end to its other one (8 thru 1 counts
   down). The order is what effects run along.
   Resolved at compile time. v0 supports fixtures, groups and thru ranges
   (no pattern/bbw/layout filters — those are additive on top later). */

dmx_id_t dmx_show_add_group(dmx_show_t *s, dmx_id_t id, const char *name);

/* Append a selection line to group `group_id`. */
int dmx_show_group_add_line(dmx_show_t *s, dmx_id_t group_id,
                            int plus,                   /* 1 = add, 0 = remove */
                            dmx_sel_target_t target,   /* fixture or group ids */
                            dmx_id_t from, int thru, dmx_id_t to);

/* Make the line added last select only parts of its fixtures: the subfixtures
   from `sub_from` to `sub_to` (8 to 1 counts down; `sub_to` 0: only sub_from;
   `sub_from` 0: the whole fixtures), and of what it names then only each
   `every`-th from the first on: of the parts of each fixture where it names
   parts, else of the fixtures. */
int dmx_show_group_line_parts(dmx_show_t *s, dmx_id_t group_id, int sub_from, int sub_to, int every);

/* Resolve `group_id` to the parts it selects, in its order, using the SAME
   semantics dmx_show_compile() applies: lines in order, a range by id whether
   or not its ends exist, groups of groups at any depth (a group that leads back
   to itself adds nothing there). A part is a fixture id and a subfixture; a
   whole fixture is all its subfixtures (0 where it has no channels). Writes at
   most `cap` pairs to `out` and returns how many. UI clients (the operator
   console's group expansion) call this instead of re-deriving selection rules
   in JS. */
int dmx_show_group_parts(const dmx_show_t *s, dmx_id_t group_id, dmx_id_t *out, int cap);

/* ── Presets (stored channel values = MA3 Preset / ChamSys Palette) ───
   §BK 5.2. A preset is a named set of (subfixture → channelType → value)
   tuples, applied by a cue or programmer with a scope rule. The library
   is referenced by id from cue/programmer values. v0 stores exact
   per-subfixture values (DMX_PRESET_SUBFIXTURE); the broader scopes are
   carried as metadata for a future apply-time resolver. */

dmx_id_t dmx_show_add_preset(dmx_show_t *s, dmx_id_t id, const char *name,
                             dmx_preset_scope_t scope);

int dmx_show_preset_add_value(dmx_show_t *s, dmx_id_t preset_id,
                              dmx_id_t fixture_id, int sub_id,
                              dmx_id_t channel_type_id, float value);

/* ── Cuelists & cues (MA3 Sequence / ChamSys cue list) ─────────────────
   A cuelist is an ordered set of cues with a playback mode, tracking
   style and master fader. §BK 6.2. v0 compiles one crossfade per cuelist
   that goes from the current live value to the loaded cue's target. */

dmx_id_t dmx_show_add_cuelist(dmx_show_t *s, dmx_id_t id, const char *name,
                              dmx_cl_mode_t mode, dmx_track_t tracking,
                              float fade_sec, float off_fade_sec);

/* Add a cue to cuelist `cl_id`. `cue_id` is the operator's fractional
   cue number (1, 1.5, 2 ...); cues are kept ordered by it. */
dmx_id_t dmx_show_cuelist_add_cue(dmx_show_t *s, dmx_id_t cl_id,
                                  float cue_id, const char *name,
                                  float fade_sec, float delay_sec,
                                  float auto_follow_sec);

/* Set a cue entry: fixture `fixture_id` subfixture `sub_id` channel
   `channel_type_id` takes `value` (0..1; pass <0 to mark "transparent"/
   release — the cue leaves that attribute alone). Caller may also pass a
   `preset_id` (≥1) to expand a preset of the same scope. */
int dmx_show_cue_set(dmx_show_t *s, dmx_id_t cl_id, float cue_id,
                     dmx_id_t fixture_id, int sub_id,
                     dmx_id_t channel_type_id, float value);

/* An effect that runs while the cue is the current one, at `level` 0..1. A take
   fades in the effects its cue names, over the fade of the cue, and fades out
   those that only the cue before it named; an off fades them all out. An effect
   that no current cue names is the operator's (dmx_show_effect_level). Naming
   an effect again sets its level. */
typedef struct { dmx_id_t effect_id; float level; } dmx_cue_effect_t;
int dmx_show_cue_add_effect(dmx_show_t *s, dmx_id_t cl_id, float cue_id,
                            dmx_id_t effect_id, float level);

/* ── Effects (MA3 Effect / ChamSys Shape) ──────────────────────────────
   An effect moves channels in a cycle: `speed_hz` cycles per second, or one per
   beat of the show's tempo. Each of its rows moves one channel type of the lights
   of a group, in five steps that are all there is to any effect:

     place   where each light is in the pattern, 0..1
     time    how far the pattern has come, and which way it runs
     curve   the level that it has there, 0..1
     colors  instead of that level, what the channel takes of a color: of the
             one that the level is at in the colors of the effect
     mix     what the level does to the channel

   A light is a part of a fixture (dmx_show_group_parts). A row counts all lights
   in its group that rows of the effect on that group move, in the group's order,
   so that rows for different channels run together; those that take a color and
   those that do not count for themselves. Part 0 takes no color where other parts
   of its fixture do: it is then the whole fixture's. */
typedef struct {
    dmx_id_t group_id;          /* 0: the lights of the effect's areas */
    dmx_id_t channel_type;
    /* place: the lights in blocks, those mixed up, in parts of which every second
       one is mirrored, and in each the first `repeat` over and over */
    float    offset;            /* spread: how much of the cycle the lights are apart, the last from the first */
    int      buddying, wings;   /* lights in a block, parts: >= 1 */
    int      repeat;            /* 0: the pattern goes once over them */
    int      shuffle;
    int      whole;             /* a place for each fixture, not for each light */
    /* time */
    float    rate;              /* cycles of the row per cycle of the effect */
    float    phase;             /* where in its cycle the row starts, 0..1 */
    dmx_eff_dir_t direction;
    float    swing;             /* the first half of the curve in this share of the cycle, 0 = off */
    /* curve */
    uint8_t  curve_id;          /* DMXE_CURVE_* */
    float    width;             /* square_pwm: the share it is on, 0..1 */
    float    seed;              /* random and noise, 0..1 */
    /* colors */
    dmx_eff_color_t color;
    /* mix */
    dmx_eff_mode_t mode;
    float    size;              /* 0..1 */
    float    origin;            /* RELATIVE, ABSOLUTE: the level that stays put */
} dmx_effect_row_t;

dmx_id_t dmx_show_add_effect(dmx_show_t *s, dmx_id_t id, const char *name,
                             float speed_hz, int tempo, float level);
int dmx_show_effect_add_row(dmx_show_t *s, dmx_id_t eff_id, const dmx_effect_row_t *row);

/* The most colors of an effect: as many cells of a picture as a sampler of ext/gst reads. */
#define DMX_COLORS_MAX 4096
/* The most tones that it finds in one area. */
#define DMX_TONES_MAX 16
/* The colors of an effect, for its rows that take one: a curve at 0 is at the first of
   them, at 1 at the last, and goes over them in `steps` (dmxe_steps_t). They are the
   `count` at `rgb`, 3 bytes each, or with `framed` those of the last frame since the
   effect started (dmx_show_effect_frame). Channels stay as they are while there are none.
   In a frame every area has colors of its own: `tones` of 4 bytes, the last being the
   share that its picture has of the color, or with 0 tones 3 bytes for each of its cells.
   The level of a byte is (byte / 255) ^ gamma. */
int dmx_show_effect_set_colors(dmx_show_t *s, dmx_id_t eff_id, const uint8_t *rgb, int count,
                               int framed, int tones, int steps, float gamma);
/* One more area of an effect: a fixture or a group (`target`: DMX_SEL_*) whose lights the
   rows without a group move, with the colors that a frame has for this area, or all where
   they come in no frames. Its cells are the next columns x rows of the frame; 0 columns,
   or rows, are as many as it takes to give each place in the pattern one. `reverse` counts
   its lights from the last. What several areas name is of the last one. */
int dmx_show_effect_add_area(dmx_show_t *s, dmx_id_t eff_id, int target, dmx_id_t id,
                             int columns, int rows, int reverse);

/* ── Programmer ────────────────────────────────────────────────────────
   The live programmer (§BK 8.5 / 7.8) is the always-on input path. In
   the compiled graph it is a coverage mask + value buffer applied as a
   topmost LTP override after effects and before grand master, so
   programmer values snap in above every cuelist/effect and are
   live-controllable without recompiling. dmx_show_programmer_set()
   expands `preset_id` if ≥1.  After any mutation call
   dmx_show_apply_programmer() on the running engine (the server and
   the wasm mirror both do) so the DMX output follows instantly. */
int dmx_show_programmer_set(dmx_show_t *s, dmx_id_t fixture_id, int sub_id,
                            dmx_id_t channel_type_id, float value,
                            dmx_id_t preset_id);
/* Whether the programmer holds a value for the channel. */
int dmx_show_programmer_has(const dmx_show_t *s, dmx_id_t fixture_id, int sub_id,
                            dmx_id_t channel_type_id);
/* Make room for `more` new channels, so setting that many cannot fail: 0, or -1
   (the cap, or no memory) with nothing changed. */
int dmx_show_programmer_reserve(dmx_show_t *s, int more);
void dmx_show_programmer_clear(dmx_show_t *s);
void dmx_show_programmer_release(dmx_show_t *s, dmx_id_t fixture_id, int sub_id,
                                 dmx_id_t channel_type_id);
void dmx_show_apply_programmer(dmx_show_engine_t *se);

/* ── Compile & run ──────────────────────────────────────────────────────
   dmx_show_compile() builds a fresh dmxe_engine_t from the show and
   returns a dmx_show_engine_t holding it plus the live-control handles.
   Returns NULL on a compile error (dmx_show_error()). The graph:
   per attribute a "values" vector (base → cuelist crossfades → grand
   master) is composited each tick and quantized into per-universe wire
   buffers; effect rows add their modulation on top via gather/scatter.
   dmx_show_engine_destroy() frees the engine. */

dmx_show_engine_t *dmx_show_compile(const dmx_show_t *s);
void               dmx_show_engine_destroy(dmx_show_engine_t *se);
const char        *dmx_show_engine_error(const dmx_show_engine_t *se);

/* Arena telemetry (floats). `estimate` is the sizing formula compile
   used; when `capacity` exceeds it an alloc passed the estimate and the
   engine grew — the formula in dmx_show_compile drifted and should be
   corrected (todo/24). used <= capacity always. */
uint32_t           dmx_show_arena_estimate(const dmx_show_engine_t *se);
uint32_t           dmx_show_arena_used(const dmx_show_engine_t *se);
uint32_t           dmx_show_arena_capacity(const dmx_show_engine_t *se);

void dmx_show_tick(dmx_show_engine_t *se, uint64_t delta_us);

/* After a tick, drain auto-follow advances produced inside the engine.
 * Each entry is a cuelist whose active cue changed (the new cue id is in
 * out_cues[i]). The server pushes these as /cuelists/{id}/current state
 * leaves so clients stay in sync without replaying impulses.
 * Returns the number of events written (≤ max). Clears the queue. */
int dmx_show_drain_follow(dmx_show_engine_t *se, dmx_id_t *out_ids,
                          float *out_cues, int max);

/* Copy one universe (1-based `universe`) out of the wire buffer into a
 * 512-byte DMX array. Returns 0 on success, -1 if that universe has no
 * patched fixture. The bytes are post-quantize — ready for ArtNet/sACN. */
int dmx_show_wire_u8(const dmx_show_engine_t *se, int universe,
                     uint8_t *out512);

/* Introspection. */
uint32_t dmx_show_num_universes(const dmx_show_engine_t *se);
uint64_t dmx_show_time_us(const dmx_show_engine_t *se);
uint32_t dmx_show_program_len(const dmx_show_engine_t *se);

/* Live engine readback (protocol layer).  Returns 0 on ok.  `current_cue`
   is the active cue id (0 = none), `level` the cuelist master (0..1). */
int   dmx_show_engine_cuelist(const dmx_show_engine_t *se, dmx_id_t cl_id,
                              float *current_cue, float *level);
/* The i-th effect of the engine and where it is: `cycles` run since it started,
   at `speed` cycles per second. `cut` is another number when the areas that the
   engine cuts itself (0 columns or rows) have other cells, 0 without such areas.
   0, or -1 when there are no more. */
typedef struct { dmx_id_t id; int running; float speed; double cycles; uint32_t cut; } dmx_effect_run_t;
int   dmx_show_effect_run(const dmx_show_engine_t *se, int i, dmx_effect_run_t *out);
/* How many colors of a frame area k of an effect takes, or -1. */
int   dmx_show_effect_cells(const dmx_show_engine_t *se, dmx_id_t eff_id, int k);
/* A row for drawing: `points` levels over one cycle of its curve into `form`,
   and the phase (0..1) of each channel it moves into `phases` (up to `cap`).
   Returns how many channels it moves, -1 for an unknown row. */
int   dmx_show_effect_row_look(const dmx_show_engine_t *se, dmx_id_t eff_id, int row,
                               float *form, int points, float *phases, int cap);

/* Serialize the whole show into JSON for the operator console is a
   SERVER concern — these live in c/server/show_json.c, not in the
   model (see show_json.h). */

/* Snap a cuelist to a cue with a ~0 crossfade (target reached next tick).
   Mirror clients use it to adopt the server's live state without lag. */
void dmx_show_cuelist_snap(dmx_show_engine_t *se, dmx_id_t cl_id, float cue_id);

/* ── live-state preservation across recompiles ────────────────────────
   The compiled engine owns the live playback state (engine clock,
   grand master, group masters, active cue + fade progress, cuelist
   levels, effect sizes, cycles and colors). A recompile builds a fresh engine, so the
   server captures the runtime state before compiling and re-applies it
   afterwards — otherwise a model edit would reset the running show.
   The programmer lives in the show model and survives compile on its
   own. The snap layout is in dmx_show_internal.h (shared with the
   server layer, incl. the /runtime JSON writer). */
typedef struct dmx_show_runtime_snap dmx_show_runtime_snap_t;
dmx_show_runtime_snap_t *dmx_show_runtime_capture(const dmx_show_engine_t *se);
void dmx_show_runtime_restore(dmx_show_engine_t *se,
                              const dmx_show_runtime_snap_t *snap);
void dmx_show_runtime_snap_free(dmx_show_runtime_snap_t *snap);

/* ── Live controls ───────────────────────────────────────────────────── */

void dmx_show_grand_master(dmx_show_engine_t *se, float level);   /* 0..1 */
void dmx_show_group_master(dmx_show_engine_t *se, dmx_id_t group_id, float level); /* 0..1 per-group fader */

/* Crossfades of cuelist `cl_id`, from what it has at the moment, while what
 * is under it stays live. `goto` takes a cue over the fade of the cue, `go`
 * the current one again (the first when it is off) over the fade of the
 * cuelist. `off` gives all its attributes back over the off fade; from then
 * on it changes nothing. `level` is how much of it there is: LTP mixes that
 * far from what is under it to its value, HTP scales the value. */
void dmx_show_cuelist_go(dmx_show_engine_t *se, dmx_id_t cl_id);
void dmx_show_cuelist_goto(dmx_show_engine_t *se, dmx_id_t cl_id, float cue_id);
void dmx_show_cuelist_off(dmx_show_engine_t *se, dmx_id_t cl_id);
void dmx_show_cuelist_back(dmx_show_engine_t *se, dmx_id_t cl_id);
void dmx_show_cuelist_level(dmx_show_engine_t *se, dmx_id_t cl_id, float level);

/* How much of the effect there is (live, no recompile): 0 stops it, and a
   stopped effect starts from the beginning. At once, except when a cue is
   already fading it to that very level. While a current cue names the effect,
   the level of that cuelist dims it too. */
void dmx_show_effect_level(dmx_show_engine_t *se, dmx_id_t eff_id, float level);
/* The level a cue has set effect number `i` (0..) to since the last call: 1 and
   the level, or 0. -1 past the last effect. */
int dmx_show_effect_taken(dmx_show_engine_t *se, int i, dmx_id_t *id, float *level);
/* Put a running effect `cycles` from its start: where another engine has it. */
void dmx_show_effect_seek(dmx_show_engine_t *se, dmx_id_t eff_id, double cycles);
/* The next frame of an effect's colors (dmx_show_effect_set_colors), `len` bytes: of its
   areas one after another, or any number of colors when it has none. -1 when it is not
   taken: the effect does not run or takes no frames, or the frame is for other areas than
   it has. The last frame stays until the next. */
int dmx_show_effect_frame(dmx_show_engine_t *se, dmx_id_t eff_id, const uint8_t *colors, uint32_t len);
/* Take over an effect from the (mutated) show, as far as that needs no recompile: its
   speed, tempo and what its fields follow (dmx_show_effect_follow), its colors and how its
   areas are cut and turned, and of its rows what dmx_show_row_live says. */
void dmx_show_apply_effect(dmx_show_engine_t *se, dmx_id_t eff_id);
void dmx_show_apply_effects(dmx_show_engine_t *se);   /* of all of them */
/* Whether a row that was one thing can be the other without a recompile: all but its group,
   its channel type, whether it takes a color, and a mode that changes the level there is
   instead of setting one. */
int dmx_show_row_live(const dmx_effect_row_t *was, const dmx_effect_row_t *now);

/* Cuelist default fade / off-fade (live, no recompile): read at the next
   GO / off to set the crossfade duration. */
void dmx_show_cuelist_set_fade    (dmx_show_engine_t *se, dmx_id_t cl_id, float fade_sec);
void dmx_show_cuelist_set_off_fade(dmx_show_engine_t *se, dmx_id_t cl_id, float off_fade_sec);

/* Refill a cuelist's live crossfade target from the (mutated) model when
   `cue_id` is the cuelist's active cue — editing cue values reaches the
   running output without a recompile. No-op if that cue isn't live. */
void dmx_show_refresh_cue_target(dmx_show_engine_t *se, dmx_id_t cl_id, float cue_id);
/* The same for the effects of a cue, at once: `was` is what it named before. */
void dmx_show_refresh_cue_effects(dmx_show_engine_t *se, dmx_id_t cl_id, float cue_id,
                                  const dmx_cue_effect_t *was, int n_was);

/* Channel-type default value (live, no recompile). Rewrites the per-attr
   home value in the engine's base arena buffer + refreshes cuelist targets
   and the programmer buffer that fall back to it. Matches a recompile. */
void dmx_show_set_channel_type_default(dmx_show_engine_t *se, dmx_id_t ct_id,
                                       float value);
/* Fixture-type channel-slot default value (live, no recompile) — same
   base-arena home value, applied to every fixture of that type. */
void dmx_show_set_ft_channel_default(dmx_show_engine_t *se, dmx_id_t ft_id,
                                     int slot, float value);

/* ── Structural edits for the protocol layer (PUT/DELETE semantics) ──
   Creates go through the dmx_show_add_* builders above.  Updates mutate
   existing objects in place (the protocol layer writes fields directly
   via dmx_show_internal.h).  Deletes compact the arrays.  All return 0
   on ok, -1 on error (dmx_show_error()). */
int dmx_show_delete_family(dmx_show_t *s, dmx_id_t id);
int dmx_show_delete_channel_type(dmx_show_t *s, dmx_id_t id);
int dmx_show_delete_fixture_type(dmx_show_t *s, dmx_id_t id);
int dmx_show_delete_fixture(dmx_show_t *s, dmx_id_t id);
int dmx_show_delete_group(dmx_show_t *s, dmx_id_t id);
int dmx_show_delete_preset(dmx_show_t *s, dmx_id_t id);
int dmx_show_delete_cuelist(dmx_show_t *s, dmx_id_t id);
int dmx_show_delete_effect(dmx_show_t *s, dmx_id_t id);
int dmx_show_delete_interface(dmx_show_t *s, dmx_id_t id);

/* The tempo of the show, 0..1000 beats per minute (120 at first): an effect with
   `tempo` runs a cycle per beat. 0 holds them. */
void dmx_show_set_bpm(dmx_show_t *s, float bpm);

/* A field of an effect follows another value: `value` stands in for the show's,
   clamped to the field's range, until NAN gives it back. The fields are those
   that need no compile, called as in the record: speedHz of the effect; size,
   curveOrigin, rate, phase, offset, swing, seed and width of its rows on
   `group_id` (0: on its areas) and `channel_type`, or of every row (both 0),
   which a row's own value overrides. It is kept apart from the effect, so an edit of it, or an
   effect that comes later, changes nothing. 1 changed, 0 not, -1 no such field
   or no room. The engine shows it after dmx_show_apply_effect. */
int dmx_show_effect_follow(dmx_show_t *s, dmx_id_t eff_id, const char *field,
                           dmx_id_t group_id, dmx_id_t channel_type, float value);

int dmx_show_ft_del_channel(dmx_show_t *s, dmx_id_t ft_id, int slot);
int dmx_show_ft_del_gobo(dmx_show_t *s, dmx_id_t ft_id, int slot);
int dmx_show_ft_set_image(dmx_show_t *s, dmx_id_t ft_id, const char *url);
int dmx_show_ft_add_gobo(dmx_show_t *s, dmx_id_t ft_id,
                         const char *name, const char *image);
int dmx_show_group_del_line(dmx_show_t *s, dmx_id_t group_id, int line);
int dmx_show_effect_del_row(dmx_show_t *s, dmx_id_t eff_id, int row);
int dmx_show_cue_delete(dmx_show_t *s, dmx_id_t cl_id, float cue_id);
int dmx_show_cue_del_entry(dmx_show_t *s, dmx_id_t cl_id, float cue_id,
                           dmx_id_t fixture_id, int sub_id, dmx_id_t channel_type_id);
int dmx_show_preset_del_value(dmx_show_t *s, dmx_id_t preset_id,
                              dmx_id_t fixture_id, int sub_id, dmx_id_t channel_type_id);

#ifdef __cplusplus
}
#endif

#endif /* DMX_SHOW_H */
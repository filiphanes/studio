#ifndef DMX_SHOW_INTERNAL_H
#define DMX_SHOW_INTERNAL_H

/*
 * dmx_show_internal.h — concrete show storage layouts, shared between
 * dmx_show.c (the implementation) and the server protocol layer
 * (osc_proto.c, which reads/writes the model directly).  Not part of the
 * public dmx_show.h surface.
 */

#include "dmx_show.h"
#include <stddef.h>
#include <stdint.h>

/* ── caps ──────────────────────────────────────────────────────────────
   The most of each a show may hold. Storage is not reserved up front: every
   list below that has a capacity field (cap_*) grows as it fills (doubling,
   never past its cap), so a show takes memory in proportion to what it has —
   the same code runs a small ESP32 node and a large desktop show. */
#define CAP_CHANNELS      (DMX_MAX_UNIVERSES * 512)  /* every channel of a full show: what a cue or the programmer may hold */
#define CAP_FAMILIES       32
#define CAP_CHTYPES       256
#define CAP_FT            128
#define CAP_FT_CH         128   /* per fixture type: 18×RGBWAUV bar = 108 */
#define CAP_FT_GOBO        32   /* per fixture type: gobo/wheel slots (media refs) */
#define MEDIA_NAME_CAP     96   /* media URL/name leaf capacity (an artwork URL under /files/dmx/media/) */
#define CAP_FIXTURES      DMX_SHOW_MAX_FIXTURES
#define CAP_GROUPS         256
#define CAP_GROUP_LINES    64
#define CAP_PRESETS        256
#define CAP_PRESET_VALS    512
#define CAP_CUELISTS        31   /* +1 reserved programmer slot = 32 */
#define CAP_CUES_PER_CL    256
#define CAP_CUE_ENTRIES    CAP_CHANNELS
#define CAP_EFFECTS          64
#define CAP_EFF_ROWS        256
#define CAP_EFF_AREAS      CAP_FIXTURES
#define CAP_PROG           CAP_CHANNELS
#define CAP_FOLLOWS        256   /* fields of effects that follow another value */
#define CAP_UNI             DMX_MAX_UNIVERSES  /* universe names, indexed by universe-1 */
#define CAP_IFACES          32                 /* DMX output interfaces (ArtNet ports) */
#define CAP_ERR             160

/* DMX cuelist id reserved for the programmer (always highest priority). */
#define PROG_CL_ID  ((uint32_t)(DMXE_MAX_CLISTS - 1))

/* ── show storage structs ──────────────────────────────────────────── */

typedef struct {
    dmx_id_t id;
    char name[64];
    dmx_blend_t default_blend;
    int react_gm;
} fam_t;

typedef struct {
    dmx_id_t id;
    dmx_id_t family;
    char name[64];
    dmx_blend_t blend;
    int react_gm;
    float default_value;
} chtype_t;

typedef struct {
    dmx_id_t channel_type;
    int sub_id;
    int dmx_channel;
    dmx_res_t res;
    int invert;
    int killed_by_swop;
    float default_value;
} ft_chan_t;

/* A gobo/wheel slot of a fixture type: display metadata only (name + a
 * media URL — uploaded artwork or extracted from a .gdtf package by
 * ext/dmx-files). The engine never reads it (a longer URL is cut here; the
 * stored record keeps it whole);
 * like universe names it rides the manifest, not the compiled graph. */
typedef struct {
    char name[64];
    char image[MEDIA_NAME_CAP];
} ft_gobo_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    char image[MEDIA_NAME_CAP];     /* fixture-type thumbnail/photo URL */
    ft_chan_t *chans;
    int n_chans, cap_chans;
    ft_gobo_t *gobos;
    int n_gobos, cap_gobos;
} ft_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    dmx_id_t ft_id;
    int universe;
    int address;
} fixture_t;

typedef struct {
    int plus;                   /* 1 add, 0 remove */
    dmx_sel_target_t target;
    dmx_id_t from;
    int thru;
    dmx_id_t to;
    int sub_from, sub_to;       /* its parts, 0: all of the fixture; to 0: only `from` */
    int every;                  /* each nth of them, 1: all */
} group_line_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    group_line_t *lines;
    int n_lines, cap_lines;
} group_t;

/* One channel's value, of a preset, a cue or the programmer. A list of them
   is sorted by (fixture, sub, channel type) and names a channel once, so a
   value is found by bisection however many there are. */
typedef struct {
    dmx_id_t fixture_id;
    int sub_id;
    dmx_id_t channel_type;
    float value;
} chan_val_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    dmx_preset_scope_t scope;
    chan_val_t *vals;
    int n_vals, cap_vals;
} preset_t;

typedef struct {
    float cue_id;
    char name[64];
    float fade_sec;
    float delay_sec;
    float auto_follow_sec;
    float tc_time_sec;      /* absolute timecode fire time (s); 0 = derive
                               from the previous cue's timings (todo/04) */
    chan_val_t *entries;
    int n_entries, cap_entries;
    dmx_cue_effect_t *fx;   /* the effects that run in it */
    int n_fx, cap_fx;
} cue_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    dmx_cl_mode_t mode;
    dmx_track_t tracking;
    float fade_sec;
    float off_fade_sec;
    /* Timecode arming (todo/04). Metadata only — the compiled engine
       never reads these; the server's scheduler does, each tick. */
    int   tc_enabled;       /* fire cues from the timecode clock          */
    float tc_offset_sec;    /* shift every cue time by this many seconds  */
    cue_t *cues;
    int n_cues, cap_cues;
} cuelist_t;

/* A part of the picture that the colors of an effect come from, and the lights that show it (dmx_show_effect_add_area). */
typedef struct {
    int target;                 /* DMX_SEL_* */
    dmx_id_t id;
    int columns, rows;          /* 0: as many as it takes */
    int reverse;                /* the last cell on the first light */
} effect_area_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    float speed_hz;             /* cycles per second, its own speed */
    int tempo;                  /* instead a cycle per beat of the show's tempo */
    float level;                /* what it starts with in a new engine */
    dmx_effect_row_t *rows;
    int n_rows, cap_rows;
    uint8_t *colors;            /* RGB each, for the rows that take one (dmx_show_effect_set_colors) */
    int n_colors, cap_colors;
    int framed;                 /* they come in frames instead */
    int tones;                  /* of a frame: so many of every area, with their shares; 0 = one per cell */
    int steps;                  /* DMXE_COLORS_* */
    float gamma;                /* level = byte ^ gamma */
    effect_area_t *areas;
    int n_areas, cap_areas;
} effect_t;

/* A field of an effect that follows another value: while it is here, `value` stands in for the show's. */
typedef struct {
    dmx_id_t effect_id;
    dmx_id_t group_id, channel_type;    /* the row, 0 = every row */
    int      field;                     /* index into FOLLOW (dmx_show.c) */
    float    value;
} follow_t;

/* A DMX output interface: one physical network port transmitting the
 * compiled wire buffer of ONE engine universe as a protocol stream.
 * Configuration storage only — the engine never reads it (output-side
 * routing, like universe names); dmx_show_compile ignores it. The OSC
 * layer reads/writes the fields directly and the ArtNet transport
 * (c/artnet.c + server.c) parses `host`/`dst_ip` per frame. */
typedef struct {
    dmx_id_t id;
    char name[64];
    int enabled;            /* 1 = transmit frames for this interface      */
    char protocol[16];      /* "artnet" | "sacn" | "both"                */
    char host[46];          /* dotted IPv4 destination (broadcast default) */
    uint16_t dst_port;      /* Art-Net control+data port: 6454             */
    uint8_t  net;           /* Art-Net net      (0..127)                   */
    uint8_t  subnet;        /* Art-Net subnet   (0..15)                    */
    uint8_t  art_uni;       /* Art-Net universe (0..15)                    */
    uint8_t  universe;      /* source engine universe (1-based, 1..16)    */
} iface_t;

struct dmx_show_s {
    /* the small fixed lists */
    fam_t      families[CAP_FAMILIES];   int n_families;
    float bpm;                  /* the tempo; 0 holds the effects that follow it */
    iface_t    interfaces[CAP_IFACES];  int n_ifaces;
    /* the lists that grow as used (see "caps") */
    chtype_t     *chtypes;   int n_chtypes,  cap_chtypes;
    ft_t         *ftypes;    int n_ftypes,   cap_ftypes;
    fixture_t    *fixtures;  int n_fixtures, cap_fixtures;
    group_t      *groups;    int n_groups,   cap_groups;
    preset_t     *presets;   int n_presets,  cap_presets;
    cuelist_t    *cuelists;  int n_cuelists, cap_cuelists;
    effect_t     *effects;   int n_effects,  cap_effects;
    chan_val_t *prog;      int n_prog,     cap_prog;
    follow_t *follows;     int n_follows,  cap_follows;
    char uni_name[CAP_UNI][48];   /* universe names (universe <= 64), else default */
    char error[CAP_ERR];
};

/* ── growing lists ───────────────────────────────────────────────────
   Room for one more item at index n of a list (arr, cap): grown when full,
   doubling from a few items, never past `max`; new slots are zeroed, and a
   removal zeroes the slot it frees, so an item past n is always blank.
   rc: 0, -1 at the cap, -2 out of memory. */
int show_grow(void **arr, int *cap, int n, int max, size_t size);
#define SHOW_ROOM(rc, arr, cap, n, max) do {                                   \
        void *room_ = (arr);                                                   \
        (rc) = show_grow(&room_, &(cap), (n), (max), sizeof *(arr));           \
        (arr) = room_;                                                         \
    } while (0)

/* ── dense-index lookups (shared with the protocol layer) ──────────── */
int find_fam    (const dmx_show_t *s, dmx_id_t id);
int find_chtype (const dmx_show_t *s, dmx_id_t id);
int find_ft     (const dmx_show_t *s, dmx_id_t id);
int find_fix    (const dmx_show_t *s, dmx_id_t id);
int find_group  (const dmx_show_t *s, dmx_id_t id);
int find_preset (const dmx_show_t *s, dmx_id_t id);
int find_cuelist(const dmx_show_t *s, dmx_id_t id);
int find_effect (const dmx_show_t *s, dmx_id_t id);
int find_iface  (const dmx_show_t *s, dmx_id_t id);
int find_cue    (cuelist_t *cl, float cue_id);

/* ── runtime snapshot (shared with the server layer) ─────────────────
   The full live engine state the server needs across a recompile and
   to serve /runtime JSON: engine clock, grand master, wired group
   masters, per-cuelist active cue + level, per-effect level (and the
   fade a cue has it in) + cycles + its last frame of colors. Captured by
   dmx_show_runtime_capture(), restored by dmx_show_runtime_restore().
   The programmer lives in the show storage and survives on its own. */
typedef struct { dmx_id_t id; float cue; float level; } dmx_show_snap_cl_t;
typedef struct { int target; dmx_id_t id; uint32_t first, count; } dmx_show_snap_area_t;
typedef struct {
    dmx_id_t id; float level, to; double left_us, cycles; int taken;
    uint8_t *colors; uint32_t n_colors, size;       /* the last frame, `size` bytes a color */
    dmx_show_snap_area_t *areas; int n_areas;       /* and whose they are in it */
} dmx_show_snap_eff_t;
typedef struct { dmx_id_t group; float level; } dmx_show_snap_gm_t;
struct dmx_show_runtime_snap {
    uint64_t time_us;
    float    grand_master;
    int      n_cls;
    dmx_show_snap_cl_t  *cls;
    int      n_effs;
    dmx_show_snap_eff_t *effs;
    int      n_gms;
    dmx_show_snap_gm_t  *gms;
};

#endif /* DMX_SHOW_INTERNAL_H */

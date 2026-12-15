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
#define CAP_CUE_ENTRIES    512
#define CAP_EFFECTS          64
#define CAP_SPEEDMASTERS     16                /* global rate sources (todo/06) */
#define CAP_EFF_ROWS        256
#define CAP_EFF_SEL        2048
#define CAP_PROG            512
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
} group_line_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    group_line_t *lines;
    int n_lines, cap_lines;
} group_t;

typedef struct {
    dmx_id_t fixture_id;
    int sub_id;
    dmx_id_t channel_type;
    float value;
} preset_val_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    dmx_preset_scope_t scope;
    preset_val_t *vals;
    int n_vals, cap_vals;
} preset_t;

typedef struct {
    dmx_id_t fixture_id;
    int sub_id;
    dmx_id_t channel_type;
    float value;
} cue_entry_t;

typedef struct {
    float cue_id;
    char name[64];
    float fade_sec;
    float delay_sec;
    float auto_follow_sec;
    float tc_time_sec;      /* absolute timecode fire time (s); 0 = derive
                               from the previous cue's timings (todo/04) */
    cue_entry_t *entries;
    int n_entries, cap_entries;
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

typedef struct {
    dmx_id_t channel_type;
    uint8_t curve_id;
    float curve_origin;
    float rate_hz;
    float size;
    dmx_eff_mode_t mode;
    dmx_eff_dir_t  direction;
    float swing;                /* asymmetric attack 0..0.95 (0 = 50% duty) */
    float seed;                 /* random/noise form seed, 0..1 */
    float width;                /* square_pwm duty cycle 0..1, 0.5 = even */
    dmx_id_t master_id;         /* speedmaster binding, 0 = local rate_hz  */
    dmx_id_t group_id;          /* selection resolved at compile time */
    int buddying;
    int wings;
    float offset;
} eff_row_t;

typedef struct {
    dmx_id_t id;
    char name[64];
    float speed_hz;
    float size;
    eff_row_t *rows;
    int n_rows, cap_rows;
} effect_t;

/* A named global rate source (todo/06 speed masters). Effect rows bind
 * to one by id; a bound row's live LFO rate is bpm/60 (direction sign
 * still folded in by the compile), rewritten in place when the bpm leaf
 * changes — no recompile. Storage + live value only: like interfaces,
 * the engine core never reads this struct directly, it reads the row
 * param blocks that dmx_show_compile()/dmx_show_speedmaster_bpm() keep
 * up to date. */
typedef struct {
    dmx_id_t id;
    char name[48];
    float bpm;              /* beats per minute; 0 pauses bound rows     */
} speedmaster_t;

typedef struct {
    dmx_id_t fixture_id;
    int sub_id;
    dmx_id_t channel_type;
    float value;
} prog_entry_t;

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
    speedmaster_t speedmasters[CAP_SPEEDMASTERS]; int n_speedmasters;
    iface_t    interfaces[CAP_IFACES];  int n_ifaces;
    /* the lists that grow as used (see "caps") */
    chtype_t     *chtypes;   int n_chtypes,  cap_chtypes;
    ft_t         *ftypes;    int n_ftypes,   cap_ftypes;
    fixture_t    *fixtures;  int n_fixtures, cap_fixtures;
    group_t      *groups;    int n_groups,   cap_groups;
    preset_t     *presets;   int n_presets,  cap_presets;
    cuelist_t    *cuelists;  int n_cuelists, cap_cuelists;
    effect_t     *effects;   int n_effects,  cap_effects;
    prog_entry_t *prog;      int n_prog,     cap_prog;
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
int find_speedmaster(const dmx_show_t *s, dmx_id_t id);
int find_iface  (const dmx_show_t *s, dmx_id_t id);
int find_cue    (cuelist_t *cl, float cue_id);

/* ── runtime snapshot (shared with the server layer) ─────────────────
   The full live engine state the server needs across a recompile and
   to serve /runtime JSON: engine clock, grand master, wired group
   masters, per-cuelist active cue + level, per-effect size. Captured by
   dmx_show_runtime_capture(), restored by dmx_show_runtime_restore().
   The programmer lives in the show storage and survives on its own. */
typedef struct { dmx_id_t id; float cue; float level; } dmx_show_snap_cl_t;
typedef struct { dmx_id_t id; float size; } dmx_show_snap_eff_t;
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

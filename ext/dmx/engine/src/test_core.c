/* test_core.c — the engine core and the sACN encoder, without a network or zenoh-pico.
 *
 *   make test      builds it with AddressSanitizer and runs it; the exit code is the failure count.
 *
 * Covers: lists that grow as used (past the first allocation, up to a cap), deletes that free inner lists,
 * value lists of a full show, fixtures on shared addresses, groups (ranges, nesting, cycles), effects (place, time, curve, colors, mix; pictures, palettes, cues), cuelists over each other, compile → tick →
 * wire bytes, the first frame of a restored show, and E1.31 data and discovery packet layout. */

#include "dmx_show.h"
#include "dmx_show_internal.h"
#include "sacn.h"
#include "tc_clock.h"
#include "tree.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int g_fail;
#define CHECK(cond) do { if (!(cond)) { g_fail++; fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); } } while (0)

static uint16_t be16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }
static uint32_t be32(const uint8_t *p) { return (uint32_t)be16(p) << 16 | be16(p + 2); }

/* A dimmer family and channel type, a 1-channel fixture type, and n fixtures patched at universe 1, 1..n. */
static dmx_show_t *rig(int n)
{
    dmx_show_t *s = dmx_show_create();
    CHECK(s != NULL);
    CHECK(dmx_show_add_family(s, 1, "Dimmers", DMX_BLEND_HTP, 1) == 1);
    CHECK(dmx_show_add_channel_type(s, 1, 1, "Dimmer", DMX_BLEND_HTP, 1, 0.0f) == 1);
    CHECK(dmx_show_add_fixture_type(s, 1, "Par") == 1);
    CHECK(dmx_show_ft_add_channel(s, 1, 1, 0, 1, DMX_RES_8BIT, 0, 0, 0.0f) == 0);
    for (int i = 1; i <= n; i++) CHECK(dmx_show_add_fixture(s, (dmx_id_t)i, "par", 1, 1, i) == (dmx_id_t)i);
    return s;
}

static void test_grow(void)
{
    dmx_show_t *s = rig(40);                           /* past the first allocation of 4 and several doublings */
    CHECK(s->n_fixtures == 40 && s->cap_fixtures >= 40 && s->cap_fixtures <= 64);
    CHECK(dmx_show_add_fixture(s, 7, "dup", 1, 1, 100) == DMX_ID_NONE);

    /* a cuelist grows cues and entries; deleting frees them */
    CHECK(dmx_show_add_cuelist(s, 1, "main", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == 1);
    for (int q = 1; q <= 10; q++) {
        CHECK(dmx_show_cuelist_add_cue(s, 1, (float)q, "cue", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
        for (int f = 1; f <= 40; f++) CHECK(dmx_show_cue_set(s, 1, (float)q, (dmx_id_t)f, 0, 1, q / 10.0f) == 0);
    }
    CHECK(s->n_cuelists == 1 && s->cuelists[0].n_cues == 10 && s->cuelists[0].cues[9].n_entries == 40);
    CHECK(dmx_show_cue_set(s, 1, 3.0f, 5, 0, 1, 0.5f) == 0);  /* replaces, does not append */
    CHECK(s->cuelists[0].cues[2].n_entries == 40);
    CHECK(dmx_show_cue_delete(s, 1, 3.0f) == 0);
    CHECK(s->cuelists[0].n_cues == 9);

    /* deleting from the middle keeps the order and the rest intact */
    CHECK(dmx_show_delete_fixture(s, 20) == 0);
    CHECK(s->n_fixtures == 39 && s->fixtures[19].id == 21 && s->fixtures[38].id == 40);
    CHECK(dmx_show_delete_cuelist(s, 1) == 0);
    CHECK(s->n_cuelists == 0);

    /* a cap is still a cap */
    dmx_show_t *g = rig(0);
    int made = 0;
    for (int i = 1; i <= CAP_GROUPS + 1; i++) made += dmx_show_add_group(g, (dmx_id_t)i, "g") != DMX_ID_NONE;
    CHECK(made == CAP_GROUPS);
    CHECK(dmx_show_error(g) && strstr(dmx_show_error(g), "cap"));
    dmx_show_destroy(g);
    dmx_show_destroy(s);
}

static void test_compile_wire(void)
{
    dmx_show_t *s = rig(4);
    CHECK(dmx_show_add_group(s, 1, "all") == 1);
    CHECK(dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 1, 1, 4) == 0);
    dmx_id_t ids[8];
    CHECK(dmx_show_group_parts(s, 1, ids, 8) == 4 && ids[0] == 1 && ids[6] == 4);
    CHECK(dmx_show_add_cuelist(s, 1, "main", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == 1);
    CHECK(dmx_show_cuelist_add_cue(s, 1, 1.0f, "full", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
    CHECK(dmx_show_cue_set(s, 1, 1.0f, 2, 0, 1, 1.0f) == 0);
    CHECK(dmx_show_programmer_set(s, 4, 0, 1, 0.5f, 0) == 0);

    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL);
    if (!se) { fprintf(stderr, "compile: %s\n", dmx_show_error(s)); dmx_show_destroy(s); return; }
    CHECK(dmx_show_num_universes(se) == 1);
    dmx_show_apply_programmer(se);
    dmx_show_grand_master(se, 1.0f);
    dmx_show_cuelist_go(se, 1);
    for (int i = 0; i < 5; i++) dmx_show_tick(se, 25000);
    uint8_t wire[512];
    CHECK(dmx_show_wire_u8(se, 1, wire) == 0);
    CHECK(wire[0] == 0);       /* fixture 1: untouched */
    CHECK(wire[1] == 255);     /* fixture 2: cue 1 at full */
    CHECK(wire[3] >= 126 && wire[3] <= 128);   /* fixture 4: programmer at half */
    CHECK(dmx_show_wire_u8(se, 2, wire) != 0);  /* nothing patched there */
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* A cue and the programmer hold every channel of the show, stay sorted and name a channel once. */
/* Fixtures on the same addresses compile, and the highest id drives what they share. */
static void test_shared_addresses(void)
{
    dmx_show_t *s = rig(2);
    CHECK(dmx_show_add_fixture_type(s, 2, "Pair") == 2);
    for (int c = 1; c <= 2; c++) CHECK(dmx_show_ft_add_channel(s, 2, 1, c, c, DMX_RES_8BIT, 0, 0, 0.0f) == 0);
    CHECK(dmx_show_add_fixture(s, 9, "over 2", 2, 1, 2) == 9);      /* 2 and 3 */
    CHECK(dmx_show_add_fixture(s, 5, "same as 1", 1, 1, 1) == 5);
    CHECK(dmx_show_add_fixture(s, 3, "patched last", 1, 1, 1) == 3);
    const struct { dmx_id_t fix; int sub; float value; } set[] = { { 1, 0, 1.0f }, { 3, 0, 0.8f }, { 5, 0, 0.2f }, { 2, 0, 1.0f }, { 9, 1, 0.4f }, { 9, 2, 0.6f } };
    for (int i = 0; i < 6; i++) CHECK(dmx_show_programmer_set(s, set[i].fix, set[i].sub, 1, set[i].value, 0) == 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL);
    if (se) {
        uint8_t wire[512];
        dmx_show_apply_programmer(se);
        dmx_show_grand_master(se, 1.0f);
        for (int i = 0; i < 5; i++) dmx_show_tick(se, 25000);
        CHECK(dmx_show_wire_u8(se, 1, wire) == 0);
        CHECK(wire[0] == 51 && wire[1] == 102 && wire[2] == 153);
        dmx_show_engine_destroy(se);
    }
    dmx_show_destroy(s);
}

static void test_values(void)
{
    dmx_show_t *s = rig(0);
    CHECK(dmx_show_add_cuelist(s, 1, "main", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == 1);
    CHECK(dmx_show_cuelist_add_cue(s, 1, 1.0f, "all", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
    CHECK(dmx_show_programmer_reserve(s, CAP_CHANNELS) == 0 && s->n_prog == 0);
    CHECK(dmx_show_programmer_reserve(s, CAP_CHANNELS + 1) < 0);
    int bad = 0;
    for (int i = 0; i < CAP_CHANNELS; i++) {
        int k = (i * 4099) % CAP_CHANNELS;             /* every one once, out of order */
        bad += dmx_show_programmer_set(s, (dmx_id_t)(k / 8 + 1), k % 8, 1, 0.5f, 0) != 0;
        bad += dmx_show_cue_set(s, 1, 1.0f, (dmx_id_t)(k / 8 + 1), k % 8, 1, 0.5f) != 0;
    }
    CHECK(bad == 0 && s->n_prog == CAP_CHANNELS && s->cuelists[0].cues[0].n_entries == CAP_CHANNELS);
    for (int i = 0; i < CAP_CHANNELS; i++) bad += s->prog[i].fixture_id != (dmx_id_t)(i / 8 + 1) || s->prog[i].sub_id != i % 8;
    CHECK(bad == 0);
    CHECK(dmx_show_programmer_set(s, 5, 3, 1, 0.9f, 0) == 0 && s->n_prog == CAP_CHANNELS);   /* replaces */
    CHECK(dmx_show_programmer_set(s, 5, 3, 2, 0.9f, 0) != 0 && strstr(dmx_show_error(s), "cap"));
    CHECK(dmx_show_programmer_has(s, 5, 3, 1) && !dmx_show_programmer_has(s, 5, 3, 2));
    dmx_show_programmer_release(s, 5, 3, 1);
    CHECK(!dmx_show_programmer_has(s, 5, 3, 1) && s->n_prog == CAP_CHANNELS - 1);
    CHECK(dmx_show_cue_del_entry(s, 1, 1.0f, 1, 0, 1) == 0 && dmx_show_cue_del_entry(s, 1, 1.0f, 1, 0, 1) != 0);
    dmx_show_destroy(s);
}

static int ids_are(const dmx_show_t *s, dmx_id_t group, const char *want)
{
    dmx_id_t ids[128];
    char got[512] = "";
    int n = dmx_show_group_parts(s, group, ids, 64);
    for (int i = 0; i < n; i++) {
        snprintf(got + strlen(got), sizeof got - strlen(got), "%s%u", i ? " " : "", ids[2 * i]);
        if (ids[2 * i + 1]) snprintf(got + strlen(got), sizeof got - strlen(got), ".%u", ids[2 * i + 1]);
    }
    if (strcmp(got, want)) fprintf(stderr, "group %u: \"%s\", not \"%s\"\n", group, got, want);
    return !strcmp(got, want);
}

static void test_groups(void)
{
    dmx_show_t *s = rig(8);
    for (dmx_id_t g = 1; g <= 7; g++) CHECK(dmx_show_add_group(s, g, "g") == g);
    dmx_show_group_add_line(s, 1, 1, DMX_SEL_GROUP, 2, 1, 3);      /* 2 thru 3, resolved later */
    dmx_show_group_add_line(s, 1, 0, DMX_SEL_FIXTURE, 5, 0, 0);
    dmx_show_group_add_line(s, 2, 1, DMX_SEL_FIXTURE, 6, 1, 1);    /* a range the other way round */
    dmx_show_group_add_line(s, 2, 0, DMX_SEL_FIXTURE, 2, 1, 3);
    dmx_show_group_add_line(s, 3, 1, DMX_SEL_FIXTURE, 3, 0, 0);
    dmx_show_group_add_line(s, 4, 1, DMX_SEL_GROUP, 5, 0, 0);      /* 4 and 5 lead to each other */
    dmx_show_group_add_line(s, 4, 1, DMX_SEL_FIXTURE, 7, 0, 0);
    dmx_show_group_add_line(s, 5, 1, DMX_SEL_GROUP, 4, 0, 0);
    dmx_show_group_add_line(s, 6, 1, DMX_SEL_FIXTURE, 1, 1, 100);
    dmx_show_group_add_line(s, 6, 0, DMX_SEL_GROUP, 1, 0, 0);      /* all but group 1 */
    dmx_show_group_add_line(s, 7, 1, DMX_SEL_GROUP, 1, 1, 7);      /* a range with itself in it */
    CHECK(ids_are(s, 2, "6 5 4 1"));
    CHECK(ids_are(s, 1, "6 4 1 3"));
    CHECK(ids_are(s, 4, "7") && ids_are(s, 5, "7"));
    CHECK(ids_are(s, 6, "2 5 7 8"));
    CHECK(ids_are(s, 7, "6 4 1 3 5 7 2 8"));                        /* where each came first */
    /* the ends of a range need not exist */
    CHECK(dmx_show_delete_fixture(s, 1) == 0 && dmx_show_delete_fixture(s, 6) == 0);
    CHECK(ids_are(s, 2, "5 4"));
    dmx_show_destroy(s);
}

/* ── effects ── */
static const dmx_effect_row_t ROW = { .group_id = 1, .channel_type = 1, .curve_id = DMXE_CURVE_RAMP, .size = 1.0f,
                                      .rate = 1.0f, .buddying = 1, .wings = 1, .width = 0.5f };

/* A show of n fixtures, one channel each at slots 1.., all in group 1, with effect 1 of one row. */
static dmx_show_t *fx_rig(int n, float speed, float size, dmx_effect_row_t row)
{
    dmx_show_t *s = rig(n);
    CHECK(dmx_show_add_group(s, 1, "all") == 1);
    CHECK(dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 1, 1, 999) == 0);
    CHECK(dmx_show_add_effect(s, 1, "fx", speed, 0, size) == 1);
    CHECK(dmx_show_effect_add_row(s, 1, &row) == 0);
    return s;
}

static int near(int got, int want) { return abs(got - want) <= 2; }     /* half a percent and rounding */

/* The first n wire bytes of universe 1 after `sec` more seconds are these percentages. */
static int wire_is(dmx_show_engine_t *se, double sec, int n, const int *pct)
{
    uint8_t w[512];
    dmx_show_tick(se, (uint64_t)(sec * 1e6));
    if (dmx_show_wire_u8(se, 1, w) != 0) return 0;
    int ok = 1;
    for (int i = 0; i < n; i++) ok &= near(w[i], (int)(pct[i] * 2.55 + 0.5));
    if (!ok) for (int i = 0; i < n; i++) fprintf(stderr, "%s%d%%", i ? " " : "wire: ", (int)(w[i] / 2.55 + 0.5));
    if (!ok) fprintf(stderr, "\n");
    return ok;
}
#define WIRE(se, sec, ...) wire_is(se, sec, (int)(sizeof((int[]){ __VA_ARGS__ }) / sizeof(int)), (int[]){ __VA_ARGS__ })

/* A new engine for the show that goes on where the old one was. */
static dmx_show_engine_t *again(dmx_show_t *s, dmx_show_engine_t *se)
{
    dmx_show_runtime_snap_t *snap = dmx_show_runtime_capture(se);
    dmx_show_engine_destroy(se);
    se = dmx_show_compile(s);
    CHECK(se != NULL);
    dmx_show_runtime_restore(se, snap);
    dmx_show_runtime_snap_free(snap);
    return se;
}

/* What each mode does to a channel at 40 % while the curve goes 0 → 1, and that size 0 leaves it alone. */
static void test_effect_modes(void)
{
    static const struct { dmx_eff_mode_t mode; float size, origin; int at25, at75, half; } want[] = {
        { DMX_EFF_RELATIVE,  1.0f, 0.5f,  15,  65,  52 },   /* 40 ∓ 25; half the effect at 75 %: 40 + 12.5 */
        { DMX_EFF_RELATIVE,  0.4f, 0.0f,  50,  70,  55 },
        { DMX_EFF_ABSOLUTE,  1.0f, 0.5f,  25,  75,  57 },   /* half way from 40 to 75 */
        { DMX_EFF_ABSOLUTE,  0.4f, 0.5f,  40,  60,  50 },   /* a smaller swing around the origin */
        { DMX_EFF_ATTRACTED, 0.5f, 0.0f,  32,  57,  49 },
        { DMX_EFF_SCALE,     1.0f, 0.0f,  10,  30,  35 },
        { DMX_EFF_SCALE,     0.5f, 0.0f,  25,  35,  37 },
    };
    for (size_t i = 0; i < sizeof want / sizeof *want; i++) {
        dmx_effect_row_t r = ROW;
        r.mode = want[i].mode; r.size = want[i].size; r.origin = want[i].origin;
        dmx_show_t *s = fx_rig(1, 1.0f, 0.0f, r);
        CHECK(dmx_show_add_cuelist(s, 1, "main", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == 1);
        CHECK(dmx_show_cuelist_add_cue(s, 1, 1.0f, "", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
        CHECK(dmx_show_cue_set(s, 1, 1.0f, 1, 0, 1, 0.4f) == 0);
        dmx_show_engine_t *se = dmx_show_compile(s);
        CHECK(se != NULL);
        if (!se) { dmx_show_destroy(s); continue; }
        dmx_show_cuelist_snap(se, 1, 1.0f);
        CHECK(WIRE(se, 5.3, 40));                       /* stopped: the cue as it is */
        dmx_show_effect_level(se, 1, 1.0f);              /* started: from the beginning */
        CHECK(WIRE(se, 0.25, want[i].at25));
        CHECK(WIRE(se, 0.5, want[i].at75));
        dmx_show_effect_level(se, 1, 0.5f);
        CHECK(WIRE(se, 0.0, want[i].half));
        dmx_show_effect_level(se, 1, 0.0f);
        CHECK(WIRE(se, 0.1, 40));
        CHECK(dmx_show_arena_used(se) <= dmx_show_arena_estimate(se));
        dmx_show_engine_destroy(se);
        dmx_show_destroy(s);
    }
}

/* The programmer replaces what sets a level, and is moved by what changes the level there is. */
static void test_effect_programmer(void)
{
    static const struct { dmx_eff_mode_t mode; int pct; } want[] = {
        { DMX_EFF_ABSOLUTE, 80 }, { DMX_EFF_ATTRACTED, 80 }, { DMX_EFF_RELATIVE, 55 }, { DMX_EFF_SCALE, 20 },
    };
    for (size_t i = 0; i < sizeof want / sizeof *want; i++) {
        dmx_effect_row_t r = ROW;
        r.mode = want[i].mode; r.origin = 0.5f;
        dmx_show_t *s = fx_rig(1, 1.0f, 1.0f, r);
        CHECK(dmx_show_programmer_set(s, 1, 0, 1, 0.8f, 0) == 0);
        dmx_show_engine_t *se = dmx_show_compile(s);
        CHECK(se != NULL && WIRE(se, 0.25, want[i].pct));
        dmx_show_engine_destroy(se);
        dmx_show_destroy(s);
    }
}

/* The wave: how far each fixture is behind, in blocks and mirrored parts, forward, backward, there and back. */
static void test_effect_wave(void)
{
    dmx_effect_row_t r = ROW;
    r.mode = DMX_EFF_ABSOLUTE; r.offset = 1.0f;
    dmx_show_t *s = fx_rig(4, 1.0f, 1.0f, r);
    dmx_effect_row_t *live = &s->effects[0].rows[0];
    dmx_show_engine_t *se = dmx_show_compile(s);
    const uint32_t program = dmx_show_program_len(se);
    CHECK(se != NULL && WIRE(se, 0.9, 90, 65, 40, 15));     /* a whole cycle over the four: no two together */
    live->offset = 0.0f; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 90, 90, 90, 90));
    live->offset = 0.4f; live->phase = 0.05f; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 95, 85, 75, 65));
    dmx_show_engine_destroy(se);

    static const struct { int n, buddying, wings, repeat, shuffle, pct[8]; } waves[] = {
        { 4, 2, 1, 0, 0, { 90, 90, 40, 40 } },
        { 4, 1, 2, 0, 0, { 90, 40, 40, 90 } },              /* from the ends to the middle */
        { 5, 1, 2, 0, 0, { 90, 57, 23, 57, 90 } },
        { 4, 9, 9, 0, 0, { 90, 90, 90, 90 } },
        { 6, 1, 3, 0, 0, { 90, 40, 40, 90, 90, 40 } },
        { 5, 1, 1, 2, 0, { 90, 40, 90, 40, 90 } },          /* over and over */
        { 6, 2, 1, 2, 0, { 90, 90, 40, 40, 90, 90 } },
        { 3, 1, 1, 9, 0, { 90, 79, 68 } },                  /* longer than there are lights: the start of it */
        { 6, 1, 2, 2, 0, { 90, 40, 90, 90, 40, 90 } },
        { 5, 1, 1, 0, 1, { 90, 30, 70, 10, 50 } },          /* each place once, neighbours far apart */
        { 8, 2, 1, 0, 1, { 90, 90, 40, 40, 65, 65, 15, 15 } },
    };
    for (size_t i = 0; i < sizeof waves / sizeof *waves; i++) {
        dmx_show_destroy(s);
        r.buddying = waves[i].buddying; r.wings = waves[i].wings; r.repeat = waves[i].repeat; r.shuffle = waves[i].shuffle;
        s = fx_rig(waves[i].n, 1.0f, 1.0f, r);
        se = dmx_show_compile(s);
        CHECK(se != NULL && wire_is(se, 0.9, waves[i].n, waves[i].pct));
        /* the same as an edit of the one that runs */
        dmx_effect_row_t *row = &s->effects[0].rows[0];
        const dmx_effect_row_t then = *row;
        *row = ROW; row->mode = DMX_EFF_ABSOLUTE; row->offset = 1.0f;
        CHECK(dmx_show_row_live(&then, row));
        dmx_show_apply_effects(se);
        int plain[8], n = waves[i].n;
        for (int k = 0; k < n; k++) plain[k] = (90 * n - 100 * k + n / 2) / n;
        CHECK(wire_is(se, 0.0, n, plain));
        *row = then;
        dmx_show_apply_effects(se);
        CHECK(wire_is(se, 0.0, n, waves[i].pct) && (n != 4 || dmx_show_program_len(se) == program));
        dmx_show_engine_destroy(se);
    }
    dmx_show_destroy(s);

    /* standing still it is where its phase is; curve, direction and mode change while it runs, but not every mode */
    r = ROW; r.mode = DMX_EFF_ABSOLUTE; r.direction = DMX_EFF_STILL; r.phase = 0.3f;
    s = fx_rig(2, 1.0f, 1.0f, r);
    live = &s->effects[0].rows[0];
    se = dmx_show_compile(s);
    CHECK(se != NULL && WIRE(se, 0.4, 30, 30) && WIRE(se, 7.3, 30, 30));
    live->curve_id = DMXE_CURVE_RAMP_DOWN; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 70, 70));
    live->direction = DMX_EFF_FORWARD; live->phase = 0.4f; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 90, 90));                           /* 7.7 cycles and the phase */
    live->mode = DMX_EFF_ATTRACTED; live->size = 0.5f; live->phase = 0.8f; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 25, 25));
    const dmx_effect_row_t was = *live;
    live->mode = DMX_EFF_SCALE; dmx_show_apply_effects(se);
    CHECK(!dmx_show_row_live(&was, live) && WIRE(se, 0.0, 25, 25));
    se = again(s, se);
    CHECK(WIRE(se, 0.0, 0, 0));
    dmx_effect_row_t other = *live;
    other.channel_type = 2; CHECK(!dmx_show_row_live(live, &other));
    other = *live; other.group_id = 0; CHECK(!dmx_show_row_live(live, &other));
    other = *live; other.color = DMX_EFF_RED; CHECK(!dmx_show_row_live(live, &other));
    other.color = DMX_EFF_WHITE; live->color = DMX_EFF_BLUE; CHECK(dmx_show_row_live(live, &other));
    live->curve_id = DMXE_N_FORMS; CHECK(dmx_show_effect_add_row(s, 1, live) < 0);
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);

    r = ROW; r.mode = DMX_EFF_ABSOLUTE; r.offset = 0.4f;
    r.direction = DMX_EFF_BACKWARD;
    s = fx_rig(2, 1.0f, 1.0f, r);
    se = dmx_show_compile(s);
    CHECK(se != NULL && WIRE(se, 0.1, 90, 70) && WIRE(se, 0.1, 80, 60));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
    r.direction = DMX_EFF_BOUNCE; r.offset = 0.0f;
    s = fx_rig(2, 1.0f, 1.0f, r);
    se = dmx_show_compile(s);
    CHECK(se != NULL && WIRE(se, 0.2, 40, 40) && WIRE(se, 0.3, 100, 100) && WIRE(se, 0.3, 40, 40) && WIRE(se, 0.4, 40, 40));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);

    /* a chase: one fixture at a time, in order */
    r = ROW; r.mode = DMX_EFF_ABSOLUTE; r.offset = 1.0f; r.curve_id = DMXE_CURVE_SQUARE_PWM; r.width = 0.25f;
    s = fx_rig(4, 1.0f, 1.0f, r);
    se = dmx_show_compile(s);
    CHECK(se != NULL && WIRE(se, 0.1, 100, 0, 0, 0) && WIRE(se, 0.25, 0, 100, 0, 0) && WIRE(se, 0.25, 0, 0, 100, 0));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* Fields that follow another value: they stand in for the show's without a compile, last through a compile and an edit
   of the effect, and give it back. */
static void test_effect_follow(void)
{
    dmx_effect_row_t r = ROW;
    r.mode = DMX_EFF_ABSOLUTE;
    dmx_show_t *s = fx_rig(1, 1.0f, 1.0f, r);
    CHECK(dmx_show_effect_follow(s, 1, "size", 0, 0, 0.5f) == 1);                   /* before there is an engine */
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL && WIRE(se, 1000.4, 20));                                      /* half of 0.4 */
    CHECK(dmx_show_effect_follow(s, 1, "size", 0, 0, 0.5f) == 0);
    CHECK(dmx_show_effect_follow(s, 1, "size", 0, 0, 7.0f) == 1);                   /* clamped to 1 */
    dmx_show_apply_effect(se, 1);
    CHECK(WIRE(se, 0.0, 40));
    const dmx_id_t group = s->effects[0].rows[0].group_id, type = s->effects[0].rows[0].channel_type;
    CHECK(dmx_show_effect_follow(s, 1, "size", group, type, 0.0f) == 1);            /* the row's own wins */
    CHECK(dmx_show_effect_follow(s, 1, "size", group + 1, type, 1.0f) == 1);        /* another row's */
    dmx_show_apply_effect(se, 1);
    CHECK(WIRE(se, 0.0, 0));
    CHECK(dmx_show_effect_follow(s, 1, "size", group, type, NAN) == 1 && dmx_show_effect_follow(s, 1, "size", group, type, NAN) == 0);
    CHECK(dmx_show_effect_follow(s, 1, "speedHz", 0, 0, 0.0f) == 1);                /* it stands still */
    dmx_show_apply_effect(se, 1);
    CHECK(WIRE(se, 5.0, 40));
    CHECK(dmx_show_effect_follow(s, 1, "speedHz", 0, 0, 2.0f) == 1);
    s->effects[0].speed_hz = 0.1f; s->effects[0].rows[0].size = 0.1f;               /* an edit meanwhile */
    se = again(s, se);
    CHECK(se != NULL && WIRE(se, 0.1, 60));
    s->effects[0].tempo = 1; dmx_show_set_bpm(s, 60.0f); dmx_show_apply_effects(se); /* the tempo leads */
    CHECK(WIRE(se, 0.1, 70));
    s->effects[0].tempo = 0;
    CHECK(dmx_show_effect_follow(s, 1, "speedHz", 0, 0, NAN) == 1 && dmx_show_effect_follow(s, 1, "size", 0, 0, NAN) == 1);
    dmx_show_apply_effect(se, 1);
    CHECK(WIRE(se, 1.0, 8));                                                        /* a tenth of 0.8, at the speed of the edit */
    CHECK(dmx_show_effect_follow(s, 1, "curve", 0, 0, 1.0f) < 0 && dmx_show_effect_follow(s, 1, "speedHz", group, type, 1.0f) < 0);
    CHECK(dmx_show_effect_follow(s, 1, "size", group, 0, 1.0f) < 0);
    for (dmx_id_t i = 0; i < CAP_FOLLOWS + 1; i++) CHECK(dmx_show_effect_follow(s, 100 + i, "size", 0, 0, 1.0f) == (i < CAP_FOLLOWS - 1 ? 1 : -1));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* Speeds change without a jump, the tempo leads the effects that follow it, a recompile and a seek keep the place. */
static void test_effect_time(void)
{
    dmx_effect_row_t r = ROW;
    r.mode = DMX_EFF_ABSOLUTE;
    dmx_show_t *s = fx_rig(1, 1.0f, 1.0f, r);
    dmx_show_set_bpm(s, 60.0f);
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL && WIRE(se, 1000.2, 20));
    s->effects[0].speed_hz = 2.0f; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 20) && WIRE(se, 0.1, 40));
    s->effects[0].tempo = 1; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.1, 50));
    dmx_show_set_bpm(s, -1.0f); dmx_show_apply_effects(se);
    CHECK(WIRE(se, 7.0, 50));                           /* 0 BPM holds */
    s->effects[0].rows[0].rate = 0.5f; dmx_show_set_bpm(s, 120.0f);
    se = again(s, se);
    dmx_effect_run_t run;
    CHECK(dmx_show_effect_run(se, 0, &run) == 0 && run.id == 1 && run.speed == 2.0f && fabs(run.cycles - 1000.5) < 1e-3);
    CHECK(dmx_show_effect_run(se, 1, &run) < 0);
    CHECK(WIRE(se, 0.1, 35));                           /* (1000.5 + 0.2) / 2 */
    dmx_show_effect_seek(se, 1, 1.0);
    CHECK(WIRE(se, 0.0, 50));
    float form[5], phases[4];
    CHECK(dmx_show_effect_row_look(se, 1, 0, form, 5, phases, 4) == 1 && fabsf(phases[0] - 0.5f) < 1e-4f);
    CHECK(form[0] == 0.0f && fabsf(form[2] - 0.5f) < 1e-3f && form[4] > 0.999f);
    CHECK(dmx_show_effect_row_look(se, 1, 1, form, 5, phases, 4) < 0);
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* A cue runs the effects it names: they fade with it, go with it, and dim with their cuelist; the hand wins. */
static void test_cue_effects(void)
{
    dmx_effect_row_t r = ROW;
    r.mode = DMX_EFF_ABSOLUTE; r.curve_id = DMXE_CURVE_SQUARE_PWM; r.width = 1.0f;   /* a level: full while it runs */
    dmx_show_t *s = fx_rig(1, 1.0f, 0.0f, r);
    dmx_id_t id;
    float level;
    CHECK(dmx_show_add_cuelist(s, 2, "fx", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 1.0f) == 2);
    CHECK(dmx_show_add_cuelist(s, 3, "more", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == 3);
    for (int q = 1; q <= 3; q++) CHECK(dmx_show_cuelist_add_cue(s, 2, (float)q, "", q == 3 ? 0.0f : 2.0f, 0.0f, 0.0f) != DMX_ID_NONE);
    CHECK(dmx_show_cuelist_add_cue(s, 3, 1.0f, "", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
    CHECK(dmx_show_cue_add_effect(s, 2, 1.0f, 1, 0.3f) == 0 && dmx_show_cue_add_effect(s, 2, 1.0f, 1, 1.0f) == 0);
    CHECK(s->cuelists[find_cuelist(s, 2)].cues[0].n_fx == 1);
    CHECK(dmx_show_cue_add_effect(s, 2, 3.0f, 1, 0.5f) == 0 && dmx_show_cue_add_effect(s, 2, 3.0f, 9, 1.0f) == 0);   /* 9: no such effect */
    CHECK(dmx_show_cue_add_effect(s, 3, 1.0f, 1, 0.8f) == 0 && dmx_show_cue_add_effect(s, 3, 7.0f, 1, 1.0f) < 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL && WIRE(se, 0.1, 0) && dmx_show_effect_taken(se, 0, &id, &level) == 0 && dmx_show_effect_taken(se, 1, &id, &level) < 0);

    dmx_show_cuelist_goto(se, 2, 1.0f);                 /* in over 2 s, in one step or many */
    CHECK(dmx_show_effect_taken(se, 0, &id, &level) == 1 && id == 1 && level == 1.0f && dmx_show_effect_taken(se, 0, &id, &level) == 0);
    dmx_show_effect_level(se, 1, 1.0f);                 /* the level it is going to: the fade goes on */
    CHECK(WIRE(se, 1.0, 50) && WIRE(se, 0.5, 75));
    se = again(s, se);                                  /* also over a recompile */
    CHECK(WIRE(se, 0.25, 87) && WIRE(se, 5.0, 100));
    dmx_show_cuelist_level(se, 2, 0.5f);                /* the fader of its cuelist dims it */
    CHECK(WIRE(se, 0.1, 50));
    dmx_show_cuelist_goto(se, 2, 2.0f);                 /* a cue without it: out, from the level that was there */
    CHECK(dmx_show_effect_taken(se, 0, &id, &level) == 1 && level == 0.0f);
    CHECK(WIRE(se, 1.0, 25) && WIRE(se, 1.0, 0) && WIRE(se, 1.0, 0));
    dmx_effect_run_t run;
    CHECK(dmx_show_effect_run(se, 0, &run) == 0 && !run.running);
    dmx_show_cuelist_level(se, 2, 1.0f);

    dmx_show_cuelist_goto(se, 2, 3.0f);
    CHECK(WIRE(se, 0.1, 50));
    dmx_show_cuelist_goto(se, 3, 1.0f);                 /* the last take sets the level … */
    CHECK(WIRE(se, 0.1, 80));
    dmx_show_cuelist_off(se, 3);                        /* … and gives it back */
    CHECK(WIRE(se, 0.1, 50));
    dmx_show_effect_level(se, 1, 0.0f);                 /* the operator stops it, the next take has it again */
    CHECK(WIRE(se, 0.1, 0) && dmx_show_effect_taken(se, 0, &id, &level) == 0);
    dmx_show_cuelist_goto(se, 2, 3.0f);
    CHECK(WIRE(se, 0.1, 50));
    dmx_cue_effect_t was = { 1, 0.5f };                 /* an edit of the current cue is live */
    CHECK(dmx_show_cue_add_effect(s, 2, 3.0f, 1, 0.9f) == 0);
    dmx_show_refresh_cue_effects(se, 2, 3.0f, &was, 1);
    CHECK(WIRE(se, 0.1, 90));
    dmx_show_refresh_cue_effects(se, 2, 1.0f, &was, 1);     /* not the current one */
    CHECK(WIRE(se, 0.1, 90));
    dmx_show_cuelist_off(se, 2);                        /* its off fade is 1 s */
    CHECK(WIRE(se, 0.5, 45) && WIRE(se, 0.6, 0));
    dmx_show_effect_level(se, 1, 1.0f);                 /* one that no cue names is the operator's */
    dmx_show_cuelist_goto(se, 2, 2.0f);
    CHECK(WIRE(se, 3.0, 100));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* A cuelist has its channels only as far as it plays: off it changes nothing, and it takes over and gives back over its
   fades and by its fader. Channels: dimmer (HTP), pan (LTP, home 50 %), a MIN and a MULT, both home 80 %. */
#define CUES(se, sec, d, p, lo, mul) wire_is(se, sec, 4, (const int[]){ d, p, lo, mul })
static void test_cuelist_off(void)
{
    static const dmx_blend_t blend[] = { DMX_BLEND_LTP, DMX_BLEND_MIN, DMX_BLEND_MULT };
    static const float home[] = { 0.5f, 0.8f, 0.8f };
    /* [list][cue - 1][channel type - 1]; -1 releases, -2 is not in the cue */
    static const float value[2][3][4] = {
        { { 0.6f, 0.2f, -2.0f, -2.0f }, { 0.6f, -1.0f, -2.0f, -2.0f }, { 0.6f, -2.0f, -2.0f, -2.0f } },
        { { 1.0f, 1.0f, 0.4f, 0.5f }, { 0.2f, -1.0f, -1.0f, -1.0f }, { 0.2f, -2.0f, -2.0f, -2.0f } },
    };
    dmx_show_t *s = rig(0);
    CHECK(dmx_show_add_fixture_type(s, 2, "Head") == 2);
    CHECK(dmx_show_ft_add_channel(s, 2, 1, 0, 1, DMX_RES_8BIT, 0, 0, 0.0f) == 0);
    for (int i = 0; i < 3; i++) {
        const dmx_id_t ct = (dmx_id_t)(i + 2);
        CHECK(dmx_show_add_channel_type(s, ct, 1, "", blend[i], 0, home[i]) == ct);
        CHECK(dmx_show_ft_add_channel(s, 2, ct, 0, i + 2, DMX_RES_8BIT, 0, 0, 0.0f) == 0);
    }
    CHECK(dmx_show_add_fixture(s, 1, "head", 2, 1, 1) == 1);
    for (int l = 0; l < 2; l++) {
        const dmx_id_t cl = (dmx_id_t)(l + 1);
        CHECK(dmx_show_add_cuelist(s, cl, "", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, l ? 2.0f : 0.0f) == cl);
        for (int q = 0; q < 3; q++) {
            CHECK(dmx_show_cuelist_add_cue(s, cl, (float)(q + 1), "", l ? 2.0f : 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
            for (int c = 0; c < 4; c++)
                if (value[l][q][c] > -2.0f) CHECK(dmx_show_cue_set(s, cl, (float)(q + 1), 1, 0, (dmx_id_t)(c + 1), value[l][q][c]) == 0);
        }
    }
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL && dmx_show_arena_used(se) <= dmx_show_arena_estimate(se));
    CHECK(CUES(se, 0.1, 0, 50, 80, 80));                /* none has played */
    dmx_show_cuelist_goto(se, 1, 1.0f);
    CHECK(CUES(se, 0.1, 60, 20, 80, 80));               /* the second is off, whatever its fader does */
    dmx_show_cuelist_level(se, 2, 0.5f);
    CHECK(CUES(se, 0.1, 60, 20, 80, 80));
    dmx_show_cuelist_level(se, 2, 1.0f);

    dmx_show_cuelist_goto(se, 2, 1.0f);                 /* in over 2 s */
    CHECK(CUES(se, 1.0, 60, 60, 70, 60));
    dmx_show_cuelist_goto(se, 1, 2.0f);                 /* what is under it is live: pan is released, so home */
    CHECK(CUES(se, 0.0, 60, 75, 70, 60) && CUES(se, 1.0, 100, 100, 40, 40));
    dmx_show_cuelist_goto(se, 1, 1.0f);
    dmx_show_cuelist_level(se, 2, 0.5f);                /* the fader: how much of it there is */
    CHECK(CUES(se, 0.1, 60, 60, 70, 60));
    dmx_show_cuelist_level(se, 2, 0.0f);
    CHECK(CUES(se, 0.1, 60, 20, 80, 80));
    dmx_show_cuelist_level(se, 2, 1.0f);
    se = again(s, se);                                  /* a recompile keeps who plays */
    CHECK(CUES(se, 0.1, 100, 100, 40, 40));

    for (int q = 2; q <= 3; q++) {                      /* released, or not in the cue: given back over its fade */
        dmx_show_cuelist_goto(se, 2, (float)q);
        CHECK(CUES(se, 1.0, 60, 60, 70, 60) && CUES(se, 1.0, 60, 20, 80, 80));
        dmx_show_cuelist_goto(se, 2, 1.0f);
        CHECK(CUES(se, 2.0, 100, 100, 40, 40));
    }
    dmx_show_cuelist_off(se, 2);                        /* and so over the off fade */
    CHECK(CUES(se, 1.0, 60, 60, 70, 60));
    dmx_show_cuelist_off(se, 2);                        /* once more does not start it again */
    CHECK(CUES(se, 0.5, 60, 40, 80, 70));
    dmx_show_cuelist_goto(se, 2, 1.0f);                 /* back in, from the quarter that is left */
    CHECK(CUES(se, 0.0, 60, 40, 80, 70) && CUES(se, 1.0, 63, 70, 63, 55) && CUES(se, 1.0, 100, 100, 40, 40));
    dmx_show_cuelist_off(se, 2);
    CHECK(CUES(se, 2.0, 60, 20, 80, 80) && CUES(se, 5.0, 60, 20, 80, 80));
    dmx_show_cuelist_goto(se, 2, 1.0f);                 /* gone: it starts from nothing */
    CHECK(CUES(se, 0.0, 60, 20, 80, 80) && CUES(se, 1.0, 60, 60, 70, 60));
    dmx_show_cuelist_off(se, 2);
    dmx_show_cuelist_off(se, 1);
    CHECK(CUES(se, 2.0, 0, 50, 80, 80));
    dmx_show_set_channel_type_default(se, 2, 0.3f);     /* nobody has it: its home is live */
    CHECK(CUES(se, 0.1, 0, 30, 80, 80));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* Cuelists lie over each other in the order of their ids, however they arrive. */
static void test_cuelist_order(void)
{
    static const dmx_id_t ids[] = { 10, 2, 7 };
    dmx_show_t *s = rig(0);
    CHECK(dmx_show_add_fixture_type(s, 2, "Pan") == 2 && dmx_show_add_channel_type(s, 2, 1, "Pan", DMX_BLEND_LTP, 0, 0.5f) == 2);
    CHECK(dmx_show_ft_add_channel(s, 2, 2, 0, 1, DMX_RES_8BIT, 0, 0, 0.0f) == 0 && dmx_show_add_fixture(s, 1, "", 2, 1, 1) == 1);
    dmx_show_engine_t *se = NULL;
    for (int i = 0; i < 3; i++) {                       /* one more while the others play */
        const dmx_id_t id = ids[i];
        CHECK(dmx_show_add_cuelist(s, id, "", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == id);
        CHECK(dmx_show_cuelist_add_cue(s, id, 1.0f, "", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE && dmx_show_cue_set(s, id, 1.0f, 1, 0, 2, (float)id * 0.1f) == 0);
        se = se ? again(s, se) : dmx_show_compile(s);
        dmx_show_cuelist_goto(se, id, 1.0f);
        CHECK(WIRE(se, 0.1, 100));
    }
    dmx_show_cuelist_off(se, 10);
    CHECK(WIRE(se, 0.1, 70));
    dmx_show_cuelist_off(se, 7);
    CHECK(WIRE(se, 0.1, 20));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* The cue that runs is the one that ran, whatever comes or goes before it. */
static void test_cue_kept(void)
{
    for (int del = 0; del < 3; del++) {
        dmx_show_t *s = rig(1);
        CHECK(dmx_show_add_cuelist(s, 1, "main", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == 1);
        for (int q = 1; q <= 3; q++)
            CHECK(dmx_show_cuelist_add_cue(s, 1, (float)q, "", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE && dmx_show_cue_set(s, 1, (float)q, 1, 0, 1, (float)q * 0.2f) == 0);
        dmx_show_engine_t *se = dmx_show_compile(s);
        dmx_show_cuelist_goto(se, 1, 2.0f);
        CHECK(WIRE(se, 0.1, 40));
        if (del) CHECK(dmx_show_cue_delete(s, 1, (float)del) == 0);
        else CHECK(dmx_show_cuelist_add_cue(s, 1, 0.5f, "", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
        se = again(s, se);
        CHECK(WIRE(se, 0.1, del == 2 ? 0 : 40));            /* the cue itself gone: dark */
        dmx_show_engine_destroy(se);
        dmx_show_destroy(s);
    }
}

/* An effect moves every cell of a bar, by number, and its rows for different channels are one wave. Random levels are
   each fixture's own and go on from cycle to cycle. */
static void test_effect_cells(void)
{
    dmx_effect_row_t r = ROW;
    r.mode = DMX_EFF_ABSOLUTE; r.offset = 1.0f;
    dmx_show_t *s = fx_rig(1, 1.0f, 1.0f, r);
    CHECK(dmx_show_add_channel_type(s, 2, 1, "Red", DMX_BLEND_HTP, 1, 0.0f) == 2);
    CHECK(dmx_show_add_fixture_type(s, 2, "Bar") == 2);
    static const int subs[4] = { 3, 1, 4, 2 };         /* listed out of order: channel k+1 is cell subs[k] */
    for (int k = 0; k < 4; k++) CHECK(dmx_show_ft_add_channel(s, 2, 2, subs[k], k + 1, DMX_RES_8BIT, 0, 0, 0.0f) == 0);
    CHECK(dmx_show_add_fixture(s, 2, "bar", 2, 1, 2) == 2);
    r.group_id = 1; r.channel_type = 9;
    CHECK(dmx_show_effect_add_row(s, 1, &r) == 0);      /* nothing in the group has it: the next row is still row 2 */
    r.channel_type = 2;
    CHECK(dmx_show_effect_add_row(s, 1, &r) == 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    /* the dimmer, then cells 1 2 3 4 at slots 3 5 2 4: 90 70 50 30 10 */
    CHECK(se != NULL && WIRE(se, 0.9, 90, 30, 70, 10, 50));
    s->effects[0].rows[2].phase = 0.05f; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 90, 35, 75, 15, 55));
    CHECK(dmx_show_arena_used(se) <= dmx_show_arena_estimate(se));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);

    r = ROW; r.mode = DMX_EFF_ABSOLUTE; r.curve_id = DMXE_CURVE_RANDOM;
    s = fx_rig(8, 1.0f, 1.0f, r);
    se = dmx_show_compile(s);
    uint8_t a[512], b[512];
    dmx_show_tick(se, 10000);
    CHECK(se != NULL && dmx_show_wire_u8(se, 1, a) == 0);
    dmx_show_tick(se, 1000000);
    CHECK(dmx_show_wire_u8(se, 1, b) == 0);
    int same = 0, again = 0;
    for (int i = 1; i < 8; i++) same += a[i] == a[0];
    for (int i = 0; i < 8; i++) again += a[i] == b[i];
    CHECK(same < 3 && again < 3);
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* A dimmer in the show of rig(), and RGB fixtures 1.. of `cells` cells each (0: one color of the whole fixture) from slot 1.
   Effect 1 lays colors along the lights of its areas, or of `group`: frames of a picture, a color a cell. */
static dmx_show_t *px_rig(int n, int cells, dmx_id_t group)
{
    dmx_show_t *s = rig(0);
    for (int c = 0; c < 3; c++) CHECK(dmx_show_add_channel_type(s, (dmx_id_t)(2 + c), 1, "RGB", DMX_BLEND_HTP, 1, 0.0f) != DMX_ID_NONE);
    CHECK(dmx_show_add_fixture_type(s, 2, "Bar") == 2);
    int per = cells ? 3 * cells : 3;
    for (int i = 0; i < per; i++) CHECK(dmx_show_ft_add_channel(s, 2, (dmx_id_t)(2 + i % 3), cells ? i / 3 + 1 : 0, i + 1, DMX_RES_8BIT, 0, 0, 0.0f) == 0);
    for (int i = 0; i < n; i++) CHECK(dmx_show_add_fixture(s, (dmx_id_t)(i + 1), "bar", 2, 1, 1 + i * per) == (dmx_id_t)(i + 1));
    if (group) CHECK(dmx_show_add_group(s, group, "g") == group);
    CHECK(dmx_show_add_effect(s, 1, "px", 1.0f, 0, 0.0f) == 1);
    CHECK(dmx_show_effect_set_colors(s, 1, NULL, 0, 1, 0, DMXE_COLORS_EVEN, 1.0f) == 0);
    for (int c = 0; c < 3; c++) {
        const dmx_effect_row_t r = { .group_id = group, .channel_type = (dmx_id_t)(2 + c), .color = (dmx_eff_color_t)(DMX_EFF_RED + c),
                                     .curve_id = DMXE_CURVE_RAMP_DOWN, .direction = DMX_EFF_STILL, .offset = 1.0f, .rate = 1.0f,
                                     .buddying = 1, .wings = 1, .mode = DMX_EFF_ABSOLUTE, .size = 1.0f };
        CHECK(dmx_show_effect_add_row(s, 1, &r) == 0);
    }
    return s;
}

/* All three color rows of effect 1. */
#define EACH_ROW(s, ...) do { for (int ri_ = 0; ri_ < 3; ri_++) { dmx_effect_row_t *r_ = &(s)->effects[0].rows[ri_]; __VA_ARGS__; } } while (0)

/* Frames of a picture on fixtures: from the first frame to the stop, with the level, the programmer, rows after them, gamma
   and a recompile. */
static void test_effect_pixels(void)
{
    static const uint8_t f1[6] = { 255, 0, 128, 51, 102, 204 }, f2[6] = { 0, 255, 0, 0, 0, 255 };
    dmx_show_t *s = px_rig(3, 0, 0);
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 2, 1, 1, 0) == 0 && dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 1, 1, 1, 0) == 0);
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 1, -1, 1, 0) < 0 && dmx_show_effect_add_area(s, 9, DMX_SEL_FIXTURE, 1, 1, 1, 0) < 0);
    CHECK(dmx_show_add_cuelist(s, 1, "main", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == 1);
    CHECK(dmx_show_cuelist_add_cue(s, 1, 1.0f, "", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
    CHECK(dmx_show_cue_set(s, 1, 1.0f, 1, 0, 2, 0.4f) == 0 && dmx_show_cue_set(s, 1, 1.0f, 3, 0, 2, 0.4f) == 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL);
    if (!se) { dmx_show_destroy(s); return; }
    CHECK(dmx_show_arena_used(se) <= dmx_show_arena_estimate(se));
    dmx_show_cuelist_snap(se, 1, 1.0f);
    CHECK(dmx_show_effect_frame(se, 1, f1, 6) < 0);                                      /* stopped */
    CHECK(WIRE(se, 0.1, 40, 0, 0, 0, 0, 0, 40, 0, 0));
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(WIRE(se, 0.1, 40, 0, 0, 0, 0, 0, 40, 0, 0));                                   /* no frame yet: the cue */
    CHECK(dmx_show_effect_frame(se, 1, f1, 3) < 0 && dmx_show_effect_frame(se, 9, f1, 6) < 0 && dmx_show_effect_frame(se, 1, f1, 0) < 0);
    CHECK(dmx_show_effect_frame(se, 1, f1, 6) == 0);
    CHECK(WIRE(se, 0.1, 20, 40, 80, 100, 0, 50, 40, 0, 0));                              /* fixture 2 has the first cell */
    CHECK(WIRE(se, 3.0, 20, 40, 80, 100, 0, 50, 40, 0, 0));                              /* the last frame stays */
    dmx_show_effect_level(se, 1, 0.5f);
    CHECK(WIRE(se, 0.1, 30, 20, 40, 50, 0, 25, 40, 0, 0));                               /* half way from the cue */
    CHECK(dmx_show_programmer_set(s, 1, 0, 3, 0.9f, 0) == 0);
    dmx_show_apply_programmer(se);
    CHECK(WIRE(se, 0.1, 30, 90, 40, 50));
    dmx_show_programmer_clear(s);
    dmx_show_apply_programmer(se);
    dmx_show_effect_level(se, 1, 1.0f);

    /* a recompile that adds an area, a fixture and another order keeps what is lit until the next frame, which is a longer one */
    s->effects[0].n_areas = 0;
    for (dmx_id_t id = 1; id <= 3; id++) CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, id, 1, 1, 0) == 0);
    se = again(s, se);
    CHECK(WIRE(se, 0.1, 20, 40, 80, 100, 0, 50, 40, 0, 0));
    CHECK(dmx_show_effect_frame(se, 1, f1, 6) < 0);
    static const uint8_t f3[9] = { 0, 0, 255, 0, 255, 0, 51, 51, 51 };
    CHECK(dmx_show_effect_frame(se, 1, f3, 9) == 0 && WIRE(se, 0.1, 0, 0, 100, 0, 100, 0, 20, 20, 20));

    dmx_show_effect_level(se, 1, 0.0f);
    CHECK(WIRE(se, 0.1, 40, 0, 0, 0, 0, 0, 40, 0, 0));
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(WIRE(se, 0.1, 40, 0, 0, 0, 0, 0, 40, 0, 0));                                   /* started again: the old frame is gone */
    s->effects[0].gamma = 2.0f; dmx_show_apply_effects(se);
    static const uint8_t half[9] = { 0, 0, 255, 128, 128, 128, 0, 0, 0 };
    CHECK(dmx_show_effect_frame(se, 1, half, 9) == 0 && WIRE(se, 0.1, 0, 0, 100, 25, 25, 25, 0, 0, 0));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);

    /* a row after them works on the colors, on the same lights without a group of its own, and a later effect replaces them */
    s = px_rig(2, 0, 0);
    dmx_effect_row_t r = ROW;
    r.group_id = 0; r.channel_type = 3; r.mode = DMX_EFF_SCALE; r.curve_id = DMXE_CURVE_SQUARE_PWM; r.width = 0.5f; r.offset = 1.0f;
    CHECK(dmx_show_effect_add_row(s, 1, &r) == 0);
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 1, 1, 1, 0) == 0 && dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 2, 1, 1, 0) == 0);
    CHECK(dmx_show_add_effect(s, 2, "over", 1.0f, 0, 1.0f) == 2 && dmx_show_effect_set_colors(s, 2, NULL, 0, 1, 0, DMXE_COLORS_EVEN, 1.0f) == 0);
    CHECK(dmx_show_effect_add_row(s, 2, &s->effects[0].rows[0]) == 0 && dmx_show_effect_add_area(s, 2, DMX_SEL_FIXTURE, 2, 1, 1, 0) == 0);
    se = dmx_show_compile(s);
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(se != NULL && dmx_show_effect_frame(se, 1, f2, 6) == 0 && dmx_show_effect_frame(se, 2, f1, 3) == 0);
    CHECK(dmx_show_arena_used(se) <= dmx_show_arena_estimate(se));
    CHECK(WIRE(se, 0.25, 0, 100, 0, 100, 0, 100) && WIRE(se, 0.5, 0, 0, 0, 100, 0, 100));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* The cells of an area over the parts of its fixture: as many, fewer, more, from the last, and an area named again. */
static void test_pixel_cells(void)
{
    static const struct { int cells, reverse, red[4]; } want[] = {
        { 4, 0, { 0, 20, 40, 60 } },
        { 4, 1, { 60, 40, 20, 0 } },
        { 2, 0, { 0, 0, 20, 20 } },
        { 1, 0, { 0, 0, 0, 0 } },
        { 8, 0, { 20, 60, 100, 40 } },                                                   /* the middle of every two: 1 3 5 7 */
        { 8, 1, { 40, 100, 60, 20 } },
    };
    static const uint8_t red[8] = { 0, 51, 102, 153, 204, 255, 51, 102 };
    uint8_t rgb[24] = { 0 };
    for (int i = 0; i < 8; i++) rgb[3 * i] = red[i];
    for (size_t i = 0; i < sizeof want / sizeof *want; i++) {
        dmx_show_t *s = px_rig(1, 4, 0);
        CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 9, 3, 1, 0) == 0);                             /* a fixture that is gone still has its cells */
        CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 1, want[i].cells, 1, want[i].reverse) == 0);
        dmx_show_engine_t *se = dmx_show_compile(s);
        dmx_show_effect_level(se, 1, 1.0f);
        uint8_t frame[33] = { 255, 255, 255, 255, 255, 255, 255, 255, 255 };
        memcpy(frame + 9, rgb, sizeof rgb);
        CHECK(se != NULL && dmx_show_effect_frame(se, 1, frame, 9u + 3u * (uint32_t)want[i].cells) == 0);
        const int *w = want[i].red;
        CHECK(WIRE(se, 0.1, w[0], 0, 0, w[1], 0, 0, w[2], 0, 0, w[3], 0, 0));
        dmx_show_engine_destroy(se);
        dmx_show_destroy(s);
    }

    /* a color of the whole fixture beside cells of its own stays as it is; without cells it shows the area */
    dmx_show_t *s = px_rig(1, 2, 0);
    CHECK(dmx_show_ft_add_channel(s, 2, 2, 0, 7, DMX_RES_8BIT, 0, 0, 0.6f) == 0);
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 1, 1, 1, 0) == 0 && dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 1, 2, 1, 0) == 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(se != NULL && dmx_show_effect_frame(se, 1, rgb, 9) == 0 && WIRE(se, 0.1, 20, 0, 0, 40, 0, 0, 60));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* The cut of the running effect 1, its area k and a frame of `n` cells with only cell `lit` red. */
static uint32_t px_cut(const dmx_show_engine_t *se)
{
    dmx_effect_run_t r;
    return dmx_show_effect_run(se, 0, &r) == 0 ? r.cut : 0;
}
static int px_send(dmx_show_engine_t *se, int n, int lit)
{
    uint8_t rgb[3 * 32] = { 0 };
    rgb[3 * lit] = 255;
    return dmx_show_effect_frame(se, 1, rgb, 3u * (uint32_t)n);
}

/* An area of a group goes over the lights of all its fixtures, with a cell for each unless it has numbers of its own, and
   follows the group. Other columns, rows and direction, gamma included, take no compile: the engine of before shows them. */
static void test_pixel_groups(void)
{
    dmx_show_t *s = px_rig(3, 2, 0);                                                      /* 2 cells each: slots 1 4 | 7 10 | 13 16 */
    CHECK(dmx_show_add_group(s, 1, "two") == 1);
    CHECK(dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 1, 0, 0) == 0 && dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 3, 0, 0) == 0);
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_GROUP, 9, 0, 1, 0) == 0);               /* a group that is gone has one cell */
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_GROUP, 1, 0, 1, 0) == 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL);
    if (!se) { dmx_show_destroy(s); return; }
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(dmx_show_effect_cells(se, 1, 0) == 1 && dmx_show_effect_cells(se, 1, 1) == 4 && dmx_show_effect_cells(se, 1, 2) == -1);
    CHECK(px_send(se, 5, 3) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0));   /* its third: fixture 3, cell 1 */

    /* live: the same engine, cut anew */
    effect_area_t *a = &s->effects[0].areas[1];
    const uint32_t cut = px_cut(se);
    a->reverse = 1; dmx_show_apply_effects(se);
    CHECK(px_cut(se) == cut && px_send(se, 5, 1) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100));
    a->columns = 2; dmx_show_apply_effects(se);                                           /* a cell a fixture */
    CHECK(WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100));               /* what is lit stays until a frame of the new cut */
    a->reverse = 0; dmx_show_apply_effects(se);
    CHECK(px_send(se, 5, 1) < 0 && px_send(se, 3, 1) == 0 && WIRE(se, 0.1, 100, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    a->rows = 0; dmx_show_apply_effects(se);                                              /* 2 x 2 */
    CHECK(dmx_show_effect_cells(se, 1, 1) == 4 && px_cut(se) == cut);
    a->columns = 0; a->rows = 3; dmx_show_apply_effects(se);                              /* 2 x 3: the last two are nobody's */
    CHECK(dmx_show_effect_cells(se, 1, 1) == 6 && px_cut(se) != cut);
    CHECK(px_send(se, 7, 4) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100) && px_send(se, 7, 6) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    /* a cell for each place: two lights a block, two mirrored parts, a pattern of three, fixtures */
    a->columns = 0; a->rows = 1;
    EACH_ROW(s, r_->buddying = 2); dmx_show_apply_effects(se);
    CHECK(dmx_show_effect_cells(se, 1, 1) == 2 && px_send(se, 3, 2) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 100));
    EACH_ROW(s, r_->buddying = 1; r_->wings = 2); dmx_show_apply_effects(se);
    CHECK(dmx_show_effect_cells(se, 1, 1) == 2 && px_send(se, 3, 1) == 0 && WIRE(se, 0.1, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100));
    EACH_ROW(s, r_->wings = 1; r_->repeat = 3); dmx_show_apply_effects(se);
    CHECK(dmx_show_effect_cells(se, 1, 1) == 3 && px_send(se, 4, 1) == 0 && WIRE(se, 0.1, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100));
    EACH_ROW(s, r_->repeat = 0; r_->whole = 1); dmx_show_apply_effects(se);
    CHECK(dmx_show_effect_cells(se, 1, 1) == 2 && px_send(se, 3, 2) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 100));
    EACH_ROW(s, r_->whole = 0);
    dmx_show_engine_destroy(se);

    /* a fixture that comes into the group has its cells after a compile, here the last ones, and an area of its own replaces them */
    CHECK(dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 2, 0, 0) == 0);
    se = dmx_show_compile(s);
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(dmx_show_effect_cells(se, 1, 1) == 6 && px_send(se, 7, 5) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    dmx_show_engine_destroy(se);
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 2, 1, 1, 0) == 0);
    se = dmx_show_compile(s);
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(px_send(se, 8, 7) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 100, 0, 0, 100, 0, 0, 0, 0, 0, 0));
    CHECK(px_send(se, 8, 4) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100));

    /* a frame has no more cells than a sampler reads: the rest of the lights share them */
    a = s->effects[0].areas;
    a[0].columns = DMX_COLORS_MAX - 4; a[0].rows = 1; dmx_show_apply_effects(se);
    CHECK(dmx_show_effect_cells(se, 1, 1) == 3 && dmx_show_effect_cells(se, 1, 2) == 1);
    static uint8_t big[3 * DMX_COLORS_MAX];
    big[3 * (DMX_COLORS_MAX - 3)] = 255;                                                  /* the middle one of the three: fixture 3 */
    CHECK(dmx_show_effect_frame(se, 1, big, sizeof big) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 100));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* The red channels of `n` lights, 3 slots each, as digits 0..9 of ten percent. */
static const char *px_reds(dmx_show_engine_t *se, int n)
{
    static char out[64];
    uint8_t w[512];
    dmx_show_tick(se, 100000);
    if (dmx_show_wire_u8(se, 1, w) != 0) return "";
    for (int i = 0; i < n; i++) out[i] = (char)('0' + (w[3 * i] * 10 + 127) / 255 % 10);
    out[n] = 0;
    return out;
}
static int reds_are(dmx_show_engine_t *se, const char *want)
{
    const char *got = px_reds(se, (int)strlen(want));
    if (strcmp(got, want)) fprintf(stderr, "reds: %s, not %s\n", got, want);
    return !strcmp(got, want);
}

/* A palette: tones with their shares go over the lights of a group in every way there is, over parts or whole fixtures, each
   area with a palette of its own, and all of it without a compile. */
static void test_palette(void)
{
    enum { EVEN = DMXE_COLORS_EVEN, SHARE = DMXE_COLORS_SHARE, SMOOTH = DMXE_COLORS_SMOOTH, RING = DMXE_COLORS_RING };
    /* red 0.1 0.2 0.3, half, a quarter and a quarter of the picture; then three times 0.9 */
    static const uint8_t frame[24] = { 26, 0, 0, 128, 51, 0, 0, 64, 77, 0, 0, 63, 230, 0, 0, 85, 230, 0, 0, 85, 230, 0, 0, 85 };
    static const struct { int steps, repeat, block, shuffle, whole, reverse; const char *reds; } want[] = {
        { EVEN,   0, 1, 0, 0, 0, "1111222233339999" },
        { EVEN,   0, 1, 0, 0, 1, "3333222211119999" },
        { EVEN,   0, 1, 0, 1, 0, "1111222233339999" },
        { SHARE,  0, 1, 0, 0, 0, "1111112223339999" },
        { SHARE,  0, 1, 0, 1, 0, "1111111133339999" },                                    /* the middle fixture is just inside the first half */
        { EVEN,   3, 1, 0, 0, 0, "1231231231239999" },
        { EVEN,   3, 1, 0, 1, 1, "3333222211119999" },
        { EVEN,   2, 1, 0, 0, 0, "1212121212129999" },                                    /* two places for three tones: the most common ones */
        { SMOOTH, 0, 1, 0, 1, 0, "1111222233339999" },
        { SHARE,  0, 6, 1, 0, 0, "1111112222229999" },                                    /* mixed: 2, 3, 4 and 6 blocks */
        { SHARE,  0, 4, 1, 0, 0, "1111333311119999" },
        { SHARE,  0, 3, 1, 0, 0, "1112221113339999" },
        { SHARE,  0, 2, 1, 0, 0, "1122113322119999" },
    };
    dmx_show_t *s = px_rig(4, 4, 0);                                                      /* 4 lights each: 1 2 3 in a group, 4 by itself */
    CHECK(dmx_show_add_group(s, 1, "three") == 1 && dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 1, 1, 3) == 0);
    CHECK(dmx_show_effect_set_colors(s, 9, NULL, 0, 1, 3, EVEN, 1.0f) < 0 && dmx_show_effect_set_colors(s, 1, NULL, 0, 1, DMX_TONES_MAX + 1, EVEN, 1.0f) < 0);
    CHECK(dmx_show_effect_set_colors(s, 1, NULL, 0, 1, 3, RING + 1, 1.0f) < 0 && dmx_show_effect_set_colors(s, 1, NULL, 0, 1, 3, EVEN, 1.0f) == 0);
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_GROUP, 1, 0, 1, 0) == 0 && dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 4, 1, 1, 0) == 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL);
    if (!se) { dmx_show_destroy(s); return; }
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(px_cut(se) == 0 && dmx_show_effect_cells(se, 1, 0) == 3 && dmx_show_effect_frame(se, 1, frame, 12) < 0);
    effect_t *e = &s->effects[0];
    effect_area_t *a = &e->areas[0];
    CHECK(dmx_show_effect_frame(se, 1, frame, sizeof frame) == 0);                        /* one frame: the settings alone change the picture */
    for (size_t i = 0; i < sizeof want / sizeof *want; i++) {
        e->steps = want[i].steps; a->reverse = want[i].reverse;
        EACH_ROW(s, r_->repeat = want[i].repeat; r_->buddying = want[i].block; r_->shuffle = want[i].shuffle; r_->whole = want[i].whole);
        dmx_show_apply_effects(se);
        if (!reds_are(se, want[i].reds)) { fprintf(stderr, "  palette %zu\n", i); CHECK(0); }
    }

    /* mixed up: as many as the shares say, not side by side, and where they are does not change */
    EACH_ROW(s, r_->buddying = 1); dmx_show_apply_effects(se);
    char mixed[17];
    strcpy(mixed, px_reds(se, 16));
    int count[10] = { 0 }, turns = 0;
    for (int i = 0; i < 12; i++) { count[mixed[i] - '0']++; turns += i && mixed[i] != mixed[i - 1]; }
    CHECK(count[1] == 6 && count[2] == 3 && count[3] == 3 && turns > 6);
    CHECK(dmx_show_effect_frame(se, 1, frame, sizeof frame) == 0 && reds_are(se, mixed));

    /* smooth has the tones themselves at the ends and mixes them between; as a ring it ends where it began */
    static const uint8_t ends[16] = { 0, 0, 0, 128, 255, 0, 0, 127 };
    EACH_ROW(s, r_->shuffle = 0);
    e->steps = SMOOTH; e->tones = 2; dmx_show_apply_effects(se);
    CHECK(dmx_show_effect_frame(se, 1, frame, sizeof frame) < 0 && dmx_show_effect_frame(se, 1, ends, 16) == 0);
    uint8_t w[512];
    dmx_show_tick(se, 100000);
    CHECK(dmx_show_wire_u8(se, 1, w) == 0);
    for (int i = 0; i < 12; i++) CHECK(abs(w[3 * i] - 255 * i / 11) <= 1);
    e->steps = RING; dmx_show_apply_effects(se);
    dmx_show_tick(se, 100000);
    CHECK(dmx_show_wire_u8(se, 1, w) == 0);
    for (int i = 0; i < 12; i++) CHECK(abs(w[3 * i] - (i < 6 ? 2 * i + 1 : 23 - 2 * i) * 255 / 12) <= 1);

    /* more tones than lights: the first ones, which are the most common; one tone is everywhere; no share at all is the first */
    e->tones = 16; e->steps = EVEN; dmx_show_apply_effects(se);
    uint8_t many[2 * 4 * 16] = { 0 };
    for (int i = 0; i < 9; i++) many[4 * i] = (uint8_t)(26 * (i + 1));
    CHECK(dmx_show_effect_frame(se, 1, many, sizeof many) == 0 && reds_are(se, "1234567890000000"));
    for (int steps = EVEN; steps <= RING; steps++) {
        static const uint8_t one[8] = { 128 };
        e->tones = 1; e->steps = steps; dmx_show_apply_effects(se);
        CHECK(dmx_show_effect_frame(se, 1, one, 8) == 0 && reds_are(se, "5555555555550000"));
    }

    /* without tones the areas have cells of the picture again, which have no shares */
    e->tones = 0; e->steps = SHARE; a->columns = 1; dmx_show_apply_effects(se);
    static const uint8_t cells[6] = { 77, 0, 0, 128, 0, 0 };
    CHECK(dmx_show_effect_frame(se, 1, cells, 6) == 0 && reds_are(se, "3333333333335555"));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* The slots of light 1 in percent, with a list of colors: `rgb` n of them. */
static void colors(dmx_show_t *s, int steps, int n, const uint8_t *rgb)
{ CHECK(dmx_show_effect_set_colors(s, 1, rgb, n, 0, 0, steps, 1.0f) == 0); }

/* A list of colors that the curve goes through, on a group: along the lights, in time, what each channel takes, mixed in
   as any level, from a list or from a stream of any length. */
static void test_effect_colors(void)
{
    static const uint8_t three[9] = { 26, 0, 0, 51, 0, 0, 77, 0, 0 }, two[6] = { 51, 102, 204, 255, 153, 0 };
    dmx_show_t *s = px_rig(6, 0, 1);
    CHECK(dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 1, 1, 6) == 0);
    colors(s, DMXE_COLORS_EVEN, 0, NULL);
    dmx_effect_row_t *rows = s->effects[0].rows;
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL);
    if (!se) { dmx_show_destroy(s); return; }
    CHECK(dmx_show_arena_used(se) <= dmx_show_arena_estimate(se));
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(dmx_show_programmer_set(s, 2, 0, 2, 0.4f, 0) == 0);
    CHECK(reds_are(se, "000000"));                                                        /* no colors at all: nothing is touched */
    colors(s, DMXE_COLORS_EVEN, 3, three); dmx_show_apply_effects(se);
    CHECK(reds_are(se, "112233") && dmx_show_effect_frame(se, 1, three, 9) < 0);          /* at once, and it takes no frames */

    /* it runs forward over the lights, backward, and one after another without a spread */
    EACH_ROW(s, r_->direction = DMX_EFF_FORWARD); dmx_show_apply_effects(se);
    dmx_show_effect_seek(se, 1, -0.1);                                                    /* px_reds goes on 0.1 */
    CHECK(reds_are(se, "112233"));
    dmx_show_effect_seek(se, 1, 1.0 / 6 - 0.1);
    CHECK(reds_are(se, "311223"));
    dmx_show_effect_seek(se, 1, 5.0 / 6 - 0.1);
    CHECK(reds_are(se, "122331"));
    EACH_ROW(s, r_->offset = 0.0f; r_->curve_id = DMXE_CURVE_RAMP); dmx_show_apply_effects(se);
    dmx_show_effect_seek(se, 1, 0.05);
    CHECK(reds_are(se, "111111"));
    dmx_show_effect_seek(se, 1, 0.75);
    CHECK(reds_are(se, "333333"));
    EACH_ROW(s, r_->offset = 1.0f; r_->curve_id = DMXE_CURVE_RAMP_DOWN; r_->direction = DMX_EFF_STILL);

    /* every place once more: fewer lights than colors have the first ones */
    EACH_ROW(s, r_->repeat = 2); dmx_show_apply_effects(se);
    CHECK(reds_are(se, "121212"));
    EACH_ROW(s, r_->repeat = 0; r_->wings = 2); dmx_show_apply_effects(se);
    CHECK(reds_are(se, "123321"));
    EACH_ROW(s, r_->wings = 1);

    /* red, green, blue as they are, white the least of them and a level the most */
    colors(s, DMXE_COLORS_SMOOTH, 2, two); dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 20, 40, 80, 36, 44, 64) && WIRE(se, 0.0, 20, 40, 80));
    rows[0].color = DMX_EFF_WHITE; rows[1].color = DMX_EFF_LEVEL; dmx_show_apply_effects(se);
    uint8_t w[512];
    dmx_show_tick(se, 1000);
    CHECK(dmx_show_wire_u8(se, 1, w) == 0);
    CHECK(near(w[0], 51) && near(w[1], 204) && near(w[2], 204) && near(w[15], 0) && near(w[16], 255) && near(w[17], 0));
    rows[0].color = DMX_EFF_RED; rows[1].color = DMX_EFF_GREEN;

    /* mixed in like any level: half of it, and only as a dimmer after another compile */
    colors(s, DMXE_COLORS_EVEN, 1, two); rows[0].size = 0.5f; rows[1].mode = DMX_EFF_ATTRACTED; rows[1].size = 0.5f; dmx_show_apply_effects(se);
    CHECK(WIRE(se, 0.0, 10, 20, 80));
    CHECK(dmx_show_programmer_set(s, 1, 0, 2, 1.0f, 0) == 0);
    rows[0].mode = DMX_EFF_SCALE; rows[0].size = 1.0f;
    se = again(s, se);
    CHECK(WIRE(se, 0.0, 20, 20, 80, 8));                                                  /* the programmer's 100 and 40 % by a fifth */
    dmx_show_programmer_clear(s);
    rows[0].mode = rows[1].mode = DMX_EFF_ABSOLUTE; rows[1].size = 1.0f;

    /* frames of any length for the groups of the rows: another program sends them. The list stays until the first one */
    CHECK(dmx_show_effect_set_colors(s, 1, two, 1, 1, 0, DMXE_COLORS_EVEN, 1.0f) == 0);
    se = again(s, se);
    CHECK(reds_are(se, "000000"));
    dmx_show_effect_set_colors(s, 1, three, 3, 0, 0, DMXE_COLORS_EVEN, 1.0f); dmx_show_apply_effects(se);
    dmx_show_effect_set_colors(s, 1, three, 3, 1, 0, DMXE_COLORS_EVEN, 1.0f); dmx_show_apply_effects(se);
    CHECK(reds_are(se, "112233"));
    static const uint8_t six[18] = { 26, 0, 0, 51, 0, 0, 77, 0, 0, 102, 0, 0, 128, 0, 0, 153, 0, 0 };
    CHECK(dmx_show_effect_frame(se, 1, six, 18) == 0 && reds_are(se, "123456"));
    CHECK(dmx_show_effect_frame(se, 1, six, 17) < 0 && dmx_show_effect_frame(se, 1, six, 6) == 0 && reds_are(se, "111222"));
    se = again(s, se);
    CHECK(reds_are(se, "111222"));                                                        /* it lasts through a compile */
    dmx_show_effect_level(se, 1, 0.0f); dmx_show_effect_level(se, 1, 1.0f);
    CHECK(reds_are(se, "000000"));                                                        /* and not through a new start */
    s->effects[0].tones = 2; s->effects[0].steps = DMXE_COLORS_SHARE; dmx_show_apply_effects(se);
    static const uint8_t shares[12] = { 26, 0, 0, 200, 77, 0, 0, 40, 51, 0, 0, 0 };
    CHECK(dmx_show_effect_frame(se, 1, shares, 12) == 0 && reds_are(se, "111113"));

    /* a color for each light at random, the same one on all its channels, and not the same for long */
    s->effects[0].framed = s->effects[0].tones = 0;
    static const uint8_t pure[9] = { 255, 0, 0, 0, 255, 0, 0, 0, 255 };
    colors(s, DMXE_COLORS_EVEN, 3, pure);
    EACH_ROW(s, r_->direction = DMX_EFF_FORWARD; r_->curve_id = DMXE_CURVE_RANDOM; r_->offset = 0.0f);
    dmx_show_apply_effects(se);
    int seen[3] = { 0 };
    for (int t = 0; t < 40; t++) {
        dmx_show_tick(se, 125000);
        CHECK(dmx_show_wire_u8(se, 1, w) == 0);
        for (int i = 0; i < 6; i++) { CHECK(w[3 * i] + w[3 * i + 1] + w[3 * i + 2] == 255); for (int c = 0; c < 3; c++) seen[c] += w[3 * i + c] == 255; }
    }
    for (int c = 0; c < 3; c++) CHECK(seen[c] > 48 && seen[c] < 112);                     /* 80 of 240 each */
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);

    /* a list on the areas of an effect: whole in each of them */
    s = px_rig(5, 0, 0);
    CHECK(dmx_show_add_group(s, 1, "g") == 1 && dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 1, 1, 3) == 0);
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_GROUP, 1, 0, 1, 1) == 0 && dmx_show_effect_add_area(s, 1, DMX_SEL_FIXTURE, 5, 0, 1, 0) == 0);
    colors(s, DMXE_COLORS_EVEN, 3, three);
    se = dmx_show_compile(s);
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(se != NULL && reds_are(se, "32101"));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* A wave and the cells of a picture go along the group, not the patch: 3 1 2 here, whatever order the fixtures were made in. */
static void test_group_order(void)
{
    dmx_show_t *s = px_rig(2, 0, 0);
    CHECK(dmx_show_delete_fixture(s, 1) == 0 && dmx_show_add_fixture(s, 3, "bar", 2, 1, 7) == 3 && dmx_show_add_fixture(s, 1, "bar", 2, 1, 1) == 1);
    CHECK(dmx_show_add_group(s, 1, "g") == 1 && dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 3, 0, 0) == 0 && dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 1, 1, 3) == 0);
    CHECK(ids_are(s, 1, "3 1 2"));
    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_GROUP, 1, 0, 1, 0) == 0);
    dmx_effect_row_t r = ROW;                                                             /* green: a third of the ramp apart */
    r.channel_type = 3; r.offset = 1.0f;
    CHECK(dmx_show_add_effect(s, 2, "wave", 1.0f, 0, 0.0f) == 2 && dmx_show_effect_add_row(s, 2, &r) == 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL);
    if (!se) { dmx_show_destroy(s); return; }
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(px_send(se, 3, 0) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 100, 0, 0));
    CHECK(px_send(se, 3, 1) == 0 && WIRE(se, 0.1, 100, 0, 0, 0, 0, 0, 0, 0, 0));
    dmx_show_effect_level(se, 1, 0.0f);
    dmx_show_effect_level(se, 2, 1.0f);
    CHECK(WIRE(se, 0.1, 0, 77, 0, 0, 43, 0, 0, 10, 0));                                   /* 3 leads, then 1, then 2 */
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

/* One line of a group: fixtures or groups from..to, their parts a..b, every nth. */
static void line(dmx_show_t *s, dmx_id_t g, int plus, dmx_sel_target_t target, dmx_id_t from, dmx_id_t to, int a, int b, int every)
{
    CHECK(dmx_show_group_add_line(s, g, plus, target, from, from != to, to) == 0 && dmx_show_group_line_parts(s, g, a, b, every) == 0);
}

/* Parts of fixtures and every nth: what a group selects, and what a wave, a picture and the master of the group do with it. */
static void test_group_parts(void)
{
    dmx_show_t *s = px_rig(3, 4, 0);                                                   /* cells 1..4 each: 12 slots a fixture */
    for (dmx_id_t g = 1; g <= 9; g++) CHECK(dmx_show_add_group(s, g, "g") == g);
    line(s, 1, 1, DMX_SEL_FIXTURE, 1, 2, 1, 2, 1);
    line(s, 2, 1, DMX_SEL_FIXTURE, 2, 1, 4, 1, 2);                                        /* counts down */
    line(s, 3, 1, DMX_SEL_FIXTURE, 1, 3, 0, 0, 2);                                        /* odd fixtures */
    line(s, 3, 0, DMX_SEL_FIXTURE, 1, 1, 2, 3, 1);
    line(s, 4, 1, DMX_SEL_FIXTURE, 3, 3, 3, 0, 1);                                        /* one cell */
    line(s, 5, 1, DMX_SEL_GROUP, 1, 2, 0, 0, 1);                                          /* all of 1, then the rest of 2 */
    line(s, 6, 1, DMX_SEL_GROUP, 3, 3, 1, 4, 3);                                          /* each third cell of its fixtures */
    line(s, 7, 1, DMX_SEL_FIXTURE, 1, 3, 9, 12, 1);                                       /* cells that no fixture has */
    line(s, 8, 1, DMX_SEL_FIXTURE, 2, 3, 0, 0, 2);                                        /* counts what is there, from the first */
    CHECK(ids_are(s, 1, "1.1 1.2 2.1 2.2") && ids_are(s, 2, "2.4 2.2 1.4 1.2") && ids_are(s, 3, "1.1 1.4 3.1 3.2 3.3 3.4"));
    CHECK(ids_are(s, 4, "3.3") && ids_are(s, 5, "1.1 1.2 2.1 2.2 2.4 1.4") && ids_are(s, 6, "1.1 3.1 3.4") && ids_are(s, 7, "") && ids_are(s, 8, "2.1 2.2 2.3 2.4"));
    CHECK(dmx_show_group_line_parts(s, 9, 1, 2, 1) < 0 && dmx_show_group_line_parts(s, 1, -1, 2, 1) < 0);

    CHECK(dmx_show_effect_add_area(s, 1, DMX_SEL_GROUP, 2, 0, 1, 0) == 0);
    dmx_effect_row_t r = ROW;
    r.group_id = 5; r.channel_type = 3; r.offset = 1.0f;                                  /* six cells: a sixth of the ramp apart */
    CHECK(dmx_show_add_effect(s, 2, "wave", 1.0f, 0, 0.0f) == 2 && dmx_show_effect_add_row(s, 2, &r) == 0);
    dmx_show_engine_t *se = dmx_show_compile(s);
    CHECK(se != NULL);
    if (!se) { dmx_show_destroy(s); return; }
    dmx_show_effect_level(se, 1, 1.0f);
    CHECK(dmx_show_effect_cells(se, 1, 0) == 4);
    CHECK(px_send(se, 4, 0) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0));    /* 2.4 */
    CHECK(px_send(se, 4, 3) == 0 && WIRE(se, 0.1, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));    /* 1.2 */
    dmx_show_group_master(se, 1, 0.5f);                                                   /* 1.2 is in group 1, 1.4 is not */
    CHECK(WIRE(se, 0.1, 0, 0, 0, 50) && px_send(se, 4, 2) == 0 && WIRE(se, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100));
    dmx_show_group_master(se, 1, 1.0f);
    dmx_show_effect_level(se, 1, 0.0f);
    dmx_show_effect_level(se, 2, 1.0f);
    CHECK(WIRE(se, 0.1, 0, 10, 0, 0, 93, 0, 0, 0, 0, 0, 27, 0, 0, 77, 0, 0, 60, 0, 0, 0, 0, 0, 43, 0));
    s->effects[1].rows[0].whole = 1; dmx_show_apply_effects(se);                          /* two fixtures, though it comes back to 1 */
    CHECK(WIRE(se, 0.1, 0, 20, 0, 0, 20, 0, 0, 0, 0, 0, 20, 0, 0, 70, 0, 0, 70, 0, 0, 0, 0, 0, 70, 0));
    dmx_show_engine_destroy(se);
    dmx_show_destroy(s);
}

static void test_sacn_packets(void)
{
    static const uint8_t cid[16] = { 1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16 };
    uint8_t dmx[512];
    for (int i = 0; i < 512; i++) dmx[i] = (uint8_t)i;
    uint8_t p[SACN_DATA_LEN];
    CHECK(sacn_build_data(p, cid, "dmx-engine", 100, 7, 0x40, 513, dmx) == 638);
    CHECK(be16(p) == 0x0010 && be16(p + 2) == 0);
    CHECK(!memcmp(p + 4, "ASC-E1.17\0\0\0", 12));
    CHECK(be16(p + 16) == (0x7000 | 622) && be32(p + 18) == 4 && !memcmp(p + 22, cid, 16));
    CHECK(be16(p + 38) == (0x7000 | 600) && be32(p + 40) == 2 && !strcmp((const char *)p + 44, "dmx-engine"));
    CHECK(p[108] == 100 && be16(p + 109) == 0 && p[111] == 7 && p[112] == 0x40 && be16(p + 113) == 513);
    CHECK(be16(p + 115) == (0x7000 | 523) && p[117] == 2 && p[118] == 0xa1);
    CHECK(be16(p + 119) == 0 && be16(p + 121) == 1 && be16(p + 123) == 513 && p[125] == 0);
    CHECK(p[126] == 0 && p[126 + 511] == 255);

    uint16_t unis[3] = { 9, 2, 5 };
    uint8_t d[120 + 6];
    CHECK(sacn_build_discovery(d, cid, "dmx-engine", unis, 3) == 126);
    CHECK(be16(d + 16) == (0x7000 | 110) && be32(d + 18) == 8);
    CHECK(be16(d + 38) == (0x7000 | 88) && be32(d + 40) == 2 && be32(d + 108) == 0);
    CHECK(be16(d + 112) == (0x7000 | 14) && be32(d + 114) == 1 && d[118] == 0 && d[119] == 0);
    CHECK(be16(d + 120) == 2 && be16(d + 122) == 5 && be16(d + 124) == 9);

    CHECK(sacn_uni_from_artnet(0, 0, 0) == 1);
    CHECK(sacn_uni_from_artnet(1, 2, 3) == 256 + 32 + 3 + 1);
    CHECK(sacn_uni_from_artnet(127, 15, 15) == 32768);
}

/* 23:59:58:21 at every rate, as a MIDI Time Code sender splits it (the last quarter is 0rrh). */
static void test_timecode_quarters(void)
{
    static const float fps[4] = { 24.0f, 25.0f, 30.0f, 30.0f };
    for (int rate = 0; rate < 4; rate++) {
        const int q[8] = { 21 & 15, 21 >> 4, 58 & 15, 58 >> 4, 59 & 15, 59 >> 4, 23 & 15, rate << 1 | 23 >> 4 };
        tc_clock_t c;
        tc_clock_init(&c);
        for (int i = 0; i < 8; i++) CHECK(tc_qf(&c, (uint8_t)(i << 4 | q[i]), 1000 * i) == (i == 7));
        int h, m, s, f;
        tc_hmsf(tc_pos(&c), c.fps, &h, &m, &s, &f);
        CHECK(c.source == TC_SRC_MTC && c.fps == fps[rate]);
        CHECK(h == 23 && m == 59 && s == 58 && f == 21);
    }
}

/* An engine that starts while a cue is on stage (a takeover, a restart) shows it from its first frame on, also when no
   time has passed until then. */
static void snap_cue(void *tree, int fresh)
{
    CHECK(fresh);
    dmx_show_cuelist_snap(tree_engine(tree), 1, 1.0f);
}
static void test_first_frame(void)
{
    tree_ctx_t *t = tree_create();
    dmx_show_t *s = tree_show(t);
    CHECK(dmx_show_add_family(s, 1, "Dimmers", DMX_BLEND_HTP, 1) == 1);
    CHECK(dmx_show_add_channel_type(s, 1, 1, "Dimmer", DMX_BLEND_HTP, 1, 0.0f) == 1);
    CHECK(dmx_show_add_fixture_type(s, 1, "Par") == 1);
    CHECK(dmx_show_ft_add_channel(s, 1, 1, 0, 1, DMX_RES_8BIT, 0, 0, 0.0f) == 0);
    CHECK(dmx_show_add_fixture(s, 1, "par", 1, 1, 1) == 1);
    CHECK(dmx_show_add_cuelist(s, 1, "main", DMX_CL_NORMAL, DMX_TRACK_NONE, 0.0f, 0.0f) == 1);
    CHECK(dmx_show_cuelist_add_cue(s, 1, 1.0f, "full", 0.0f, 0.0f, 0.0f) != DMX_ID_NONE);
    CHECK(dmx_show_cue_set(s, 1, 1.0f, 1, 0, 1, 1.0f) == 0);
    tree_set_callbacks(t, NULL, snap_cue, t);
    CHECK(tree_compile(t) == 0);
    tree_frame(t, 0, 1000);
    uint8_t wire[512] = { 0 };
    CHECK(dmx_show_wire_u8(tree_engine(t), 1, wire) == 0);
    CHECK(wire[0] == 255);
    tree_destroy(t);
}

int main(void)
{
    test_first_frame();
    test_grow();
    test_compile_wire();
    test_shared_addresses();
    test_values();
    test_groups();
    test_effect_modes();
    test_effect_programmer();
    test_effect_wave();
    test_effect_time();
    test_effect_follow();
    test_effect_cells();
    test_effect_pixels();
    test_pixel_cells();
    test_pixel_groups();
    test_palette();
    test_effect_colors();
    test_group_order();
    test_group_parts();
    test_cue_effects();
    test_cuelist_off();
    test_cuelist_order();
    test_cue_kept();
    test_sacn_packets();
    test_timecode_quarters();
    if (g_fail) fprintf(stderr, "test_core: %d failure(s)\n", g_fail);
    else printf("test_core: all ok\n");
    return g_fail;
}

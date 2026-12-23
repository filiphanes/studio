/* test_core.c — the engine core and the sACN encoder, without a network or zenoh-pico.
 *
 *   make test      builds it with AddressSanitizer and runs it; the exit code is the failure count.
 *
 * Covers: lists that grow as used (past the first allocation, up to a cap), deletes that free inner lists,
 * compile → tick → wire bytes, and E1.31 data and discovery packet layout. */

#include "dmx_show.h"
#include "dmx_show_internal.h"
#include "sacn.h"
#include "server/tc_clock.h"

#include <stdio.h>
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
    CHECK(dmx_show_group_fixture_ids(s, 1, ids, 8) == 4 && ids[0] == 1 && ids[3] == 4);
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

int main(void)
{
    test_grow();
    test_compile_wire();
    test_sacn_packets();
    test_timecode_quarters();
    if (g_fail) fprintf(stderr, "test_core: %d failure(s)\n", g_fail);
    else printf("test_core: all ok\n");
    return g_fail;
}

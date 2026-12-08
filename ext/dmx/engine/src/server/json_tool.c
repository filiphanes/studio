/* json_tool — golden-dump + serialization bench for the server JSON layer.
 *
 *   json_tool dump <manifest.json> <runtime.json>
 *       Build a deterministic rich show, compile, drive the engine with
 *       FIXED tick deltas (deterministic engine clock), do live ops, then
 *       write the two operator-console JSON documents. Used to golden-
 *       compare the hand-rolled writer vs the yyjson writer (semantic
 *       equality via c/server/test_json.mjs).
 *
 *   json_tool bench [iters]
 *       Build a LARGE show and time manifest/runtime serialization
 *       (ns/doc) — the before/after number for the yyjson migration.
 *
 * Build: make -C c json_tool   (links show_json.c + dmx_show + dag)
 */
#include "../dmx_show.h"
#include "golden_show.h"
#include "show_json.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>



/* ── large show (bench mode) ───────────────────────────────────────
   n_cl overrides the cuelist count: ≥9 at N=1280 attrs used to be the
   compile-arena overflow repro (todo/24) — kept as a regression. */
static dmx_show_t *build_big_show(int n_cl)
{
    enum { N_FIX = 128, CUES_CL = 16, N_PRE = 64, N_EFF = 16 };
    #define CK(s, stage) do { if (dmx_show_error(s)) { fprintf(stderr, "[%s] %s\n", stage, dmx_show_error(s)); return s; } } while (0)
    dmx_show_t *s = dmx_show_create();
    dmx_show_add_family(s, 1, "Dimmers", DMX_BLEND_HTP, 1);
    dmx_show_add_family(s, 2, "Color", DMX_BLEND_LTP, 0);
    for (int c = 0; c < 8; c++) {
        char n[32];
        snprintf(n, sizeof n, "ct%d", c);
        dmx_show_add_channel_type(s, (dmx_id_t)(c + 1), (dmx_id_t)(c < 2 ? 1 : 2),
                                  n, c < 2 ? DMX_BLEND_HTP : DMX_BLEND_LTP,
                                  c < 2, 0.0f);
    }
    dmx_show_add_fixture_type(s, 1, "Big Rig");
    for (int c = 0; c < 10; c++)
        dmx_show_ft_add_channel(s, 1, (dmx_id_t)(c % 8 + 1), 0, c + 1,
                                c == 9 ? DMX_RES_16BIT : DMX_RES_8BIT, 0, 0, 0.0f);
    for (int f = 1; f <= N_FIX; f++) {
        char n[32];
        snprintf(n, sizeof n, "Fixture %d", f);
        dmx_show_add_fixture(s, (dmx_id_t)f, n, 1,
                             (dmx_id_t)(1 + (f - 1) / 42), (dmx_id_t)(1 + (f - 1) % 42 * 11));
    }
    for (int g = 1; g <= 16; g++) {
        char n[32];
        snprintf(n, sizeof n, "Group %d", g);
        dmx_show_add_group(s, (dmx_id_t)g, n);
        dmx_show_group_add_line(s, (dmx_id_t)g, 1, DMX_SEL_FIXTURE,
                                (dmx_id_t)g, 1, (dmx_id_t)(N_FIX - g));
    }    for (int p = 1; p <= N_PRE; p++) {
        char n[32];
        snprintf(n, sizeof n, "Preset %d", p);
        dmx_show_add_preset(s, (dmx_id_t)p, n, DMX_PRESET_SUBFIXTURE);
        for (int v = 0; v < 32; v++)
            dmx_show_preset_add_value(s, (dmx_id_t)p, (dmx_id_t)(v + 1), 0,
                                      (dmx_id_t)(v % 8 + 1), 0.25f * (v % 4));
    }
    for (int cl = 1; cl <= n_cl; cl++) {
        char n[32];
        snprintf(n, sizeof n, "Cuelist %d", cl);
        dmx_show_add_cuelist(s, (dmx_id_t)cl, n, DMX_CL_NORMAL, DMX_TRACK_NONE,
                             1.0f, 1.0f);
        for (int c = 1; c <= CUES_CL; c++) {
            char cn[40];
            snprintf(cn, sizeof cn, "Cue %d.%d", cl, c);
            dmx_show_cuelist_add_cue(s, (dmx_id_t)cl, (float)c, cn,
                                     0.5f, 0.0f, 0.0f);
            CK(s, "add_cue");
            for (int e = 0; e < 16; e++)
                dmx_show_cue_set(s, (dmx_id_t)cl, (float)c, (dmx_id_t)(e + 1), 0,
                                 (dmx_id_t)(e % 8 + 1), 0.125f * e);
            CK(s, "cue_set");
        }
        CK(s, "cuelist");
    }
    for (int ef = 1; ef <= N_EFF; ef++) {
        char n[32];
        snprintf(n, sizeof n, "Effect %d", ef);
        dmx_show_add_effect(s, (dmx_id_t)ef, n, 1.0f, 1.0f);
        for (int r = 0; r < 4; r++) {
            dmx_effect_row_desc_t rd = {
                (dmx_id_t)(r + 1), DMXE_CURVE_SINE, 0.5f, 1.0f, 0.5f,
                DMX_EFF_RELATIVE, DMX_EFF_FORWARD
            };
            dmx_show_effect_add_row(s, (dmx_id_t)ef, (dmx_id_t)(ef % 16 + 1), &rd,
                                    1, 1, 0.125f * r);
        }
    }
    return s;
}

static double now_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1e9 + (double)ts.tv_nsec;
}

static void free_json(char *p) { free(p); }

int main(int argc, char **argv)
{
    if (argc >= 2 && !strcmp(argv[1], "dump")) {
        if (argc < 4) { fprintf(stderr, "usage: json_tool dump <manifest> <runtime>\n"); return 2; }
        /* the ONE shared golden world (server/golden_show.{c,h}) — same
         * show + drive as osc_tool dump, so the JSON and OSC goldens
         * describe the identical deterministic run */
        dmx_show_t *s = golden_show_create();
        if (dmx_show_error(s)) { fprintf(stderr, "show error: %s\n", dmx_show_error(s)); return 1; }
        dmx_show_engine_t *se = dmx_show_compile(s);
        if (!se) { fprintf(stderr, "compile failed\n"); return 1; }
        golden_show_drive(s, se);

        FILE *fm = fopen(argv[2], "wb");
        FILE *fr = fopen(argv[3], "wb");
        if (!fm || !fr) { fprintf(stderr, "cannot open outputs\n"); return 1; }
        char *m = dmx_show_manifest_json(s);
        char *r = dmx_show_runtime_state_json(se, s);
        fwrite(m, 1, strlen(m), fm); fclose(fm);
        fwrite(r, 1, strlen(r), fr); fclose(fr);
        size_t mb = strlen(m), rb = strlen(r);
        free_json(m); free_json(r);
        dmx_show_engine_destroy(se);
        dmx_show_destroy(s);
        printf("dumped manifest (%zu B) + runtime (%zu B)\n", mb, rb);
        return 0;
    }

    if (argc >= 2 && !strcmp(argv[1], "bench")) {
        int iters = argc >= 3 ? atoi(argv[2]) : 200;
        dmx_show_t *s = build_big_show(argc >= 4 ? atoi(argv[3]) : 8);
        if (dmx_show_error(s)) { fprintf(stderr, "show error: %s\n", dmx_show_error(s)); return 1; }
        dmx_show_engine_t *se = dmx_show_compile(s);
        if (!se) { fprintf(stderr, "compile failed\n"); return 1; }
        dmx_show_grand_master(se, 0.8f);
        dmx_show_cuelist_goto(se, 1, 2.0f);
        dmx_show_tick(se, GOLDEN_TICK_US);

        size_t bytes = 0;
        double t0 = now_ns();
        for (int i = 0; i < iters; i++) {
            char *m = dmx_show_manifest_json(s);
            bytes = strlen(m);
            free_json(m);
        }
        double t1 = now_ns();
        printf("manifest : %8.0f ns/doc   (%zu B/doc, %d iters)\n",
               (t1 - t0) / iters, bytes, iters);

        bytes = 0;
        t0 = now_ns();
        for (int i = 0; i < iters * 20; i++) {
            char *r = dmx_show_runtime_state_json(se, s);
            bytes = strlen(r);
            free_json(r);
        }
        t1 = now_ns();
        printf("runtime  : %8.0f ns/doc   (%zu B/doc, %d iters)\n",
               (t1 - t0) / (iters * 20), bytes, iters * 20);
        dmx_show_engine_destroy(se);
        dmx_show_destroy(s);
        return 0;
    }

    fprintf(stderr, "usage: json_tool dump <manifest> <runtime> | bench [iters]\n");
    return 2;
}

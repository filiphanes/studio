/* sacn.c — sACN (E1.31) output transport: thin adapter over the
 * vendored ETCLabs/sACN library (see sacn.h and
 * server/deps/VENDOR_SACN.md). Compiled into the server only. */

#include "sacn.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "etcpal/error.h"
#include "etcpal/inet.h"
#include "etcpal/uuid.h"
#include "sacn/common.h"
#include "sacn/source.h"

/* Art-Net address triple → E1.31 universe number (the industry
   standard interop mapping, so both protocols address the same stream
   from one interface row). net 0..127, subnet/uni 0..15 → 1..32768. */
uint16_t sacn_uni_from_artnet(uint8_t net, uint8_t subnet, uint8_t uni)
{
    return (uint16_t)(((uint32_t)(net & 0x7F) << 8) |
                      ((uint32_t)(subnet & 0x0F) << 4) |
                      (uni & 0x0F)) + 1;
}

/* ── adapter state ─────────────────────────────────────────────────── */

static int           s_inited;      /* sacn_output_init done            */
static sacn_source_t s_src;         /* kSacnSourceInvalid when none     */
static char          s_key[4096];   /* canonical last-applied route key */
static EtcPalUuid    s_cid;         /* stable source CID (one per process) */
static int           s_cid_ready;

/* The sender CID identifies this source to receivers across rebuilds —
   generate once, lazily (RFC 4122 v4 via the OS RNG). */
static const EtcPalUuid *s_cid_ptr(void)
{
    if (!s_cid_ready) {
        etcpal_generate_os_preferred_uuid(&s_cid);
        s_cid_ready = 1;
    }
    return &s_cid;
}

/* Canonical, order-stable description of one route set. Any change in
   universe numbers, unicast/multicast mode or hosts changes the string
   and forces a source rebuild; level data never appears here. */
static void build_key(char *dst, size_t cap, const sacn_route_t *routes, int n)
{
    if (!cap) return;
    dst[0] = '\0';                     /* n == 0 must yield "" — the empty
                                          route set has to DIFFER from any
                                          registered set (and from garbage) */
    size_t off = 0;
    for (int i = 0; i < n && off < cap; i++) {
        off += (size_t)snprintf(dst + off, cap - off, "%u;%d;%s;",
                                routes[i].e131_uni, routes[i].unicast,
                                routes[i].unicast ? routes[i].host : "");
    }
}

static void destroy_source(void)
{
    if (s_src == kSacnSourceInvalid) return;
    /* Per the ETCLabs docs, destroy stops sending, removes every
       universe and QUEUES the spec-required termination packets — they
       leave on our subsequent sacn_source_process_manual() pumps. The
       library frees the drained source state itself. */
    sacn_source_destroy(s_src);
    s_src = kSacnSourceInvalid;
    s_key[0] = '\0';
}

/* (Re)create the source with the given route set. Duplicate E1.31
   universe numbers (two rows addressing the same stream) keep the
   first row and drop the rest — one source cannot send one stream
   twice. Returns the number of routes actually registered, or -1. */
static int rebuild_source(const sacn_route_t *routes, int n)
{
    destroy_source();

    SacnSourceConfig cfg;
    sacn_source_config_init(&cfg);
    cfg.cid = *s_cid_ptr();
    cfg.name = "dmx-engine";
    cfg.manually_process_source = true;   /* the engine tick is the pump */

    etcpal_error_t r = sacn_source_create(&cfg, &s_src);
    if (r != kEtcPalErrOk) {
        fprintf(stderr, "sacn: source create failed: %s\n", etcpal_strerror(r));
        s_src = kSacnSourceInvalid;
        return -1;
    }

    int kept = 0;
    for (int i = 0; i < n; i++) {
        SacnSourceUniverseConfig u;
        sacn_source_universe_config_init(&u);
        u.universe = routes[i].e131_uni;
        u.send_unicast_only = routes[i].unicast != 0;
        EtcPalIpAddr ip;
        if (u.send_unicast_only) {
            if (etcpal_string_to_ip(kEtcPalIpTypeV4, routes[i].host, &ip)
                != kEtcPalErrOk) {
                fprintf(stderr, "sacn: bad unicast host '%s' — route dropped\n",
                        routes[i].host);
                continue;
            }
            u.unicast_destinations    = &ip;
            u.num_unicast_destinations = 1;
        }
        r = sacn_source_add_universe(s_src, &u, NULL);
        if (r != kEtcPalErrOk) {
            if (r == kEtcPalErrExists)
                fprintf(stderr, "sacn: universe %u routed twice — first row wins\n",
                        routes[i].e131_uni);
            else
                fprintf(stderr, "sacn: add universe %u failed: %s\n",
                        routes[i].e131_uni, etcpal_strerror(r));
            continue;
        }
        kept++;
    }
    build_key(s_key, sizeof s_key, routes, n);
    return kept;
}

int sacn_output_init(void)
{
    if (s_inited) return 0;
    etcpal_error_t r = sacn_init(NULL, 0);
    if (r != kEtcPalErrOk) {
        fprintf(stderr, "sacn: library init failed: %s\n", etcpal_strerror(r));
        return -1;
    }
    s_inited = 1;
    s_src    = kSacnSourceInvalid;
    s_key[0] = '\0';
    printf("sacn: E1.31 transmitter ready (ETCLabs/sACN, manual pump, port %d)\n",
           SACN_PORT);
    return 0;
}

void sacn_output_deinit(void)
{
    if (!s_inited) return;
    destroy_source();
    sacn_deinit();
    s_inited = 0;
}

int sacn_output_tick(const sacn_route_t *routes, int n_routes,
                     const uint8_t *const *frames)
{
    if (!s_inited) return -2;

    /* Config drift → rebuild (rare: interface edits only). */
    char key[sizeof s_key];
    build_key(key, sizeof key, routes, n_routes);
    if (strcmp(key, s_key) != 0 && rebuild_source(routes, n_routes) < 0)
        return -1;

    /* Push the current wire frames; the library diffs and paces. */
    for (int i = 0; i < n_routes; i++)
        sacn_source_update_levels(s_src, routes[i].e131_uni, frames[i], 512);

    /* Levels-only tick mode: sends changed + keep-alive universes and
       runs pending terminations (PAP start code is not used here). */
    return sacn_source_process_manual(kSacnSourceTickModeProcessLevelsOnly);
}

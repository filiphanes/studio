/* sacn.c — sACN (E1.31) output: a small sender of its own (see sacn.h). */

#if !defined(_POSIX_C_SOURCE) || _POSIX_C_SOURCE < 200112L
#undef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200112L
#endif

#include "sacn.h"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define SOURCE_NAME   "dmx-engine"
#define PRIORITY      100
#define KEEPALIVE_MS  800
#define DISCOVERY_MS  10000
#define REPEATS       3          /* packets after a change, and termination packets */
#define OPT_TERMINATED 0x40
#define DISCOVERY_UNI 64214      /* 239.255.250.214 */

uint16_t sacn_uni_from_artnet(uint8_t net, uint8_t subnet, uint8_t uni)
{
    return (uint16_t)((((uint32_t)(net & 0x7F) << 8) |
                       ((uint32_t)(subnet & 0x0F) << 4) |
                       (uni & 0x0F)) + 1);
}

/* ── encoding ──────────────────────────────────────────────────────── */

static void put16(uint8_t *p, uint32_t v) { p[0] = (uint8_t)(v >> 8); p[1] = (uint8_t)v; }
static void put32(uint8_t *p, uint32_t v) { put16(p, v >> 16); put16(p + 2, v); }
static void flags_len(uint8_t *p, size_t len) { put16(p, 0x7000u | (uint32_t)(len & 0x0FFF)); }

/* Root layer (38 bytes) shared by both packet kinds. */
static void root_layer(uint8_t *out, size_t total, uint32_t vector, const uint8_t cid[16])
{
    static const uint8_t acn_id[12] = { 'A','S','C','-','E','1','.','1','7',0,0,0 };
    put16(out, 0x0010);                   /* preamble size */
    put16(out + 2, 0x0000);               /* postamble size */
    memcpy(out + 4, acn_id, 12);
    flags_len(out + 16, total - 16);
    put32(out + 18, vector);
    memcpy(out + 22, cid, 16);
}

static void source_name(uint8_t *dst, const char *name)
{
    memset(dst, 0, 64);
    size_t n = name ? strlen(name) : 0;
    memcpy(dst, name, n < 63 ? n : 63);
}

size_t sacn_build_data(uint8_t *out, const uint8_t cid[16], const char *source,
                       uint8_t priority, uint8_t seq, uint8_t options,
                       uint16_t universe, const uint8_t dmx[512])
{
    const size_t total = SACN_DATA_LEN;
    root_layer(out, total, 0x00000004u, cid);         /* VECTOR_ROOT_E131_DATA */
    flags_len(out + 38, total - 38);                   /* framing layer */
    put32(out + 40, 0x00000002u);                      /* VECTOR_E131_DATA_PACKET */
    source_name(out + 44, source);
    out[108] = priority;
    put16(out + 109, 0);                               /* no synchronization */
    out[111] = seq;
    out[112] = options;
    put16(out + 113, universe);
    flags_len(out + 115, total - 115);                 /* DMP layer */
    out[117] = 0x02;                                   /* VECTOR_DMP_SET_PROPERTY */
    out[118] = 0xa1;                                   /* address & data type */
    put16(out + 119, 0);                               /* first property address */
    put16(out + 121, 1);                               /* address increment */
    put16(out + 123, 513);                             /* start code + 512 slots */
    out[125] = 0;                                      /* DMX start code */
    memcpy(out + 126, dmx, 512);
    return total;
}

static int cmp_u16(const void *a, const void *b)
{
    return (int)*(const uint16_t *)a - (int)*(const uint16_t *)b;
}

size_t sacn_build_discovery(uint8_t *out, const uint8_t cid[16], const char *source,
                            uint16_t *unis, int n)
{
    if (n < 0) n = 0;
    if (n > 512) n = 512;
    qsort(unis, (size_t)n, sizeof *unis, cmp_u16);
    size_t total = 120 + 2 * (size_t)n;
    root_layer(out, total, 0x00000008u, cid);          /* VECTOR_ROOT_E131_EXTENDED */
    flags_len(out + 38, total - 38);                   /* framing layer */
    put32(out + 40, 0x00000002u);                      /* VECTOR_E131_EXTENDED_DISCOVERY */
    source_name(out + 44, source);
    put32(out + 108, 0);                               /* reserved */
    flags_len(out + 112, total - 112);                 /* discovery layer */
    put32(out + 114, 0x00000001u);                     /* VECTOR_UNIVERSE_DISCOVERY_UNIVERSE_LIST */
    out[118] = 0;                                      /* page */
    out[119] = 0;                                      /* last page */
    for (int i = 0; i < n; i++) put16(out + 120 + 2 * i, unis[i]);
    return total;
}

/* ── sender ────────────────────────────────────────────────────────── */

typedef struct {
    uint16_t uni;
    uint32_t dst;          /* destination IPv4, network order */
    uint32_t hash;         /* of the last frame sent */
    uint32_t last_ms;      /* when it was last sent */
    uint8_t  seq;
    uint8_t  repeat;       /* sends still due after a change */
    uint8_t  seen;         /* got a frame this tick */
    uint8_t  used;
} stream_t;

static int      s_fd = -1;
static uint8_t  s_cid[16];
static stream_t s_streams[SACN_MAX_STREAMS];
static uint32_t s_discovery_ms;
static int      s_discovery_sent;

static uint32_t now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)((uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u);
}

static uint32_t fnv1a(const uint8_t *p, size_t n)
{
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < n; i++) { h ^= p[i]; h *= 16777619u; }
    return h;
}

static uint32_t multicast_ip(uint16_t uni)
{
    return htonl(0xEFFF0000u | uni);                   /* 239.255.<hi>.<lo> */
}

static int send_to(uint32_t dst, const uint8_t *pkt, size_t len)
{
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = dst;
    sa.sin_port = htons(SACN_PORT);
    return sendto(s_fd, (const void *)pkt, len, 0, (const struct sockaddr *)&sa, sizeof sa) == (ssize_t)len ? 0 : -1;
}

static void send_stream(stream_t *st, const uint8_t dmx[512], uint8_t options)
{
    uint8_t pkt[SACN_DATA_LEN];
    sacn_build_data(pkt, s_cid, SOURCE_NAME, PRIORITY, st->seq++, options, st->uni, dmx);
    send_to(st->dst, pkt, sizeof pkt);
    st->last_ms = now_ms();
}

/* Three Stream_Terminated packets, then the slot is free. The data
   field is ignored by receivers; zeros are sent. */
static void terminate(stream_t *st)
{
    static const uint8_t zero[512];
    for (int i = 0; i < REPEATS; i++) send_stream(st, zero, OPT_TERMINATED);
    memset(st, 0, sizeof *st);
}

int sacn_output_init(const uint8_t cid[16])
{
    if (s_fd >= 0) return 0;
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return -1;
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(fd, (struct sockaddr *)&sa, sizeof sa) < 0) { close(fd); return -1; }
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
    s_fd = fd;
    memcpy(s_cid, cid, 16);
    memset(s_streams, 0, sizeof s_streams);
    s_discovery_sent = 0;
    return 0;
}

void sacn_output_deinit(void)
{
    if (s_fd < 0) return;
    for (int i = 0; i < SACN_MAX_STREAMS; i++)
        if (s_streams[i].used) terminate(&s_streams[i]);
    close(s_fd);
    s_fd = -1;
}

int sacn_output_frame(const sacn_route_t *route, const uint8_t dmx[512])
{
    if (s_fd < 0 || !route || route->e131_uni < 1 || route->e131_uni > 63999) return -1;
    uint32_t dst = multicast_ip(route->e131_uni);
    if (route->unicast) {
        struct in_addr a;
        if (inet_pton(AF_INET, route->host, &a) != 1) return -1;
        dst = a.s_addr;
    }
    stream_t *st = NULL, *free_slot = NULL;
    for (int i = 0; i < SACN_MAX_STREAMS; i++) {
        stream_t *s = &s_streams[i];
        if (s->used && s->uni == route->e131_uni && s->dst == dst) { st = s; break; }
        if (!s->used && !free_slot) free_slot = s;
    }
    uint32_t h = fnv1a(dmx, 512);
    if (!st) {
        if (!free_slot) return -1;
        st = free_slot;
        st->used = 1;
        st->uni = route->e131_uni;
        st->dst = dst;
        st->hash = h ^ 1u;                             /* first frame always sends */
    }
    st->seen = 1;
    if (h != st->hash) { st->hash = h; st->repeat = REPEATS; }
    if (st->repeat) {
        st->repeat--;
        send_stream(st, dmx, 0);
        return 1;
    }
    if ((uint32_t)(now_ms() - st->last_ms) >= KEEPALIVE_MS) {
        send_stream(st, dmx, 0);
        return 1;
    }
    return 0;
}

void sacn_output_end(void)
{
    if (s_fd < 0) return;
    uint16_t unis[SACN_MAX_STREAMS];
    int n = 0;
    for (int i = 0; i < SACN_MAX_STREAMS; i++) {
        stream_t *st = &s_streams[i];
        if (!st->used) continue;
        if (!st->seen) { terminate(st); continue; }
        st->seen = 0;
        int dup = 0;
        for (int j = 0; j < n; j++) dup |= unis[j] == st->uni;
        if (!dup) unis[n++] = st->uni;
    }
    uint32_t t = now_ms();
    if (n && (!s_discovery_sent || (uint32_t)(t - s_discovery_ms) >= DISCOVERY_MS)) {
        uint8_t pkt[120 + 2 * SACN_MAX_STREAMS];
        size_t len = sacn_build_discovery(pkt, s_cid, SOURCE_NAME, unis, n);
        send_to(multicast_ip(DISCOVERY_UNI), pkt, len);
        s_discovery_ms = t;
        s_discovery_sent = 1;
    }
}

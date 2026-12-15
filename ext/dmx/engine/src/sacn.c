/* sacn.c — sACN (E1.31) output: a small sender of its own (see sacn.h). */

#if !defined(_POSIX_C_SOURCE) || _POSIX_C_SOURCE < 200112L
#undef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200112L
#endif

#include "sacn.h"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdint.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

#define SOURCE_NAME    "dmx-engine"
#define PRIORITY       100
#define KEEPALIVE_MS   800
#define DISCOVERY_MS   10000
#define REPEATS        3         /* packets after a change, and termination packets */
#define OPT_TERMINATED 0x40
#define DISCOVERY_UNI  64214     /* 239.255.250.214 */
#define SACN_HDR_LEN   126u      /* E1.31 root + framing + DMP header before 512 DMX slots */

#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 201112L
#define ALIGN64 _Alignas(64)
#elif defined(__GNUC__) || defined(__clang__)
#define ALIGN64 __attribute__((aligned(64)))
#else
#define ALIGN64
#endif

/* Next power of two >= 2 * SACN_MAX_STREAMS (keeps hash table load <= 50%). */
#define HT_M1   ((uint32_t)(SACN_MAX_STREAMS) * 2u - 1u)
#define HT_M2   (HT_M1  | (HT_M1  >> 1))
#define HT_M4   (HT_M2  | (HT_M2  >> 2))
#define HT_M8   (HT_M4  | (HT_M4  >> 4))
#define HT_M16  (HT_M8  | (HT_M8  >> 8))
#define HT_CAP  (HT_M16 + 1u)
#define HT_MASK (HT_CAP - 1u)

uint16_t sacn_uni_from_artnet(uint8_t net, uint8_t subnet, uint8_t uni)
{
    return (uint16_t)((((uint32_t)(net & 0x7F) << 8) |
                       ((uint32_t)(subnet & 0x0F) << 4) |
                       (uni & 0x0F)) + 1);
}

/* ── encoding ──────────────────────────────────────────────────────── */

static inline void put16(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v >> 8);
    p[1] = (uint8_t)v;
}

static inline void put32(uint8_t *p, uint32_t v)
{
    put16(p, v >> 16);
    put16(p + 2, v);
}

static inline void flags_len(uint8_t *p, size_t len)
{
    put16(p, 0x7000u | ((uint32_t)len & 0x0FFFu));
}

/* Single-pass bounded copy + zero tail (avoids double-write and NULL memcpy UB). */
static void source_name(uint8_t *dst, const char *name)
{
    size_t n = 0;
    if (name) {
        while (n < 63 && name[n]) {
            dst[n] = (uint8_t)name[n];
            n++;
        }
    }
    memset(dst + n, 0, 64 - n);
}

/* Root layer (38 bytes) shared by both packet kinds. */
static void root_layer(uint8_t *out, size_t total, uint32_t vector, const uint8_t cid[16])
{
    static const uint8_t pre[16] = {
        0x00, 0x10, 0x00, 0x00,
        'A', 'S', 'C', '-', 'E', '1', '.', '1', '7', 0, 0, 0
    };
    memcpy(out, pre, 16);
    flags_len(out + 16, total - 16);
    put32(out + 18, vector);
    memcpy(out + 22, cid, 16);
}

static void build_data_hdr(uint8_t *out, const uint8_t cid[16], const char *source,
                           uint8_t priority, uint8_t seq, uint8_t options,
                           uint16_t universe)
{
    static const uint8_t dmp_hdr[11] = {
        (uint8_t)(0x70u | (((SACN_DATA_LEN - 115u) >> 8) & 0x0Fu)),
        (uint8_t)(SACN_DATA_LEN - 115u),
        0x02,               /* VECTOR_DMP_SET_PROPERTY */
        0xa1,               /* address & data type */
        0x00, 0x00,         /* first property address */
        0x00, 0x01,         /* address increment */
        0x02, 0x01,         /* 513 property values (start code + 512 slots) */
        0x00                /* DMX start code */
    };

    root_layer(out, SACN_DATA_LEN, 0x00000004u, cid);  /* VECTOR_ROOT_E131_DATA */
    flags_len(out + 38, SACN_DATA_LEN - 38);           /* framing layer */
    put32(out + 40, 0x00000002u);                      /* VECTOR_E131_DATA_PACKET */
    source_name(out + 44, source);
    out[108] = priority;
    out[109] = 0;                                      /* no synchronization */
    out[110] = 0;
    out[111] = seq;
    out[112] = options;
    put16(out + 113, universe);
    memcpy(out + 115, dmp_hdr, sizeof dmp_hdr);
}

size_t sacn_build_data(uint8_t *out, const uint8_t cid[16], const char *source,
                       uint8_t priority, uint8_t seq, uint8_t options,
                       uint16_t universe, const uint8_t dmx[512])
{
    build_data_hdr(out, cid, source, priority, seq, options, universe);
    memcpy(out + SACN_HDR_LEN, dmx, 512);
    return SACN_DATA_LEN;
}

/* O(n) fast-exit when already sorted; Ciura Shellsort otherwise (no qsort calls). */
static void sort_u16(uint16_t *a, int n)
{
    int sorted = 1;
    for (int i = 1; i < n; i++) {
        if (a[i - 1] > a[i]) { sorted = 0; break; }
    }
    if (sorted) return;

    static const int gaps[] = { 701, 301, 132, 57, 23, 10, 4, 1 };
    for (size_t g = 0; g < sizeof gaps / sizeof gaps[0]; g++) {
        int gap = gaps[g];
        for (int i = gap; i < n; i++) {
            uint16_t v = a[i];
            int j = i;
            while (j >= gap && a[j - gap] > v) {
                a[j] = a[j - gap];
                j -= gap;
            }
            a[j] = v;
        }
    }
}

size_t sacn_build_discovery(uint8_t *out, const uint8_t cid[16], const char *source,
                            uint16_t *unis, int n)
{
    if (n < 0) n = 0;
    if (n > 512) n = 512;
    sort_u16(unis, n);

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

/* Hot metadata kept compact (16 bytes, 4 streams per cache line);
   512-byte DMX buffers live separately in 64-byte-aligned s_dmx. */
typedef struct {
    uint32_t dst;          /* destination IPv4, network order */
    uint32_t last_ms;      /* when it was last sent */
    uint16_t uni;          /* E1.31 universe (1..63999) */
    uint16_t buf;          /* index into s_dmx */
    uint8_t  seq;
    uint8_t  repeat;       /* sends still due after a change */
    uint8_t  seen;         /* got a frame this tick */
    uint8_t  pad;
} stream_t;

static int                s_fd = -1;
static uint8_t            s_cid[16];
static uint8_t            s_hdr[SACN_HDR_LEN];
static struct sockaddr_in s_sa;
static struct iovec       s_iov[2];
static struct msghdr      s_msg;

static stream_t           s_streams[SACN_MAX_STREAMS];
static int                s_count;
static uint16_t           s_ht[HT_CAP];                /* 0 = empty, else stream_idx + 1 */
static ALIGN64 uint8_t    s_dmx[SACN_MAX_STREAMS][512];

static uint32_t           s_discovery_ms;
static int                s_discovery_sent;

static uint32_t now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)((uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u);
}

static inline uint32_t multicast_ip(uint16_t uni)
{
    return htonl(0xEFFF0000u | (uint32_t)uni);         /* 239.255.<hi>.<lo> */
}

/* Strict inet_pton(AF_INET) equivalent without libc/locale overhead. */
static int parse_ipv4(const char *s, uint32_t *dst)
{
    if (!s) return 0;
    uint8_t oct[4];
    for (int i = 0; i < 4; i++) {
        unsigned c = (unsigned)(unsigned char)*s - '0';
        if (c > 9) return 0;
        unsigned val = c;
        s++;
        c = (unsigned)(unsigned char)*s - '0';
        if (c <= 9) {
            if (val == 0) return 0;                    /* reject octal-style leading zero */
            val = val * 10 + c;
            s++;
            c = (unsigned)(unsigned char)*s - '0';
            if (c <= 9) {
                val = val * 10 + c;
                if (val > 255) return 0;
                s++;
            }
        }
        if (i < 3) {
            if (*s != '.') return 0;
            s++;
        } else if (*s != '\0') {
            return 0;
        }
        oct[i] = (uint8_t)val;
    }
    memcpy(dst, oct, 4);
    return 1;
}

static inline uint32_t route_hash(uint16_t uni, uint32_t dst)
{
    uint32_t h = dst ^ ((uint32_t)uni * 0x9E3779B1u);
    h ^= h >> 16;
    h *= 0x85EBCA6Bu;
    h ^= h >> 13;
    return h;
}

/* Backward-shift deletion keeps linear-probing chains intact with zero tombstones. */
static void ht_remove(uint32_t pos)
{
    s_ht[pos] = 0;
    uint32_t empty = pos;
    uint32_t cur = (pos + 1u) & HT_MASK;
    while (s_ht[cur]) {
        const stream_t *s = &s_streams[s_ht[cur] - 1];
        uint32_t ideal = route_hash(s->uni, s->dst) & HT_MASK;
        if (((cur - ideal) & HT_MASK) >= ((cur - empty) & HT_MASK)) {
            s_ht[empty] = s_ht[cur];
            s_ht[cur] = 0;
            empty = cur;
        }
        cur = (cur + 1u) & HT_MASK;
    }
}

/* Scatter-gather send: mutates only the 4 dynamic header bytes, zero payload copy. */
static void send_stream(stream_t *st, uint32_t now)
{
    s_hdr[111] = st->seq++;
    s_hdr[112] = 0;
    put16(s_hdr + 113, st->uni);
    s_iov[1].iov_base = s_dmx[st->buf];
    s_sa.sin_addr.s_addr = st->dst;
    (void)sendmsg(s_fd, &s_msg, 0);
    st->last_ms = now;
}

/* Three Stream_Terminated packets with zeroed payload. */
static void terminate(stream_t *st)
{
    static ALIGN64 uint8_t zero[512];
    s_hdr[112] = OPT_TERMINATED;
    put16(s_hdr + 113, st->uni);
    s_iov[1].iov_base = zero;
    s_sa.sin_addr.s_addr = st->dst;
    for (int i = 0; i < REPEATS; i++) {
        s_hdr[111] = st->seq++;
        (void)sendmsg(s_fd, &s_msg, 0);
    }
}

int sacn_output_init(const uint8_t cid[16])
{
    if (s_fd >= 0) return 0;

#ifdef SOCK_NONBLOCK
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
#else
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return -1;
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
#endif

    struct sockaddr_in bind_sa;
    memset(&bind_sa, 0, sizeof bind_sa);
    bind_sa.sin_family = AF_INET;
    bind_sa.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(fd, (struct sockaddr *)&bind_sa, sizeof bind_sa) < 0) {
        close(fd);
        return -1;
    }

    int sndbuf = 0;
    socklen_t optlen = (socklen_t)sizeof sndbuf;
    if (getsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sndbuf, &optlen) == 0 && sndbuf < (1 << 20)) {
        sndbuf = 1 << 20;
        (void)setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sndbuf, (socklen_t)sizeof sndbuf);
    }

    s_fd = fd;
    memcpy(s_cid, cid, 16);
    build_data_hdr(s_hdr, s_cid, SOURCE_NAME, PRIORITY, 0, 0, 0);

    memset(&s_sa, 0, sizeof s_sa);
    s_sa.sin_family = AF_INET;
    s_sa.sin_port = htons((uint16_t)SACN_PORT);

    s_iov[0].iov_base = s_hdr;
    s_iov[0].iov_len = SACN_HDR_LEN;
    s_iov[1].iov_len = 512;

    memset(&s_msg, 0, sizeof s_msg);
    s_msg.msg_name = &s_sa;
    s_msg.msg_namelen = sizeof s_sa;
    s_msg.msg_iov = s_iov;
    s_msg.msg_iovlen = 2;

    s_count = 0;
    memset(s_ht, 0, sizeof s_ht);
    for (int i = 0; i < SACN_MAX_STREAMS; i++) s_streams[i].buf = (uint16_t)i;
    s_discovery_ms = 0;
    s_discovery_sent = 0;
    return 0;
}

void sacn_output_deinit(void)
{
    if (s_fd < 0) return;
    for (int i = 0; i < s_count; i++) terminate(&s_streams[i]);
    s_count = 0;
    memset(s_ht, 0, sizeof s_ht);
    close(s_fd);
    s_fd = -1;
}

int sacn_output_frame(const sacn_route_t *route, const uint8_t dmx[512])
{
    if (s_fd < 0 || !route || !dmx || route->e131_uni < 1 || route->e131_uni > 63999)
        return -1;

    uint16_t uni = (uint16_t)route->e131_uni;
    uint32_t dst;
    if (route->unicast) {
        if (!parse_ipv4(route->host, &dst)) return -1;
    } else {
        dst = multicast_ip(uni);
    }

    uint32_t pos = route_hash(uni, dst) & HT_MASK;
    stream_t *st = NULL;
    while (s_ht[pos]) {
        stream_t *cand = &s_streams[s_ht[pos] - 1];
        if (cand->uni == uni && cand->dst == dst) { st = cand; break; }
        pos = (pos + 1u) & HT_MASK;
    }

    if (!st) {
        if (s_count >= SACN_MAX_STREAMS) return -1;
        int idx = s_count++;
        s_ht[pos] = (uint16_t)(idx + 1);
        st = &s_streams[idx];
        st->dst = dst;
        st->uni = uni;
        st->seq = 0;
        st->repeat = REPEATS - 1;
        st->seen = 1;
        memcpy(s_dmx[st->buf], dmx, 512);
        send_stream(st, now_ms());
        return 1;
    }

    st->seen = 1;
    if (memcmp(s_dmx[st->buf], dmx, 512) != 0) {
        memcpy(s_dmx[st->buf], dmx, 512);
        st->repeat = REPEATS - 1;
        send_stream(st, now_ms());
        return 1;
    }
    if (st->repeat) {
        st->repeat--;
        send_stream(st, now_ms());
        return 1;
    }
    uint32_t t = now_ms();
    if ((uint32_t)(t - st->last_ms) >= KEEPALIVE_MS) {
        send_stream(st, t);
        return 1;
    }
    return 0;
}

void sacn_output_end(void)
{
    if (s_fd < 0) return;

    for (int i = 0; i < s_count; i++) {
        stream_t *st = &s_streams[i];
        if (st->seen) {
            st->seen = 0;
            continue;
        }
        terminate(st);

        uint32_t pos = route_hash(st->uni, st->dst) & HT_MASK;
        while (s_ht[pos] != (uint16_t)(i + 1)) pos = (pos + 1u) & HT_MASK;
        ht_remove(pos);

        s_count--;
        if (i < s_count) {
            uint32_t mpos = route_hash(s_streams[s_count].uni, s_streams[s_count].dst) & HT_MASK;
            while (s_ht[mpos] != (uint16_t)(s_count + 1)) mpos = (mpos + 1u) & HT_MASK;
            s_ht[mpos] = (uint16_t)(i + 1);

            uint16_t freed_buf = s_streams[i].buf;
            s_streams[i] = s_streams[s_count];
            s_streams[s_count].buf = freed_buf;
        }
        i--;
    }

    if (!s_count) return;

    uint32_t t = now_ms();
    if (!s_discovery_sent || (uint32_t)(t - s_discovery_ms) >= DISCOVERY_MS) {
        uint16_t unis[SACN_MAX_STREAMS];
        for (int i = 0; i < s_count; i++) unis[i] = s_streams[i].uni;
        sort_u16(unis, s_count);

        int n = 1;
        for (int i = 1; i < s_count; i++) {
            if (unis[i] != unis[n - 1]) unis[n++] = unis[i];
        }

        uint8_t pkt[120 + 2 * 512];
        size_t len = sacn_build_discovery(pkt, s_cid, SOURCE_NAME, unis, n);
        s_sa.sin_addr.s_addr = multicast_ip(DISCOVERY_UNI);
        (void)sendto(s_fd, pkt, len, 0, (const struct sockaddr *)&s_sa, sizeof s_sa);
        s_discovery_ms = t;
        s_discovery_sent = 1;
    }
}